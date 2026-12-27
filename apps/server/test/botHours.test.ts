import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Meeting } from '@concord/shared';
import { config } from '../src/config.js';
import { get, list, openDb, put, remove } from '../src/db.js';
import { botHours, HoursUsedUp, refundBooking, releaseUnusedBotTime, reserveBotTime, settleMeeting } from '../src/services/botHours.js';

/**
 * The limit on Recall.ai bot hours (services/botHours.ts). These are server tests rather than Playwright ones because
 * the browser suite runs with the simulated bot, which books nothing with Recall.ai; meetBot.test.ts checks that a
 * real booking carries the limit and is refused once it is used up.
 */

const HOUR = 3600;
const t = (iso: string) => Date.parse(iso);
const saved = { ...config.meetBot };
let n = 0;
const id = () => `bh-${Date.now()}-${++n}`;

/** A call whose bot is booked under `bookingId` (so its booking is the current one). */
async function call(bookingId: string, phase: 'booking' | 'booked' | 'idle' = 'booked') {
  const m = { id: id(), ontologyId: 'o', title: 'Hours', source: 'calendar-invite', status: 'scheduled', createdAt: new Date().toISOString(), createdBy: 'x', transcript: [], facilitatorPrompts: [], bot: { provider: 'recall', phase, gen: 1, status: 'scheduled', bookingId } } as unknown as Meeting;
  await put('meetings', m);
  return m.id;
}

beforeAll(async () => {
  await openDb();
});
beforeEach(async () => {
  for (const k of await list<{ id: string }>('kv')) if (k.id.startsWith('bot-hours:')) await remove('kv', k.id);
  Object.assign(config.meetBot, { monthlyHours: 4, maxCallHours: 2 });
});
afterAll(() => {
  Object.assign(config.meetBot, { monthlyHours: saved.monthlyHours, maxCallHours: saved.maxCallHours });
});

describe('bot hours', () => {
  it('holds the most a booking can cost, gives the rest back once the bot has gone, and refuses when too little is left', async () => {
    const now = t('2026-11-10T14:45:00Z');
    const a = await call('book-a');
    // The bot may wait 20 minutes to be let in, then stay 2 hours: 2h20 is held against the month's 4 hours.
    expect(await reserveBotTime('book-a', a, t('2026-11-10T15:00:00Z'), { now: now })).toEqual({ inCallSeconds: 2 * HOUR });
    expect((await botHours(now)).usedHours).toBe(2.33);
    // The same booking sent again (a lost reply) is held once, and sent with the same limit.
    expect(await reserveBotTime('book-a', a, t('2026-11-10T15:00:00Z'), { now: now })).toEqual({ inCallSeconds: 2 * HOUR });
    expect((await botHours(now)).usedHours).toBe(2.33);

    // A second call gets only what is left: 1h40, so its bot may stay 1h20.
    const b = await call('book-b');
    expect(await reserveBotTime('book-b', b, t('2026-11-10T16:00:00Z'), { now: now })).toEqual({ inCallSeconds: 80 * 60 });
    expect((await botHours(now)).usedHours).toBe(4);
    // A third finds nothing left, and is refused with a reason a facilitator can act on.
    const c = await call('book-c');
    await expect(reserveBotTime('book-c', c, t('2026-11-10T17:00:00Z'), { now: now })).rejects.toThrow(HoursUsedUp);
    await expect(reserveBotTime('book-c', c, t('2026-11-10T17:00:00Z'), { now: now })).rejects.toThrow(/limit of 4 bot hours a month is used up.*MEET_BOT_MONTHLY_HOURS/);

    // The first call's bot leaves after 45 minutes: that is what counts, and the rest goes back.
    await settleMeeting(a, t('2026-11-10T15:45:00Z'));
    expect((await botHours(now)).usedHours).toBe(2.42);
    // Settling again (an analysis retried) changes nothing.
    await settleMeeting(a, t('2026-11-10T18:00:00Z'));
    expect((await botHours(now)).usedHours).toBe(2.42);
    // Recall.ai refused the second booking outright: it made no bot, so none of its time was used.
    await refundBooking('book-b');
    expect((await botHours(now)).usedHours).toBe(0.75);
    // Now the third call fits.
    expect(await reserveBotTime('book-c', c, t('2026-11-10T17:00:00Z'), { now: now })).toEqual({ inCallSeconds: 2 * HOUR });
  });

  it('counts a booking let go from when its bot was due, and keeps the time of one whose bot may still join', async () => {
    const now = t('2026-11-10T14:45:00Z');
    const early = await call('book-early');
    const late = await call('book-late');
    await reserveBotTime('book-early', early, t('2026-11-10T15:00:00Z'), { now });
    await reserveBotTime('book-late', late, t('2026-11-10T14:50:00Z'), { now });
    expect((await botHours(now)).usedHours).toBe(4);
    const setBot = async (m: string, bot: Record<string, unknown>) => put('meetings', { ...(await get<Meeting>('meetings', m))!, bot: { provider: 'recall', gen: 2, status: 'scheduled', ...bot } } as unknown as Meeting);
    // Review r1: both are skipped at 14:55, but Recall.ai hasn't confirmed either cancel, or Concord gave up asking.
    // Their bots may still join, so nothing goes back (it used to, for the one not yet due).
    await setBot(early, { phase: 'releasing', bookingId: 'book-early' });
    await setBot(late, { phase: 'idle', dismissed: [{ bookingId: 'book-late', url: 'https://meet.google.com/abc-defg-hij' }] });
    await releaseUnusedBotTime(t('2026-11-10T14:55:00Z'));
    expect((await botHours(now)).usedHours).toBe(4);
    // Confirmed: the one not yet due used nothing, and the other counts from 14:50 (it may have been in the call).
    for (const m of [early, late]) await setBot(m, { phase: 'idle' });
    await releaseUnusedBotTime(t('2026-11-10T14:55:00Z'));
    expect((await botHours(now)).usedHours).toBe(0.08);
    // A booking still current isn't touched, however early.
    const current = await call('book-current', 'booking');
    await reserveBotTime('book-current', current, t('2026-11-10T16:00:00Z'), { now: t('2026-11-10T14:56:00Z') });
    await releaseUnusedBotTime(t('2026-11-10T14:56:00Z'));
    expect((await botHours(now)).usedHours).toBe(2.42);
    // Review r2: a meeting with a bot Concord found and hasn't yet removed (a dismissed booking's bot turns up as one)
    // keeps its bookings held, on the tick and when the call is written up.
    const strayed = await call('book-stray');
    await reserveBotTime('book-stray', strayed, t('2026-11-10T17:00:00Z'), { now: t('2026-11-10T14:58:00Z') });
    const held = (await botHours(now)).usedHours;
    await setBot(strayed, { phase: 'done', strays: ['bot-9'] });
    await releaseUnusedBotTime(t('2026-11-10T14:59:00Z'));
    await settleMeeting(strayed, t('2026-11-10T14:59:00Z'));
    expect((await botHours(now)).usedHours).toBe(held);
    await setBot(strayed, { phase: 'done', dismissed: [{ bookingId: 'book-stray', url: 'https://meet.google.com/abc-defg-hij' }] });
    await settleMeeting(strayed, t('2026-11-10T14:59:00Z'));
    expect((await botHours(now)).usedHours).toBe(held);
    await setBot(strayed, { phase: 'done' });
    await settleMeeting(strayed, t('2026-11-10T14:59:00Z'));
    expect((await botHours(now)).usedHours).toBe(2.42);

    // Review r1: the same booking sent again after it was given back is held again, as it goes out unchanged.
    await setBot(current, { phase: 'idle' });
    await releaseUnusedBotTime(t('2026-11-10T14:57:00Z'));
    expect((await botHours(now)).usedHours).toBe(0.08);
    expect(await reserveBotTime('book-current', current, t('2026-11-10T16:00:00Z'), { now: t('2026-11-10T14:57:30Z') })).toEqual({ inCallSeconds: 2 * HOUR });
    expect((await botHours(now)).usedHours).toBe(2.42);
  });

  it('holds a calendar call’s own length plus half an hour, within the per-call limit, in the month the call is in', async () => {
    config.meetBot.monthlyHours = 10;
    const now = t('2026-11-25T09:00:00Z');
    const hour = await call('book-hour');
    // A one-hour call: its bot may stay an hour and a half, so 1h50 is held.
    expect(await reserveBotTime('book-hour', hour, t('2026-11-26T10:00:00Z'), { plannedSeconds: HOUR, now })).toEqual({ inCallSeconds: 1.5 * HOUR });
    // A five-hour workshop is still held to the two-hour limit per call.
    const long = await call('book-long');
    expect(await reserveBotTime('book-long', long, t('2026-11-27T10:00:00Z'), { plannedSeconds: 5 * HOUR, now: t('2026-11-25T09:01:00Z') })).toEqual({ inCallSeconds: 2 * HOUR });
    // A call booked now for early next month counts against next month.
    const next = await call('book-next');
    await reserveBotTime('book-next', next, t('2026-12-02T10:00:00Z'), { plannedSeconds: HOUR, now: t('2026-11-25T09:02:00Z') });
    expect((await botHours(t('2026-11-25T09:03:00Z'))).usedHours).toBe(4.17);
    expect((await botHours(t('2026-12-01T00:00:00Z'))).usedHours).toBe(1.83);
  });

  it('starts each month afresh (UTC), and books nothing when the limit is 0', async () => {
    const m = await call('book-oct');
    await reserveBotTime('book-oct', m, t('2026-10-31T23:30:00Z'), { now: t('2026-10-31T23:20:00Z') });
    expect((await botHours(t('2026-10-31T23:59:00Z'))).usedHours).toBe(2.33);
    expect((await botHours(t('2026-11-01T00:01:00Z'))).usedHours).toBe(0);
    config.meetBot.monthlyHours = 0;
    const z = await call('book-zero');
    await expect(reserveBotTime('book-zero', z, t('2026-11-01T01:00:00Z'), { now: t('2026-11-01T00:50:00Z') })).rejects.toThrow(/limit of 0 bot hours/);
    expect(await botHours(t('2026-11-01T00:51:00Z'))).toEqual({ usedHours: 0, limitHours: 0, maxCallHours: 2 });
  });
});
