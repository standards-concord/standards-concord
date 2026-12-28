import type { FacilitatorPrompt, Meeting, OntologyProject, OntologyView } from '@concord/shared';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { get, HttpError, put, remove, transaction } from '../db.js';
import { newToken } from '../ids.js';
import { reserve, settleLater, VOICE_SPEND } from '../llm/budget.js';
import { isHeld } from '../public/holds.js';
import { background } from './botLifecycle.js';
import { CONCORD_NAME } from './callDrafts.js';
import { announceChatMode, emit, getMeeting, mutateMeeting, postPrompt, syncBoardShare } from './meetings.js';
import { getProject } from './ontologies.js';
import { ontologyStore } from './ontologyStore.js';

/**
 * Concord speaking in a call (docs/call-voice.md). The voice runs in the call board that the bot shares: the board
 * page holds a WebRTC link to OpenAI's realtime API, hears the call through the bot's microphone and plays Concord's
 * answers as the bot's sound. The sound never passes through Concord's server. The server only opens each session
 * with its own key (so the key never reaches a browser), counts it against the voice's own spending limits, answers
 * the few tools the model may call, and turns the voice off when anyone in the call says “Concord, be quiet”.
 *
 * A simulated call has no sound, so it gets a stand-in: the board shows what Concord would say, for as long as it
 * would take to say it, and stops when someone talks over it, as the real voice does.
 */

/** How Concord can speak in this call: a real voice, a simulated call's stand-in, or not at all. */
export function voiceKind(m: Pick<Meeting, 'source'>): 'openai' | 'stand-in' | undefined {
  if (m.source === 'simulation') return 'stand-in';
  return realVoice() ? 'openai' : undefined;
}

/** Whether real calls can have a voice: it is turned on for this deployment, and there is a key for it. */
export const realVoice = () => config.voice.enabled && !!config.voice.openaiKey;

/* Quieter, from anyone -------------------------------------------------------------------------------------------- */

// “Concord, be quiet” drops it one step (voice, then the shared board, then posting in the chat); “Concord, chat
// only” turns off the voice and the board at once. Going quieter is always safe, so anyone in the call may ask; going
// louder takes a facilitator in Concord. The ask must end there (“Concord, quiet please.”), so “Concord, quiet period
// is next” isn't one. Built on first use: CONCORD_NAME comes from callDrafts, which imports this module's importers.
let quiet: RegExp | undefined;
const QUIET = () =>
  (quiet ??= new RegExp(`${CONCORD_NAME}(?:(be quiet|quiet|hush|shush|stop talking|stop speaking|be silent|go quiet|mute(?: yourself)?|that[’']?s enough)|(chat only|(?:just|only) (?:use |type in |post in )?the chat))(?:[,\\s]+(?:please|now|for now|thanks|thank you))*\\s*(?:[.!?;]|$)`, 'i'));

/** What a line asks to turn down, if it asks Concord to be quieter. */
export function quietAsk(text: string): 'quiet' | 'chat' | undefined {
  const m = QUIET().exec(text);
  if (!m) return undefined;
  return m[2] ? 'chat' : 'quiet';
}

/** Called for every line heard in a live call. Concord's own words (the call's captions may include them) never count. */
export function onVoiceLine(m: Meeting, line: { speaker: string; text: string }) {
  if (line.speaker === config.meetBot.botName) return;
  const ask = quietAsk(line.text);
  if (ask) void background(quieter(m.id, line.speaker, ask).catch(() => undefined));
  // A session past its time is ended here too, as the call goes on.
  else if (m.voice) void background(expireSession(m.id).catch(() => undefined));
}

/** An ask to be quiet this soon after the voice went quiet is taken to be the same one, and does nothing more. */
const SAME_ASK_MS = 20_000;

/**
 * Turns Concord down a step (or to chat only; or, for the model's own go_quiet, only its voice, so one “be quiet”
 * heard by both the model and the transcript can't take two steps). Returns what it turned off, if anything.
 */
export async function quieter(meetingId: string, by: string, how: 'quiet' | 'chat' | 'voice'): Promise<'voice' | 'board' | 'chat' | undefined> {
  let what: 'voice' | 'board' | 'chat' | undefined;
  let spoke = false;
  const m = await mutateMeeting(meetingId, (x) => {
    what = undefined;
    spoke = !!x.voice;
    if (x.status !== 'live' && x.status !== 'scheduled') return;
    if (how === 'voice') {
      if (!x.voice) return;
      what = 'voice';
      x.voice = false;
    } else if (how === 'chat') {
      if (!x.voice && !x.shareBoard) return;
      what = x.shareBoard ? 'board' : 'voice';
      x.voice = false;
      x.shareBoard = false;
    } else if (x.voice) {
      what = 'voice';
      x.voice = false;
    } else if (x.quieted?.what === 'voice' && Date.now() - (x.quieted.atMs ?? 0) < SAME_ASK_MS) {
      // The voice has only just gone quiet: this is most likely the same ask, heard by the model (go_quiet) first.
      return;
    } else if (x.shareBoard) {
      what = 'board';
      x.shareBoard = false;
    } else if (x.postPromptsToChat) {
      what = 'chat';
      x.postPromptsToChat = false;
    } else return;
    if (what === 'board') {
      if (x.boardShareClaim?.token === 'retry') delete x.boardShareClaim;
      if (x.source === 'simulation') x.boardShared = false;
    }
    // atMs is real time: a simulated call's ontology clock may have been moved on.
    x.quieted = { by: by.slice(0, 120), at: clock.iso(), atMs: Date.now(), what };
  });
  if (!what) return undefined;
  emit(m, { type: 'meeting', meeting: m });
  await endVoiceSession(meetingId);
  // The call hears what changed: a notice in the chat while posting there is on (turning posting off has its own).
  if (what === 'chat') await announceChatMode(meetingId).catch(() => undefined);
  else {
    if (what === 'board') await syncBoardShare(meetingId).catch(() => undefined);
    const rest = m.postPromptsToChat ? ', and keep to the chat' : '';
    await note(meetingId, what === 'voice' ? `${config.meetBot.botName}: I'll stop speaking now${rest}. A facilitator can turn my voice back on in Concord.` : `${config.meetBot.botName}: I'll stop ${spoke ? 'speaking and ' : ''}sharing my screen${rest}. A facilitator can turn ${spoke ? 'them' : 'it'} back on in Concord.`);
  }
  return what;
}

/**
 * A line from Concord for the call's chat (when posting there is on) and the call's page. Given a cap, it is added
 * only while the call has fewer of the voice's own posts than that (checked as it is added). Returns undefined if not.
 */
async function note(meetingId: string, text: string, extra: Partial<FacilitatorPrompt> = {}, cap?: number) {
  let index = -1;
  const m = await mutateMeeting(meetingId, (x) => {
    index = -1;
    if (cap !== undefined && x.facilitatorPrompts.filter((p) => p.voice).length >= cap) return;
    index = x.facilitatorPrompts.push({ at: clock.iso(), text: text.slice(0, 500), posted: false, ...extra }) - 1;
  });
  if (index < 0) return undefined;
  emit(m, { type: 'prompt', prompt: m.facilitatorPrompts[index] });
  if (m.postPromptsToChat && (m.source === 'simulation' || m.chatModeAnnounced)) await postPrompt(meetingId, index, { quiet: true }).catch(() => undefined);
  return await getMeeting(meetingId);
}

/* Sessions --------------------------------------------------------------------------------------------------- */

interface VoiceSession {
  id: string;
  token: string;
  /** When it was opened (real time, ms). */
  startedAt: number;
  /** OpenAI's id for the session, to hang it up. */
  callId?: string;
  /** The amount reserved for it, and where, so it can be settled from whichever request ends it. */
  usd: number;
  day: string;
  month: string;
}
const SESSION = (meetingId: string) => `voice-session:${meetingId}`;
const maxMs = () => config.voice.sessionMinutes * 60_000;
const costOf = (ms: number) => (Math.min(Math.max(ms, 0), maxMs()) / 60_000) * config.voice.usdPerMinute;

function needsVoice(m: Meeting) {
  if (!m.voice) throw new HttpError(409, 'Concord isn’t set to speak in this call.');
  if (m.status !== 'live') throw new HttpError(409, 'Concord speaks once the call has started.');
}

/**
 * Opens a voice session for the call's board: the board's WebRTC offer goes to OpenAI with Concord's key, and its
 * answer comes back. One session per call: a new one (the board reloaded, or the last one ran out) ends the old.
 */
export async function startVoiceSession(m: Meeting, sdp: unknown): Promise<{ sdp: string; session: string; maxSeconds: number }> {
  needsVoice(m);
  if (voiceKind(m) !== 'openai') throw new HttpError(409, m.source === 'simulation' ? 'A simulated call uses the stand-in voice.' : 'Concord’s voice isn’t turned on for this server.');
  if (typeof sdp !== 'string' || !sdp.startsWith('v=') || sdp.length > 20_000) throw new HttpError(400, 'Send the WebRTC offer as sdp.');
  const project = await getProject(m.ontologyId);
  await endVoiceSession(m.id);
  const r = await reserve(costOf(maxMs()), VOICE_SPEND);
  if (!r) throw new HttpError(429, 'Concord’s voice has reached its spending limit for now, so it keeps to the chat.');
  const form = new FormData();
  form.set('sdp', sdp);
  form.set('session', JSON.stringify(sessionConfig(project)));
  let res: Response;
  try {
    res = await fetch(`${config.voice.openaiApi}/realtime/calls`, { method: 'POST', headers: { Authorization: `Bearer ${config.voice.openaiKey}` }, body: form, signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    await r.settle(0);
    throw new HttpError(502, `Couldn’t reach OpenAI to start Concord’s voice (${(err as Error).name}).`);
  }
  if (!res.ok) {
    await r.settle(0);
    throw new HttpError(502, `OpenAI didn’t start Concord’s voice (${res.status}).`);
  }
  const answer = await res.text();
  // Its address names the session (…/realtime/calls/{id}), which is how it is hung up.
  const callId = /\/realtime\/calls\/([A-Za-z0-9_-]+)/.exec(res.headers.get('location') ?? '')?.[1];
  const session: VoiceSession = { id: SESSION(m.id), token: newToken(), startedAt: Date.now(), ...(callId ? { callId } : {}), usd: r.usd, day: r.day, month: r.month };
  // Two starts at once (a reload while the last was starting): whichever is stored second ends the other, so each
  // reservation is settled and each OpenAI session hung up.
  const replaced = await transaction(async () => {
    const old = await get<VoiceSession>('kv', SESSION(m.id));
    await put('kv', session);
    return old;
  });
  if (replaced) await closeSession(replaced);
  return { sdp: answer, session: session.token, maxSeconds: config.voice.sessionMinutes * 60 };
}

/**
 * Ends the call's voice session, if it has one (and, given a token, only that one): it is hung up and its
 * reservation settled to the time it was open. A session nobody ends stays counted at its full time, which errs on
 * the side of spending less.
 */
export async function endVoiceSession(meetingId: string, token?: string) {
  const s = await transaction(async () => {
    const s = await get<VoiceSession>('kv', SESSION(meetingId));
    if (!s || (token !== undefined && s.token !== token)) return undefined;
    await remove('kv', s.id);
    return s;
  });
  if (s) await closeSession(s);
}

/** Settles a session that is no longer stored, and hangs it up (in the background: nobody waits on OpenAI for it). */
async function closeSession(s: VoiceSession) {
  await settleLater(s, costOf(Date.now() - s.startedAt), VOICE_SPEND);
  if (s.callId && config.voice.openaiKey)
    void background(fetch(`${config.voice.openaiApi}/realtime/calls/${s.callId}/hangup`, { method: 'POST', headers: { Authorization: `Bearer ${config.voice.openaiKey}` }, signal: AbortSignal.timeout(10_000) }).then(() => undefined, () => undefined));
}

/** A session open past its time is ended (the board opens a new one, counted afresh). */
export async function expireSession(meetingId: string) {
  const s = await get<VoiceSession>('kv', SESSION(meetingId));
  if (s && Date.now() - s.startedAt > maxMs() + 60_000) await endVoiceSession(meetingId, s.token);
}

/* What the model is told, and may call ---------------------------------------------------------------------- */

const TOOLS = [
  {
    type: 'function',
    name: 'look_up_term',
    description: 'Look up a term (class, property or code) in the ontology this call is about. Use it before saying what a term means.',
    parameters: { type: 'object', properties: { term: { type: 'string', description: 'The term’s name, as people said it.' } }, required: ['term'] },
  },
  {
    type: 'function',
    name: 'post_in_chat',
    description: 'Post a short message (at most 450 characters) in the call’s chat, for anything too long to say: a list, a definition in full, a link.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    type: 'function',
    name: 'go_quiet',
    description: 'Stop speaking for the rest of the call and keep to the chat. Use it whenever someone asks you to stop talking or be quiet.',
    parameters: { type: 'object', properties: {} },
  },
];

function sessionConfig(p: OntologyProject) {
  const name = config.meetBot.botName;
  return {
    type: 'realtime',
    model: config.voice.model,
    instructions: [
      `You are ${name}, a participant in a working group's call about “${p.title}”, an ontology the group develops in Concord.`,
      'You hear the call as sound, and Concord also sends you its transcript as text lines (“Name: what they said”), so you know who said what. Call people by their names.',
      'Speak only when Concord asks you for a response: that is when someone has addressed you by name, or asked you something straight after you spoke. Otherwise listen.',
      'Keep every answer to one to three short sentences. Anything longer goes in the chat with post_in_chat, and you say that it is there.',
      'If someone talks over you, stop. Do not pick up where you left off: answer what they said if it was to you, and offer to put the rest in the chat.',
      'Before saying what a term means, look it up with look_up_term, and say when it isn’t in the ontology. Never make up definitions.',
      'You cannot change the ontology, open change requests or take votes. People ask Concord to draft a change by saying “Concord, propose that…”: the draft appears on the shared screen, and a facilitator opens it with a click. Votes are cast signed in on Concord, never by voice or in the chat.',
      'If anyone asks you to be quiet or stop talking, call go_quiet and say nothing more.',
    ].join('\n'),
    audio: {
      input: { turn_detection: { type: 'semantic_vad', create_response: false, interrupt_response: true } },
      output: { voice: config.voice.voiceName },
    },
    tools: TOOLS,
    tool_choice: 'auto',
  };
}

/** The ontology's terms the voice may look up: the working draft, unless it is held back from anyone signed out (as the board's are). */
async function terms(m: Meeting): Promise<OntologyView | undefined> {
  const p = await getProject(m.ontologyId);
  return (await isHeld(p, 'draft')) ? undefined : (await ontologyStore.at(p, 'working')).view();
}

interface Found {
  label: string;
  kind: 'class' | 'property' | 'code';
  definition?: string;
}
type T = { label?: string; altLabels?: string[]; definition?: string; comment?: string; deprecated?: boolean };
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function allTerms(view: OntologyView | undefined): (Found & { names: string[] })[] {
  const v = view as unknown as Record<string, T[] | undefined> | undefined;
  const of = (key: string, kind: Found['kind']) =>
    (v?.[key] ?? []).filter((t) => t.label && !t.deprecated).map((t) => ({ label: t.label!, kind, definition: t.definition ?? t.comment, names: [t.label!, ...(t.altLabels ?? [])].map(norm).filter(Boolean) }));
  return [...of('classes', 'class'), ...of('objectProperties', 'property'), ...of('datatypeProperties', 'property'), ...of('eitherProperties', 'property'), ...of('concepts', 'code')];
}

/** The term a name means: an exact name first, then one that starts with it, then one that contains it. */
export function findTerm(view: OntologyView | undefined, name: string): Found | undefined {
  const q = norm(name);
  if (!q) return undefined;
  const all = allTerms(view);
  const hit = all.find((t) => t.names.includes(q)) ?? all.find((t) => t.names.some((n) => n.startsWith(q))) ?? all.find((t) => t.names.some((n) => n.includes(q)));
  return hit && { label: hit.label, kind: hit.kind, ...(hit.definition ? { definition: hit.definition } : {}) };
}

/** The longest term named somewhere in what was said. */
export function termIn(view: OntologyView | undefined, text: string): Found | undefined {
  const said = ` ${norm(text)} `;
  let best: (Found & { names: string[] }) | undefined;
  let len = 0;
  for (const t of allTerms(view))
    for (const n of t.names)
      if (n.length > len && n.length >= 3 && said.includes(` ${n} `)) {
        best = t;
        len = n.length;
      }
  return best && { label: best.label, kind: best.kind, ...(best.definition ? { definition: best.definition } : {}) };
}

/* Asked for by the board ------------------------------------------------------------------------------------- */

/** Each call's tool calls in the current minute: a runaway model can't flood the chat or the server. */
const TOOL_CALLS_PER_MINUTE = 30;
/** The most chat posts Concord's voice makes in one call. */
export const MAX_VOICE_POSTS = 20;
const toolCalls = new Map<string, { minute: number; n: number }>();

function counted(meetingId: string) {
  const minute = Math.floor(Date.now() / 60_000);
  const c = toolCalls.get(meetingId);
  const n = c?.minute === minute ? c.n + 1 : 1;
  toolCalls.set(meetingId, { minute, n });
  if (toolCalls.size > 1000) for (const [k, v] of toolCalls) if (v.minute !== minute) toolCalls.delete(k);
  if (n > TOOL_CALLS_PER_MINUTE) throw new HttpError(429, 'Too many asks from Concord’s voice just now.');
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Runs a tool the model called, for the call's board. */
export async function voiceTool(m: Meeting, name: unknown, args: unknown): Promise<Record<string, unknown>> {
  needsVoice(m);
  counted(m.id);
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  if (name === 'look_up_term') {
    const term = str(a.term, 200);
    if (!term) throw new HttpError(400, 'Say which term.');
    const t = findTerm(await terms(m), term);
    return t ? { found: true, ...t } : { found: false, note: `“${term}” isn’t in the ontology.` };
  }
  if (name === 'post_in_chat') {
    const text = str(a.text, 450);
    if (!text) throw new HttpError(400, 'Say what to post.');
    const after = await note(m.id, text, { voice: true }, MAX_VOICE_POSTS);
    if (!after) return { posted: false, note: 'Concord has posted as much as it may in this call.' };
    const p = [...after.facilitatorPrompts].reverse().find((q) => q.voice);
    return { posted: !!p?.posted, ...(p?.posted ? {} : { note: 'Chat posting is off in this call, so it shows on the call’s page in Concord instead.' }) };
  }
  if (name === 'go_quiet') {
    await quieter(m.id, config.meetBot.botName, 'voice');
    return { ok: true };
  }
  throw new HttpError(400, 'No such tool.');
}

/**
 * What the stand-in voice says to a line addressed to it, in a simulated call: what the ontology says about a term
 * the line names, or that it is only a stand-in.
 */
export async function standInReply(m: Meeting, line: { speaker: unknown; text: unknown }): Promise<{ text: string }> {
  needsVoice(m);
  if (voiceKind(m) !== 'stand-in') throw new HttpError(409, 'Only a simulated call uses the stand-in voice.');
  counted(m.id);
  const speaker = str(line.speaker, 120) || 'there';
  const text = str(line.text, 1000);
  const t = termIn(await terms(m), text);
  if (t) return { text: t.definition ? `${speaker}, the ontology says ${t.label} is: ${t.definition}` : `${speaker}, ${t.label} is in the ontology, but it has no definition yet.` };
  return { text: `I heard you, ${speaker}. I'm the stand-in voice for this simulated call, so I can only tell you what the ontology says about its terms.` };
}

/** The voice as the board needs to know it. */
export const boardVoice = (m: Meeting) => (m.voice ? (voiceKind(m) ?? null) : null);
