import { timingSafeEqual } from 'node:crypto';
import type { Meeting, OntologyView } from '@concord/shared';
import { config } from '../config.js';
import { get, HttpError, list, put, remove, transaction } from '../db.js';
import { newToken } from '../ids.js';

/**
 * The call board as the co-lead bot shares it (docs/call-board.md). The bot's browser isn't signed in, so it opens
 * the board with a key for that one call: the key sits in the address's #fragment, which browsers never send to a
 * server, and the server takes it only from a header. A key opens only its own call, read-only, while the call's bot
 * is there or about to join (see opensBoard), and only what the board shows.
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

/** The call's voice key: a second secret, which only the bot's own address carries (see boardUrl). */
async function voiceKey(meetingId: string) { return transaction(async () => {
  let key = (await get<{ id: string; key: string }>('kv', VOICE_KV(meetingId)))?.key;
  if (!key) {
    key = newToken();
    await put('kv', { id: VOICE_KV(meetingId), key });
  }
  return key;
}); }
const VOICE_KV = (meetingId: string) => `voice-key:${meetingId}`;

/**
 * The address the bot opens to share the board. Only the bot's own copy may speak in the call: its address also
 * carries the call's voice key (`voice`), which the voice's routes ask for. A facilitator looking at what Concord
 * shares has only the board key, so can't start a second voice with their own microphone, or speak as Concord.
 */
export async function boardUrl(meetingId: string, opts: { bot?: boolean } = {}) {
  const hash = new URLSearchParams({ meeting: meetingId, key: await boardKey(meetingId), ...(opts.bot ? { voice: await voiceKey(meetingId) } : {}) });
  return `${config.webUrl}/call-board#${hash}`;
}

/** Refuses a voice request that doesn't carry the call's voice key (the same 404 as a wrong board key). */
export async function requireVoiceKey(meetingId: string, key: string | undefined) {
  const stored = (await get<{ id: string; key: string }>('kv', VOICE_KV(meetingId)))?.key;
  if (!key || !stored || !same(stored, key)) throw new HttpError(404, 'Not found');
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Whether a key opens the call now: only while the call's bot is there to share the board, or about to join. That is
 * a live call, or one still scheduled whose bot is booked (the bot opens the board as it joins, which can be before
 * Concord has heard anyone and marked the call live). Never once the bot has gone: not while the call is written up,
 * not when it is written up again after an edit, and not when a failed write-up puts it back to live.
 */
export function opensBoard(m: Meeting) {
  if (m.withdrawn || (m.status !== 'live' && m.status !== 'scheduled')) return false;
  const b = m.bot;
  if (b?.provider === 'recall') return b.phase === 'booking' || b.phase === 'booked';
  // A simulated call's bot is there while the simulation runs.
  return m.status === 'live' && b?.provider === 'simulated' && !!m.simulation && !m.simulation.stopped && !m.simulation.finished;
}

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
  if (m && opensBoard(m)) return m;
  throw gone;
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
    // Whether Concord speaks (the board's footer says how to stop it); how it speaks is the board route's to say.
    ...(m.voice ? { voice: true } : {}),
    ...(m.bot ? { bot: { provider: m.bot.provider, status: m.bot.status } } : {}),
    transcript: m.transcript.map((l) => ({ speaker: l.speaker, text: l.text, ...(l.t !== undefined ? { t: l.t } : {}), ...(l.from ? { from: l.from } : {}) })),
    // A vote's own note isn't shown (the board shows the vote itself, and only while it may be shown: callVotes.withVote).
    facilitatorPrompts: m.facilitatorPrompts.filter((p) => !p.callVote).map((p) => ({ at: p.at, t: p.t, text: p.text, posted: p.posted, ...(p.callDraft ? { callDraft: p.callDraft } : {}) })),
    // Which change request is put to the call; what the board shows of it is added when it is read (callVotes.withVote).
    ...(m.callVote ? { callVote: { ...m.callVote, by: '' } } : {}),
    // Drafted changes as the board shows them: what was asked, the edits in words, and whether a facilitator opened it.
    ...(m.callDrafts?.length
      ? {
          callDrafts: m.callDrafts.map((d) => ({
            id: d.id,
            request: d.request,
            askedBy: d.askedBy,
            at: d.at,
            revisions: d.revisions.map((r) => ({ text: r.text, by: r.by, at: r.at })),
            status: d.status,
            ...(d.startedAt !== undefined ? { startedAt: d.startedAt } : {}),
            rev: d.rev,
            title: d.title,
            summary: d.summary,
            edits: d.edits,
            ...(d.changeRequest ? { changeRequest: { id: '', number: d.changeRequest.number, openedBy: d.changeRequest.openedBy, openedAt: d.changeRequest.openedAt } } : {}),
          })),
        }
      : {}),
    ...(m.analysis ? { analysis: { summary: m.analysis.summary, decisions: m.analysis.decisions, useCases: [], terms: [], competencyQuestions: [], disagreements: [], openQuestions: [] } } : {}),
  };
}

/** Only what the board's term matching reads (apps/web/src/lib/callBoard.ts boardTerms): names and definitions. */
export function boardView(view: OntologyView | undefined): OntologyView {
  type T = { iri: string; label?: string; altLabels?: string[]; definition?: string; comment?: string; deprecated?: boolean };
  const pick = (ts: T[] | undefined) => (ts ?? []).filter((t) => t.label && !t.deprecated).map((t) => ({ iri: t.iri, label: t.label, altLabels: t.altLabels, definition: t.definition ?? t.comment }));
  return {
    classes: pick(view?.classes),
    objectProperties: pick(view?.objectProperties),
    datatypeProperties: pick(view?.datatypeProperties),
    eitherProperties: pick(view?.eitherProperties),
    concepts: pick(view?.concepts),
  } as unknown as OntologyView;
}

export async function forgetBoardKey(meetingId: string) {
  await remove('kv', KV(meetingId));
}

/** Board keys whose meeting has gone (removed some other way). */
export async function pruneBoardKeys() { return transaction(async () => {
  for (const k of await list<{ id: string }>('kv')) if (k.id.startsWith('board-key:') && !await get('meetings', k.id.slice('board-key:'.length))) await remove('kv', k.id);
}); }
