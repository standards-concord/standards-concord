import type { Meeting } from '@concord/shared';
import { config } from '../config.js';
import { get, list, put, transaction } from '../db.js';

/**
 * A limit on the hours Recall.ai's bots spend in calls each month, so Concord can't run up a bill (Recall.ai charges
 * per bot hour: docs/meet-bot.md). Like the limit on Claude calls (llm/budget.ts), each booking first reserves the
 * most it can cost against this month's total and is refused if the month has too little left; once the bot has
 * gone, the reservation is swapped for the time it was actually there.
 *
 * The most a booking can cost is set on the booking itself: Recall.ai makes the bot leave after its time in the
 * waiting room (BOT_WAIT_SECONDS) and after `inCallSeconds` in the call, so a call that runs on can't pass it.
 * Months are UTC and real time, not the demo clock. Totals live in the document store, shared by every instance.
 */

/** How long Recall.ai lets a bot wait to be admitted, which it charges for too (recall.ts BOT_LIFETIME). */
export const BOT_WAIT_SECONDS = 20 * 60;
/** The least time in the call worth booking a bot for. */
const MIN_CALL_SECONDS = 10 * 60;
/** How long a call may run past its invite's end before its bot leaves. */
export const OVERRUN_SECONDS = 30 * 60;

interface Reservation {
  id: string;
  bookingId: string;
  meetingId: string;
  month: string;
  /** Seconds held against the month: the wait plus the time in the call. */
  seconds: number;
  /** When the bot is due to join (ms). */
  start: number;
  /** Seconds actually used, once settled. */
  used?: number;
}
interface Month {
  id: string;
  seconds: number;
}

const RES = (bookingId: string) => `bot-hours:booking:${bookingId}`;
const monthOf = (t: number) => new Date(t).toISOString().slice(0, 7);
const MONTH = (month: string) => `bot-hours:month:${month}`;

export const limitSeconds = () => Math.max(0, config.meetBot.monthlyHours) * 3600;
const perCallSeconds = () => Math.max(MIN_CALL_SECONDS, config.meetBot.maxCallHours * 3600);

export class HoursUsedUp extends Error {}

/**
 * Holds bot time for a booking against the limit of the month its bot is due in, and says how long the bot may stay
 * in the call: the call's own length from its invite plus half an hour, if it has one, but never more than
 * MEET_BOT_MAX_CALL_HOURS. The same booking sent again (after a lost reply or a restart) gets the same answer, so it
 * is sent unchanged.
 */
export async function reserveBotTime(bookingId: string, meetingId: string, start: number, opts: { plannedSeconds?: number; now?: number } = {}): Promise<{ inCallSeconds: number }> {
  const now = opts.now ?? Date.now();
  await releaseUnusedBotTime(now);
  return transaction(async () => {
    const held = await get<Reservation>('kv', RES(bookingId));
    if (held) return { inCallSeconds: held.seconds - BOT_WAIT_SECONDS };
    // Calls are booked up to two weeks ahead, so a call early next month counts against next month.
    const month = monthOf(Math.max(start, now));
    const total = (await get<Month>('kv', MONTH(month)))?.seconds ?? 0;
    const left = limitSeconds() - total;
    if (left < BOT_WAIT_SECONDS + MIN_CALL_SECONDS)
      throw new HoursUsedUp(
        `Concord’s limit of ${config.meetBot.monthlyHours} bot ${config.meetBot.monthlyHours === 1 ? 'hour' : 'hours'} a month is used up (MEET_BOT_MONTHLY_HOURS), counting bots already booked for other calls, so no bot was booked. Concord tries again as other calls finish or are cancelled, and the limit resets at the start of each month (UTC).`,
      );
    const stay = opts.plannedSeconds ? Math.max(MIN_CALL_SECONDS, Math.min(perCallSeconds(), opts.plannedSeconds + OVERRUN_SECONDS)) : perCallSeconds();
    const seconds = Math.min(left, BOT_WAIT_SECONDS + stay);
    await put<Reservation>('kv', { id: RES(bookingId), bookingId, meetingId, month, seconds, start });
    await put<Month>('kv', { id: MONTH(month), seconds: total + seconds });
    return { inCallSeconds: seconds - BOT_WAIT_SECONDS };
  });
}

/** Swaps a reservation for what was used (never more than it held), giving the rest back to its month. */
async function settle(r: Reservation, used: number) {
  await transaction(async () => {
    const now = await get<Reservation>('kv', r.id);
    if (!now || now.used !== undefined) return;
    const spent = Math.round(Math.min(now.seconds, Math.max(0, used)));
    const m = (await get<Month>('kv', MONTH(now.month)))?.seconds ?? 0;
    await put<Month>('kv', { id: MONTH(now.month), seconds: Math.max(0, m - (now.seconds - spent)) });
    await put<Reservation>('kv', { ...now, used: spent });
  });
}

/** A booking Recall.ai refused made no bot: nothing was used. */
export async function refundBooking(bookingId: string) {
  const r = await get<Reservation>('kv', RES(bookingId));
  if (r) await settle(r, 0);
}

/** The meeting's bot has gone: its bookings used the time from when they were due to join until now. */
export async function settleMeeting(meetingId: string, now = Date.now()) {
  for (const r of await unsettled()) if (r.meetingId === meetingId) await settle(r, r.start <= now ? (now - r.start) / 1000 : 0);
}

const unsettled = async () => (await list<{ id: string }>('kv')).filter((k): k is Reservation => k.id.startsWith('bot-hours:booking:') && (k as Reservation).used === undefined);

/**
 * Bookings let go before they were due to join (skipped, cancelled, moved, or the call deleted) used nothing. Any
 * other booking that isn't settled keeps its whole reservation: it may have been in a call.
 */
export async function releaseUnusedBotTime(now = Date.now()) {
  for (const r of await unsettled()) {
    if (r.start <= now) continue;
    const m = await get<Meeting>('meetings', r.meetingId);
    const current = m?.bot?.provider === 'recall' && m.bot.bookingId === r.bookingId && (m.bot.phase === 'booking' || m.bot.phase === 'booked');
    // A bot cancelled before its time never joined, so none of its time was used.
    if (!current) await settle(r, 0);
  }
}

/** This month's bot hours: used (or held for bookings), and the limit. Only reads, as anyone may ask. */
export async function botHours(now = Date.now()) {
  const used = (await get<Month>('kv', MONTH(monthOf(now))))?.seconds ?? 0;
  return { usedHours: Math.round((used / 3600) * 100) / 100, limitHours: config.meetBot.monthlyHours, maxCallHours: config.meetBot.maxCallHours };
}
