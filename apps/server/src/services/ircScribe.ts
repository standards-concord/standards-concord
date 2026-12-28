import { asMinutesLine, type Meeting, type MeetingScribe, type ScribeLine, type ScribeSuggestion, type WrittenKind } from '@concord/shared';
import { config } from '../config.js';
import { newToken } from '../ids.js';
import { cutBytes } from '../irc/relay.mjs';
import { llm } from '../llm/provider.js';
import { SCRIBE } from '../llm/prompts.js';
import { type ScribeAnswer, ScribeSchema } from '../llm/schemas.js';

/**
 * Concord as scribe in a group's IRC channel (docs/w3c-minutes.md, "Concord as scribe"): the rules for what it writes,
 * and when. Everything here works on the call's IRC record (ircListen.ts), under the call's lock; ircListen.ts calls
 * it from every relay report (every two seconds, which is the scribe's clock) and from every line said in the call.
 *
 * A turn is one speaker's consecutive lines. When a turn ends it becomes a slot to summarise; summaries are made in
 * the background (at most two calls to the model at once, up to six turns each), and slots go out in order, a few at
 * a time, as the relay acknowledges each. What the model writes is checked by the code whatever it says: a summary is
 * always "Name: text", short, never a command, never the speaker's own words at length.
 */

/** A turn closes after this long with nothing said, this long in all, or this many words (it then carries on as a part). */
export const TURN_QUIET_MS = 6_000;
const TURN_MAX_MS = 45_000;
const TURN_MAX_WORDS = 150;
/** A summary not drafted in this time is skipped, so one slow call never holds the queue. */
const DRAFT_MAX_MS = 20_000;
/** At most this many calls to the model at once, each for at most this many turns. */
const MAX_RUNS = 2;
const RUN_BATCH = 6;
const RUN_MAX_MS = 30_000;
/** Lines handed to the relay and not yet acknowledged, at most. */
const MAX_HANDED = 2;
/** At most this many lines in any minute, and in a call. */
const PER_MINUTE = 15;
export const PER_CALL = 1500;
/** More summaries than this waiting: the oldest are skipped, with one notice at most this often. */
const BACKLOG = 8;
const SKIP_NOTICE_MS = 5 * 60_000;
/** Failures in a row that pause the scribe. */
const MAX_FAILURES = 3;
/** A summary, at most, in characters, and one line of it in bytes. */
const MAX_SUMMARY = 400;
const LINE_BYTES = 350;
/** Slots kept once done (said or skipped), for the page. What was said is in the record's log for the minutes. */
const KEEP_DONE = 60;
/** Suggestions kept, and facilitators' click ids remembered (so a double click writes one line). */
const MAX_SUGGESTIONS = 30;
const MAX_CLIENT_IDS = 100;
/** Someone writing this many lines shaped "Name: text" within this time is scribing. */
const LIKE_SCRIBE_LINES = 3;
const LIKE_SCRIBE_MS = 2 * 60_000;

export type SlotKind = WrittenKind | 'scribe+' | 'scribe-';
export type Slot = {
  id: string;
  kind: SlotKind;
  /** drafting: being summarised; ready: to say; handed: given to a relay; said: it acknowledged; skipped; unconfirmed: its relay went without saying. */
  status: 'drafting' | 'ready' | 'handed' | 'said' | 'skipped' | 'unconfirmed';
  /** The line to say; for a summary, only what follows the name: the name (or "... ") is chosen when it is handed out. */
  text?: string;
  /** For a summary: who spoke, and what they said (dropped once drafted). */
  speaker?: string;
  /** The second line of a two-line summary: always "... ", and skipped with its first. */
  part2?: boolean;
  speech?: string;
  /** A facilitator's click: never skipped. */
  by?: string;
  /** The summarising call that took it. */
  claim?: string;
  /** The line as it was handed out (with its head), so a repeat says the same. */
  line?: string;
  at: number;
  handedTo?: string;
  saidAt?: number;
  /** Another try at a summary that repeated the speaker's words. */
  retried?: boolean;
};
export type Suggestion = ScribeSuggestion & { at: number; status: 'open' | 'written' | 'dismissed' };
type Turn = { speaker: string; text: string; words: number; startedAt: number; lastAt: number };
export type ScribeRecord = {
  turn?: Turn;
  slots: Slot[];
  suggestions: Suggestion[];
  runs: { token: string; until: number }[];
  failures: number;
  /** When lines were acknowledged, for the rate limit (the last minute's). */
  sentAt: number[];
  /** Lines said in all. */
  total: number;
  skipNoticeAt?: number;
  clientIds: string[];
  /** Spoken lines already looked at. */
  seen: number;
  /** Lines in the channel shaped like a scribe's, by nick, for standing down. */
  likeScribe: { nick: string; at: number }[];
  /** Said the introduction (and scribe+). */
  introduced?: boolean;
  /** The nicks Concord has said scribe+ as: a line from another (a fresh connection that couldn't take the nick) says scribe+ first. */
  as?: string[];
};

export type Run = { token: string; items: { id: string; speaker: string; speech: string }[] };

export const newScribe = (seen: number): ScribeRecord => ({ slots: [], suggestions: [], runs: [], failures: 0, sentAt: [], total: 0, clientIds: [], seen, likeScribe: [] });

export const scribing = (x: Pick<Meeting, 'irc'>): x is Meeting & { irc: NonNullable<Meeting['irc']> & { scribe: MeetingScribe } } => x.irc?.mode === 'scribe' && !!x.irc.scribe;
const collecting = (x: Meeting) => scribing(x) && (x.irc.scribe.state === 'starting' || x.irc.scribe.state === 'writing');

const DOCS = 'https://github.com/standards-concord/standards-concord/blob/main/docs/concord-in-irc.md';
const slotId = () => newToken().slice(4, 16);

/* --------------------------------------------------------------------------------------------- what is said */

const BACKCHANNEL = new Set(['yes', 'yeah', 'yep', 'yup', 'ok', 'okay', 'thanks', 'thank', 'you', 'cheers', 'right', 'sure', 'mm', 'mhm', 'mmhm', 'hmm', 'uh-huh', 'uh', 'um', 'great', 'good', 'cool', 'fine', 'exactly', 'indeed', 'agreed', 'no', 'nope', 'so', 'and', 'well', 'oh', 'ah', 'right-o', 'alright', 'all', 'sounds', 'mm-hm', 'sorry', 'go', 'on', 'ahead', 'please', 'can', 'hear', 'me', 'now']);
/** A turn that is only "yes", "ok", "thanks" and the like. */
export function backchannel(text: string) {
  const words = text.toLowerCase().replace(/[^\p{L}\s'-]+/gu, ' ').split(/\s+/).filter(Boolean);
  return words.length <= 6 && words.every((w) => BACKCHANNEL.has(w));
}

/** "Off the record", said anywhere in a line. */
export const OFF_RECORD = /\boff[\s-]+the[\s-]+record\b/i;

/** A line said in the call (in order): grows the open turn, or closes it and starts another. */
export function addSpoken(sc: ScribeRecord, x: Meeting, line: { speaker: string; text: string }, now: number) {
  if (!collecting(x) || line.speaker === config.meetBot.botName) return;
  if (OFF_RECORD.test(line.text)) {
    pause(sc, x, `${line.speaker.slice(0, 60)} said “off the record” in the call`);
    return;
  }
  if (sc.turn && sc.turn.speaker !== line.speaker) closeTurn(sc, now);
  const words = line.text.split(/\s+/).filter(Boolean).length;
  if (sc.turn) {
    sc.turn.text = `${sc.turn.text} ${line.text}`.slice(0, 4000);
    sc.turn.words += words;
    sc.turn.lastAt = now;
  } else sc.turn = { speaker: line.speaker.slice(0, 80), text: line.text.slice(0, 4000), words, startedAt: now, lastAt: now };
  // A long turn is summarised in parts.
  if (sc.turn.words >= TURN_MAX_WORDS || now - sc.turn.startedAt >= TURN_MAX_MS) closeTurn(sc, now);
}

/** The open turn becomes a summary to draft, unless it says nothing. */
export function closeTurn(sc: ScribeRecord, now: number) {
  const t = sc.turn;
  sc.turn = undefined;
  if (!t || backchannel(t.text)) return;
  sc.slots.push({ id: slotId(), kind: 'summary', status: 'drafting', speaker: t.speaker, speech: t.text, at: now });
}

/* ----------------------------------------------------------------------------------------------- the clock */

/**
 * Run on every report and every line: closes a quiet turn, skips what took too long or what there is too much of,
 * and marks lines handed to a relay that has gone as maybe not said.
 */
export function tick(sc: ScribeRecord, x: Meeting, now: number, relayGone: (id: string) => boolean) {
  if (sc.turn && now - sc.turn.lastAt >= TURN_QUIET_MS) closeTurn(sc, now);
  sc.runs = sc.runs.filter((r) => r.until > now);
  for (const s of sc.slots) {
    if (s.status === 'drafting' && now - s.at > DRAFT_MAX_MS) skip(sc, x, s);
    if (s.status === 'handed' && s.handedTo && relayGone(s.handedTo)) s.status = 'unconfirmed';
  }
  // A second line whose first has gone (or is going) out is said with it, never skipped on its own.
  // A second line counts with its first, so only first lines are counted and skipped (a second goes with its first).
  const waiting = sc.slots.filter((s) => s.kind === 'summary' && !s.part2 && (s.status === 'drafting' || s.status === 'ready'));
  if (waiting.length > BACKLOG) {
    const over = waiting.slice(0, waiting.length - BACKLOG);
    for (const s of over) {
      skip(sc, x, s);
      const two = secondHalf(sc, s);
      if (two && two.status === 'ready') skip(sc, x, two);
    }
    if (now - (sc.skipNoticeAt ?? 0) >= SKIP_NOTICE_MS) {
      sc.skipNoticeAt = now;
      const after = sc.slots.indexOf(over[over.length - 1]);
      sc.slots.splice(after + 1, 0, { id: slotId(), kind: 'notice', status: 'ready', text: '(Concord skipped part of the discussion here.)', at: now });
    }
  }
  sc.sentAt = sc.sentAt.filter((t) => now - t < 60_000);
  sc.likeScribe = sc.likeScribe.filter((l) => now - l.at < LIKE_SCRIBE_MS);
  // Only what the page shows, and what is still to come, is kept.
  const done = sc.slots.filter((s) => s.status === 'said' || s.status === 'skipped' || s.status === 'unconfirmed');
  if (done.length > KEEP_DONE) {
    const drop = new Set(done.slice(0, done.length - KEEP_DONE));
    sc.slots = sc.slots.filter((s) => !drop.has(s));
  }
}

const secondHalf = (sc: ScribeRecord, s: Slot) => (s.part2 ? undefined : sc.slots.find((t) => t.id === `${s.id}.2`));
const firstHalfOut = (sc: ScribeRecord, s: Slot) => {
  const one = sc.slots.find((t) => `${t.id}.2` === s.id);
  return !!one && (one.status === 'handed' || one.status === 'said' || one.status === 'unconfirmed');
};

function skip(sc: ScribeRecord, x: Meeting, s: Slot) {
  s.status = 'skipped';
  delete s.speech;
  if (scribing(x)) x.irc.scribe = { ...x.irc.scribe, skipped: x.irc.scribe.skipped + 1 };
}

/* ----------------------------------------------------------------------------------------------- summaries */

/** Summarising calls to start now (after the lock), each taking the turns that wait for one. */
export function planRuns(sc: ScribeRecord, now: number): Run[] {
  const out: Run[] = [];
  while (sc.runs.length < MAX_RUNS) {
    const items = sc.slots.filter((s) => s.status === 'drafting' && !s.claim && s.speech).slice(0, RUN_BATCH);
    if (!items.length) break;
    const token = newToken();
    for (const s of items) s.claim = token;
    sc.runs.push({ token, until: now + RUN_MAX_MS });
    out.push({ token, items: items.map((s) => ({ id: s.id, speaker: s.speaker ?? 'Participant', speech: s.speech ?? '' })) });
  }
  return out;
}

export type RunContext = { title: string; topic?: string; agenda?: string[]; terms: string[]; recent: string[] };
export type RunResult = { turns: Map<string, string>; suggestion?: ScribeAnswer['suggestion']; failed?: boolean };

/** Words in a row the summary shares with the speech, at most: eight or more is the speaker's own wording. */
export function sharedRun(summary: string, speech: string): number {
  const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').split(/\s+/).filter(Boolean);
  const a = words(summary);
  const b = words(speech);
  const grams = new Set<string>();
  let best = 0;
  for (let n = 1; n <= Math.min(a.length, 12); n++) {
    grams.clear();
    for (let i = 0; i + n <= b.length; i++) grams.add(b.slice(i, i + n).join(' '));
    let found = false;
    for (let i = 0; i + n <= a.length; i++) if (grams.has(a.slice(i, i + n).join(' '))) found = true;
    if (!found) break;
    best = n;
  }
  return best;
}

/** The offline stand-in (tests only, never a real channel): the turn's first sentence, as "says …". */
export function standIn(items: Run['items']): ScribeAnswer {
  const turns = items.map(({ id, speech }) => {
    const rest = speech.trim().replace(/^(?:(?:sure|yes|yeah|well|so|ok|okay|right)[.,!]?\s+)+/i, '');
    let first = (/^.*?[.!?](?=\s|$)/.exec(rest)?.[0] ?? rest).trim().replace(/[.!?]+$/, '');
    if (first.length > 140) first = `${first.slice(0, 140).replace(/\s+\S*$/, '')}`;
    // "CC BY…" and "I…" keep their capitals.
    const lower = !/^(?:[A-Z]{2,}|I)\b/.test(first);
    return { id, text: first ? `says ${lower ? first.charAt(0).toLowerCase() : first.charAt(0)}${first.slice(1)}` : '' };
  });
  let suggestion: ScribeAnswer['suggestion'];
  for (const { speaker, speech } of items) {
    const agreed = /\b(?:let['’]s agree to|we agree to|agreed:)\s+([^.!?]{3,200})/i.exec(speech);
    if (agreed) {
      const t = agreed[1].trim();
      suggestion = { kind: 'decision', text: `${t.charAt(0).toUpperCase()}${t.slice(1)}` };
      continue;
    }
    const will = /\bI(?:['’]ll| will)\s+([^.!?]{3,200})/.exec(speech);
    if (will) suggestion = { kind: 'action', text: will[1].trim(), owner: speaker };
  }
  return { turns, ...(suggestion && { suggestion }) };
}

const promptFor = (items: Run['items'], ctx: RunContext, redo?: boolean) =>
  [
    `Group: ${ctx.title}`,
    ctx.topic ? `Current topic: ${ctx.topic}` : '',
    ctx.agenda?.length ? `Agenda:\n${ctx.agenda.map((a) => `- ${a}`).join('\n')}` : '',
    ctx.terms.length ? `The group's terms (for spelling): ${ctx.terms.join(', ')}` : '',
    ctx.recent.length ? `What you wrote last:\n${ctx.recent.join('\n')}` : '',
    redo ? 'Your last summaries of these turns repeated the speaker’s own words. Write them in your own words this time.' : '',
    `Turns to summarise (id, speaker, what they said):\n${items.map((i) => `[${i.id}] ${i.speaker}: ${i.speech}`).join('\n')}`,
  ]
    .filter(Boolean)
    .join('\n\n');

/**
 * Summarises a run's turns: with the model when one is configured, otherwise (tests only) with the stand-in. With a
 * model, an answer that came from the stand-in anyway (the call failed, or the spending limit was reached) is a
 * failure: the stand-in's text is close to the speaker's words and must never reach a public channel.
 */
export async function summarise(run: Run, ctx: RunContext): Promise<RunResult> {
  if (llm.provider !== 'anthropic') {
    const a = standIn(run.items);
    return { turns: new Map(a.turns.map((t) => [t.id, t.text])), suggestion: a.suggestion };
  }
  const ask = async (items: Run['items'], redo?: boolean) =>
    llm.json<ScribeAnswer>({
      task: 'scribe-turn',
      system: SCRIBE,
      schema: ScribeSchema,
      effort: 'low',
      maxTokens: 900,
      messages: [{ role: 'user', content: promptFor(items, ctx, redo) }],
      fallback: () => ({ turns: [] }),
    });
  const first = await ask(run.items);
  if (first.simulated) return { turns: new Map(), failed: true };
  const turns = new Map(first.value.turns.filter((t) => run.items.some((i) => i.id === t.id)).map((t) => [t.id, t.text]));
  // A summary that repeats eight words or more of the speech is drafted once more; if it still does, it is left out.
  const echoed = run.items.filter((i) => sharedRun(turns.get(i.id) ?? '', i.speech) >= 8);
  if (echoed.length) {
    const again = await ask(echoed, true);
    for (const i of echoed) {
      const t = again.simulated ? '' : (again.value.turns.find((x) => x.id === i.id)?.text ?? '');
      turns.set(i.id, sharedRun(t, i.speech) >= 8 ? '' : t);
    }
  }
  return { turns, suggestion: first.value.suggestion };
}

/** scribe.perl's own words, and the bots': a name that is one of them would read as a command. */
const RESERVED = new Set(['topic', 'subtopic', 'resolved', 'resolution', 'action', 'proposed', 'proposal', 'issue', 'scribe', 'scribenick', 'present', 'regrets', 'chair', 'chairs', 'agenda', 'meeting', 'date', 'zakim', 'rrsagent', 'agendabot', 'trackbot', 'gb', 'ghurlbot', 'github-bot', 'concord', 'q', 'ack', 'note', 'summary', 'info', 'decision']);

/** A speaker's name as it goes in the channel: "Harsh Pandit" as HarshPandit; anything unsafe as Participant. */
export function ircName(name: string): string {
  if (/@|\d{3}[\s-]?\d{3,}|^\+?\d[\d\s()-]{5,}$/.test(name)) return 'Participant';
  const n = name
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}_\-\s]+/gu, '')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('')
    .slice(0, 30);
  if (!n || !/^\p{L}/u.test(n) || RESERVED.has(n.toLowerCase()) || n.toLowerCase() === config.irc.nick.toLowerCase() || n.toLowerCase() === config.meetBot.botName.toLowerCase()) return 'Participant';
  return n;
}

/** Plain text for the channel: no control characters, one space between words, cut at a word. */
function clean(text: string, max: number) {
  let t = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (t.length > max) t = `${t.slice(0, max - 1).replace(/\s+\S*$/, '')}…`;
  return t;
}

/** Cuts text to fit `bytes`, at a word where it can: the part, and the rest. */
function fitBytes(text: string, bytes: number): [string, string] {
  if (Buffer.byteLength(text, 'utf8') <= bytes) return [text, ''];
  let part = cutBytes(text, bytes);
  const atWord = part.replace(/\s+\S*$/, '');
  if (atWord.length > part.length / 2) part = atWord;
  return [part.trimEnd(), text.slice(part.length).trimStart()];
}

/**
 * A summary's text as the parts that go in the channel, each after "Name: " or "... ": one when it fits, otherwise
 * two. Never more than 400 characters. Each part fits a line with whichever of the two heads it gets.
 */
export function summaryParts(name: string, text: string): string[] {
  const t = clean(text, MAX_SUMMARY).replace(/^[-–—:;,.\s]+/, '');
  if (!t) return [];
  const head = Math.max(Buffer.byteLength(`${name}: `, 'utf8'), 4);
  const [one, rest] = fitBytes(t, LINE_BYTES - head);
  if (!rest) return [one];
  // "... " before it (or the name, if its first line may not have gone out), and "…" after it when it is cut.
  const [two, over] = fitBytes(rest, LINE_BYTES - head - 3);
  return [one, `${two}${over ? '…' : ''}`];
}

/** The line as said: "Name: text", or "... text" for a second part and for the same speaker carrying on. */
export function summaryLines(name: string, text: string, continues: boolean): string[] {
  return summaryParts(name, text).map((p, i) => `${continues || i ? '... ' : `${name}: `}${p}`);
}

/** A summarising call came back: its turns get their lines (or nothing), in their places in the queue. */
export function applyRun(sc: ScribeRecord, x: Meeting, token: string, result: RunResult, now: number) {
  sc.runs = sc.runs.filter((r) => r.token !== token);
  const mine = sc.slots.filter((s) => s.claim === token && s.status === 'drafting');
  if (result.failed) {
    for (const s of mine) skip(sc, x, s);
    sc.failures += 1;
    if (sc.failures >= MAX_FAILURES && scribing(x) && x.irc.scribe.state === 'writing') pause(sc, x, 'Concord couldn’t summarise', { notice: '(Concord has paused its notes: it couldn’t summarise.)' });
    return;
  }
  sc.failures = 0;
  for (const s of mine) {
    const parts = summaryParts(ircName(s.speaker ?? ''), result.turns.get(s.id) ?? '');
    delete s.speech;
    if (!parts.length) {
      // Nothing worth writing: not a skip.
      s.status = 'skipped';
      continue;
    }
    s.status = 'ready';
    s.text = parts[0];
    if (parts[1]) sc.slots.splice(sc.slots.indexOf(s) + 1, 0, { id: `${s.id}.2`, kind: 'summary', status: 'ready', text: parts[1], speaker: s.speaker, part2: true, at: now });
  }
  const g = result.suggestion;
  if (g && g.text.trim() && collecting(x)) {
    sc.suggestions.push({ id: slotId(), kind: g.kind, text: clean(g.text, 300), ...(g.owner && { owner: clean(g.owner, 80) }), at: now, status: 'open' });
    sc.suggestions = sc.suggestions.slice(-MAX_SUGGESTIONS);
  }
}

/* ------------------------------------------------------------------------------------------------ the relay */

/** A slot as the line that goes in the channel. A summary's head comes from the line said before it, as it now stands. */
function lineOf(sc: ScribeRecord, s: Slot, relayId = s.handedTo): string {
  if (s.kind !== 'summary') return s.text ?? '';
  // Only a line known to be in the channel before this one, or on its way there from the same relay (which says them
  // in order), lets this one go on with "... ". A line that may never have gone out (its relay vanished) does not.
  const out = (p: Slot) => p.status === 'said' || (p.status === 'handed' && !!relayId && p.handedTo === relayId);
  const i = sc.slots.indexOf(s);
  const before = sc.slots.slice(0, i).reverse().find((p) => out(p) || p.status === 'unconfirmed');
  const continues = !!before && out(before) && before.kind === 'summary' && before.speaker === s.speaker;
  return `${continues ? '... ' : `${ircName(s.speaker ?? '')}: `}${s.text ?? ''}`;
}

/**
 * The lines to give the writing relay now: in order, never past one still being drafted, at most two unacknowledged,
 * fifteen a minute and 1,500 a call. Lines it was given before and hasn't said it said are given again (an answer can
 * be lost; the relay says each id once). Nothing while another relay still holds lines, so a handover keeps the order.
 */
export function handOut(sc: ScribeRecord, relayId: string, isLive: (id: string) => boolean = () => true): { id: string; text: string }[] {
  if (sc.slots.some((s) => s.status === 'handed' && s.handedTo !== relayId && s.handedTo && isLive(s.handedTo))) return [];
  const out: { id: string; text: string }[] = [];
  for (const s of sc.slots) if (s.status === 'handed' && s.handedTo === relayId) out.push({ id: s.id, text: s.line ?? lineOf(sc, s) });
  let outstanding = sc.slots.filter((s) => s.status === 'handed').length;
  for (const s of sc.slots) {
    if (s.status === 'said' || s.status === 'skipped' || s.status === 'unconfirmed' || s.status === 'handed') continue;
    if (s.status === 'drafting') break;
    if (outstanding >= MAX_HANDED || sc.sentAt.length + outstanding >= PER_MINUTE || sc.total + outstanding >= PER_CALL) break;
    s.status = 'handed';
    s.handedTo = relayId;
    s.line = lineOf(sc, s, relayId);
    outstanding += 1;
    out.push({ id: s.id, text: s.line });
  }
  return out;
}

/** Whether a relay still has lines it was given and hasn't said it said. */
export const owes = (sc: ScribeRecord | undefined, relayId: string) => !!sc?.slots.some((s) => s.status === 'handed' && s.handedTo === relayId);

/** The relay said these lines: each is marked, and returned so the record's log keeps it for the minutes. */
export function acknowledge(sc: ScribeRecord, x: Meeting, said: unknown, now: number): Slot[] {
  const out: Slot[] = [];
  for (const a of Array.isArray(said) ? said.slice(0, 50) : []) {
    const s = typeof a?.id === 'string' ? sc.slots.find((x) => x.id === a.id) : undefined;
    // Acknowledged twice (a report that failed is sent again): once.
    if (!s || s.status === 'said') continue;
    s.status = 'said';
    s.saidAt = Number.isFinite(a.t) ? Math.min(a.t, now) : now;
    sc.sentAt.push(now);
    sc.total += 1;
    out.push(s);
    if (scribing(x)) {
      x.irc.scribe = { ...x.irc.scribe, written: x.irc.scribe.written + 1 };
      if (s.kind === 'topic' && s.text) x.irc.scribe = { ...x.irc.scribe, topic: s.text.replace(/^topic:\s*/i, '') };
    }
  }
  return out;
}

/** A relay left saying so (its last report): what it was given and didn't say goes back to the queue. */
export function relayLeft(sc: ScribeRecord, relayId: string) {
  for (const s of sc.slots)
    if (s.status === 'handed' && s.handedTo === relayId) {
      s.status = 'ready';
      delete s.handedTo;
      delete s.line;
    }
}

/* ------------------------------------------------------------------------------------- what the channel says */

/** A line typed in the channel by someone else: someone scribing makes Concord stand down; Zakim's agendum is the topic. */
export function heardInChannel(sc: ScribeRecord, x: Meeting, heard: { nick: string; text: string }, now: number, scribeIs: (text: string, nick: string) => string | undefined) {
  if (!scribing(x)) return;
  const who = scribeIs(heard.text, heard.nick);
  if (who) return standDown(sc, x, who);
  const agendum = /^agendum\s+\d+\.?\s*(?:--\s*(.+?)\s*--|"(.+?)")\s*taken up/i.exec(heard.text);
  if (heard.nick.toLowerCase() === 'zakim' && agendum) {
    x.irc.scribe = { ...x.irc.scribe, topic: (agendum[1] ?? agendum[2]).slice(0, 200) };
    return;
  }
  // A person writing "Name: text" lines is scribing without having said so.
  if (/^[\p{L}][\p{L}\p{N}_.\-]{0,30}:\s+\S/u.test(heard.text) && !/^\w+:\/\//.test(heard.text) && !/^(?:topic|resolved|action|proposed|scribe|present|regrets|chair|agenda)\b/i.test(heard.text)) {
    sc.likeScribe.push({ nick: heard.nick, at: now });
    if (sc.likeScribe.filter((l) => l.nick === heard.nick && now - l.at < LIKE_SCRIBE_MS).length >= LIKE_SCRIBE_LINES) standDown(sc, x, heard.nick);
  }
}

/** Drops every summary not yet said, and the open turn. */
function dropPending(sc: ScribeRecord) {
  sc.turn = undefined;
  for (const s of sc.slots)
    if (s.kind === 'summary' && (s.status === 'drafting' || s.status === 'ready') && !(s.part2 && firstHalfOut(sc, s))) {
      s.status = 'skipped';
      delete s.speech;
    }
}

const push = (sc: ScribeRecord, kind: SlotKind, text: string, now = Date.now(), by?: string) => sc.slots.push({ id: slotId(), kind, status: 'ready', text, at: now, ...(by && { by }) });

/** A person is scribing: Concord says so, writes nothing more, and only a facilitator's Write again starts it again. */
export function standDown(sc: ScribeRecord, x: Meeting, who: string) {
  if (!scribing(x) || x.irc.scribe.state === 'stood-down') return;
  dropPending(sc);
  x.irc.scribe = { ...x.irc.scribe, state: 'stood-down', why: `${who} is scribing` };
  push(sc, 'scribe-', `scribe- ${x.irc.nick ?? config.irc.nick}`);
  push(sc, 'notice', `Concord will only listen from here: ${who} is scribing.`);
}

/** Pauses writing (a facilitator, "off the record", "concord, stop", too many failures). What wasn't said yet is dropped. */
export function pause(sc: ScribeRecord, x: Meeting, why: string, { notice = '(Concord has paused its notes.)' }: { notice?: string } = {}) {
  if (!scribing(x) || x.irc.scribe.state === 'paused' || x.irc.scribe.state === 'stood-down') return;
  dropPending(sc);
  x.irc.scribe = { ...x.irc.scribe, state: 'paused', why };
  push(sc, 'notice', notice);
}

/** Writing again after a pause, or after standing down (which says scribe+ again). */
export function resume(sc: ScribeRecord, x: Meeting, spokenSoFar: number) {
  if (!scribing(x)) return;
  const was = x.irc.scribe.state;
  if (was === 'writing' || was === 'starting') return;
  // Nothing said while it was paused is ever written.
  sc.seen = spokenSoFar;
  sc.turn = undefined;
  sc.failures = 0;
  x.irc.scribe = { ...x.irc.scribe, state: 'writing', why: undefined };
  if (was === 'stood-down') push(sc, 'scribe+', 'scribe+');
  else push(sc, 'notice', '(Concord is taking notes again.)');
}

/** The introduction and scribe+, when writing starts. */
export function introduce(sc: ScribeRecord, who: string, now = Date.now()) {
  if (sc.introduced) return;
  sc.introduced = true;
  sc.slots.unshift(
    { id: slotId(), kind: 'intro', status: 'ready', text: `Concord is taking notes for ${cutBytes(who, 60)}: short AI summaries of what each person says, not their words. To stop it, say: ${config.irc.nick}, stop. To make it leave: ${config.irc.nick}, bye. More: ${DOCS}`, at: now },
    { id: slotId(), kind: 'scribe+', status: 'ready', text: 'scribe+', at: now },
  );
}

/**
 * The writer's nick, before it is given lines: the first is the one its scribe+ goes out as; a new one (a fresh
 * connection that couldn't take Concord's nick, because a lost connection still holds it) says scribe+ for itself
 * first, so the channel's own minutes take its lines as the scribe's.
 */
export function writingAs(sc: ScribeRecord, nick: string, now = Date.now()) {
  if (!sc.as) {
    sc.as = [nick];
    return;
  }
  // Back under a nick it has scribed as: a scribe+ for another, not yet given out, is no longer needed.
  if (sc.as.includes(nick)) {
    sc.slots = sc.slots.filter((s) => !(s.kind === 'scribe+' && s.status === 'ready' && s.text !== `scribe+ ${nick}` && s.text?.startsWith('scribe+ ')));
    return;
  }
  sc.as = [...sc.as.slice(-4), nick];
  // A plain scribe+ not yet given out (Concord writing again after standing down) would be said too: this one says it.
  sc.slots = sc.slots.filter((s) => !(s.kind === 'scribe+' && s.status === 'ready' && s.text === 'scribe+'));
  const at = sc.slots.findIndex((s) => s.status === 'ready' || s.status === 'drafting');
  const slot: Slot = { id: slotId(), kind: 'scribe+', status: 'ready', text: `scribe+ ${nick}`, at: now };
  if (at < 0) sc.slots.push(slot);
  else sc.slots.splice(at, 0, slot);
}

/** A facilitator's own line for the minutes (a topic, proposal, decision or action): after the summaries before it, never skipped. */
export function writeLine(sc: ScribeRecord, x: Meeting, kind: 'topic' | 'proposal' | 'decision' | 'action', text: string, owner: string | undefined, by: string, now: number): string {
  closeTurn(sc, now);
  const t = clean(text, 300);
  const line = kind === 'topic' ? `Topic: ${t}` : kind === 'proposal' ? `PROPOSED: ${t}` : asMinutesLine(kind, t, owner ? clean(owner, 60) : undefined);
  const [one] = fitBytes(line, LINE_BYTES);
  push(sc, kind, one, now, by);
  if (kind === 'topic' && scribing(x)) x.irc.scribe = { ...x.irc.scribe, topic: t };
  return one;
}

export const rememberClick = (sc: ScribeRecord, id: string) => {
  if (sc.clientIds.includes(id)) return false;
  sc.clientIds = [...sc.clientIds, id].slice(-MAX_CLIENT_IDS);
  return true;
};

/* ----------------------------------------------------------------------------------------------- the page */

/** What Concord wrote and will write (the last 30 lines), and for facilitators what sounds like a decision. */
export function scribeView(sc: ScribeRecord | undefined, facilitator: boolean): { written: ScribeLine[]; suggestions?: ScribeSuggestion[] } {
  const lines = (sc?.slots ?? []).filter((s) => s.status !== 'drafting' && s.status !== 'skipped' && s.text);
  const written = lines.slice(-30).map((s) => ({
    id: s.id,
    kind: s.kind === 'scribe+' || s.kind === 'scribe-' ? ('notice' as const) : s.kind,
    text: s.line ?? lineOf(sc!, s),
    status: s.status === 'said' ? ('said' as const) : s.status === 'unconfirmed' ? ('unconfirmed' as const) : ('waiting' as const),
  }));
  return { written, ...(facilitator && { suggestions: (sc?.suggestions ?? []).filter((g) => g.status === 'open').map(({ id, kind, text, owner }) => ({ id, kind, text, ...(owner && { owner }) })) }) };
}
