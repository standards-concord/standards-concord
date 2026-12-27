import { timingSafeEqual } from 'node:crypto';
import type { Meeting } from '@concord/shared';
import { config } from '../config.js';
import { get, HttpError, list, put, remove, transaction } from '../db.js';
import { newToken } from '../ids.js';

/**
 * The call board as the co-lead bot shares it (docs/call-board.md). The bot's browser isn't signed in, so it opens
 * the board with a key for that one call: the key sits in the address's #fragment, which browsers never send to a
 * server, and the server takes it only from a header. A key opens only its own call, read-only, while the call is on
 * (live, or being written up), and only what the board shows.
 */

const KV = (meetingId: string) => `board-key:${meetingId}`;

/** The call's board key, made the first time it is asked for. The same key every time, so a resent booking still works. */
export async function boardKey(meetingId: string) { return transaction(async () => {
  let key = (await get<{ id: string; key: string }>('kv', KV(meetingId)))?.key;
  if (!key) {
    key = newToken();
    await put('kv', { id: KV(meetingId), key });
  }
  return key;
}); }

/** The address the bot opens to share the board. */
export async function boardUrl(meetingId: string) {
  const hash = new URLSearchParams({ meeting: meetingId, key: await boardKey(meetingId) });
  return `${config.webUrl}/call-board#${hash}`;
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Calls whose board a key opens: the bot shares it only while it is in the call, and the summary follows straight after. */
const OPEN: Meeting['status'][] = ['live', 'processing'];

/**
 * The call a board key opens. Any failure (no such call, a wrong key, a call that is over or withdrawn) is the same
 * 404, so a key says nothing about calls it doesn't open.
 */
export async function meetingForKey(meetingId: string, key: string | undefined): Promise<Meeting> {
  const gone = new HttpError(404, 'Not found');
  if (!key || !meetingId) throw gone;
  const stored = (await get<{ id: string; key: string }>('kv', KV(meetingId)))?.key;
  if (!stored || !same(stored, key)) throw gone;
  const m = await get<Meeting>('meetings', meetingId);
  if (!m || m.withdrawn || !OPEN.includes(m.status)) throw gone;
  return m;
}

/**
 * Only what the board shows: no bot ids, Meet link, calendar details, people's ids or the rest of the write-up.
 * The transcript is the board's to show (the call hears it anyway).
 */
export function boardMeeting(m: Meeting): Meeting {
  return {
    id: m.id,
    ontologyId: m.ontologyId,
    title: m.title,
    source: m.source,
    status: m.status,
    createdAt: m.createdAt,
    createdBy: '',
    postPromptsToChat: m.postPromptsToChat,
    shareBoard: m.shareBoard,
    ...(m.bot ? { bot: { provider: m.bot.provider, status: m.bot.status } } : {}),
    transcript: m.transcript.map((l) => ({ speaker: l.speaker, text: l.text, ...(l.t !== undefined ? { t: l.t } : {}) })),
    facilitatorPrompts: m.facilitatorPrompts.map((p) => ({ at: p.at, t: p.t, text: p.text, posted: p.posted })),
    ...(m.analysis ? { analysis: { summary: m.analysis.summary, decisions: m.analysis.decisions, useCases: [], terms: [], competencyQuestions: [], disagreements: [], openQuestions: [] } } : {}),
  };
}

/** Board keys whose meeting has gone (removed some other way). */
export async function pruneBoardKeys() { return transaction(async () => {
  for (const k of await list<{ id: string }>('kv')) if (k.id.startsWith('board-key:') && !await get('meetings', k.id.slice('board-key:'.length))) await remove('kv', k.id);
}); }
