import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import { isIP } from 'node:net';
import type { Meeting, OntologyProject, TranscriptLine, User, WrittenKind } from '@concord/shared';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { detached, get, HttpError, put, remove, transaction } from '../db.js';
import { newToken } from '../ids.js';
import { keepAlive } from '../keepAlive.js';
import type { RelayAnswer, RelayOptions, RelayReport } from '../irc/relay.mjs';
import { CHANNEL, NICK } from '../irc/relay.mjs';
import { analyseMeeting, canFacilitate, emit, getMeeting, listMeetings, meetingLock, newMeeting, requireFacilitator, saveMeeting, simulationRunning, tellCall } from './meetings.js';
import { logActivity } from './users.js';
import { getProject } from './ontologies.js';
import { meetingMinutes, minutedItems, parseIrcEvents, scribeCommand, tookPart } from './w3cMinutes.js';
import * as scribe from './ircScribe.js';
import { llm } from '../llm/provider.js';
import { ontologyStore } from './ontologyStore.js';

/**
 * Concord listening to a group's IRC channel during a call (docs/w3c-minutes.md, "Listening to the IRC channel").
 *
 * A facilitator starts it; a relay (irc/relay.mjs) holds the connection and reports what is said every couple of
 * seconds. Every decision is made here, in Concord's answer to a report: leave, change nick, or say a line. The relay
 * runs inside this server (a long-running process) or, on Vercel, in a Vercel Sandbox started for the call. A sandbox
 * lives at most IRC_SANDBOX_MAX_MINUTES, so a longer call is handed over: a second relay joins as concord_, the first
 * leaves, and the second takes the nick back. Lines both heard are kept once.
 *
 * Listening never writes minutes into the channel: it says once who it is, and leaves when anyone asks. Writing them
 * (mode 'scribe', for a call Concord's bot is in) is ircScribe.ts: this module hands its lines to the relay and keeps
 * what the relay says it said.
 *
 * Two kinds of call follow a channel. One that only follows it (source 'irc', started from the Meetings page) ends
 * when Concord leaves. One Concord's bot is in (a Meet call, or a simulated one) can read the channel as well
 * ("attached"): leaving the channel doesn't end the call, and when the call ends what was typed is merged with what
 * was said (mergeIntoCall), so the minutes hold both.
 */

/** A call is followed for at most this long. */
const MAX_CALL_MS = 4 * 3600_000;
/** With nothing said in the channel for this long, Concord leaves. */
const QUIET_MS = 20 * 60_000;
/** A relay that hasn't reported for this long is taken to be gone (it reports every 2 seconds). */
const LOST_MS = 90_000;
/** How long one relay may run: a sandbox's limit, or (in this server) none unless the operator sets one. */
const lifetime = () => (config.irc.runner === 'vercel-sandbox' ? config.irc.sandboxMaxMs : config.irc.relayMaxMs);
/** How long a relay runs before it leaves by itself (its limit, a little before it; or the longest call). Reaching it is no lost connection. */
const relayMaxMs = () => {
  const limit = lifetime();
  return limit ? limit - Math.min(30_000, limit / 8) : MAX_CALL_MS + 60_000;
};
/** A relay with a limit hands over this long before it: five minutes, or a quarter of a short limit. */
const handoverLead = (limit: number) => Math.min(5 * 60_000, limit / 4);
/** A line both relays heard during a handover arrives twice, a moment apart: kept once. */
const SAME_LINE_MS = 15_000;
const MAX_LOG = 20_000;
const MAX_BATCH = 1000;
/** A relay's last report carries all it still holds (irc/relay.mjs MAX_HELD). */
const MAX_HELD = 5000;
/** A relay that only reports "still here" is written down at most this often. */
const HEARTBEAT_WRITE_MS = 15_000;
/** Asking a relay to take the plain nick back: at most this many times, this far apart (someone may hold it). */
const NICK_ASKS = 3;
const NICK_ASK_GAP_MS = 60_000;
/** A handover is tried at most this many times per relay limit, this far apart. */
const HANDOVER_TRIES = 3;
/** A connection lost in the middle of a call (the network, the server restarting) is replaced this often at most, after a pause that doubles each time. */
const RECONNECTS = 5;
const reconnectDelay = (n: number) => Math.min(60_000, 5_000 * 2 ** n);
const HANDOVER_GAP_MS = 60_000;

type Relay = {
  id: string;
  keyHash: string;
  nick: string;
  startedAt: number;
  lastReportAt?: number;
  joined?: boolean;
  /** Told to leave, and why. */
  leaving?: string;
  gone?: boolean;
  /** Started to take over from another relay. */
  successor?: boolean;
  /** The sandbox it runs in (Vercel), to stop it. */
  sandbox?: string;
  /** How often, and when last, it was asked to take the plain nick back. */
  nickAsks?: number;
  nickAskedAt?: number;
  /** What its reports say it can do (irc/relay.mjs RELAY_VERSION): 2 can write lines it acknowledges. */
  v?: number;
  /** When it was told to leave for a handover: it is let go once it has said what it was given, or after a while. */
  leavingAt?: number;
  /** A reconnect waiting out its delay, not started yet: a stop meanwhile drops it, and it starts only if nothing has. */
  pending?: boolean;
};
/**
 * A line heard, by which relay, and which other relays have also reported it (so each copy is dropped once). In an
 * attached call, `at` is how many spoken lines came before it: clocks can't interleave the two (a simulated call's
 * times are made up, and Recall's can be missing).
 */
type Heard = { t: number; nick: string; text: string; by?: string; alsoBy?: string[]; at?: number; /** A line Concord wrote, and what kind. */ ours?: scribe.SlotKind; /** Who clicked for it. */ for?: string; /** Put in, but not known to have reached the channel. */ unsaid?: boolean };
type IrcRecord = {
  id: string;
  meetingId: string;
  ontologyTitle: string;
  relays: Relay[];
  /** Why the call should end: set once, and every relay is then told to leave. */
  stop?: string;
  introduced?: boolean;
  log: Heard[];
  lastLineAt?: number;
  startedAt: number;
  /** When Concord last started reading the channel (an attached call can read it again): the four-hour limit counts from then. */
  readingSince?: number;
  /** Handovers tried (a successor started), and when last: a successor that can't join isn't retried every report. */
  handovers?: number;
  handoverAt?: number;
  /** Times a lost connection was replaced by a new one during this call (RECONNECTS at most). */
  reconnects?: number;
  /** While Concord writes the minutes (ircScribe.ts). */
  scribe?: scribe.ScribeRecord;
};

const KV = (meetingId: string) => `irc:${meetingId}`;
const hash = (key: string) => createHash('sha256').update(key).digest('hex');
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const readRecord = (meetingId: string) => get<IrcRecord>('kv', KV(meetingId));
const live = (r: Relay) => !r.gone;
/** A call that only follows the channel, and ends when Concord leaves it (rather than one its bot is in). */
export const standalone = (m: Pick<Meeting, 'source'>) => m.source === 'irc';
/** A call's lines that were said, not typed in the channel. */
const spoken = (m: Meeting) => m.transcript.filter((l) => l.from !== 'irc');
const CLAIM = (channel: string) => `irc-channel:${config.irc.server.host}/${channel.toLowerCase()}`;
type ChannelClaim = { id: string; meetingId: string; ontologyId?: string; /** A call still being set up holds the channel until then. */ until?: number };


/** An owner or steward sets the channel the group minutes its calls in; empty clears it. */
export function cleanChannel(value: unknown): string | undefined {
  if (value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'The IRC channel must be text, such as #dpvcg.');
  const v = value.trim();
  if (!v) return undefined;
  const c = v.startsWith('#') ? v : `#${v}`;
  if (!CHANNEL.test(c)) throw new HttpError(400, 'That isn’t an IRC channel name Concord can join. Use # followed by letters, digits, dots, dashes or underscores, such as #dpvcg.');
  return c;
}

const DOCS = 'https://github.com/standards-concord/standards-concord/blob/main/docs/w3c-minutes.md#listening-to-the-irc-channel';
const intro = (title: string) =>
  `Concord is listening here to keep the minutes of this call in the “${title.slice(0, 80)}” space in Concord. It only listens, and won’t write anything else here. To make it leave, say: ${config.irc.nick}, bye. More: ${DOCS}`;

/**
 * "concord, bye" (or leave, go away, quit, part) asks Concord to leave; "concord, stop" (or pause, off the record) to
 * stop writing, and in a call where it only listens, to leave. Said to Concord by anyone in the channel; "concord"
 * always works.
 */
export function channelAsk(text: string, nicks: string[]): 'stop' | 'leave' | undefined {
  const t = text.trim().toLowerCase();
  for (const n of [...nicks, 'concord']) {
    const nick = n.toLowerCase().replace(/_+$/, '').replace(/[\\[\]{}^|`-]/g, '\\$&');
    const m = new RegExp(`^${nick}_*\\s*[:,]?\\s+(bye|leave|go away|quit|part|stop|pause|off the record)\\b`).exec(t);
    if (m) return ['stop', 'pause', 'off the record'].includes(m[1]) ? 'stop' : 'leave';
  }
  return undefined;
}

/* ------------------------------------------------------------------------------------------------ starting */

/** A facilitator has Concord listen to the group's channel now: a new live call that follows the channel. */
export async function startListening(project: OntologyProject, user: User, title?: string): Promise<Meeting> {
  await requireFacilitator({ ontologyId: project.id }, user, 'have Concord listen to the IRC channel');
  if (!config.irc.enabled) throw new HttpError(409, 'Listening to IRC channels isn’t switched on on this Concord server yet.');
  const channel = channelFor(project);
  let already = (await listMeetings(project.id)).find((m) => m.source === 'irc' && m.status === 'live');
  // One that lost its connection and nobody has opened since is ended now (written up in the background), rather than
  // block a new one.
  if (already) {
    const now = await checkLost(already, { wait: false });
    if (now.status !== 'live' || now.irc?.state === 'stopped' || now.irc?.state === 'error') already = undefined;
  }
  if (already) throw new HttpError(409, `Concord is already listening in ${already.irc?.channel ?? channel}. Stop that first.`);
  await takeChannel(channel, undefined);
  const name = typeof title === 'string' && title.trim() ? title.trim().slice(0, 200) : `Call in ${channel}`;
  const m = await newMeeting(project, user, name, 'irc', {
    status: 'live',
    heldOn: clock.iso().slice(0, 10),
    irc: { channel, server: config.irc.server.host, state: 'starting', startedBy: user.id, startedAt: clock.iso() },
  });
  const key = newToken();
  const relay: Relay = { id: newToken().slice(4, 16), keyHash: hash(key), nick: config.irc.nick, startedAt: Date.now() };
  await put('kv', { id: KV(m.id), meetingId: m.id, ontologyTitle: project.title, relays: [relay], log: [], startedAt: Date.now() } satisfies IrcRecord);
  await claimChannel(channel, m);
  await logActivity({ ontologyId: project.id, actorId: user.id, type: 'meeting.irc', message: `had Concord listen to ${channel}`, link: `/o/${project.id}/meetings/${m.id}` });
  try {
    await launch(m.id, relay, key, channel);
  } catch (err) {
    return await failed(m.id, `Concord couldn’t connect to ${config.irc.server.host}: ${(err as Error).message}`);
  }
  return await getMeeting(m.id);
}

/** The group's channel, if Concord may join it from here. */
function channelFor(project: OntologyProject): string {
  const channel = project.ircChannel;
  if (!channel) throw new HttpError(409, 'Set the group’s IRC channel first, on the Meetings page.');
  if (config.irc.approval === 'admin' && project.ircAllowed?.channel.toLowerCase() !== channel.toLowerCase())
    throw new HttpError(409, `A Concord administrator must allow ${channel} for this group before Concord joins it.`);
  // A sandbox's allow-list matches a name by the TLS server name, so a plain connection can only go to an address.
  if (config.irc.runner === 'vercel-sandbox' && !config.irc.server.secure && !isIP(config.irc.server.host))
    throw new HttpError(409, 'From a Vercel Sandbox Concord can only reach an IRC server over TLS (ircs://). Change IRC_SERVER.');
  return channel;
}

/** A live call with speech to put the channel beside: Concord's bot booked and in it, or a simulated call still running. */
const hasSpeech = (m: Meeting) =>
  m.status === 'live' && m.irc?.merged === undefined &&
  (m.source === 'simulation' ? simulationRunning(m) : !!m.bot && m.bot.provider === 'recall' && m.bot.phase === 'booked' && ['joining', 'in-call'].includes(m.bot.status));

/** Whether Concord is (or is about to be) in a call's channel. */
const inChannel = (m: Meeting | undefined) => !!m && m.status === 'live' && !!m.irc && ['starting', 'listening', 'stopping'].includes(m.irc.state);

/**
 * One Concord per channel across this server, whichever group asks: two would be two bots saying who they are. The
 * check and the claim are one transaction, so two groups starting at the same moment can't both have it. A call not
 * created yet (`meetingId` undefined) holds it for a minute, until `claimChannel` names the call.
 */
async function takeChannel(channel: string, meetingId: string | undefined): Promise<void> {
  await transaction(async () => {
    const claim = await get<ChannelClaim>('kv', CLAIM(channel));
    if (claim && claim.meetingId !== meetingId) {
      if (claim.until && claim.until > Date.now()) throw new HttpError(409, `Concord is already joining ${channel} for another call. Try again in a minute.`);
      const other = claim.until ? undefined : await get<Meeting>('meetings', claim.meetingId);
      // One that lost its connection and nobody has opened since is ended now, rather than block this one.
      if (inChannel(other) && inChannel(await checkLost(other!, { wait: false }))) throw new HttpError(409, `Concord is already in ${channel} for another call. Stop that first.`);
    }
    await put('kv', { id: CLAIM(channel), meetingId: meetingId ?? `pending:${newToken()}`, ...(meetingId ? {} : { until: Date.now() + 60_000 }) } satisfies ChannelClaim);
  });
}
async function claimChannel(channel: string, m: Meeting) {
  await put('kv', { id: CLAIM(channel), meetingId: m.id, ontologyId: m.ontologyId } satisfies ChannelClaim);
}

/**
 * A facilitator has Concord read the group's channel during a live call its bot is in (or a simulated call): what is
 * typed there shows with the call, and when the call ends it is merged with what was said. Concord only listens.
 */
export async function attachChannel(meetingId: string, user: User, mode: unknown, acknowledged?: unknown): Promise<Meeting> {
  const m0 = await getMeeting(meetingId);
  await requireFacilitator(m0, user, 'have Concord read the IRC channel during');
  if (!config.irc.enabled) throw new HttpError(409, 'Listening to IRC channels isn’t switched on on this Concord server yet.');
  if (mode !== undefined && mode !== 'listen' && mode !== 'scribe') throw new HttpError(400, 'Concord can listen in the channel, or write the minutes there.');
  const writing = mode === 'scribe';
  if (standalone(m0)) throw new HttpError(409, writing ? 'This call only follows the channel: there is no speech for Concord to summarise.' : 'This call already follows the channel.');
  if (m0.status !== 'live') throw new HttpError(409, 'Concord can read the channel only while the call is on.');
  if (!hasSpeech(m0)) throw new HttpError(409, 'Concord’s bot isn’t in this call, so there is nothing to put the channel beside. Start listening from the Meetings page instead.');
  if (writing) await refuseScribe(m0, user, acknowledged);
  if (inChannel(m0)) {
    if (!writing || scribe.scribing(m0)) return m0;
    return await switchToScribe(meetingId, user);
  }
  const project = await getProject(m0.ontologyId);
  if (!project) throw new HttpError(404, 'Ontology not found');
  const channel = channelFor(project);
  await takeChannel(channel, meetingId);
  const key = newToken();
  const relay: Relay = { id: newToken().slice(4, 16), keyHash: hash(key), nick: config.irc.nick, startedAt: Date.now() };
  const m = await meetingLock(meetingId, async () => {
    const x = await getMeeting(meetingId);
    // Checked again on the latest copy: the call may be ending (its bot released, its channel being merged).
    if (!hasSpeech(x)) throw new HttpError(409, 'The call is ending, so Concord won’t join the channel for it.');
    if (inChannel(x)) return undefined;
    const old = await readRecord(meetingId);
    let sc: scribe.ScribeRecord | undefined;
    if (writing) {
      sc = scribe.newScribe(spoken(x).length);
      scribe.introduce(sc, user.name);
    }
    // Read again after leaving: what was heard before is kept, and the new relay's lines follow it.
    await put('kv', { id: KV(meetingId), meetingId, ontologyTitle: project.title, relays: [...(old?.relays ?? []).map((r) => ({ ...r, gone: true })), relay], log: old?.log ?? [], startedAt: old?.startedAt ?? Date.now(), readingSince: Date.now(), ...(sc && { scribe: sc }) } satisfies IrcRecord);
    x.irc = {
      channel, server: config.irc.server.host, state: 'starting', startedBy: user.id, startedAt: clock.iso(), attached: true,
      ...(writing ? { mode: 'scribe' as const, scribe: { state: 'starting' as const, switchedOnBy: user.id, switchedOnAt: clock.iso(), written: 0, skipped: 0 } } : { mode: 'listen' as const }),
    };
    return saveMeeting(x);
  });
  if (!m) return await getMeeting(meetingId);
  await claimChannel(channel, m);
  emit(m, { type: 'meeting', meeting: m });
  await logActivity({ ontologyId: m.ontologyId, actorId: user.id, type: 'meeting.irc', message: writing ? `had Concord write the minutes of “${m.title}” in ${channel}` : `had Concord read ${channel} during “${m.title}”`, link: `/o/${m.ontologyId}/meetings/${m.id}` });
  try {
    await launch(meetingId, relay, key, channel);
  } catch (err) {
    return await failed(meetingId, `Concord couldn’t connect to ${config.irc.server.host}: ${(err as Error).message}`);
  }
  if (writing) await tellCallOnce(meetingId, await getMeeting(meetingId));
  return await getMeeting(meetingId);
}

/** A platform administrator allows (or no longer allows) Concord in a group's channel. */
export async function allowChannel(project: OntologyProject, user: User, channel: unknown): Promise<OntologyProject> {
  if (!user.isPlatformAdmin) throw new HttpError(403, 'Only a Concord administrator can allow an IRC channel.');
  const c = cleanChannel(channel);
  const before = project.ircAllowed?.channel;
  if (c) project.ircAllowed = { channel: c, by: user.id, at: clock.iso() };
  else delete project.ircAllowed;
  // A Concord already there for the group leaves: it is no longer allowed.
  if (before && before.toLowerCase() !== c?.toLowerCase() && config.irc.approval === 'admin') await leaveFor(before, project.id, `${user.name} no longer allows Concord in ${before}.`);
  await logActivity({ ontologyId: project.id, actorId: user.id, type: 'ontology.updated', message: c ? `allowed Concord in ${c}` : 'no longer allows Concord in the group’s IRC channel', link: `/o/${project.id}/meetings` });
  return project;
}

/** Has Concord leave a channel it is in for one of the group's calls, at its relay's next report. */
async function leaveFor(channel: string, ontologyId: string, why: string) {
  const claim = await get<ChannelClaim>('kv', CLAIM(channel));
  if (!claim || claim.ontologyId !== ontologyId) return;
  await meetingLock(claim.meetingId, async () => {
    const x = await get<Meeting>('meetings', claim.meetingId);
    const rec = await readRecord(claim.meetingId);
    if (!x || !inChannel(x) || !rec) return;
    rec.stop ??= why;
    await put('kv', rec);
    x.irc = { ...x.irc!, state: 'stopping', stopReason: x.irc!.stopReason ?? why };
    emit(await saveMeeting(x), { type: 'meeting', meeting: x });
  });
}

async function failed(meetingId: string, error: string) {
  const m = await meetingLock(meetingId, async () => {
    const x = await getMeeting(meetingId);
    const rec = await readRecord(meetingId);
    if (rec) {
      rec.stop ??= error;
      for (const r of rec.relays) r.gone = true;
      await put('kv', rec);
    }
    if (x.irc && x.status === 'live') x.irc = { ...x.irc, state: 'error', error, stoppedAt: clock.iso(), stopReason: error };
    return saveMeeting(x);
  });
  emit(m, { type: 'meeting', meeting: m });
  // A call Concord's bot is in goes on without the channel.
  return standalone(m) ? await finish(meetingId) : m;
}

/* ------------------------------------------------------------------------------------------------ relays */

/** For the tests: a relay started inside this server, so a test can wait for it to leave. */
export const running = new Map<string, Promise<string>>();

async function launch(meetingId: string, relay: Relay, key: string, channel: string) {
  const rec = await readRecord(meetingId);
  const { host, port, secure } = config.irc.server;
  const settings = {
    host,
    port,
    secure,
    channel,
    nick: relay.nick,
    realname: `Concord, ${rec?.scribe ? 'taking notes' : 'listening'} for ${(rec?.ontologyTitle ?? 'a group').slice(0, 60)}`,
    quitMessage: 'Concord has stopped listening',
    sayGapMs: config.irc.sayGapMs,
    maxMs: relayMaxMs(),
  };
  if (config.irc.runner === 'in-process') {
    const { runRelay } = await import('../irc/relay.mjs');
    const opts: RelayOptions = { ...settings, report: (r) => relayReport(meetingId, key, r), log: (s) => console.warn(`[irc relay] ${s}`) };
    const run = runRelay(opts).catch((err: Error) => `error: ${err.message}`);
    running.set(relay.id, run);
    void run.then(async (why) => {
      running.delete(relay.id);
      // The relay ended without saying so (it crashed or lost its connection before a last report).
      await relayReport(meetingId, key, { lines: [], events: why.startsWith('error') ? [{ type: 'error', error: why.slice(7) }] : [], nick: relay.nick, joined: false, ageMs: 0, final: true }).catch(() => undefined);
    });
    return;
  }
  // A Vercel Sandbox: on Vercel the SDK signs in with the deployment's own OIDC token, so there is no key to keep.
  const { Sandbox } = await import('@vercel/sandbox');
  const report = new URL(`/api/irc/relay/${encodeURIComponent(meetingId)}`, config.publicUrl);
  const ip = isIP(host.replace(/^\[|\]$/g, ''));
  // Vercel's own image, which has Node.
  const sandbox = await Sandbox.create({
    timeout: config.irc.sandboxMaxMs,
    resources: { vcpus: 1 },
    // It may reach the IRC server and Concord, and nothing else.
    networkPolicy: ip
      ? { allow: [report.hostname], subnets: { allow: [`${host}/${ip === 6 ? 128 : 32}`] } }
      : { allow: [host, report.hostname] },
    tags: { purpose: 'concord-irc', meeting: meetingId },
    // Nothing in it is worth keeping: without this, Vercel keeps a snapshot of every one.
    persistent: false,
  });
  try {
    await sandbox.writeFiles([{ path: 'relay.mjs', content: await fs.readFile(new URL('../irc/relay.mjs', import.meta.url)) }]);
    await sandbox.runCommand({ cmd: 'node', args: ['relay.mjs'], env: { CONCORD_RELAY: JSON.stringify({ ...settings, reportUrl: report.href, key }) }, detached: true });
  } catch (err) {
    await sandbox.stop().catch(() => undefined);
    throw err;
  }
  await meetingLock(meetingId, async () => {
    const r = await readRecord(meetingId);
    const mine = r?.relays.find((x) => x.id === relay.id);
    if (r && mine) {
      mine.sandbox = sandbox.name;
      await put('kv', r);
    }
  });
}

/** Stops a relay's sandbox, if it has one. Best effort: it also stops itself, at the latest at its time limit. */
async function stopSandbox(relay: Relay) {
  if (!relay.sandbox || config.irc.runner !== 'vercel-sandbox') return;
  const { Sandbox } = await import('@vercel/sandbox');
  await (await Sandbox.get({ name: relay.sandbox })).stop().catch(() => undefined);
}

/**
 * A relay's report (every couple of seconds): what was said, and what happened to its connection. The answer tells it
 * what to do. The key is the relay's own, made when it was started; only its hash is kept.
 */
export async function relayReport(meetingId: string, key: string | undefined, body: RelayReport): Promise<RelayAnswer> {
  if (!key) throw new HttpError(401, 'No relay key');
  const kh = hash(key);
  // Checked before taking the call's lock, so a stranger's requests cost a read and no more.
  const known = await readRecord(meetingId);
  if (!known?.relays.some((r) => sameHash(r.keyHash, kh))) throw new HttpError(401, 'Not a relay of this call');
  let successor: { relay: Relay; key: string; channel: string } | undefined;
  let reconnect: { relay: Relay; key: string; channel: string; after: number } | undefined;
  let endedSandbox: Relay | undefined;
  let runs: scribe.Run[] = [];
  let ended = false;
  let changed = false;
  const answer: RelayAnswer = {};
  const m = await meetingLock(meetingId, async () => {
    const rec = await readRecord(meetingId);
    const relay = rec?.relays.find((r) => sameHash(r.keyHash, kh));
    if (!rec || !relay) throw new HttpError(401, 'Not a relay of this call');
    // What the record looked like, leaving out the parts every report changes, to write it only when needed.
    const shape = () => JSON.stringify({ ...rec, log: rec.log.length, relays: rec.relays.map((r) => ({ ...r, lastReportAt: 0 })) });
    const before = shape();
    const lastWritten = relay.lastReportAt ?? 0;
    // A twin line's mark (alsoBy) isn't in shape(): kept here so it is written.
    let marked = false;
    const found = await get<Meeting>('meetings', meetingId);
    if (!found) {
      // The call was deleted while Concord was listening.
      relay.gone = true;
      await put('kv', rec);
      answer.stop = 'The call was deleted.';
      return undefined;
    }
    const x = found;
    const now = Date.now();
    relay.lastReportAt = now;
    // A relay Concord already counts as gone (it was silent too long, or the call ended without it) is told to leave,
    // and nothing it heard or did is taken.
    const wasGone = !!relay.gone;
    if (typeof body?.nick === 'string' && NICK.test(body.nick)) relay.nick = body.nick;
    if (Number.isInteger(body?.v)) relay.v = body.v;
    if (x.status !== 'live' || !x.irc) rec.stop ??= 'The call has ended.';
    const sc = rec.scribe;
    // What the relay says it said, whatever else (even from a relay counted as gone: what it said is true), until the
    // call's log is merged: kept in the log in its place, for the minutes.
    if (sc && x.irc?.merged === undefined) {
      const before = spoken(x).length;
      for (const s of scribe.acknowledge(sc, x, body?.said, now)) {
        rec.log.push({ t: s.saidAt ?? now, nick: relay.nick, text: s.line ?? s.text ?? '', by: relay.id, at: before, ours: s.kind, ...(s.by && { for: s.by }) });
        changed = true;
      }
    }

    for (const e of !wasGone && Array.isArray(body?.events) ? body.events.slice(0, 20) : []) {
      if (e?.type === 'joined' && !relay.joined) {
        relay.joined = true;
        if (relay.successor) {
          for (const r of rec.relays) if (r !== relay && live(r)) r.leaving ??= 'handover';
          // It worked: the next relay's limit gets its own tries, with no wait carried over.
          rec.handovers = 0;
          rec.handoverAt = undefined;
        }
        if (x.irc && x.irc.state === 'starting') {
          x.irc = { ...x.irc, state: 'listening', joinedAt: clock.iso(), nick: relay.nick };
          changed = true;
        }
        if (scribe.scribing(x) && x.irc.scribe.state === 'starting' && (relay.v ?? 1) >= 2) {
          x.irc = { ...x.irc, scribe: { ...x.irc.scribe, state: 'writing' } };
          changed = true;
        }
      } else if (e?.type === 'error' && typeof e.error === 'string') {
        // A successor that can't join leaves the first relay to carry on until its own limit.
        if (!rec.relays.some((r) => r !== relay && live(r) && r.joined) && x.irc) {
          x.irc = { ...x.irc, error: e.error.slice(0, 300) };
          changed = true;
        }
      } else if (e?.type === 'kicked') {
        rec.stop ??= `Removed from the channel by ${String(e.by).slice(0, 40)}.`;
      }
    }

    // What was said, once: during a handover both relays hear it. Only a live call takes lines.
    const lines = !wasGone && x.status === 'live' && Array.isArray(body?.lines) ? body.lines.slice(0, body.final === true ? MAX_HELD : MAX_BATCH) : [];
    const ourNicks = rec.relays.filter(live).map((r) => r.nick);
    const recent = rec.log.slice(-400);
    for (const l of lines) {
      if (!l || typeof l.text !== 'string' || typeof l.nick !== 'string' || !Number.isFinite(l.t)) continue;
      const heard: Heard = { t: Math.min(Math.max(l.t, rec.startedAt), now), nick: l.nick.slice(0, 40), text: l.text.slice(0, 4000), by: relay.id };
      if (ourNicks.includes(heard.nick)) continue; // its own words (the introduction)
      // The same line another relay already passed on, and that this relay hasn't matched yet: one line, heard twice.
      // The same person saying the same thing twice (q+, +1) reaches one relay twice, and is kept twice.
      const twin = recent.find((h) => h.by !== relay.id && !h.alsoBy?.includes(relay.id) && h.nick === heard.nick && h.text === heard.text && Math.abs(h.t - heard.t) < SAME_LINE_MS);
      if (twin) {
        twin.alsoBy = [...(twin.alsoBy ?? []), relay.id];
        marked = true;
        continue;
      }
      if (rec.log.length >= MAX_LOG) {
        rec.stop ??= 'The call reached the most Concord keeps from one channel.';
        break;
      }
      rec.log.push(heard);
      recent.push(heard);
      rec.lastLineAt = heard.t;
      let line: TranscriptLine;
      if (standalone(x)) line = { t: Math.round((heard.t - rec.startedAt) / 1000), speaker: heard.nick, text: heard.text };
      else {
        // Beside what is said: after the spoken lines so far, at the time of the last of them.
        const said = spoken(x);
        heard.at = said.length;
        line = { t: said[said.length - 1]?.t ?? 0, speaker: heard.nick, text: heard.text, from: 'irc' };
      }
      x.transcript.push(line);
      // A call Concord's bot is in ends by itself when nobody has spoken for a while (meetBot.ts): typing in the
      // channel, which carries on after calls, doesn't keep it going.
      if (standalone(x)) x.lastLineAt = now;
      changed = true;
      const ask = channelAsk(heard.text, ourNicks);
      if (ask === 'stop' && sc && scribe.scribing(x)) {
        // Writing stops; Concord stays to listen.
        if (x.irc.scribe.state === 'writing' || x.irc.scribe.state === 'starting')
          scribe.pause(sc, x, `Asked to stop by ${heard.nick} in the channel`, { notice: `Concord has stopped taking notes (asked by ${heard.nick}). It is still listening; say ${config.irc.nick}, bye to make it leave.` });
      } else if (ask) rec.stop ??= `Asked to leave in the channel by ${heard.nick}.`;
      else if (sc) scribe.heardInChannel(sc, x, heard, now, (t, n) => scribeCommand(t, n, ourNicks));
    }
    // Only while Concord is in the channel and staying: once it leaves, nothing said is summarised.
    if (sc && !wasGone && x.status === 'live' && inChannel(x) && !rec.stop) {
      // What was said in the call since, then the clock: quiet turns close, slow summaries are skipped.
      catchUp(sc, x, now);
      scribe.tick(sc, x, now, (id) => !rec.relays.some((r) => r.id === id && live(r)));
      runs = scribe.planRuns(sc, now);
    }
    // The minutes are worked out once, when the call ends (finish): corrections (s/old/new/) can change any line.

    if (now - (rec.readingSince ?? rec.startedAt) > MAX_CALL_MS) rec.stop ??= 'Concord follows a call for four hours at most.';
    // A call Concord's bot is in has speech to follow: a quiet channel is no reason to leave it.
    if (standalone(x) && now - (rec.lastLineAt ?? rec.startedAt) > QUIET_MS) rec.stop ??= 'The channel went quiet.';

    // A relay with a time limit (a sandbox) is handed over before it, by starting the next one while it still listens.
    const limit = lifetime();
    if (
      limit && !wasGone && !rec.stop && relay.joined && !relay.leaving && body?.final !== true &&
      now - relay.startedAt > limit - handoverLead(limit) && !rec.relays.some((r) => r !== relay && live(r)) && x.irc &&
      // One that failed (the channel closed to new joins, a ban, no sandbox to be had) is tried again a minute later,
      // a few times at most; the relay otherwise carries on to its own limit.
      (rec.handovers ?? 0) < HANDOVER_TRIES && now - (rec.handoverAt ?? 0) >= HANDOVER_GAP_MS
    ) {
      rec.handovers = (rec.handovers ?? 0) + 1;
      rec.handoverAt = now;
      const k = newToken();
      const next: Relay = { id: newToken().slice(4, 16), keyHash: hash(k), nick: `${config.irc.nick}_`, startedAt: now, successor: true };
      rec.relays.push(next);
      successor = { relay: next, key: k, channel: x.irc.channel };
    }

    if (body?.final) {
      // What it was given and didn't say goes to the next relay (a handover), or nowhere (the call is ending).
      // A report made up for a relay that crashed carries no acknowledgements: its lines may have gone out, so they
      // are left for the clock to mark as maybe said.
      if (sc && !wasGone && Array.isArray(body?.said)) scribe.relayLeft(sc, relay.id);
      relay.gone = true;
      if (relay.sandbox) endedSandbox = { ...relay };
    }
    // Relays that stopped reporting are gone: their sandbox ended, or the connection did.
    for (const r of rec.relays) if (live(r) && r !== relay && now - (r.lastReportAt ?? r.startedAt) > LOST_MS) r.gone = true;

    if (wasGone) {
      if (body?.final !== true) answer.stop = rec.stop ?? 'Concord has stopped listening.';
    } else if (!relay.gone) {
      const why = rec.stop ?? relay.leaving;
      if (why === 'handover') relay.leavingAt ??= now;
      // A relay handing over first says what it was given (for 20 seconds at most), so no line is said twice or lost.
      if (why === 'handover' && !rec.stop && scribe.owes(sc, relay.id) && now - (relay.leavingAt ?? now) < HANDOVER_SAY_MS) {
        /* not yet */
      } else if (why) answer.stop = why === 'handover' ? 'Handing over to a fresh connection' : why;
      else {
        // The one relay left takes the plain nick back once the one it took over from has gone.
        // Asked a few times at most, a minute apart: someone else may hold it, and then it stays as it is.
        if (
          relay.nick !== config.irc.nick && relay.joined && !rec.relays.some((r) => r !== relay && live(r)) &&
          (relay.nickAsks ?? 0) < NICK_ASKS && now - (relay.nickAskedAt ?? 0) >= NICK_ASK_GAP_MS
        ) {
          answer.nick = config.irc.nick;
          relay.nickAsks = (relay.nickAsks ?? 0) + 1;
          relay.nickAskedAt = now;
        }
        if (!rec.introduced && relay.joined && !relay.successor && !scribe.scribing(x)) {
          rec.introduced = true;
          answer.say = [intro(rec.ontologyTitle)];
        }
        // Lines for the minutes go only to the writer: the oldest relay that is in the channel, not leaving, and new
        // enough to say which lines it said.
        if (sc && scribe.scribing(x) && writer(rec, now) === relay) {
          scribe.writingAs(sc, relay.nick, now);
          const lines = scribe.handOut(sc, relay.id, (id) => rec.relays.some((r) => r.id === id && live(r)));
          if (lines.length) answer.say = [...(answer.say ?? []), ...lines];
        }
      }
    }
    // The nick the page shows is the one relay listening (during a handover, the one not leaving).
    if (x.irc && relay.joined && x.irc.nick !== relay.nick && !relay.leaving && !relay.gone && !rec.relays.some((r) => r !== relay && live(r) && r.joined && !r.leaving)) {
      x.irc = { ...x.irc, nick: relay.nick };
      changed = true;
    }
    if (rec.stop && x.irc && x.irc.state !== 'stopping' && x.irc.state !== 'stopped' && x.irc.state !== 'error') {
      x.irc = { ...x.irc, state: 'stopping', stopReason: rec.stop };
      changed = true;
    }
    // The last connection was lost without anyone asking Concord to leave, after it had been in the channel: a new one
    // takes its place, a few times a call, so a dropped network doesn't end the notes. A relay told to leave, removed
    // from the channel or out of tries ends as before.
    if (
      !rec.relays.some(live) && x.status === 'live' && x.irc && inChannel(x) && x.irc.joinedAt && !rec.stop &&
      body?.final === true && !relay.leaving && (rec.reconnects ?? 0) < RECONNECTS && now - relay.startedAt < relayMaxMs() - 5_000
    ) {
      const k = newToken();
      const after = reconnectDelay(rec.reconnects ?? 0);
      // Started when it will be, so it doesn't count as lost while it waits.
      const next: Relay = { id: newToken().slice(4, 16), keyHash: hash(k), nick: config.irc.nick, startedAt: now + after, successor: true, pending: true };
      rec.relays.push(next);
      reconnect = { relay: next, key: k, channel: x.irc.channel, after };
      rec.reconnects = (rec.reconnects ?? 0) + 1;
      changed = true;
    }
    if (!rec.relays.some(live) && x.status === 'live' && x.irc) {
      // Only a call that just follows the channel ends with it (and one still live is ended again, whatever its
      // state: its write-up may have failed).
      ended = standalone(x);
      if (x.irc.state !== 'stopped' && x.irc.state !== 'error') {
        rec.stop ??= x.irc.error ? `Concord lost the connection: ${x.irc.error}` : 'The connection to the channel ended.';
        x.irc = { ...x.irc, state: x.irc.error && !x.irc.joinedAt ? 'error' : 'stopped', stoppedAt: clock.iso(), stopReason: x.irc.stopReason ?? rec.stop };
        changed = true;
      }
    }
    if (changed || marked || shape() !== before || now - lastWritten >= HEARTBEAT_WRITE_MS) await put('kv', rec);
    return changed ? saveMeeting(x) : x;
  });
  // A relay that has left has nothing more to do in its sandbox.
  if (endedSandbox) void keepAlive(stopSandbox(endedSandbox)).catch(() => undefined);
  if (!m) return answer;
  if (changed) emit(m, { type: 'meeting', meeting: m });
  if (successor) {
    const s = successor;
    void keepAlive(launch(meetingId, s.relay, s.key, s.channel)).catch(async () => {
      // The first relay carries on to its limit; the call then ends there. If it has already gone, it ends now.
      const over = await meetingLock(meetingId, async () => {
        const rec = await readRecord(meetingId);
        const r = rec?.relays.find((x) => x.id === s.relay.id);
        if (rec && r) {
          r.gone = true;
          await put('kv', rec);
        }
        return !!rec && !rec.relays.some(live);
      });
      if (over) await checkLost(await getMeeting(meetingId));
    }).catch((err) => console.warn(`[irc] ${(err as Error).message}`));
  }
  if (reconnect) {
    const s = reconnect;
    console.warn(`[irc] ${meetingId}: the connection to ${s.channel} was lost; reconnecting in ${s.after / 1000} s`);
    void keepAlive(
      new Promise((r) => setTimeout(r, s.after))
        .then(async () => {
          // Only if nothing has stopped it meanwhile (a stop, the call ending, the channel no longer allowed): checked
          // and claimed in one step, so a stop either drops it here or tells it to leave once it reports.
          const go = await meetingLock(meetingId, async () => {
            const x = await getMeeting(meetingId).catch(() => undefined);
            const rec = await readRecord(meetingId);
            const r = rec?.relays.find((z) => z.id === s.relay.id);
            if (!rec || !r || !live(r) || !r.pending) return false;
            const ok = !rec.stop && x?.status === 'live' && !!x.irc && inChannel(x);
            if (ok) {
              r.pending = undefined;
              r.startedAt = Date.now();
            } else r.gone = true;
            await put('kv', rec);
            return ok;
          });
          if (go) return launch(meetingId, s.relay, s.key, s.channel);
          // Nothing left listening: the call stops following the channel, as it would have.
          const x = await getMeeting(meetingId).catch(() => undefined);
          if (x) await checkLost(x);
        })
        .catch(async (err) => {
          console.warn(`[irc] reconnecting failed: ${(err as Error).message}`);
          // As a relay that ended without a word: it is marked gone, and the call stops following the channel.
          await relayReport(meetingId, s.key, { lines: [], events: [], nick: s.relay.nick, joined: false, ageMs: 0, final: true }).catch(() => undefined);
        }),
    );
  }
  if (ended) void keepAlive(finish(meetingId)).catch((err) => console.warn(`[irc] ${(err as Error).message}`));
  startRuns(meetingId, runs);
  return answer;
}

/** How long a relay handing over may stay to say what it was given. */
const HANDOVER_SAY_MS = 20_000;

/** The relay that writes: the oldest one in the channel, not leaving, that acknowledges what it says. */
const writer = (rec: IrcRecord, now = Date.now()) => {
  const can = rec.relays.filter((r) => live(r) && r.joined && !r.leaving && (r.v ?? 1) >= 2);
  // The one with Concord's nick, so the channel's minutes see one scribe. During a handover the new one has it a
  // moment after the old one leaves (it asks as soon as it is alone): nothing is written meanwhile. If the ask doesn't
  // work (someone, perhaps a lost connection not yet timed out, holds the nick), the oldest writes as it is.
  const plain = can.find((r) => r.nick === config.irc.nick);
  if (plain) return plain;
  if (rec.relays.some((r) => live(r) && r.leaving)) return undefined;
  const r = can[0];
  return r && (r.nickAsks ?? 0) >= 1 && now - (r.nickAskedAt ?? now) >= NICK_WAIT_MS ? r : undefined;
};
/** How long a writer that asked for Concord's nick waits for it before writing under its own. */
const NICK_WAIT_MS = 10_000;

/** Lines said in the call that the scribe hasn't seen yet, in order. */
function catchUp(sc: scribe.ScribeRecord, x: Meeting, now: number) {
  const said = spoken(x);
  // Lines removed from the transcript since: start again from where it is now.
  if (said.length < sc.seen) sc.seen = said.length;
  for (; sc.seen < said.length; sc.seen++) scribe.addSpoken(sc, x, said[sc.seen], now);
}

/* ------------------------------------------------------------------------------------------------- scribing */

/** Every line said in a call Concord scribes (meetings.onLiveLine): the turn grows or closes, without waiting for the next report. */
export async function onSpokenLine(meetingId: string): Promise<void> {
  let runs: scribe.Run[] = [];
  let changed = false;
  const m = await meetingLock(meetingId, async () => {
    const x = await getMeeting(meetingId);
    const rec = await readRecord(meetingId);
    if (!rec?.scribe || !scribe.scribing(x) || x.status !== 'live' || !inChannel(x) || rec.stop) return undefined;
    const beforeIrc = JSON.stringify(x.irc);
    const beforeScribe = JSON.stringify(rec.scribe);
    const now = Date.now();
    catchUp(rec.scribe, x, now);
    scribe.tick(rec.scribe, x, now, (id) => !rec.relays.some((r) => r.id === id && live(r)));
    runs = scribe.planRuns(rec.scribe, now);
    changed = JSON.stringify(x.irc) !== beforeIrc;
    if (JSON.stringify(rec.scribe) !== beforeScribe) await put('kv', rec);
    return changed ? saveMeeting(x) : x;
  });
  if (m && changed) emit(m, { type: 'meeting', meeting: m });
  startRuns(meetingId, runs);
}

/** Summarising calls, in the background: each comes back under the lock, and may start the next. */
function startRuns(meetingId: string, runs: scribe.Run[]) {
  for (const run of runs) void keepAlive(summariseRun(meetingId, run)).catch((err) => console.warn(`[irc scribe] ${(err as Error).message}`));
}

async function summariseRun(meetingId: string, run: scribe.Run) {
  const m0 = await getMeeting(meetingId);
  const rec0 = await readRecord(meetingId);
  const project = await getProject(m0.ontologyId);
  let terms: string[] = [];
  try {
    if (project) {
      const v = (await ontologyStore.at(project, 'working')).view();
      terms = [...v.classes, ...v.objectProperties, ...v.datatypeProperties, ...(v.concepts ?? [])].map((t) => t.label).filter((l): l is string => !!l).slice(0, 60);
    }
  } catch {
    /* only for spelling */
  }
  const recent = (rec0?.scribe?.slots ?? []).filter((s) => s.status === 'said' && s.kind === 'summary').slice(-6).map((s) => s.text ?? '');
  let result: scribe.RunResult;
  try {
    result = await scribe.summarise(run, { title: rec0?.ontologyTitle ?? m0.title, topic: m0.irc?.scribe?.topic, agenda: m0.irc?.scribe?.agenda, terms, recent });
  } catch {
    result = { turns: new Map(), failed: true };
  }
  let next: scribe.Run[] = [];
  let changed = false;
  const m = await meetingLock(meetingId, async () => {
    const x = await getMeeting(meetingId);
    const rec = await readRecord(meetingId);
    if (!rec?.scribe) return undefined;
    const before = JSON.stringify(x.irc);
    const now = Date.now();
    scribe.applyRun(rec.scribe, x, run.token, result, now);
    if (x.status === 'live' && scribe.scribing(x) && inChannel(x) && !rec.stop) next = scribe.planRuns(rec.scribe, now);
    await put('kv', rec);
    changed = JSON.stringify(x.irc) !== before;
    return changed ? saveMeeting(x) : x;
  });
  if (m && changed) emit(m, { type: 'meeting', meeting: m });
  startRuns(meetingId, next);
}

/** Why Concord may not write the minutes in this call, if it may not. */
async function refuseScribe(x: Meeting, user: User, acknowledged: unknown) {
  if (!config.irc.write) throw new HttpError(409, 'Writing the minutes in IRC channels isn’t switched on on this Concord server.');
  if (acknowledged !== true) throw new HttpError(400, 'Tick the box to say you know the channel is public and what Concord writes there can’t be taken back.');
  const project = await getProject(x.ontologyId);
  if (x.source === 'simulation') {
    // A simulated call is never scribed into a real channel: only for the tests, with stand-in summaries.
    if (!config.irc.scribeTest) throw new HttpError(409, 'Concord writes the minutes only for real calls, not simulated ones or the demo.');
    return;
  }
  if (project?.demo || user.simulated) throw new HttpError(409, 'Concord writes the minutes only for real calls, not simulated ones or the demo.');
  if (llm.provider !== 'anthropic') throw new HttpError(409, 'Concord needs its AI to write summaries, and none is set up on this server.');
}

/** A facilitator has Concord write the minutes in the channel of a call it already reads: from the next report. */
async function switchToScribe(meetingId: string, user: User): Promise<Meeting> {
  let tell = false;
  const m = await meetingLock(meetingId, async () => {
    const x = await getMeeting(meetingId);
    const rec = await readRecord(meetingId);
    if (!rec || !inChannel(x) || !x.irc) throw new HttpError(409, 'Concord isn’t in the channel for this call any more.');
    if (x.irc.state === 'stopping') throw new HttpError(409, 'Concord is leaving the channel.');
    if (scribe.scribing(x)) return x;
    const w = rec.relays.find((r) => live(r) && r.joined && !r.leaving);
    if (w && (w.v ?? 1) < 2) throw new HttpError(409, 'The connection Concord has in the channel is an older one that can’t write the minutes. Stop and start reading again.');
    rec.scribe = scribe.newScribe(spoken(x).length);
    scribe.introduce(rec.scribe, user.name);
    x.irc = { ...x.irc, mode: 'scribe', scribe: { state: w ? 'writing' : 'starting', switchedOnBy: user.id, switchedOnAt: clock.iso(), written: 0, skipped: 0 } };
    await put('kv', rec);
    tell = true;
    return saveMeeting(x);
  });
  emit(m, { type: 'meeting', meeting: m });
  if (tell) await tellCallOnce(meetingId, m);
  return await getMeeting(meetingId);
}

/** Concord tells the call's own chat, once, that it is writing in the channel. A failure shows on the page. */
async function tellCallOnce(meetingId: string, m: Meeting) {
  if (!m.irc) return;
  const said = await tellCall(meetingId, `Concord is writing short AI summaries of this call in ${m.irc.channel} on ${m.irc.server}, which is public. Say “off the record” to pause it.`).catch((err: Error) => ({ ok: false as const, error: err.message }));
  if (said.ok) return;
  const x = await meetingLock(meetingId, async () => {
    const y = await getMeeting(meetingId);
    if (!scribe.scribing(y)) return undefined;
    y.irc = { ...y.irc, scribe: { ...y.irc.scribe, chatNoticeError: said.error.slice(0, 300) } };
    return saveMeeting(y);
  });
  if (x) emit(x, { type: 'meeting', meeting: x });
}

/** A facilitator's change to the scribe, under the lock, on the latest copy. */
async function scribeAction(meetingId: string, user: User, action: string, fn: (sc: scribe.ScribeRecord, x: Meeting & { irc: NonNullable<Meeting['irc']> & { scribe: NonNullable<NonNullable<Meeting['irc']>['scribe']> } }, now: number) => void): Promise<Meeting> {
  const m0 = await getMeeting(meetingId);
  await requireFacilitator(m0, user, action);
  const m = await meetingLock(meetingId, async () => {
    const x = await getMeeting(meetingId);
    const rec = await readRecord(meetingId);
    if (!rec?.scribe || !scribe.scribing(x) || !inChannel(x)) throw new HttpError(409, 'Concord isn’t writing the minutes in the channel for this call.');
    fn(rec.scribe, x, Date.now());
    await put('kv', rec);
    return saveMeeting(x);
  });
  emit(m, { type: 'meeting', meeting: m });
  return m;
}

export const pauseScribe = (meetingId: string, user: User) =>
  scribeAction(meetingId, user, 'pause Concord’s notes in', (sc, x) => scribe.pause(sc, x, `Paused by ${user.name}`));

export const resumeScribe = (meetingId: string, user: User) =>
  scribeAction(meetingId, user, 'have Concord write again in', (sc, x) => scribe.resume(sc, x, spoken(x).length));

export async function setAgenda(meetingId: string, user: User, items: unknown): Promise<Meeting> {
  if (!Array.isArray(items) || items.length > 30 || !items.every((i) => typeof i === 'string')) throw new HttpError(400, 'The agenda is a list of at most 30 items.');
  const agenda = items.map((i: string) => i.replace(/\s+/g, ' ').trim().slice(0, 200)).filter(Boolean);
  return scribeAction(meetingId, user, 'set the agenda of', (_sc, x) => {
    x.irc.scribe = { ...x.irc.scribe, agenda };
  });
}

/** A facilitator's line for the minutes: a topic, a proposal, a decision or an action (perhaps from a suggestion). */
export async function scribeLine(meetingId: string, user: User, body: { kind?: unknown; text?: unknown; owner?: unknown; suggestion?: unknown; clientId?: unknown }): Promise<Meeting> {
  const kind = body.kind;
  if (kind !== 'topic' && kind !== 'proposal' && kind !== 'decision' && kind !== 'action') throw new HttpError(400, 'A line is a topic, a proposal, a decision or an action.');
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text || text.length > 300) throw new HttpError(400, 'Write the line, in at most 300 characters.');
  const owner = typeof body.owner === 'string' && body.owner.trim() ? body.owner.trim().slice(0, 60) : undefined;
  const clientId = typeof body.clientId === 'string' && body.clientId ? body.clientId.slice(0, 64) : undefined;
  return scribeAction(meetingId, user, 'write in the minutes of', (sc, x, now) => {
    // A double click (the same click sent twice) writes one line.
    if (clientId && !scribe.rememberClick(sc, clientId)) return;
    if (x.irc.scribe.state !== 'writing' && x.irc.scribe.state !== 'starting')
      throw new HttpError(409, x.irc.scribe.state === 'paused' ? 'Concord’s notes are paused: resume them first.' : 'Someone else is scribing, so Concord only listens. Press Write again first.');
    const g = typeof body.suggestion === 'string' ? sc.suggestions.find((s) => s.id === body.suggestion) : undefined;
    if (body.suggestion !== undefined && (!g || g.status !== 'open')) throw new HttpError(409, 'That suggestion has already been put in the minutes or dismissed.');
    if (kind === 'topic' && x.irc.scribe.topic?.toLowerCase() === text.toLowerCase()) throw new HttpError(409, `The channel is already on “${x.irc.scribe.topic}”.`);
    scribe.writeLine(sc, x, kind, text, owner, user.id, now);
    if (g) g.status = 'written';
  });
}

export const dismissSuggestion = (meetingId: string, user: User, id: string) =>
  scribeAction(meetingId, user, 'dismiss suggestions in', (sc) => {
    const g = sc.suggestions.find((s) => s.id === id);
    if (g?.status === 'open') g.status = 'dismissed';
  });

/** What Concord wrote and will write, for the live page; suggestions only for the people who run the call. */
export async function scribeUpdates(m: Meeting, user: User | undefined) {
  if (!scribe.scribing(m) && !m.irc?.wrote) return undefined;
  const rec = await readRecord(m.id);
  return scribe.scribeView(rec?.scribe, await canFacilitate(m, user));
}

/** A call Concord is still following is written up when it leaves, not before (by analysing or proposing from it). */
export function refuseWhileListening(m: Meeting) {
  if (standalone(m) && m.status === 'live')
    throw new HttpError(409, 'Concord is still listening in the channel. Stop listening first, and the call is written up then.');
}

/* ------------------------------------------------------------------------------------------------ stopping */

/** A facilitator stops Concord listening: it leaves at its next report, and the call is then written up. */
export async function stopListening(meetingId: string, user: User): Promise<Meeting> {
  const m0 = await getMeeting(meetingId);
  await requireFacilitator(m0, user, 'stop Concord listening');
  if (!m0.irc) throw new HttpError(409, 'This call doesn’t follow an IRC channel.');
  // A call that only follows the channel and is still live is ended (again: its write-up may have failed).
  if (m0.status !== 'live' || (!standalone(m0) && !inChannel(m0))) return m0;
  let ended = false;
  const m = await meetingLock(meetingId, async () => {
    const x = await getMeeting(meetingId);
    const rec = await readRecord(meetingId);
    const why = `Stopped by ${user.name}.`;
    if (rec) {
      rec.stop ??= why;
      const now = Date.now();
      // A reconnect still waiting to start never does.
      for (const r of rec.relays) if (live(r) && (r.pending || now - (r.lastReportAt ?? r.startedAt) > LOST_MS)) r.gone = true;
      ended = !rec.relays.some(live);
      await put('kv', rec);
    } else ended = true;
    if (x.irc) x.irc = { ...x.irc, state: ended ? 'stopped' : 'stopping', stopReason: x.irc.stopReason ?? rec?.stop ?? why, ...(ended ? { stoppedAt: clock.iso() } : {}) };
    return saveMeeting(x);
  });
  emit(m, { type: 'meeting', meeting: m });
  return ended && standalone(m) ? await finish(meetingId) : m;
}

/**
 * A call whose relays all went silent (a sandbox that was stopped, a server that restarted) is ended when someone
 * next looks at it, so it doesn't stay live for ever.
 */
/** Whether a call may still need checking: one that only follows the channel while live, an attached one while in it. */
const followed = (m: Meeting) => (standalone(m) ? m.status === 'live' : inChannel(m));

export async function checkLost(m: Meeting, { wait = true }: { wait?: boolean } = {}): Promise<Meeting> {
  if (!followed(m)) return m;
  const rec = await readRecord(m.id);
  const now = Date.now();
  if (rec && rec.relays.some((r) => live(r) && now - (r.lastReportAt ?? r.startedAt) <= LOST_MS)) return m;
  const x = await meetingLock(m.id, async () => {
    const y = await getMeeting(m.id);
    const r = await readRecord(m.id);
    if (!followed(y)) return undefined;
    if (r && r.relays.some((z) => live(z) && Date.now() - (z.lastReportAt ?? z.startedAt) <= LOST_MS)) return undefined;
    if (r) {
      for (const z of r.relays) z.gone = true;
      r.stop ??= 'Concord lost the connection to the channel.';
      await put('kv', r);
    }
    if (y.irc && inChannel(y)) y.irc = { ...y.irc, state: y.irc.joinedAt ? 'stopped' : 'error', stoppedAt: clock.iso(), stopReason: y.irc.stopReason ?? 'Concord lost the connection to the channel.' };
    return saveMeeting(y);
  });
  if (!x) return await getMeeting(m.id);
  emit(x, { type: 'meeting', meeting: x });
  // A call Concord's bot is in goes on without the channel.
  if (!standalone(x)) return x;
  if (!wait) {
    // Detached: this may run inside another call's transaction (takeChannel), which ends before the write-up does.
    void keepAlive(detached(() => finish(m.id))).catch((err) => console.warn(`[irc] ${(err as Error).message}`));
    return x;
  }
  return await finish(m.id);
}

/** A call deleted while (or after) Concord listened: its sandboxes are stopped and what it heard is forgotten. */
export async function forgetIrc(meetingId: string) {
  const rec = await readRecord(meetingId);
  if (!rec) return;
  await Promise.allSettled(rec.relays.map(stopSandbox));
  await remove('kv', KV(meetingId));
}

const finishing = new Map<string, Promise<Meeting>>();
/** Once every relay has gone: the log is read again as a whole (corrections applied) and the call written up. */
function finish(meetingId: string): Promise<Meeting> {
  const running = finishing.get(meetingId);
  if (running) return running;
  const run = (async () => {
    const first = await readRecord(meetingId);
    await Promise.allSettled((first?.relays ?? []).map(stopSandbox));
    const m = await meetingLock(meetingId, async () => {
      const x = await getMeeting(meetingId);
      const rec = await readRecord(meetingId);
      if (x.status !== 'live' || !standalone(x)) return x;
      const parsed = rec && parseIrcEvents(rec.log.map((h) => ({ nick: h.nick, text: h.text, t: Math.round((h.t - rec.startedAt) / 1000) })));
      if (parsed) {
        x.transcript = parsed.lines;
        x.minutes = meetingMinutes(parsed);
      }
      if (!x.transcript.length) x.status = 'analysed';
      // The call's transcript is the record now: the raw log isn't kept (lines removed from the call stay removed).
      if (rec) await put('kv', { ...rec, log: [] });
      return saveMeeting(x);
    });
    if (m.status === 'live') return await analyseMeeting(m);
    emit(m, { type: 'meeting', meeting: m });
    return m;
  })().finally(() => finishing.delete(meetingId));
  finishing.set(meetingId, run);
  return run;
}

/** How long a call that is ending waits for its relays to leave the channel and send what they still hold. */
const MERGE_WAIT_MS = 10_000;

/**
 * A call Concord's bot was in has ended (meetings.finishCall, finishSimulation), before it is analysed: Concord leaves
 * the channel, and what was typed there is merged with what was said. The whole channel log is read as one IRC log
 * (so corrections, s/old/new/, apply), and each line read goes back after the spoken lines that came before it. The
 * minutes are what the channel marked (Topic, RESOLVED, ACTION…), so analysis looks only for what nobody marked.
 */
export async function mergeIntoCall(meetingId: string): Promise<void> {
  const m0 = await get<Meeting>('meetings', meetingId);
  if (!m0?.irc?.attached || m0.irc.merged !== undefined) return;
  // Every relay is told to leave at its next report, and its last report carries what it still holds.
  await meetingLock(meetingId, async () => {
    const rec = await readRecord(meetingId);
    if (!rec) return;
    rec.stop ??= 'The call has ended.';
    await put('kv', rec);
  });
  for (const until = Date.now() + MERGE_WAIT_MS; Date.now() < until; ) {
    const rec = await readRecord(meetingId);
    const now = Date.now();
    if (!rec || !rec.relays.some((r) => live(r) && now - (r.lastReportAt ?? r.startedAt) <= LOST_MS)) break;
    await new Promise((r) => setTimeout(r, 250).unref?.());
  }
  const first = await readRecord(meetingId);
  await Promise.allSettled((first?.relays ?? []).map(stopSandbox));
  const m = await meetingLock(meetingId, async () => {
    const x = await getMeeting(meetingId);
    const rec = await readRecord(meetingId);
    if (!x.irc?.attached || x.irc.merged !== undefined) return undefined;
    const said = spoken(x);
    // A line a facilitator put in that isn't known to have reached the channel (the call ended, or its connection was
    // lost) is still in Concord's minutes, marked.
    const unsaid: Heard[] = (rec?.scribe?.slots ?? [])
      .filter((s) => s.by && s.text && (s.status === 'ready' || s.status === 'handed' || s.status === 'unconfirmed'))
      .map((s) => ({ t: Date.now(), nick: config.irc.nick, text: s.line ?? s.text!, at: said.length, ours: s.kind, for: s.by, unsaid: true }));
    // Concord was set to scribe even if its scribe+ never went out, so its lines put in are read as the scribe's.
    if (unsaid.length && !(rec?.log ?? []).some((h) => h.ours === 'scribe+')) unsaid.unshift({ ...unsaid[0], text: 'scribe+', ours: 'scribe+', for: undefined });
    const log = [...(rec?.log ?? []), ...unsaid];
    // Each event's time is its place in the log, so every line read can be traced back to when it was typed. Concord's
    // own lines are read as concord's, whatever nick it had: as scribe (after its scribe+) they are the scribe's.
    const parsed = log.length ? parseIrcEvents(log.map((h, i) => ({ nick: h.ours ? 'concord' : h.nick, text: h.text, t: i })), { keepEmpty: true }) : undefined;
    const typed = (parsed?.lines ?? [])
      // Concord's summaries stay out of the transcript (what they summarise is in it already), and so do its notices.
      // A line the channel may never have got stays in, where it was put in, so a decision put in is still in the
      // minutes (which are read from the transcript's marks); what Concord wrote marks it as not confirmed.
      .filter((l) => !['summary', 'intro', 'notice', 'scribe+', 'scribe-'].includes(log[l.t ?? 0]?.ours ?? ''))
      .map((l) => ({ l, at: Math.min(log[l.t ?? 0]?.at ?? said.length, said.length) }))
      // In log order already, but during a handover two relays' lines can arrive a little out of turn.
      .sort((a, b) => a.at - b.at);
    const merged: Meeting['transcript'] = [];
    let next = 0;
    for (let k = 0; k <= said.length; k++) {
      for (; next < typed.length && typed[next].at <= k; next++) {
        const { l } = typed[next];
        merged.push({ ...l, t: said[k - 1]?.t ?? said[0]?.t ?? 0, from: 'irc' });
      }
      if (k < said.length) merged.push(said[k]);
    }
    x.transcript = merged;
    if (parsed) {
      const minutes = meetingMinutes(parsed);
      // Nobody typed present+ (or Present:): say who took part instead (the call's speakers and the channel's other
      // nicks), marked. A list someone kept, even one emptied again by present-, is theirs.
      const kept = log.some((h) => !h.ours && /^\s*present\s*[:+-]/i.test(h.text));
      if (!minutes.present.length && !kept) {
        const who = tookPart(said.map((l) => l.speaker), log.filter((h) => !h.ours).map((h) => h.nick), { speakers: [config.meetBot.botName], nicks: [config.irc.nick] });
        if (who.length) Object.assign(minutes, { present: who, presentFrom: 'took-part' as const });
      }
      // Re-read over the merged transcript, so each item points at its own line.
      x.minutes = { ...minutes, ...minutedItems(merged, minutes) };
    }
    // Every line Concord wrote, kept with the call (its summaries are only here).
    const wrote = log.filter((h) => h.ours && h.ours !== 'scribe+' && h.ours !== 'scribe-').slice(0, 3000).map((h) => ({ text: h.text, kind: h.ours as WrittenKind, ...(h.for && { by: h.for }), ...(h.unsaid && { unsaid: true }) }));
    x.irc = {
      ...x.irc,
      merged: typed.length,
      ...(wrote.length && { wrote }),
      ...(['starting', 'listening', 'stopping'].includes(x.irc.state) ? { state: 'stopped' as const, stoppedAt: clock.iso(), stopReason: x.irc.stopReason ?? 'The call has ended.' } : {}),
    };
    const saved = await saveMeeting(x);
    if (rec) {
      // Whatever is still listed as here has had its chance: anything it reports from now on is refused. The log
      // goes only now that the transcript holds it (all in one transaction).
      for (const r of rec.relays) r.gone = true;
      await put('kv', { ...rec, log: [] });
    }
    return saved;
  });
  if (m) emit(m, { type: 'meeting', meeting: m });
}
