// AUTHORED-BY Claude Opus 5.6
import { type ActivityItem, type Meeting, type TranscriptEdit, type UseCase, type UseCaseRef, type User } from '@concord/shared';
import { onTranscriptLinesRemoved } from './issueComments.js';
import { clock } from '../clock.js';
import { get, HttpError, list, put, transaction } from '../db.js';
import { keepAlive } from '../keepAlive.js';
import { filterAsync } from '../asyncList.js';
import { forgetIrc } from './ircListen.js';
import { analyseMeeting, botActive, botOutstanding, canFacilitate, dropMeeting, emit, getMeeting, meetingView, saveMeeting } from './meetings.js';
import { quotedIn } from './quotes.js';
import { canSee, getUseCase, refOf, returnToCheck, withConsentLock } from './useCases.js';
import { logActivity } from './users.js';
import { minutedItems } from './w3cMinutes.js';

/**
 * Putting a meeting right after it is over: its title, the day it was held, what its transcript says, or deleting it.
 *
 * What was written from a line goes when the line does. The summary (which quotes it) is written again from what is
 * left; the bot's suggestions, made from what it heard, are dropped; and a use case that drew on it goes back to its
 * author alone (useCases.returnToCheck), which hides what was drafted from it too. The record says that something was
 * removed, by whom and when, never what.
 */

/** Whoever uploaded it (or ran the simulation), and the people who run calls. */
export async function requireKeeper(m: Meeting, user: User, action: string) {
  const own = m.createdBy === user.id && (m.source === 'upload' || m.source === 'simulation');
  if (!own && !(await canFacilitate(m, user))) throw new HttpError(403, `Only whoever uploaded this meeting, and the ontology's owners, stewards and editors, can ${action} it`);
  if (m.status === 'live' || m.status === 'scheduled' || botActive(m) || botOutstanding(m)) throw new HttpError(409, 'This call isn’t over yet. End it first.');
}

const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? [];
/** Words too ordinary to show that a use case drew on a line. */
const ORDINARY = new Set('about above after again also although always another anyone around because been before being below between both cannot could does doing done down during each either else even ever every everyone from further going have having here however into itself just keep know like made make many maybe might more most much must need needs never next only other others ought over really same shall should since some someone something still such than that their theirs them themselves then there these they thing things think this those through today together under until very want wants well were what whatever when where whether which while whom whose will with within without would yes your yours'.split(' '));

export interface MeetingChange {
  title?: string;
  heldOn?: string;
  lines?: TranscriptEdit[];
  /** Leave the use cases made from it as they are: a slip was put right, and nothing needs hiding. */
  keepUseCases?: boolean;
}

/** The transcript after these edits, and where each remaining line moved to. */
/**
 * Asks to Concord heard in lines that went (docs/call-drafts.md) go with them: a draft asked for there is dropped,
 * and so is an ask to change one, unless the draft is already a change request, which keeps what it quoted.
 */
function dropAsks(m: Meeting, gone: string[]) {
  if (!m.callDrafts) return;
  const lost = new Set(gone);
  m.callDrafts = m.callDrafts
    .filter((d) => d.status === 'opened' || !d.from || !lost.has(d.from))
    .map((d) => {
      if (d.status === 'opened') return d;
      // A ready draft's note of an ask it couldn't take may quote what went.
      const { error: _error, ...stripped } = d;
      const rest = d.status === 'ready' ? stripped : d;
      if (!d.revisions.some((r) => r.from && lost.has(r.from))) return rest;
      // All it drafted drew on what went: only the asks that are left are kept, to draft it again from.
      const { title: _t, summary: _s, ops: _o, edits: _e, warnings: _w, tests: _x, analysis: _a, aiDrafting: _d, startedAt: _st, runId: _r, ...kept } = rest;
      return { ...kept, revisions: d.revisions.filter((r) => !r.from || !lost.has(r.from)), applied: 0, status: 'failed' as const, error: 'An ask this drew on was removed from the transcript. Ask for a change to it to draft it again.', rev: d.rev + 1 };
    });
}

function applyLines(m: Meeting, edits: TranscriptEdit[]) {
  const byIndex = new Map(edits.map((e) => [e.index, e]));
  const moved = new Map<number, number>();
  const gone: string[] = [];
  const removed = new Set<number>();
  let corrected = 0;
  const transcript: Meeting['transcript'] = [];
  for (const e of edits) if (m.transcript[e.index]?.text !== e.was) throw new HttpError(409, 'The transcript changed while you were editing it. Load the page again.');
  m.transcript.forEach((l, i) => {
    const e = byIndex.get(i);
    if (e?.remove || (e?.text !== undefined && !e.text.trim())) {
      removed.add(i);
      gone.push(`${l.speaker}: ${l.text}`);
      return;
    }
    moved.set(i, transcript.length);
    const next = { ...l, speaker: e?.speaker?.trim() || l.speaker, text: e?.text?.trim() ?? l.text };
    if (next.speaker !== l.speaker || next.text !== l.text) {
      corrected++;
      gone.push(`${l.speaker}: ${l.text}`);
    }
    transcript.push(next);
  });
  return { transcript, moved, removed, corrected, gone };
}

/** Whether a use case drew on the words that went: it holds one that nothing left in the transcript says, or a run of them. */
function drewOn(gone: string[], left: Meeting['transcript']) {
  const still = new Set(left.flatMap((l) => wordsOf(`${l.speaker} ${l.text}`)));
  const lost = new Set(gone.flatMap(wordsOf).filter((w) => !still.has(w) && !ORDINARY.has(w) && (w.length >= 4 || /\d/.test(w))));
  const runs = new Set(gone.flatMap((g) => runsOf(wordsOf(g))));
  for (const l of left) for (const r of runsOf(wordsOf(l.text))) runs.delete(r);
  return (text: string) => {
    const words = wordsOf(text);
    return words.some((w) => lost.has(w)) || runsOf(words).some((r) => runs.has(r));
  };
}
const RUN = 5;
const runsOf = (words: string[]) => words.slice(0, Math.max(0, words.length - RUN + 1)).map((_, i) => words.slice(i, i + RUN).join(' '));

const madeFrom = async (m: Meeting) => (await list<UseCase>('useCases', m.ontologyId)).filter((u) => u.source === 'meeting' && u.sourceRef === m.id);
/** What a use case says, without the note naming its call, which every one of them has. */
const saying = (u: UseCase) => JSON.stringify([{ ...u.sections, notes: undefined }, u.competencyQuestions.map((q) => [q.question, q.exampleAnswer]), u.terms.map((t) => [t.label, t.definition, t.evidence])]);

async function affected(m: Meeting, lines: TranscriptEdit[] | 'all') {
  const ucs = await madeFrom(m);
  if (lines === 'all') return ucs;
  const { transcript, removed, gone } = applyLines(m, lines);
  if (!gone.length) return [];
  const drew = drewOn(gone, transcript);
  return ucs.filter((u) => u.sourceLines?.some((i) => removed.has(i)) || drew(saying(u)));
}

/** The shared use cases that these edits (or deleting it) would send back to their authors, as this person sees them. */
export async function previewMeetingChange(id: string, user: User, lines: TranscriptEdit[] | 'all'): Promise<UseCaseRef[]> {
  const m = await getMeeting(id);
  await requireKeeper(m, user, 'change');
  return (await filterAsync(await affected(m, lines), async (u) => u.visibility !== 'private' && !u.withdrawnAt && (await canSee(u, user)))).map(refOf);
}

export async function editMeeting(id: string, user: User, change: MeetingChange): Promise<Meeting | undefined> {
  const { ontologyId } = await getMeeting(id);
  let readAgain = false;
  // It can take back a use case, which waits for a merge or release drawing on it, as any change of consent does.
  const m = await withConsentLock(ontologyId, () => transaction(async () => {
    const m = await getMeeting(id);
    await requireKeeper(m, user, 'change');
    const link = `/o/${m.ontologyId}/meetings/${m.id}`;
    const said: string[] = [];
    const title = change.title?.trim();
    if (title && title !== m.title) {
      await rename(m, title);
      m.title = title;
      said.push(`renamed a meeting to “${title}”`);
    }
    if (change.heldOn !== undefined && change.heldOn !== (m.heldOn ?? '')) {
      if (change.heldOn) m.heldOn = change.heldOn;
      else delete m.heldOn;
      said.push(change.heldOn ? `set the date “${m.title}” was held` : `cleared the date “${m.title}” was held`);
    }
    if (change.lines?.length) {
      const back = change.keepUseCases ? [] : await affected(m, change.lines);
      const { transcript, moved, removed, corrected, gone } = applyLines(m, change.lines);
      if (!transcript.length) throw new HttpError(409, 'That would remove every line. Delete the meeting instead.');
      if (gone.length) {
        const drew = drewOn(gone, transcript);
        m.transcript = transcript;
        // What W3C-style minutes marked comes from the lines' marks: a line that went takes its mark with it.
        if (m.minutes) m.minutes = { ...m.minutes, ...minutedItems(m.transcript, m.minutes) };
        m.facilitatorPrompts = [];
        dropAsks(m, gone);
        // A drafted issue comment's summary may quote what went.
        onTranscriptLinesRemoved(m);
        // The old analysis quotes what went, and one still running was given it: neither is kept.
        delete m.analysis;
        delete m.analysisClaim;
        m.status = 'processing';
        readAgain = true;
        if (removed.size) {
          m.linesRemoved = { count: (m.linesRemoved?.count ?? 0) + removed.size, at: clock.iso(), by: user.id };
          said.push(`removed ${removed.size === 1 ? 'a line' : `${removed.size} lines`} from “${m.title}”`);
          for (const u of await madeFrom(m))
            if (u.sourceLines) await put('useCases', { ...u, sourceLines: u.sourceLines.flatMap((i) => moved.get(i) ?? []) }, u.ontologyId);
        }
        if (corrected) said.push(`corrected ${corrected === 1 ? 'a line' : `${corrected} lines`} of “${m.title}”`);
        for (const u of back) await returnToCheck(u.id, drew);
      }
    }
    await saveMeeting(m);
    for (const message of said) await logActivity({ ontologyId: m.ontologyId, actorId: user.id, type: 'meeting.updated', message, link });
    return m;
  }));
  emit(m, { type: 'meeting', meeting: m });
  // The page asks again while it shows "processing"; if this run dies, reading the meeting starts another (recoverAnalysis).
  if (readAgain) void keepAlive(analyseMeeting(m, { again: true })).catch((err) => console.warn(`[meetings] analysis of ${m.id} after an edit failed: ${(err as Error).message}`));
  return meetingView(await getMeeting(id), user);
}

/**
 * The address of the published minutes, which issue comments link to: set or cleared by whoever uploaded the meeting
 * and the people who run calls. Only shown as a link and put in comment text, never fetched.
 */
export async function setMinutesLink(id: string, user: User, url: string): Promise<Meeting | undefined> {
  const link = url.trim();
  if (link) {
    let u: URL | undefined;
    try {
      u = new URL(link);
    } catch {
      u = undefined;
    }
    if (!u || u.protocol !== 'https:' || u.username || u.password || link.length > 2000) throw new HttpError(400, 'Give the full https address of the published minutes, such as https://www.w3.org/2026/12/16-dpvcg-minutes.html');
  }
  const m = await transaction(async () => {
    const m = await getMeeting(id);
    await requireKeeper(m, user, 'change');
    if (!m.minutes) throw new HttpError(409, 'Only minutes written in the W3C style have a link to the published minutes');
    if (link) m.minutes = { ...m.minutes, minutesUrl: link };
    else {
      const { minutesUrl: _gone, ...rest } = m.minutes;
      m.minutes = rest;
    }
    await saveMeeting(m);
    await logActivity({ ontologyId: m.ontologyId, actorId: user.id, type: 'meeting.updated', message: link ? `set the link to the published minutes of “${m.title}”` : `cleared the link to the published minutes of “${m.title}”`, link: `/o/${m.ontologyId}/meetings/${m.id}` });
    return m;
  });
  emit(m, { type: 'meeting', meeting: m });
  return meetingView(await getMeeting(id), user);
}

/** The old title goes from what quoted it: the activity feed, and the note on each use case saying where it came from. */
async function rename(m: Meeting, to: string | undefined) {
  const was = `“${m.title}”`;
  const now = to ? `“${to}”` : 'a meeting that has been deleted';
  for (const a of await list<ActivityItem>('activity', m.ontologyId))
    if (a.link?.includes(`/meetings/${m.id}`) && a.message.includes(was)) await put('activity', { ...a, message: a.message.split(was).join(now) }, m.ontologyId);
  for (const u of await madeFrom(m)) {
    const sections = { ...u.sections, ...(u.sections.notes ? { notes: u.sections.notes.split(was).join(now) } : {}), ...(to && u.sections.name === m.title ? { name: to } : {}) };
    await put('useCases', { ...u, sections }, u.ontologyId);
  }
}

export async function deleteMeeting(id: string, user: User, opts: { keepUseCases?: boolean } = {}) {
  const { ontologyId } = await getMeeting(id);
  await withConsentLock(ontologyId, () => transaction(async () => {
    const m = await getMeeting(id);
    await requireKeeper(m, user, 'delete');
    const ucs = await madeFrom(m);
    await rename(m, undefined);
    for (const u of ucs) {
      // Its line numbers point at nothing now, and who it quotes is kept where only the line numbers said so.
      if (!opts.keepUseCases) await returnToCheck(u.id, () => true);
      const now = await getUseCase(u.id);
      const quotes = u.quotes ?? (await quotedIn(u));
      await put('useCases', { ...now, quotes, sourceLines: undefined }, u.ontologyId);
    }
    await dropMeeting(id);
    await logActivity({ ontologyId, actorId: user.id, type: 'meeting.deleted', message: 'deleted a meeting', link: `/o/${ontologyId}/meetings` });
  }));
  if (await get('meetings', id)) throw new HttpError(500, 'The meeting could not be deleted');
  // What Concord heard in an IRC channel for it goes too (and a relay still listening is stopped).
  await forgetIrc(id).catch((err) => console.warn(`[irc] ${(err as Error).message}`));
}

/** A day as people type it into a date field, or '' to clear it. */
export function parseHeldOn(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '') return '';
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || new Date(`${v}T00:00:00Z`).toJSON()?.slice(0, 10) !== v) throw new HttpError(400, 'The date held must be a day, such as 2026-11-12');
  return v;
}

/** Transcript edits from a request. */
export function parseLineEdits(v: unknown): TranscriptEdit[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new HttpError(400, 'lines must be a list');
  return v.map((x) => {
    const e = (x ?? {}) as Record<string, unknown>;
    if (!Number.isInteger(e.index) || typeof e.was !== 'string') throw new HttpError(400, 'Each line needs its index and the text it had');
    return { index: e.index as number, was: e.was, ...(e.remove === true ? { remove: true } : {}), ...(typeof e.speaker === 'string' ? { speaker: e.speaker.slice(0, 200) } : {}), ...(typeof e.text === 'string' ? { text: e.text.slice(0, 20_000) } : {}) };
  });
}
