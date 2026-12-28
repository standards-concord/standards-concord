import { EventEmitter } from 'node:events';
import { NOTES_SPEAKER, meetingDate } from '@concord/shared';
import type { FacilitatorPrompt, Meeting, MeetingAnalysis, OntologyProject, Role, TranscriptLine, UseCase, User } from '@concord/shared';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { transaction, get, HttpError, inTransaction, list, mustGet, put, remove } from '../db.js';
import { newId, newToken } from '../ids.js';
import { ontologyDigest } from '../llm/context.js';
import { FACILITATOR, MEETING_ANALYST } from '../llm/prompts.js';
import { llm } from '../llm/provider.js';
import { FacilitatorSchema, MeetingAnalysisSchema } from '../llm/schemas.js';
import { ontologyStore } from './ontologyStore.js';
import { getProject, rolesFor } from './ontologies.js';
import { peopleNamed } from './quotes.js';
import { keepAlive } from '../keepAlive.js';
import { withLease } from '../lease.js';
import { withLock } from '../locks.js';
import { filterAsync } from '../asyncList.js';
import { adoptInPlace, background, beginBooking, beginRelease, bump, dismissUnconfirmed, drive, driveStrays, idleBot, knownGone, MAX_DISMISSED, normalise, noteStray, settled, tracked } from './botLifecycle.js';
import { recall } from './recall.js';
import { boardUrl, forgetBoardKey } from './boardShare.js';
import { onCallLine } from './callDrafts.js';
import { endVoiceSession, onVoiceLine, voiceKind } from './callVoice.js';
import { allUseCases, canSee, createUseCase, getUseCase, inMeetingAudience, refOf, setMeetingRule } from './useCases.js';
import { logActivity } from './users.js';
import { shownIssueComments } from './issueCommentView.js';
import { htmlToText, linesForAnalysis, looksHtml, meetingMinutes, mergeMarked, parseMinutes } from './w3cMinutes.js';

export const getMeeting = async (id: string) => await mustGet<Meeting>('meetings', id);
export const listMeetings = async (ontologyId: string) => (await list<Meeting>('meetings', ontologyId)).sort((a, b) => meetingDate(b).at.localeCompare(meetingDate(a).at) || b.createdAt.localeCompare(a.createdAt));
export const saveMeeting = async (m: Meeting) => await put('meetings', m, m.ontologyId);
const save = saveMeeting;

/**
 * Serialises changes to one meeting (bookings, webhooks, posting, skipping). The body runs in a database
 * transaction, which holds the store's one writer lock, so its read-modify-write is atomic across every instance
 * (each Vercel function instance has locks of its own); the lock in this process only queues this instance's
 * callers so they don't all wait on the database. Keep the body to reads and writes: nothing over the network.
 * Called inside a transaction already, it runs straight away: the writer lock is held, so no other holder is
 * mid-way, and waiting for this process's lock there could deadlock against a holder waiting for the writer lock.
 */
export const meetingLock = <T>(id: string, fn: () => Promise<T> | T): Promise<T> =>
  inTransaction() ? Promise.resolve().then(fn) : withLock(`meeting:${id}`, () => transaction(fn));

/** Applies a change to the latest stored copy of a meeting, under its lock, so concurrent updates aren't lost. */
export function mutateMeeting(id: string, change: (m: Meeting) => void): Promise<Meeting> {
  return meetingLock(id, async () => {
    const m = await getMeeting(id);
    change(m);
    return save(m);
  });
}

/** Roles that can run a call: bring the bot in, skip or approve calls, post in its chat. */
export const FACILITATOR_ROLES: Role[] = ['owner', 'steward', 'editor'];

/**
 * Running a call (approving, skipping, chat posting, ending it) is for the
 * ontology's owners, stewards and editors only. Having added the call, or
 * having sent the invite, doesn't count: invites can come from anyone.
 */
export async function canFacilitate(m: Pick<Meeting, 'ontologyId'>, user: User | undefined) {
  if (!user) return false;
  return !!user.isPlatformAdmin || config.adminEmails.includes(user.email?.toLowerCase() ?? '') || (await rolesFor(m.ontologyId, user.id)).some((r) => FACILITATOR_ROLES.includes(r));
}

export async function requireFacilitator(m: Pick<Meeting, 'ontologyId'>, user: User | undefined, action: string) {
  if (!user) throw new HttpError(401, 'Sign in first');
  if (!await canFacilitate(m, user)) throw new HttpError(403, `Only the ontology's owners, stewards and editors can ${action}`);
}

/** Analysing (or re-analysing) a call: facilitators, or whoever uploaded the transcript or ran the simulation. */
export async function requireAnalyst(m: Meeting, user: User | undefined) {
  if (!user) throw new HttpError(401, 'Sign in first');
  const own = m.createdBy === user.id && (m.source === 'upload' || m.source === 'simulation');
  if (!own && !await canFacilitate(m, user)) throw new HttpError(403, "Only the ontology's owners, stewards and editors can analyse this call");
}

/** Whether a bot is still in (or on its way into) the call. */
export const botActive = (m: Meeting) =>
  // Records from before the state machine are read as one here too (normalise is idempotent).
  (normalise(m), tracked(m)) ? (m.bot.phase === 'booking' || m.bot.phase === 'booked') && m.status !== 'scheduled' : !!m.bot && (m.bot.status === 'joining' || m.bot.status === 'in-call');

/** Whether a Recall.ai bot may still be around: booked, unanswered, or not yet confirmed gone. */
export const botOutstanding = (m: Meeting) => (normalise(m), tracked(m)) && (m.bot.phase === 'booking' || m.bot.phase === 'booked' || m.bot.phase === 'releasing' || !!m.bot.strays?.length);

/**
 * What a signed-in person may see of a meeting. Invites waiting for approval, and
 * withdrawn calls kept until their bot has gone, are for facilitators only, and so
 * are the call's Meet link, organiser, bot and booking ids, and Recall.ai's errors.
 */
export async function visibleMeeting(m: Meeting, user: User | undefined): Promise<Meeting | undefined> {
  // A withdrawn call whose bots are all gone is only kept to keep looking for a dismissed booking: it is gone for everyone.
  if (m.withdrawn && tracked(m) && settled(m.bot)) return undefined;
  // A claim's token is only for the run that made it, whoever is looking.
  const drafts = m.callDrafts ? { callDrafts: m.callDrafts.map(({ openClaim: _claim, runId: _run, ...d }) => d) } : {};
  if (await canFacilitate(m, user)) return { ...m, ...drafts, issueComments: shownIssueComments(m, true) };
  if (m.calendar?.approval === 'pending' || m.withdrawn) return undefined;
  const { meetingUrl: _url, ...rest } = m;
  // Recall.ai's diagnostics can echo the Meet link: others just learn that something went wrong.
  const problem = (e?: string) => (e ? 'Something went wrong with the bot; a facilitator can see the details.' : undefined);
  const b = m.bot;
  return {
    ...rest,
    chatNoticeError: problem(m.chatNoticeError),
    boardShareError: problem(m.boardShareError),
    boardShareClaim: undefined,
    facilitatorPrompts: m.facilitatorPrompts.map((q) => ({ ...q, postError: problem(q.postError) })),
    ...drafts,
    // Only the comments posted, and where: drafts are for those who run calls.
    issueComments: shownIssueComments(m, false),
    // Only what the page shows: whether a bot is booked and how it's doing.
    bot: b && {
      provider: b.provider,
      phase: b.phase,
      status: b.status,
      booked: (b.phase ? b.phase === 'booked' : !!b.botId) || undefined,
      uncertain: b.uncertain,
      leaving: b.leaving,
      unconfirmed: b.unconfirmed,
      error: problem(b.error),
      cancelError: problem(b.cancelError),
    },
    calendar: m.calendar && { ...m.calendar, organizer: undefined, sentBy: undefined, uid: undefined, key: '' },
  };
}

/* Series approval: one approval covers every week of a series, while its organiser and Meet link stay the same. */

type SeriesApproval = { id: string; organizer?: string; meetingUrl?: string; approvedBy: string; at: string };
const approvalKey = (ontologyId: string, uid: string) => `meet-bot:approval:${ontologyId}:${uid}`;

export async function seriesApproved(ontologyId: string, uid: string | undefined, organizer: string | undefined, meetingUrl: string | undefined) {
  if (!uid) return undefined;
  const a = await get<SeriesApproval>('kv', approvalKey(ontologyId, uid));
  return a && a.organizer === organizer && a.meetingUrl === meetingUrl ? a : undefined;
}

export async function recordSeriesApproval(ontologyId: string, uid: string | undefined, organizer: string | undefined, meetingUrl: string | undefined, userId: string) {
  if (uid) await put('kv', { id: approvalKey(ontologyId, uid), organizer, meetingUrl, approvedBy: userId, at: clock.iso() });
}

/** Live updates for the meeting page (SSE). */
export const meetingEvents = new EventEmitter();
meetingEvents.setMaxListeners(200);
type MeetingEvent =
  | { type: 'line'; line: TranscriptLine }
  | { type: 'prompt'; prompt: FacilitatorPrompt }
  | { type: 'status'; status: Meeting['status']; bot?: Meeting['bot'] }
  | { type: 'meeting'; meeting: Meeting };
export const emit = (m: Meeting, e: MeetingEvent) => meetingEvents.emit(m.id, e);

/* ------------------------------------------------------------------------ */
/* Transcript parsing                                                        */
/* ------------------------------------------------------------------------ */

const toSeconds = (ts: string) => {
  const parts = ts.replace(',', '.').split(':').map(Number);
  return parts.reduce((acc, n) => acc * 60 + n, 0);
};

/** Labels that head a part of the minutes: "Decision: use ODRL" isn't something a person called Decision said. */
const HEADINGS = new Set(
  ('present|attendees|attending|attendance|in attendance|participants|apologies|absent|invited|guests|date|time|start|finish|end|duration|location|venue|place|agenda|item|agenda item|topic|topics|' +
    'minutes|note|notes|decision|decisions|agreed|agreement|resolved|resolution|outcome|outcomes|action|actions|next steps|to do|todo|follow up|follow-up|follow ups|any other business|other business|aob|next meeting|' +
    'matters arising|welcome|introduction|introductions|background|context|purpose|aim|aims|objective|objectives|goal|goals|summary|discussion|scope|in scope|out of scope|reason|reasons|rationale|why|because|' +
    'example|examples|question|questions|answer|answers|issue|issues|risk|risks|concern|concerns|requirement|requirements|definition|definitions|term|terms|confidential|private|title|subject|meeting|call|project|' +
    'group|organisation|organization|reference|references|link|links|source|status|owner|deadline|priority|from|to|cc|re|update|updates|report|reports|proposal|proposals|motion|vote|votes|for|against|abstained|' +
    'result|results|important|warning|conclusion|conclusions|transcript|recording|recorded by|minutes by|chaired by|proposed by|seconded by'
  ).split('|'),
);
/** Roles that minutes list once ("Chair: Priya Shah") and transcripts use as a speaker, again and again. */
const ROLES_IN_MINUTES = new Set(['chair', 'co-chair', 'chairperson', 'facilitator', 'secretary', 'scribe', 'minute taker', 'host', 'organiser']);
/** Small words inside a person's or organisation's name. */
const NAME_PARTICLES = new Set(['de', 'da', 'di', 'del', 'della', 'der', 'den', 'van', 'von', 'la', 'le', 'al', 'el', 'bin', 'ibn', 'of', 'the', 'and', 'y', 'e', 'dos', 'das', 'ter', 'ten']);
const labelKey = (label: string) =>
  label
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[*_#]/g, '')
    .replace(/\s+(?:no\.?\s*)?(?:\d+|[a-z])$/, '')
    .replace(/\s+/g, ' ')
    .trim();
const isHeading = (label: string) => {
  const k = labelKey(label);
  // "Action Ben: …" and "Action item 2: …" label an action, not a speaker.
  return HEADINGS.has(k) || /\b(decisions|actions|action items|next steps|to ?dos?|follow[ -]?ups|apologies|attendees|agenda|minutes|business|meeting)$/.test(k) || /^actions?(?: items?)?\b/.test(k);
};
/** Whether "Label: text" reads as someone speaking. A label that isn't shaped like a name counts when it comes up again and again. */
function isSpeaker(label: string, times: number) {
  if (isHeading(label)) return false;
  if (ROLES_IN_MINUTES.has(labelKey(label))) return times > 1;
  const words = label.replace(/\([^)]*\)/g, ' ').trim().split(/[\s,]+/).filter(Boolean);
  if (!words.length || words.length > 6) return false;
  if (words.every((w) => /^[\p{Lu}\p{Lo}\d]/u.test(w) || NAME_PARTICLES.has(w))) return true;
  return times > 1 && words.length <= 4;
}

const CUE = /((?:\d{1,2}:)?\d{1,2}:\d{2}[,.]\d{1,3}) --> [^\n]*(?:\n([\s\S]*))?$/;
/** "Name: text", with an optional timestamp before it and Markdown bold round the name. */
const SAID = /^(?:\[?((?:\d{1,2}:)?\d{1,2}:\d{2})\]?\s+)?(?:\*\*|__)?([\p{Lu}\p{Lo}][^:\n]{0,60}?)(?:\*\*|__)?:(?:\*\*|__)?\s+(.+)$/u;

/**
 * Accepts the transcript formats people actually have:
 * - Google Meet / Gemini "Transcript" docs (`00:01:02` timestamps on their own line, `Name: text`)
 * - WebVTT (`<v Speaker>text` or `Speaker: text` cues)
 * - SRT
 * - plain `Speaker: text` lines
 * - minutes, notes and plain prose
 *
 * Nothing in it is dropped: text that nobody is named as saying (headings, the date, who was there, decisions, a
 * paragraph of prose) is kept as written, one line each, under NOTES_SPEAKER.
 */
export function parseTranscript(raw: string): TranscriptLine[] {
  const text = raw.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const lines: TranscriptLine[] = [];
  const push = (speaker: string, said: string, t?: number) => {
    said = said.trim();
    if (!said) return;
    const prev = lines.at(-1);
    if (prev && prev.speaker === speaker && (t === undefined || prev.t === undefined || t - prev.t < 30)) prev.text += ` ${said}`;
    else lines.push({ speaker: speaker.trim() || 'Unknown', text: said, ...(t === undefined ? {} : { t }) });
  };
  // Notes stay one line each, so that one can be corrected or taken out by itself.
  const note = (said: string) => void (said.trim() && lines.push({ speaker: NOTES_SPEAKER, text: said.trim() }));
  // How often each label starts a line, to tell a speaker from a phrase that happens to end in a colon.
  const times = new Map<string, number>();
  for (const l of text.split('\n')) {
    const label = SAID.exec(l.trim())?.[2];
    if (label) times.set(label, (times.get(label) ?? 0) + 1);
  }
  const speakerOf = (label: string) => (isSpeaker(label, times.get(label) ?? 0) ? label.trim() : undefined);

  // WebVTT / SRT cues
  if (/^WEBVTT/.test(text) || /^\d+\n(?:\d{1,2}:)?\d{1,2}:\d{2}[,.]\d{1,3} --> /m.test(text)) {
    const plain = (x: string) => x.replace(/<\/?(?:[a-z][^<>]*|\d[\d:.]*)>/gi, '');
    for (const block of text.split(/\n{2,}/)) {
      const m = CUE.exec(block.trim());
      if (!m) {
        // The file's own header and styling aren't anything anyone wrote; a comment is.
        const rest = block.trim().replace(/^WEBVTT[^\n]*\n?/, '').replace(/^NOTE\b[ \t]*\n?/, '');
        if (!/^(STYLE|REGION)\b/.test(rest) && !/^(Kind|Language):/.test(rest)) rest.split('\n').forEach(note);
        continue;
      }
      const t = toSeconds(m[1]);
      for (const l of (m[2] ?? '').split('\n')) {
        const v = /^<v(?:\.[^\s>]*)?\s+([^>]+)>([\s\S]*)$/.exec(l.trim());
        const said = plain(v ? v[2] : l).trim();
        const colon = v ? undefined : SAID.exec(said);
        const who = v ? v[1].trim() : colon && speakerOf(colon[2]);
        if (who) push(who, v ? said : colon![3], t);
        else push(lines.at(-1)?.speaker ?? 'Unknown', said, t);
      }
    }
    return lines;
  }

  let t: number | undefined;
  let speaker: string | undefined;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    // A blank line ends what someone said: the paragraph after it isn't put in their mouth.
    if (!line) {
      speaker = undefined;
      continue;
    }
    if (/^(\d{1,2}:)?\d{1,2}:\d{2}$/.test(line)) {
      t = toSeconds(line);
      continue;
    }
    // What a Google Meet transcript adds itself: its title, and how it was made.
    if (/^(?:.{0,200} - )?Transcript$/.test(line) || /^(Meeting|Transcription) ended after [\d:]+/i.test(line) || /^This editable transcript was computer generated/i.test(line)) continue;
    const m = SAID.exec(line);
    const who = m && speakerOf(m[2]);
    if (m && who) {
      if (m[1]) t = toSeconds(m[1]);
      speaker = who;
      push(speaker, m[3], t);
    } else if (speaker && !(m && isHeading(m[2])) && !isHeading(line.replace(/:$/, ''))) push(speaker, line, t);
    else {
      speaker = undefined;
      note(line);
    }
  }
  return lines;
}

/** Whether a transcript line names who said it. */
const named = (speaker: string) => speaker !== NOTES_SPEAKER && speaker !== 'Unknown' && !/\bconcord\b/i.test(speaker);

/* ------------------------------------------------------------------------ */
/* Analysis                                                                  */
/* ------------------------------------------------------------------------ */

/** How long one run may take to analyse a call before another may take it over (its server died, say). */
export const ANALYSIS_CLAIM_MS = 10 * 60_000;
/** Being analysed by a run that is still within its claim. */
export const analysing = (m: Meeting) => m.status === 'processing' && (m.analysisClaim?.until ?? 0) > Date.now();

/**
 * An analysis whose run died (its claim lapsed with the call still 'processing') is started again by whoever reads
 * the call: the meeting page polls while it shows "processing", so a stuck call recovers without anyone acting.
 */
export function recoverAnalysis(m: Meeting) {
  if (m.status !== 'processing' || analysing(m) || !m.transcript.length || botActive(m) || botOutstanding(m)) return;
  void keepAlive(analyseMeeting(m)).catch((err) => console.warn(`[meetings] analysis of ${m.id} could not restart: ${(err as Error).message}`));
}

/**
 * Analyses a call once. The run claims it on the record (any server instance sees the claim), so a second ask
 * while it runs gets the call as it is; a claim whose run died lapses after ANALYSIS_CLAIM_MS, and only the run
 * holding the claim saves its result.
 */
export async function analyseMeeting(m: Meeting, opts: { again?: boolean } = {}): Promise<Meeting> {
  m = await getMeeting(m.id);
  if (botActive(m) || botOutstanding(m)) throw new HttpError(409, 'The bot may still be in the call. End the call first.');
  if (!m.transcript.length) throw new HttpError(409, 'The transcript is empty');
  const project = await getProject(m.ontologyId);
  const token = newToken();
  let claimed = false;
  let was: Meeting['status'] = m.status;
  m = await mutateMeeting(m.id, (x) => {
    if (analysing(x)) return;
    was = x.status === 'processing' ? 'error' : x.status;
    x.status = 'processing';
    x.analysisClaim = { token, until: Date.now() + ANALYSIS_CLAIM_MS };
    claimed = true;
  });
  if (!claimed) return m;
  emit(m, { type: 'status', status: m.status });
  let value: MeetingAnalysis;
  try {
    const graph = await ontologyStore.working(project);
    const minutes = m.minutes;
    const said = minutes
      ? `${[minutes.chairs.length && `Chair: ${minutes.chairs.join(', ')}.`, minutes.scribes.length && `Scribe: ${minutes.scribes.join(', ')}.`, minutes.present.length && `${minutes.presentFrom === 'took-part' ? 'Took part' : 'Present'}: ${minutes.present.join(', ')}.`].filter(Boolean).join(' ')}\n\n${linesForAnalysis(m.transcript)}`
      : m.transcript.map((l) => `${l.speaker}: ${l.text}`).join('\n');
    ({ value } = await llm.json<MeetingAnalysis>({
      task: 'meeting-analysis',
      system: MEETING_ANALYST,
      schema: MeetingAnalysisSchema as never,
      maxTokens: 20000,
      messages: [
        {
          role: 'user',
          content: `Ontology being designed: ${project.title}. ${project.description}\n\nIts current terms (to recognise when people talk about something that already exists):\n${ontologyDigest(graph, 150)}\n\nTranscript of "${m.title}" (lines marked “${NOTES_SPEAKER}” are minutes or notes that name no speaker: ${NOTES_SPEAKER} is not a person):\n\n${said}`,
        },
      ],
      // Offline, the lines the minutes marked aren't read again: they come first, as written (mergeMarked).
      fallback: () => heuristicAnalysis(minutes ? m.transcript.filter((l) => !l.mark) : m.transcript, graph.view().classes.map((c) => c.label ?? '')),
    }));
    if (minutes) value = mergeMarked(value, minutes);
  } catch (err) {
    // Let go of the claim, so the call can be analysed again straight away.
    const back = await mutateMeeting(m.id, (x) => {
      if (x.analysisClaim?.token !== token) return;
      x.status = was;
      delete x.analysisClaim;
    });
    emit(back, { type: 'status', status: back.status });
    throw err;
  }
  let mine = false;
  m = await mutateMeeting(m.id, (x) => {
    // Taken over after this run's claim lapsed: the run that holds it now saves its own result.
    if (x.analysisClaim?.token !== token) return;
    x.analysis = value;
    x.status = 'analysed';
    delete x.analysisClaim;
    mine = true;
  });
  if (!mine) return m;
  emit(m, { type: 'status', status: m.status });
  if (!opts.again) await logActivity({ ontologyId: m.ontologyId, type: 'meeting.analysed', message: `analysed the call “${m.title}”: ${value.useCases.length} use case(s), ${value.terms.length} candidate terms`, link: `/o/${m.ontologyId}/meetings/${m.id}` });
  return m;
}

/** Offline analysis: questions become competency questions, "X means/is" become terms, speakers become use-case authors. */
export function heuristicAnalysis(transcript: TranscriptLine[], existingLabels: string[]): MeetingAnalysis {
  const have = new Set(existingLabels.map((l) => l.toLowerCase()));
  const cqs: MeetingAnalysis['competencyQuestions'] = [];
  const terms = new Map<string, MeetingAnalysis['terms'][number]>();
  const decisions: string[] = [];
  const actions: NonNullable<MeetingAnalysis['actions']> = [];
  const open: string[] = [];
  const bySpeaker = new Map<string, string[]>();
  // Minutes put decisions under a heading of their own, as well as in sentences that say so. Actions the same.
  let underDecisions = false;
  let underActions = false;
  // Who was there: the speakers, and the names minutes list as present. "Ben drafts the table" has an owner only if
  // Ben is one of them, so "Review comments by Friday" doesn't make "Review" a person.
  const people = new Set<string>();
  for (const l of transcript) {
    if (named(l.speaker)) for (const n of [l.speaker, l.speaker.split(/\s+/)[0]]) people.add(n.toLowerCase());
    const present = l.speaker === NOTES_SPEAKER && /^[\s#*-]*(?:present|attendees|attending|participants|in attendance)\s*:\s*(.+)$/i.exec(l.text)?.[1];
    if (present) for (const n of present.split(/\s*(?:,|;|\band\b|&)\s*/)) if (n.trim()) for (const x of [n.trim(), n.trim().split(/\s+/)[0]]) people.add(x.replace(/\(.*\)/, '').trim().toLowerCase());
  }
  const NAME = "\\p{Lu}[\\p{L}\\p{M}'-]+(?:\\s+\\p{Lu}[\\p{L}\\p{M}'-]+)?";
  const NAMES = new RegExp(`^(${NAME}(?:\\s*(?:,|and|&)\\s*${NAME})*)(?::\\s|\\s+(?:to|will|is going to)\\s)`, 'u');
  const NAMED_DOER = new RegExp(`^(${NAME})\\s+\\p{L}+s\\s`, 'u');
  // An owner is someone who was there: "Publish to staging", "Update will follow" and "Glossary: Ben to draft" name nobody.
  const known = (names: string) => names.split(/\s*(?:,|\band\b|&)\s*/).every((n) => people.has(n.split(/\s+/)[0].toLowerCase()));
  // A date or event after "by" or "before": "by 20 January", "by Friday", "before the next call" (not "by hand").
  // (Whole month names, so "by Mark" and "by marketing" aren't dates.)
  const DUE = /\b((?:by|before)\s+(?:the\s+)?(?:next\b|end\b|start\b|\d|(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b|tomorrow\b|today\b|tonight\b|eod\b|eow\b|q[1-4]\b|(?:this|that)\s+week\b|call\b|meeting\b|release\b|deadline\b)[^,.;]{0,40})$/i;
  const action = (text: string, given?: string) => {
    const t = text.replace(/^[-*•\d.)\s]+/, '').trim();
    // "Ben to draft the table", "Ana Lopez will email", "Ben and Ana: review it", "Ben drafts the table"; "Action Ben: …".
    const listed = NAMES.exec(t)?.[1];
    const doer = NAMED_DOER.exec(t)?.[1];
    const owner = [given, listed, doer].find((n) => n && known(n));
    const due = DUE.exec(t.replace(/[.;]$/, ''))?.[1];
    if (t) actions.push({ action: t, ...(owner && { owner }), ...(due && { due }) });
  };
  for (const l of transcript) {
    const by = named(l.speaker) ? `${l.speaker}: ` : '';
    if (by) bySpeaker.set(l.speaker, [...(bySpeaker.get(l.speaker) ?? []), l.text]);
    // "Action the comments from Gareth." is an action, not a heading: only a label that ends at a colon starts with "Action".
    const label = l.text.split(':')[0].replace(/^[\s#\d.)*-]+/, '');
    const heading = l.speaker === NOTES_SPEAKER && isHeading(label) && (l.text.includes(':') || !/^actions?\b/i.test(label) || /^actions?(?:\s+items?)?\s*$/i.test(label.trim()));
    const decision = heading && /^[\s#\d.)*-]*(?:decisions?|agreed|resolved)\b[^:]*:\s*(.+)$/i.exec(l.text)?.[1];
    // Only in the notes: someone saying "Follow-up question: …" in a call is asking it, not listing an action.
    // "Action: …", "Action Ben: …", "Action item 1: …", "Actions for next time: …".
    // Between the word and the colon, only nothing, a number, brackets, "for …" or the people it's for: "Follow up at 10:30
    // with Ben" and "Follow-up question: …" are not actions labelled so.
    const todoMatch = by ? null : /^[\s#\d.)*•-]*(?:actions?(?:\s+items?)?|to\s*dos?|next\s+steps|follow[\s-]?ups?)\b([^:?]{0,30}):\s*(.+)$/i.exec(l.text);
    const middle = todoMatch?.[1].trim() ?? '';
    const todo = todoMatch && (!middle || /^(?:\d+|\([^)]*\)|for\b.*)$/i.test(middle) || known(middle)) ? todoMatch[2] : undefined;
    if (decision) decisions.push(decision);
    else if (underDecisions && !by && !heading) decisions.push(l.text.replace(/^[-*•\d.)\s]+/, ''));
    if (todo) action(todo, middle && known(middle) ? middle : undefined);
    else if (underActions && !by && !heading) action(l.text);
    underDecisions = heading ? /decisions?|agreed|resolved/i.test(l.text.split(':')[0]) : underDecisions && !by;
    // A line read as an action ("Action Ben: …") doesn't end the list it is in.
    if (!todo) underActions = heading ? /^[\s#\d.)*-]*(?:actions?(?:\s+items?)?|to\s*dos?|next\s+steps|follow[\s-]?ups?)\s*:?\s*$/i.test(l.text) : underActions && !by;
    if (todo) continue;
    for (const sentence of l.text.split(/(?<=[.!?])\s+/)) {
      const s = sentence.trim();
      // "Follow-up question: which …?" asks the question after its label.
      const q = s.replace(/^[^:?]{1,30}:\s+(?=\S)/, '');
      if (/^(which|what|how many|where|when|who|can we|do we know)\b.*\?$/i.test(q) && q.length > 25 && !/concord/i.test(l.speaker)) cqs.push({ question: q, askedBy: by ? l.speaker : undefined });
      const def = s.match(/\b(?:an?|the)\s+["“]?([a-z][a-z -]{2,30}?)["”]?\s+(?:is|means|would be)\s+(?:basically\s+|really\s+|just\s+)?(an?\s+[^.?!]{8,140})/i);
      if (def && !have.has(def[1].toLowerCase())) terms.set(def[1].toLowerCase(), { label: def[1].toLowerCase(), kind: 'class', definition: def[2], evidence: [s] });
      if (!decision && !underDecisions && !heading && /\b(let's|we agree|agreed|we'll go with|decision)\b/i.test(s)) decisions.push(`${by}${s}`);
      if (/\b(not sure|open question|need to check|follow up|unclear)\b/i.test(s)) open.push(`${by}${s}`);
    }
  }
  const useCases: MeetingAnalysis['useCases'] = [...bySpeaker.entries()]
    .filter(([speaker, said]) => !/concord/i.test(speaker) && said.join(' ').length > 300)
    .map(([speaker, said]) => ({
      title: `${speaker}'s use case`,
      speaker,
      sections: { name: `${speaker}'s use case`, description: said.slice(0, 3).join(' ').slice(0, 600), usageScenarios: said.filter((x) => /for example|e\.g\.|last week|say /i.test(x)).slice(0, 2) },
    }));
  return {
    summary: `${bySpeaker.size ? `A call with ${bySpeaker.size} participant${bySpeaker.size === 1 ? '' : 's'} (${[...bySpeaker.keys()].join(', ')}).` : 'Notes that name no speakers.'} ${cqs.length} question(s) the data should answer and ${terms.size} candidate term(s) were identified automatically.`,
    useCases,
    terms: [...terms.values()],
    competencyQuestions: cqs.slice(0, 12),
    disagreements: [],
    openQuestions: open.slice(0, 8),
    decisions: decisions.slice(0, 8),
    // Minutes can list many: keep them all, up to a long call's worth.
    actions: actions.slice(0, 40),
  };
}

/** Turn an analysed meeting into draft use cases (one per participant use case) and a proposed change request. */
/** Transcript lines a use case from the analysis most likely came from: its speaker's turns that share words with it. */
export function sourceLinesFor(m: Meeting, g: { speaker?: string; title: string; sections: UseCase['sections'] }): number[] {
  const words = (t: string) => new Set(t.toLowerCase().match(/[a-z]{4,}/g) ?? []);
  const topic = words([g.title, g.sections.goal, g.sections.description, ...(g.sections.usageScenarios ?? [])].filter(Boolean).join(' '));
  const scored = m.transcript
    .map((l, i) => ({ i, l, overlap: [...words(l.text)].filter((w) => topic.has(w)).length }))
    .filter((x) => (!g.speaker || x.l.speaker === g.speaker) && (x.overlap >= 2 || (!!g.speaker && x.overlap >= 1)));
  const lines = (scored.length ? scored : g.speaker ? m.transcript.map((l, i) => ({ i, l, overlap: 0 })).filter((x) => x.l.speaker === g.speaker) : []).map((x) => x.i);
  return lines.slice(0, 12);
}

/** Use cases created from a meeting, for a viewer. */
export async function useCasesFromMeeting(m: Meeting, viewer?: User): Promise<NonNullable<Meeting['useCases']>> {
  const fromCall = (await allUseCases(m.ontologyId)).filter((u) => u.source === 'meeting' && u.sourceRef === m.id);
  return (await filterAsync(fromCall, (u) => canSee(u, viewer)))
    .sort((a, b) => a.number - b.number)
    .map((u) => ({ ...refOf(u), sourceLines: u.sourceLines }));
}

/** A meeting with its linked use cases, for a viewer. */
export const meetingFor = async (m: Meeting, viewer?: User): Promise<Meeting> => ({ ...m, useCases: await useCasesFromMeeting(m, viewer) });

/**
 * A meeting as a viewer may see it, or undefined if it doesn't exist for them. Calls are working
 * group business (members, whoever recorded one, and facilitators); a call waiting for approval is
 * for facilitators only, and Meet links and bot details are trimmed for everyone else
 * (visibleMeeting). Its use cases are the ones the viewer may see.
 */
export async function meetingView(m: Meeting, viewer: User | undefined): Promise<Meeting | undefined> {
  if (!await inMeetingAudience(m, viewer) && !await canFacilitate(m, viewer)) return undefined;
  const v = await visibleMeeting(m, viewer);
  return v && await meetingFor(v, viewer);
}
// Use cases, change requests and activity show or link a call only to those it exists for.
setMeetingRule(async (m, viewer) => !!viewer && (await inMeetingAudience(m, viewer) || await canFacilitate(m, viewer)) && !!await visibleMeeting(m as Meeting, viewer));

/**
 * Turn an analysed meeting into use cases shared with the working group, one per
 * participant use case. No change request is drafted here: change requests are
 * public, and a call's use cases are group-only until their author makes one
 * public, after which anyone can draft changes from it.
 */
export async function proposeFromMeeting(m: Meeting, actor: User): Promise<{ useCases: UseCase[] }> {
  if (!await meetingView(m, actor)) throw new HttpError(404, `meeting ${m.id} not found`);
  if (!m.analysis) m = await analyseMeeting(m);
  const project = await getProject(m.ontologyId);
  // Calling this twice must not duplicate the use cases: the check and the creation are one transaction.
  const { ucs, created } = await transaction(async () => {
    const existing = (await allUseCases(m.ontologyId)).filter((u) => u.source === 'meeting' && u.sourceRef === m.id);
    if (existing.length) return { ucs: existing, created: false };
    // As it is now: a line taken out while this was asked for takes its analysis with it.
    m = await getMeeting(m.id);
    const a = m.analysis;
    if (!a) throw new HttpError(409, 'This meeting is being read again after a change. Try again in a moment.');
    const made: UseCase[] = [];
    const groups: MeetingAnalysis['useCases'] = a.useCases.length ? a.useCases : [{ title: m.title, sections: { name: m.title, description: a.summary } }];
    // Each question and term goes with the use case of whoever said it, and otherwise with the first, so none is duplicated.
    const groupOf = (speaker?: string) => Math.max(0, groups.findIndex((g) => !!speaker && g.speaker === speaker));
    const speakerOf = (evidence?: string[]) => m.transcript.find((l) => evidence?.some((e) => e.trim() && l.text.includes(e.trim())))?.speaker;
    for (const [i, g] of groups.entries()) {
      const questions = a.competencyQuestions.filter((q) => groupOf(q.askedBy) === i);
      const terms = a.terms.filter((t) => groupOf(speakerOf(t.evidence)) === i);
      made.push(
        await createUseCase(project, actor, {
          source: 'meeting',
          sourceRef: m.id,
          sourceLines: sourceLinesFor(m, g),
          quotes: await peopleNamed(m.ontologyId, [g.speaker, ...questions.map((q) => q.askedBy), ...terms.map((t) => speakerOf(t.evidence))]),
          // Calls are working group business: their use cases are shared with the group, not published.
          visibility: 'group',
          status: 'triage',
          sections: { ...g.sections, name: g.sections.name ?? g.title, notes: `From the call “${m.title}”${g.speaker ? `, described by ${g.speaker}` : ''}.` },
          competencyQuestions: questions.map((q) => ({ id: newId('cq'), question: q.question, status: 'untested' as const, exampleAnswer: undefined })),
          terms,
        }),
      );
    }
    return { ucs: made, created: true };
  });
  // The people quoted are named, so that they learn of it.
  const quoted = [...new Set(ucs.flatMap((u) => (u.quotes ?? []).filter((q) => q.userId !== actor.id).map((q) => q.name)))];
  if (created)
    await logActivity({ ontologyId: m.ontologyId, actorId: actor.id, type: 'meeting.usecases', message: `turned the call “${m.title}” into ${ucs.length} use case${ucs.length === 1 ? '' : 's'}${quoted.length ? `, quoting ${new Intl.ListFormat('en-GB').format(quoted)}` : ''}`, link: `/o/${m.ontologyId}/meetings/${m.id}` });
  return { useCases: await Promise.all(ucs.map((u) => getUseCase(u.id))) };
}

/* ------------------------------------------------------------------------ */
/* Creating meetings                                                         */
/* ------------------------------------------------------------------------ */

export async function newMeeting(project: OntologyProject, user: User, title: string, source: Meeting['source'], extra: Partial<Meeting> = {}): Promise<Meeting> {
  return await save({
    id: newId('mtg'),
    ontologyId: project.id,
    title: title || 'Working group call',
    source,
    transcript: [],
    facilitatorPrompts: [],
    status: 'live',
    createdAt: clock.iso(),
    createdBy: user.id,
    ...extra,
  });
}

/**
 * A transcript, minutes or notes someone uploaded (or Concord fetched for them: `from`). W3C-style minutes and IRC
 * logs keep what the scribe marked (w3cMinutes.ts); the title and date default to what the minutes say.
 */
export async function uploadTranscript(project: OntologyProject, user: User, title: string | undefined, raw: string, heldOn?: string, opts: { url?: string; fileName?: string } = {}) {
  const from = opts.url ? { url: opts.url } : undefined;
  const parsed = parseMinutes(raw, from);
  const transcript = parsed ? parsed.lines : parseTranscript(looksHtml(raw) ? htmlToText(raw) : raw);
  if (!transcript.length) throw new HttpError(400, 'There is no text in that file. Upload a transcript, minutes or notes as text.');
  const day = heldOn || parsed?.heldOn;
  const m = await newMeeting(project, user, title || parsed?.title || opts.fileName || 'Uploaded call', 'upload', {
    transcript,
    status: 'processing',
    ...(day ? { heldOn: day } : {}),
    ...(parsed ? { minutes: meetingMinutes(parsed, from) } : {}),
  });
  await logActivity({ ontologyId: project.id, actorId: user.id, type: 'meeting.uploaded', message: `uploaded the transcript of “${m.title}”`, link: `/o/${project.id}/meetings/${m.id}` });
  return analyseMeeting(m);
}

/* ------------------------------------------------------------------------ */
/* Live co-facilitation                                                      */
/* ------------------------------------------------------------------------ */

/** When the last transcript line of a live call arrived, whichever server instance it reached. */
export const lastLineTime = (m: Meeting) => m.lastLineAt;

/** Called for every new transcript line from a live call (bot webhook or simulation). */
export async function onLiveLine(
  meetingId: string,
  line: TranscriptLine,
  opts: { minGapLines?: number; accept?: (m: Meeting) => boolean; before?: (m: Meeting) => void } = {},
): Promise<boolean> {
  // Whether to keep the line is decided on the latest copy, under the lock, so a skip or cancellation that just happened counts.
  let accepted = true;
  // Whether this line is the one to look for a suggestion at: claimed with the line, so of two servers taking
  // lines at once only one asks.
  let prompting = false;
  const gap = opts.minGapLines ?? 4;
  const m = await meetingLock(meetingId, async () => {
    const x = await getMeeting(meetingId);
    const gen = x.bot?.gen;
    if (opts.accept && !opts.accept(x)) {
      accepted = false;
      // Refusing the line can still change the bot record (a bot named, a stray noted).
      if (x.bot?.gen !== gen) {
        await save(x);
        emit(x, { type: 'meeting', meeting: x });
      }
      return x;
    }
    opts.before?.(x);
    x.transcript.push(line);
    x.lastLineAt = Date.now();
    // Paced on what is said: lines typed in the group's IRC channel (ircListen.ts) don't bring a prompt forward.
    const said = x.transcript.filter((l) => l.from !== 'irc').length;
    if (said - (x.promptedAtLine ?? 0) >= gap) {
      x.promptedAtLine = said;
      prompting = true;
    }
    return save(x);
  });
  if (!accepted) return false;
  emit(m, { type: 'line', line });
  // “Concord, propose that…”: drafted in the background (callDrafts.ts).
  onCallLine(m, line);
  // “Concord, be quiet”, from anyone (callVoice.ts).
  onVoiceLine(m, line);
  // Concord writing the minutes in the group's IRC channel (ircScribe.ts): the turn grows or closes.
  if (m.irc?.mode === 'scribe' && line.from !== 'irc') void keepAlive(import('./ircListen.js').then((i) => i.onSpokenLine(meetingId))).catch((err) => console.warn(`[irc scribe] ${(err as Error).message}`));
  // A notice about chat posting that failed earlier is retried as the call goes on.
  if (m.chatNoticeError || (m.bot?.status === 'in-call' && m.source !== 'simulation' && !!m.postPromptsToChat !== !!m.chatModeAnnounced)) await announceChatMode(meetingId).catch(() => undefined);
  // So is a shared board that couldn't be started or stopped.
  if (shareDue(m)) await syncBoardShare(meetingId).catch(() => undefined);
  if (!prompting) return true;
  const prompt = await facilitate(m);
  if (!prompt) return true;
  const entry: FacilitatorPrompt = { at: clock.iso(), t: line.t, text: prompt, posted: false };
  let index = -1;
  const fresh = await mutateMeeting(meetingId, (x) => {
    index = x.facilitatorPrompts.push(entry) - 1;
  });
  emit(fresh, { type: 'prompt', prompt: entry });
  // A notice about chat posting that failed earlier is retried first. Prompts go
  // into the chat automatically only once the call has been told they will.
  await announceChatMode(meetingId).catch(() => undefined);
  const now = await getMeeting(meetingId);
  if (now.postPromptsToChat && (now.source === 'simulation' || now.chatModeAnnounced)) await postPrompt(meetingId, index, { quiet: true });
  return true;
}

/** Sends text into the meeting's chat through the bot. Simulated calls pretend to. */
async function sendToChat(m: Meeting, text: string): Promise<{ ok: true } | { ok: false; error: string; uncertain?: boolean }> {
  if (m.bot?.provider === 'recall') {
    if (!m.bot.botId || m.bot.phase !== 'booked' || !['joining', 'in-call'].includes(m.bot.status)) return { ok: false, error: 'The bot is not in the call, so it can’t post in the chat.' };
    return recall.sendChat(m.bot.botId, text);
  }
  if (m.source === 'simulation') return { ok: true };
  return { ok: false, error: 'No meeting bot is connected to this call, so there is no chat to post in.' };
}

/** A message to the call's own chat through the bot, once (the IRC scribe's notice): nothing is retried. */
export async function tellCall(meetingId: string, text: string) {
  return sendToChat(await getMeeting(meetingId), text);
}

/**
 * How long a run may take to send one message into the call's chat before another may try. Claims are kept on the
 * record, so two server instances never post the same prompt or notice at once; one whose run died lapses.
 */
export const CHAT_CLAIM_MS = 2 * 60_000;
const held = (c?: { until: number }) => !!c && c.until > Date.now();

/** Posts one prompt into the meeting chat. Only that prompt is updated, on the latest copy of the meeting. */
export const MAYBE_POSTED = 'This suggestion may already be in the call’s chat: posting it was interrupted before Concord heard back. Check the chat, and post it again only if it isn’t there.';
export async function postPrompt(meetingId: string, index: number, opts: { quiet?: boolean } = {}) {
  const token = newToken();
  let claimed = false;
  let uncertain = false;
  const m = await mutateMeeting(meetingId, (x) => {
    const q = x.facilitatorPrompts[index];
    if (!q || q.posted || held(q.postClaim)) return;
    // A claim that lapsed: its run may have posted and died before recording it, and Recall.ai's chat has no
    // idempotency key. That is recorded, and the first request after it is refused, so a facilitator posts it
    // again only knowingly (the next request goes ahead). Automatic posts never repeat it.
    if (q.postClaim) {
      delete q.postClaim;
      q.postUncertain = true;
      uncertain = true;
      return;
    }
    if (q.postUncertain && opts.quiet) return;
    q.postClaim = { token, until: Date.now() + CHAT_CLAIM_MS };
    claimed = true;
  });
  const p = m.facilitatorPrompts[index];
  if (!p) throw new HttpError(404, 'No such prompt');
  if (p.posted) return m;
  if (uncertain) {
    emit(m, { type: 'meeting', meeting: m });
    if (opts.quiet) return m;
    throw new HttpError(409, MAYBE_POSTED);
  }
  if (!claimed) {
    if (opts.quiet) return m;
    throw new HttpError(409, 'That prompt is being posted already');
  }
  const r = await sendToChat(m, p.text);
  const fresh = await mutateMeeting(meetingId, (x) => {
    const q = x.facilitatorPrompts[index];
    // Only the run whose claim still stands records how it went. One whose claim lapsed (it stalled) only records
    // a post that went through, which is true whoever else is trying.
    if (q.postClaim?.token === token) {
      delete q.postClaim;
      if (!r.ok && !q.posted) q.postError = r.error;
      // No answer (or a server error): it may be in the chat. Said so, and posted again only when asked again.
      if (!r.ok && !q.posted && r.uncertain) q.postUncertain = true;
    } else if (!r.ok) return;
    if (r.ok) {
      q.posted = true;
      q.postedAt = clock.iso();
      delete q.postError;
      delete q.postUncertain;
    }
  });
  emit(fresh, { type: 'meeting', meeting: fresh });
  if (!r.ok && !opts.quiet) throw new HttpError(409, r.uncertain ? `${MAYBE_POSTED} (${r.error})` : r.error);
  return fresh;
}

/**
 * Tells the call when posting in its chat is switched on or off, so what the bot
 * said when it joined stays true. Only once the bot is in the call; until then
 * the next check (when it joins) does it. One notice at a time, on any instance.
 */
const noticeDue = (x: Meeting) => x.source !== 'simulation' && x.bot?.status === 'in-call' && (x.chatModeAnnounced ?? false) !== !!x.postPromptsToChat && !held(x.chatNoticeClaim);

export async function announceChatMode(meetingId: string) {
  if (!noticeDue(await getMeeting(meetingId))) return; // the usual case, without a write
  const token = newToken();
  let want = false;
  let claimed = false;
  const m = await mutateMeeting(meetingId, (x) => {
    want = !!x.postPromptsToChat;
    if (!noticeDue(x)) return;
    // A lapsed claim: that notice may or may not have reached the call. It is sent again (a repeated notice only
    // restates the setting, and the call must know it), and the record says so until one is confirmed.
    if (x.chatNoticeClaim) x.chatNoticeError = 'An earlier notice about chat posting was interrupted before Concord heard back, so it may have been sent twice.';
    x.chatNoticeClaim = { token, until: Date.now() + CHAT_CLAIM_MS };
    claimed = true;
  });
  if (!claimed) return;
  const r = await sendToChat(
    m,
    want
      ? `${config.meetBot.botName}: from now on I'll post follow-up questions here in the chat.`
      : `${config.meetBot.botName}: I'll stop posting questions in the chat. I'm still transcribing; my suggestions now go to the facilitator in Concord.`,
  );
  const fresh = await mutateMeeting(meetingId, (x) => {
    // Only the run whose claim still stands records the outcome: one that stalled past its claim may report a
    // setting that a newer notice has since replaced.
    if (x.chatNoticeClaim?.token !== token) return;
    delete x.chatNoticeClaim;
    if (r.ok) {
      x.chatModeAnnounced = want;
      delete x.chatNoticeError;
    } else x.chatNoticeError = `Couldn’t tell the call that posting is now ${want ? 'on' : 'off'} (${r.error}). Concord will try again${want ? ', and holds back automatic posts until it has' : ''}.`;
  });
  emit(fresh, { type: 'meeting', meeting: fresh });
}

/**
 * Starts or stops the bot sharing the call board (docs/call-board.md) when the setting and what the bot is doing
 * differ. Only once the bot is in the call: one booked to share starts sharing as it joins, and the next check (when
 * it joins) puts anything else right. One change at a time, on any instance; a failure is retried as the call goes on.
 */
const shareDue = (x: Meeting) =>
  x.bot?.provider === 'recall' && x.bot.status === 'in-call' && x.bot.phase === 'booked' && !!x.bot.botId && x.status === 'live' && !!x.boardShared !== !!x.shareBoard && !held(x.boardShareClaim);

export async function syncBoardShare(meetingId: string) {
  if (!shareDue(await getMeeting(meetingId))) return; // the usual case, without a write
  const token = newToken();
  let want = false;
  let botId = '';
  let claimed = false;
  await mutateMeeting(meetingId, (x) => {
    if (!shareDue(x)) return;
    want = !!x.shareBoard;
    botId = x.bot!.botId!;
    x.boardShareClaim = { token, until: Date.now() + CHAT_CLAIM_MS };
    claimed = true;
  });
  if (!claimed) return;
  // Both can be sent again safely, so a claim that lapsed only means trying again.
  const r = want ? await recall.shareBoard(botId, await boardUrl(meetingId, { bot: true })) : await recall.stopSharingBoard(botId);
  const fresh = await mutateMeeting(meetingId, (x) => {
    if (x.boardShareClaim?.token !== token) return;
    delete x.boardShareClaim;
    if (r.ok) {
      x.boardShared = want;
      delete x.boardShareError;
    } else {
      x.boardShareError = `Couldn’t ${want ? 'share the call board in' : 'stop sharing the call board in'} the call (${r.error}). Concord will try again.`;
      // Held off for a while, so a failing Recall.ai isn't asked again with every line heard (a switch by hand doesn't wait).
      x.boardShareClaim = { token: SHARE_RETRY, until: Date.now() + SHARE_RETRY_MS };
    }
  });
  emit(fresh, { type: 'meeting', meeting: fresh });
  // Switched again while this one was being sent: put that right too.
  if (r.ok && shareDue(fresh)) await syncBoardShare(meetingId);
}
const SHARE_RETRY = 'retry';
export const SHARE_RETRY_MS = 30_000;

/** Meeting options facilitators can change before or during a call. Every change is logged. */
export async function updateMeeting(meetingId: string, user: User, patch: { postPromptsToChat?: boolean; shareBoard?: boolean; voice?: boolean; skip?: boolean; approve?: boolean }) {
  const before = await getMeeting(meetingId);
  await requireFacilitator(before, user, 'change this call');
  const changes: string[] = [];
  // A call waiting for approval is only for facilitators to see, so the activity log doesn't name it.
  let named = before.calendar?.approval !== 'pending';
  const m = await meetingLock(meetingId, async () => {
    const m = await getMeeting(meetingId);
    if (patch.postPromptsToChat !== undefined && patch.postPromptsToChat !== !!m.postPromptsToChat) {
      m.postPromptsToChat = patch.postPromptsToChat;
      changes.push(patch.postPromptsToChat ? 'switched on posting prompts in the Meet chat for' : 'switched off posting prompts in the Meet chat for');
    }
    if (patch.shareBoard !== undefined && patch.shareBoard !== !!m.shareBoard) {
      m.shareBoard = patch.shareBoard;
      if (m.boardShareClaim?.token === SHARE_RETRY) delete m.boardShareClaim;
      // A simulated call has no bot to share anything: it pretends to, at once.
      if (m.source === 'simulation') m.boardShared = patch.shareBoard;
      changes.push(patch.shareBoard ? 'had the co-lead bot share the call board in' : 'stopped the co-lead bot sharing the call board in');
      // Concord speaks through the board it shares, so it stops speaking when the board goes.
      if (!m.shareBoard && m.voice) {
        m.voice = false;
        changes.push('stopped the co-lead bot speaking in');
      }
    }
    if (patch.voice !== undefined && patch.voice !== !!m.voice) {
      if (patch.voice) {
        if (!voiceKind(m)) throw new HttpError(409, 'Concord’s voice isn’t turned on for this server (it needs VOICE_ENABLED and an OpenAI key: docs/call-voice.md).');
        if (!m.shareBoard) throw new HttpError(409, 'Share the call board in the call first: Concord speaks through it.');
        delete m.quieted;
      }
      m.voice = patch.voice;
      changes.push(patch.voice ? 'had the co-lead bot speak in' : 'stopped the co-lead bot speaking in');
    }
    if (patch.skip !== undefined || patch.approve !== undefined) {
      if (!m.calendar) throw new HttpError(400, 'Only calls from a calendar invite can be skipped or approved');
      if (m.status !== 'scheduled') throw new HttpError(409, 'The bot has already joined this call. End it instead.');
    }
    if (patch.approve && m.calendar!.approval === 'pending') {
      m.calendar!.approval = 'approved';
      m.calendar!.approvedBy = user.id;
      delete m.calendar!.approvalNote;
      await recordSeriesApproval(m.ontologyId, m.calendar!.uid, m.calendar!.organizer, m.meetingUrl, user.id);
      named = true;
      changes.push(m.calendar!.recurring ? 'approved the co-lead bot joining the series' : 'approved the co-lead bot joining');
    }
    if (patch.skip !== undefined && patch.skip !== !!m.calendar!.skip) {
      // A bot already booked for this call is released (anything it sends is dropped from now on), until Recall.ai confirms.
      if (patch.skip) beginRelease(m, 'cancel', 'idle');
      m.calendar!.skip = patch.skip;
      changes.push(patch.skip ? 'told the co-lead bot to skip' : 'told the co-lead bot to join');
    }
    return save(m);
  });
  for (const c of changes) await logActivity({ ontologyId: m.ontologyId, actorId: user.id, type: 'meeting.updated', message: `${c} ${named ? `“${m.title}”` : 'a call waiting for approval'}`, link: `/o/${m.ontologyId}/meetings/${m.id}` });
  emit(m, { type: 'meeting', meeting: m });
  const approved = patch.approve && m.calendar?.approval === 'approved' ? [m.id] : [];
  // The other weeks of an approved series, with the same organiser and Meet link, are approved too.
  if (patch.approve && m.calendar?.uid) {
    for (const other of await list<Meeting>('meetings', m.ontologyId)) {
      if (other.id === m.id || other.calendar?.uid !== m.calendar.uid || other.calendar.approval !== 'pending') continue;
      if (!await seriesApproved(m.ontologyId, other.calendar.uid, other.calendar.organizer, other.meetingUrl)) continue;
      const o = await mutateMeeting(other.id, (x) => {
        x.calendar!.approval = 'approved';
        x.calendar!.approvedBy = user.id;
        delete x.calendar!.approvalNote;
      });
      emit(o, { type: 'meeting', meeting: o });
      approved.push(o.id);
    }
  }
  // Booked now, to join at the call's start, rather than when the scheduler next looks.
  if (approved.length) await (await import('./meetBot.js')).planApproved(approved);
  if (patch.skip) await drive(meetingId);
  if (patch.postPromptsToChat !== undefined) await announceChatMode(meetingId).catch(() => undefined);
  if (patch.shareBoard !== undefined) await syncBoardShare(meetingId).catch(() => undefined);
  if (!m.voice) await endVoiceSession(meetingId).catch(() => undefined);
  return await getMeeting(meetingId);
}

async function facilitate(m: Meeting): Promise<string | undefined> {
  const project = await getProject(m.ontologyId);
  // What was said: the channel's lines (q+, present+, bots) aren't the conversation the co-lead follows.
  const recent = m.transcript.filter((l) => l.from !== 'irc').slice(-14);
  const { value } = await llm.json({
    task: 'facilitate',
    system: FACILITATOR,
    schema: FacilitatorSchema,
    effort: 'low',
    maxTokens: 1500,
    messages: [
      {
        role: 'user',
        content: `Ontology: ${project.title}. ${project.description}\n\nPrompts you already raised in this call:\n${m.facilitatorPrompts.filter((p) => !p.callVote).map((p) => `- ${p.text}`).join('\n') || '(none)'}\n\nRecent transcript:\n${recent.map((l) => `${l.speaker}: ${l.text}`).join('\n')}`,
      },
    ],
    fallback: () => heuristicFacilitation(m),
  });
  return value.speak && value.prompt ? value.prompt : undefined;
}

/** Offline facilitator: asks for examples, definitions of new terms, and competency questions. */
function heuristicFacilitation(m: Meeting): { speak: boolean; prompt?: string } {
  const recent = m.transcript.filter((l) => l.from !== 'irc').slice(-6);
  const already = new Set(m.facilitatorPrompts.map((p) => p.text));
  const candidates: string[] = [];
  for (const l of recent) {
    const q = l.text.match(/\b(?:a|the)\s+([a-z]+(?:\s[a-z]+)?)\s+(?:is|means)\b/i);
    const quoted = l.text.match(/["“]([^"”]{3,30})["”]/);
    const term = quoted?.[1] ?? q?.[1];
    if (term) candidates.push(`${l.speaker.split(' ')[0]}, when you say “${term}”, does everyone here use it the same way? A one-line definition would help us model it.`);
  }
  if (!m.transcript.some((l) => /\?/.test(l.text) && /which|how many|what/i.test(l.text)))
    candidates.push('Could someone phrase a question they would want to ask of this data, with an example answer? That helps us test the standard.');
  candidates.push('Do we have a concrete example of that, with real places or dates, that we can write down as a scenario?');
  const prompt = candidates.find((c) => !already.has(c));
  return prompt ? { speak: true, prompt } : { speak: false };
}

/* ------------------------------------------------------------------------ */
/* Meeting bot adapters                                                      */
/* ------------------------------------------------------------------------ */

export const NO_BOT_PROVIDER =
  'No meeting-bot provider is configured on this server (set RECALL_API_KEY). Use “Simulate a call” to see how the co-facilitator works, or upload the transcript afterwards.';

export const isMeetUrl = (url: string) => /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}/.test(url);

/** Removes a meeting along with its webhook secret (only once its bot record has settled: see botLifecycle). */
export async function dropMeeting(id: string) { return transaction(async () => {
  await remove('meetings', id);
  await remove('kv', `meeting-secret:${id}`);
}); }

/** Webhook secrets whose meeting has gone (removed some other way). */
export async function pruneSecrets() { return transaction(async () => {
  for (const k of await list<{ id: string }>('kv')) if (k.id.startsWith('meeting-secret:') && !await get('meetings', k.id.slice('meeting-secret:'.length))) await remove('kv', k.id);
}); }

/** "Join a call now": the booking is recorded before it is sent, then sent (see botLifecycle). */
export async function inviteBot(project: OntologyProject, user: User, title: string, meetingUrl: string, opts: { postPromptsToChat?: boolean; shareBoard?: boolean } = {}) {
  if (!isMeetUrl(meetingUrl)) throw new HttpError(400, 'That does not look like a Google Meet link (https://meet.google.com/abc-defg-hij)');
  const m = await newMeeting(project, user, title, 'google-meet-bot', {
    meetingUrl,
    postPromptsToChat: !!opts.postPromptsToChat,
    bot: recall.enabled() ? idleBot() : { provider: 'simulated', status: 'error', error: NO_BOT_PROVIDER },
    chatModeAnnounced: !!opts.postPromptsToChat,
    shareBoard: !!opts.shareBoard,
  });
  if (recall.enabled()) {
    await meetingLock(m.id, async () => {
      const x = await getMeeting(m.id);
      beginBooking(x, undefined, new Date());
      return save(x);
    });
    await drive(m.id);
  }
  await logActivity({ ontologyId: project.id, actorId: user.id, type: 'meeting.bot', message: `invited the co-facilitator to “${m.title}”`, link: `/o/${project.id}/meetings/${m.id}` });
  return await getMeeting(m.id);
}

/** Recall.ai real-time transcript webhook. */
export async function recallWebhook(meetingId: string, secret: string, body: unknown) {
  const stored = await get<{ id: string; secret: string }>('kv', `meeting-secret:${meetingId}`);
  if (!stored || stored.secret !== secret) throw new HttpError(401, 'Bad webhook secret');
  await getMeeting(meetingId);
  const evt = body as {
    event?: string;
    data?: {
      bot?: { id?: string; metadata?: Record<string, string> };
      data?: { words?: { text: string; start_timestamp?: { relative?: number } }[]; participant?: { name?: string } };
    };
  };
  if (evt.event !== 'transcript.data' || !evt.data?.data?.words?.length) return;
  const fromBot = evt.data.bot?.id;
  const fromBooking = evt.data.bot?.metadata?.concord_booking;
  const words = evt.data.data.words;
  let joined = false;
  let kick = false;
  let strayKick = false;
  let strayLine = false;
  // Decided on the latest copy under the meeting's lock, by the bot's identity: only the
  // meeting's own bot, while it is wanted, is heard. A bot of this meeting's that isn't
  // its current one is cancelled; the current one, once unwanted, is released by the clock.
  const kept = await onLiveLine(
    meetingId,
    { speaker: evt.data.data.participant?.name ?? 'Unknown', text: words.map((w) => w.text).join(' '), t: words[0].start_timestamp?.relative },
    {
      accept: (x) => {
        normalise(x);
        if (!tracked(x)) return false;
        const b = x.bot;
        if (fromBot && knownGone(b, fromBot)) {
          // A stray still speaking: its removal is tried again (at most once a minute from its lines).
          if (b.strays?.includes(fromBot)) strayLine = true;
          return false;
        }
        // A line that names another booking than the current one is never the current bot's.
        if (!fromBot && fromBooking && fromBooking !== b.bookingId) return false;
        if (fromBot && fromBot !== b.botId) {
          // The current booking's bot, before Recall.ai's reply named it (the webhook is signed with this meeting's secret).
          // A bot that doesn't say which booking it belongs to is never taken for the current one.
          if (!b.botId && fromBooking && adoptInPlace(x, fromBooking, [{ id: fromBot }])) {
            bump(x);
            if (x.bot.phase !== 'booked') {
              kick = true;
              return false;
            }
          } else {
            strayKick = noteStray(x, fromBot) || strayKick;
            return false;
          }
        }
        const blocked = !!x.withdrawn || (!!x.calendar && (!!x.calendar.cancelPending || !!x.calendar.skip || x.calendar.approval === 'pending'));
        return (x.bot.phase === 'booked' || x.bot.phase === 'booking') && !blocked;
      },
      before: (x) => {
        joined = !x.bot!.inCall;
        if (x.status === 'scheduled') x.status = 'live';
        x.bot!.inCall = true;
        // A bot booked to share the board shares it from when it joins; what an earlier bot did says nothing about this one.
        if (joined) {
          x.boardShared = !!x.bot!.share;
          delete x.boardShareError;
          delete x.boardShareClaim;
        }
        bump(x);
      },
    },
  );
  if (kick) void background(drive(meetingId));
  // A stray (new, or still speaking at most once a minute): only its removal, never the booking's lookups.
  else if (strayKick || (strayLine && strayKickDue(meetingId))) void background(driveStrays(meetingId));
  if (kept && joined) await announceChatMode(meetingId).catch(() => undefined);
  if (kept && joined) await syncBoardShare(meetingId).catch(() => undefined);
}

/** When a stray's own lines last set off an attempt to remove it, per meeting (real time). */
const strayKicks = new Map<string, number>();
function strayKickDue(meetingId: string) {
  const last = strayKicks.get(meetingId) ?? 0;
  if (Date.now() - last < 60_000) return false;
  strayKicks.set(meetingId, Date.now());
  return true;
}

/** Concord leaves the group's channel and merges what was typed there, if it was reading it. Never stops the call ending. */
async function mergeChannel(meetingId: string) {
  const m = await get<Meeting>('meetings', meetingId);
  if (!m?.irc?.attached) return;
  // Imported when needed: ircListen.ts imports this module.
  const { mergeIntoCall } = await import('./ircListen.js');
  await mergeIntoCall(meetingId).catch((err) => console.warn(`[irc] merging ${meetingId}: ${(err as Error).message}`));
}

/** After the bot has gone: what it heard is analysed (once, however many ask). */
const finishing = new Map<string, Promise<Meeting>>();
export function finishCall(meetingId: string): Promise<Meeting> {
  const running = finishing.get(meetingId);
  if (running) return running;
  const run = (async () => {
    // The bot has gone, and with it the shared board: its key opens nothing from now on.
    await forgetBoardKey(meetingId);
    await endVoiceSession(meetingId).catch(() => undefined);
    // A change request put to the call is put to it only while the call is on (services/callVotes.ts).
    if ((await getMeeting(meetingId)).callVote) await mutateMeeting(meetingId, (x) => void delete x.callVote);
    // What was typed in the group's IRC channel meanwhile goes in with what was said (services/ircListen.ts).
    await mergeChannel(meetingId);
    const m = await getMeeting(meetingId);
    emit(m, { type: 'status', status: m.status, bot: m.bot });
    return m.transcript.length && m.status !== 'analysed' && !analysing(m) ? analyseMeeting(m) : m;
  })().finally(() => finishing.delete(meetingId));
  finishing.set(meetingId, run);
  return run;
}

/**
 * End call: the bot is released (marked under the lock, so anything it sends is
 * refused from now on), and the call is analysed only once Recall.ai confirms the
 * bot has gone. Until then this throws, and the clock keeps trying.
 */
/**
 * End a live call: take its bot out, then analyse what it heard. `guard` (a calendar read ending the call because the
 * invite was cancelled) is checked in the transaction that records the decision: when it says the read has been
 * overtaken by a newer one, nothing is ended and this returns undefined.
 */
export async function endLiveMeeting(meetingId: string, guard?: () => Promise<boolean>) {
  if ((await getMeeting(meetingId)).bot?.provider === 'recall') {
    const decided = await meetingLock(meetingId, async () => { return transaction(async () => {
      if (guard && !(await guard())) return false;
      const m = await getMeeting(meetingId);
      const gen = m.bot?.gen;
      beginRelease(m, 'leave', 'done');
      if (m.bot?.gen !== gen) emit(await save(m), { type: 'meeting', meeting: m });
      return true;
    }); });
    if (!decided) return undefined;
    await drive(meetingId);
    const m = await getMeeting(meetingId);
    // Every bot of the call's, strays included, must be confirmed gone.
    if (tracked(m) && (m.bot.phase !== 'done' || !settled(m.bot))) {
      const what = m.bot.phase === 'done' ? 'Another bot that turned up in this call hasn’t been removed yet.' : 'The bot hasn’t left yet.';
      throw new HttpError(502, `${m.bot.fault ?? what} Concord will keep trying; the call is analysed once the bot has left.`);
    }
    return finishCall(meetingId);
  }
  const m = await transaction(async () => {
    if (guard && !(await guard())) return undefined;
    return await mutateMeeting(meetingId, (x) => {
      if (x.bot && x.bot.status !== 'done') x.bot = { ...x.bot, status: 'done' };
    });
  });
  if (!m) return undefined;
  emit(m, { type: 'meeting', meeting: m });
  return finishCall(meetingId);
}

/** A facilitator lets go of a booking Recall.ai never confirmed and that can no longer be checked. */
export async function dismissBooking(meetingId: string, user: User) {
  const before = await getMeeting(meetingId);
  await requireFacilitator(before, user, 'dismiss an unconfirmed booking');
  if ((before.bot?.dismissed?.length ?? 0) >= MAX_DISMISSED)
    throw new HttpError(409, `${MAX_DISMISSED} dismissed bookings for this call are still being looked for. This one stays unconfirmed, and is looked for too.`);
  const m = await dismissUnconfirmed(meetingId);
  if (!m) throw new HttpError(409, 'Only a booking Recall.ai never confirmed, and that can no longer be checked by sending it again, can be dismissed.');
  await logActivity({
    ontologyId: before.ontologyId,
    actorId: user.id,
    type: 'meeting.updated',
    message: `confirmed that an unconfirmed bot booking for ${before.calendar?.approval === 'pending' || before.withdrawn ? 'a call' : `“${before.title}”`} can be let go`,
    link: `/o/${before.ontologyId}/meetings/${before.id}`,
  });
  return await get<Meeting>('meetings', meetingId) ?? m;
}

/* ------------------------------------------------------------------------ */
/* Simulated call (alpha walkthrough)                                        */
/* ------------------------------------------------------------------------ */

export const SIMULATED_CALL: TranscriptLine[] = [
  { speaker: 'Priya Shah', text: "Thanks for joining. Today I'd like to hear how each of you would use the volunteering standard day to day, so we can check the ontology covers it. Aisha, do you want to start?" },
  { speaker: 'Aisha Rahman', text: 'Sure. At Northvale we run a lot of regular volunteering: the library, the food bank, park clean-ups. Coordinators think in terms of shifts. A "shift" is a fixed slot on a rota, say Saturday 9 till 1 at the food bank, and each shift needs a certain number of people.' },
  { speaker: 'Tom Okafor', text: 'Is a shift different from what we call a session in the ontology? A session is basically an occurrence of an opportunity at a particular time.' },
  { speaker: 'Aisha Rahman', text: "Close, but a shift repeats every week and people sign up to the rota, not to one date. And for some shifts you need a DBS check, for others you don't." },
  { speaker: 'Gareth Lewis', text: 'In our CRM we store shifts as recurring sessions with an iCal recurrence rule. If the standard had a recurrence property we could map straight to it.' },
  { speaker: 'Mei Chen', text: 'For us the big gap is recording what actually happened. Which volunteers did how many hours last quarter, and for which cause? Funders ask for that constantly.' },
  { speaker: 'Mei Chen', text: 'So something like a volunteering activity record: a person, an opportunity, a date and the hours they gave.' },
  { speaker: 'Aisha Rahman', text: "And expenses. A lot of our volunteers can only come if we reimburse travel. People want to know which opportunities pay expenses before they apply." },
  { speaker: 'Gareth Lewis', text: 'Can we keep personal data out of the core standard though? Hours per person is sensitive. Maybe aggregate figures only.' },
  { speaker: 'Mei Chen', text: "That's fair. I'd be happy with aggregate hours per opportunity per month for the open data, and the individual records stay private." },
  { speaker: 'Tom Okafor', text: "Let's agree to model shift as a kind of session with a recurrence rule, and add an expenses flag to the opportunity. The activity records need more thought because of the personal data question." },
  { speaker: 'Priya Shah', text: "Agreed. So the questions we need to answer are: which opportunities near me reimburse expenses, which weekly shifts still need volunteers, and how many hours were given per cause last quarter?" },
  { speaker: 'Aisha Rahman', text: 'Yes. And one more: which shifts next week need someone with a DBS check?' },
  { speaker: 'Priya Shah', text: "Great. I'll ask Concord to write this up as use cases and a draft change request, and we'll review it asynchronously rather than meeting again." },
];

/**
 * Replays the scripted call line by line so testers can watch the co-facilitator work. Its progress is on the
 * meeting record (lines are due one every `delayMs` from the start), and any server instance asked about the call
 * adds the lines whose time has come (advanceSimulation): this one carries it on while it runs, and on Vercel,
 * where an instance may stop once it has answered, reading the call carries it on.
 */
export async function simulateCall(project: OntologyProject, user: User, title: string, opts: { delayMs?: number; postPromptsToChat?: boolean; shareBoard?: boolean; voice?: boolean; lines?: TranscriptLine[]; keepOpen?: boolean } = {}) {
  const delay = Math.max(0, opts.delayMs ?? 1800);
  const m = await newMeeting(project, user, title || 'Volunteering standard: use case call (simulated)', 'simulation', {
    meetingUrl: 'https://meet.google.com/sim-ulat-ion',
    postPromptsToChat: !!opts.postPromptsToChat,
    bot: { provider: 'simulated', status: 'in-call' },
    shareBoard: !!opts.shareBoard || !!opts.voice,
    boardShared: !!opts.shareBoard || !!opts.voice,
    ...(opts.voice ? { voice: true } : {}),
    simulation: { startedAt: Date.now(), delayMs: delay, next: 0, ...(opts.lines?.length ? { lines: opts.lines } : {}), ...(opts.keepOpen ? { keepOpen: true } : {}) },
  });
  if (delay) void keepAlive(carryOn(m.id, delay)).catch((err) => console.warn(`[meeting-sim] ${(err as Error).message}`));
  else await advanceSimulation(m.id);
  await logActivity({ ontologyId: project.id, actorId: user.id, type: 'meeting.simulated', message: `started a simulated call “${m.title}”`, link: `/o/${project.id}/meetings/${m.id}` });
  return await getMeeting(m.id);
}

async function carryOn(id: string, delay: number) {
  for (let more = true; more; more = await advanceSimulation(id)) {
    // A call kept open after its script only waits for End call: checked every few seconds, not at the script's pace.
    const sim = (await get<Meeting>('meetings', id))?.simulation;
    const over = !!sim && sim.next >= (sim.lines?.length ? sim.lines.length : SIMULATED_CALL.length);
    await new Promise((r) => setTimeout(r, over ? Math.max(delay, 5000) : delay).unref?.());
  }
}

/** Whether a simulated call still has lines to come. */
export const simulationRunning = (m: Meeting) => !!m.simulation && !m.simulation.stopped && !m.simulation.finished;

/**
 * Adds a simulated call's lines whose time has come, then (after the last) ends and analyses it. One instance at
 * a time (a lease); each line is added exactly once, by the step that moves `next` on in the same transaction.
 * True while lines remain.
 */
export async function advanceSimulation(id: string): Promise<boolean> {
  return (await withLease(`simulation:${id}`, 60_000, () => advanceNow(id), { wait: false })) ?? true;
}

async function advanceNow(id: string): Promise<boolean> {
  for (;;) {
    const m = await get<Meeting>('meetings', id);
    const sim = m?.simulation;
    if (!m || !sim || sim.stopped || sim.finished) return false;
    const script = sim.lines?.length ? sim.lines : SIMULATED_CALL;
    // One kept open waits for End call after its last line (so something else, such as the channel, can carry on).
    // At most two hours after its last line was due.
    if (sim.next >= script.length) return sim.keepOpen && Date.now() - sim.startedAt - script.length * sim.delayMs < 2 * 3600_000 ? true : finishSimulation(id);
    const due = sim.delayMs ? Math.floor((Date.now() - sim.startedAt) / sim.delayMs) : script.length;
    if (sim.next >= due) return true;
    const i = sim.next;
    await onLiveLine(
      id,
      { ...script[i], t: m.transcript.length * 20 },
      {
        minGapLines: 4,
        accept: (x) => x.simulation?.next === i && !x.simulation.stopped,
        before: (x) => void (x.simulation!.next = i + 1),
      },
    );
  }
}

async function finishSimulation(id: string): Promise<false> {
  let mine = false;
  const done = await mutateMeeting(id, (x) => {
    if (!x.simulation || x.simulation.finished || x.simulation.stopped) return;
    x.simulation.finished = true;
    x.bot = { provider: 'simulated', status: 'done' };
    // As in finishCall: a change request is put to the call only while it is on.
    delete x.callVote;
    mine = true;
  });
  if (!mine) return false;
  await forgetBoardKey(id);
  await endVoiceSession(id).catch(() => undefined);
  emit(done, { type: 'status', status: done.status, bot: done.bot });
  await mergeChannel(id);
  await analyseMeeting(await getMeeting(id));
  return false;
}

/** Simulated calls still running, carried on (from the scheduler: a call nobody is watching still finishes). */
export async function carryOnSimulations() {
  for (const m of await list<Meeting>('meetings')) if (m.source === 'simulation' && simulationRunning(m)) await advanceSimulation(m.id);
}

/** End call on a simulated call: no more lines, on any instance. */
export async function stopSimulation(id: string) {
  const m = await get<Meeting>('meetings', id);
  if (!m || !simulationRunning(m)) return;
  await mutateMeeting(id, (x) => {
    if (x.simulation && !x.simulation.finished) x.simulation.stopped = true;
  });
}
