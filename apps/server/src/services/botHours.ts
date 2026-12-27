import type { Meeting } from '@concord/shared';
import { config } from '../config.js';
import { get, listWhere, put, remove, transaction } from '../db.js';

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
  kind: 'bot-hours';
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
    if (held) {
      // The same booking sent again goes out unchanged, so it is held again in full if it had been given back.
      if (held.used !== undefined) {
        const m = (await get<Month>('kv', MONTH(held.month)))?.seconds ?? 0;
        await put<Month>('kv', { id: MONTH(held.month), seconds: m + held.seconds - held.used });
        await put<Reservation>('kv', { ...held, used: undefined });
      }
      return { inCallSeconds: held.seconds - BOT_WAIT_SECONDS };
    }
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
    await put<Reservation>('kv', { id: RES(bookingId), kind: 'bot-hours', bookingId, meetingId, month, seconds, start });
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

/** Whether a booking's bot may still be in (or join) the call, so its whole holding must stay. */
function mayStillJoin(r: Reservation, b: Meeting['bot'], callOver: boolean) {
  if (b?.provider !== 'recall') return false;
  // Concord gave up cancelling it, or a bot was found it hasn't yet removed (a dismissed booking's bot turns up as one).
  if (b.dismissed?.some((d) => d.bookingId === r.bookingId) || b.strays?.length) return true;
  return !callOver && b.bookingId === r.bookingId && (b.phase === 'booking' || b.phase === 'booked' || b.phase === 'releasing');
}

/** The meeting's bot has gone: its bookings used the time from when they were due to join until now. */
export async function settleMeeting(meetingId: string, now = Date.now()) {
  const b = (await get<Meeting>('meetings', meetingId))?.bot;
  for (const r of await unsettled(meetingId)) if (!mayStillJoin(r, b, true)) await settle(r, (now - r.start) / 1000);
}

/** All reservations, or one meeting's, picked out by a field in the database (a scan of kv, which is small). */
const reservations = async (meetingId?: string) =>
  (meetingId ? await listWhere<Reservation>('kv', 'meetingId', meetingId) : await listWhere<Reservation>('kv', 'kind', 'bot-hours')).filter((k) => k.id.startsWith('bot-hours:booking:'));
const unsettled = async (meetingId?: string) => (await reservations(meetingId)).filter((r) => r.used === undefined);
/** Settled reservations are kept a while (a resend may still come), then dropped. */
const KEEP_SETTLED_MS = 40 * 24 * 3600_000;

/**
 * Bookings Concord has let go (skipped, cancelled, moved or re-booked, or the call deleted) count the time from when
 * their bot was due until now, which is nothing for one let go before its time. A booking still being cancelled, or
 * one Concord gave up cancelling, keeps its whole holding: its bot may still join. Runs for a meeting each time its
 * bot's record is moved on (botLifecycle.ts work(), where a cancel is confirmed), and for all on each tick as a
 * backstop.
 */
export async function releaseUnusedBotTime(now = Date.now(), meetingId?: string) {
  for (const r of await reservations(meetingId)) {
    if (r.used !== undefined) {
      if (now - r.start > KEEP_SETTLED_MS) await remove('kv', r.id);
      continue;
    }
    if (!mayStillJoin(r, (await get<Meeting>('meetings', r.meetingId))?.bot, false)) await settle(r, (now - r.start) / 1000);
  }
}

/** This month's bot hours: used (or held for bookings), and the limit. Only reads, as anyone may ask. */
export async function botHours(now = Date.now()) {
  const used = (await get<Month>('kv', MONTH(monthOf(now))))?.seconds ?? 0;
  return { usedHours: Math.round((used / 3600) * 100) / 100, limitHours: config.meetBot.monthlyHours, maxCallHours: config.meetBot.maxCallHours };
}
