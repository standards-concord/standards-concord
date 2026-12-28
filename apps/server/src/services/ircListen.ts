import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import { isIP } from 'node:net';
import type { Meeting, OntologyProject, TranscriptLine, User } from '@concord/shared';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { get, HttpError, put, remove } from '../db.js';
import { newToken } from '../ids.js';
import { keepAlive } from '../keepAlive.js';
import type { RelayAnswer, RelayOptions, RelayReport } from '../irc/relay.mjs';
import { CHANNEL, NICK } from '../irc/relay.mjs';
import { analyseMeeting, emit, getMeeting, listMeetings, meetingLock, newMeeting, requireFacilitator, saveMeeting } from './meetings.js';
import { logActivity } from './users.js';
import { meetingMinutes, parseIrcEvents } from './w3cMinutes.js';

/**
 * Concord listening to a group's IRC channel during a call (docs/w3c-minutes.md, "Listening to the IRC channel").
 *
 * A facilitator starts it; a relay (irc/relay.mjs) holds the connection and reports what is said every couple of
 * seconds. Every decision is made here, in Concord's answer to a report: leave, change nick, or say a line. The relay
 * runs inside this server (a long-running process) or, on Vercel, in a Vercel Sandbox started for the call. A sandbox
 * lives at most IRC_SANDBOX_MAX_MINUTES, so a longer call is handed over: a second relay joins as concord_, the first
 * leaves, and the second takes the nick back. Lines both heard are kept once.
 *
 * Listening never writes minutes into the channel: it says once who it is, and leaves when anyone asks.
 */

/** A call is followed for at most this long. */
const MAX_CALL_MS = 4 * 3600_000;
/** With nothing said in the channel for this long, Concord leaves. */
const QUIET_MS = 20 * 60_000;
/** A relay that hasn't reported for this long is taken to be gone (it reports every 2 seconds). */
const LOST_MS = 90_000;
/** How long one relay may run: a sandbox's limit, or (in this server) none unless the operator sets one. */
const lifetime = () => (config.irc.runner === 'vercel-sandbox' ? config.irc.sandboxMaxMs : config.irc.relayMaxMs);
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
};
/** A line heard, by which relay, and which other relays have also reported it (so each copy is dropped once). */
type Heard = { t: number; nick: string; text: string; by?: string; alsoBy?: string[] };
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
  /** Handovers tried (a successor started), and when last: a successor that can't join isn't retried every report. */
  handovers?: number;
  handoverAt?: number;
};

const KV = (meetingId: string) => `irc:${meetingId}`;
const hash = (key: string) => createHash('sha256').update(key).digest('hex');
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const readRecord = (meetingId: string) => get<IrcRecord>('kv', KV(meetingId));
const live = (r: Relay) => !r.gone;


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

/** "concord, bye" (or leave, stop, go away, quit), said to Concord by anyone in the channel. "concord" always works. */
function asksToLeave(text: string, nicks: string[]) {
  const t = text.trim().toLowerCase();
  return [...nicks, 'concord'].some((n) => {
    const nick = n.toLowerCase().replace(/_+$/, '');
    return new RegExp(`^${nick.replace(/[\\[\]{}^|`-]/g, '\\$&')}_*\\s*[:,]?\\s+(bye|leave|stop|go away|quit|part)\\b`).test(t);
  });
}

/* ------------------------------------------------------------------------------------------------ starting */

/** A facilitator has Concord listen to the group's channel now: a new live call that follows the channel. */
export async function startListening(project: OntologyProject, user: User, title?: string): Promise<Meeting> {
  await requireFacilitator({ ontologyId: project.id }, user, 'have Concord listen to the IRC channel');
  if (!config.irc.enabled) throw new HttpError(409, 'Listening to IRC channels isn’t switched on on this Concord server yet.');
  const channel = project.ircChannel;
  if (!channel) throw new HttpError(409, 'Set the group’s IRC channel first, on the Meetings page.');
  // A sandbox's allow-list matches a name by the TLS server name, so a plain connection can only go to an address.
  if (config.irc.runner === 'vercel-sandbox' && !config.irc.server.secure && !isIP(config.irc.server.host))
    throw new HttpError(409, 'From a Vercel Sandbox Concord can only reach an IRC server over TLS (ircs://). Change IRC_SERVER.');
  let already = (await listMeetings(project.id)).find((m) => m.source === 'irc' && m.status === 'live');
  // One that lost its connection and nobody has opened since is ended now (written up in the background), rather than
  // block a new one.
  if (already) {
    const now = await checkLost(already, { wait: false });
    if (now.status !== 'live' || now.irc?.state === 'stopped' || now.irc?.state === 'error') already = undefined;
  }
  if (already) throw new HttpError(409, `Concord is already listening in ${already.irc?.channel ?? channel}. Stop that first.`);
  const name = typeof title === 'string' && title.trim() ? title.trim().slice(0, 200) : `Call in ${channel}`;
  const m = await newMeeting(project, user, name, 'irc', {
    status: 'live',
    heldOn: clock.iso().slice(0, 10),
    irc: { channel, server: config.irc.server.host, state: 'starting', startedBy: user.id, startedAt: clock.iso() },
  });
  const key = newToken();
  const relay: Relay = { id: newToken().slice(4, 16), keyHash: hash(key), nick: config.irc.nick, startedAt: Date.now() };
  await put('kv', { id: KV(m.id), meetingId: m.id, ontologyTitle: project.title, relays: [relay], log: [], startedAt: Date.now() } satisfies IrcRecord);
  await logActivity({ ontologyId: project.id, actorId: user.id, type: 'meeting.irc', message: `had Concord listen to ${channel}`, link: `/o/${project.id}/meetings/${m.id}` });
  try {
    await launch(m.id, relay, key, channel);
  } catch (err) {
    return await failed(m.id, `Concord couldn’t connect to ${config.irc.server.host}: ${(err as Error).message}`);
  }
  return await getMeeting(m.id);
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
  return await finish(meetingId);
}

/* ------------------------------------------------------------------------------------------------ relays */

/** For the tests: a relay started inside this server, so a test can wait for it to leave. */
export const running = new Map<string, Promise<string>>();

async function launch(meetingId: string, relay: Relay, key: string, channel: string) {
  const rec = await readRecord(meetingId);
  const { host, port, secure } = config.irc.server;
  const limit = lifetime();
  const settings = {
    host,
    port,
    secure,
    channel,
    nick: relay.nick,
    realname: `Concord, listening for ${(rec?.ontologyTitle ?? 'a group').slice(0, 60)}`,
    quitMessage: 'Concord has stopped listening',
    maxMs: limit ? limit - Math.min(30_000, limit / 8) : MAX_CALL_MS + 60_000,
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
  let endedSandbox: Relay | undefined;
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
    if (x.status !== 'live' || !x.irc) rec.stop ??= 'The call has ended.';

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
      const line: TranscriptLine = { t: Math.round((heard.t - rec.startedAt) / 1000), speaker: heard.nick, text: heard.text };
      x.transcript.push(line);
      x.lastLineAt = now;
      changed = true;
      if (asksToLeave(heard.text, ourNicks)) rec.stop ??= `Asked to leave in the channel by ${heard.nick}.`;
    }
    // The minutes are worked out once, when the call ends (finish): corrections (s/old/new/) can change any line.

    if (now - rec.startedAt > MAX_CALL_MS) rec.stop ??= 'Concord follows a call for four hours at most.';
    if (now - (rec.lastLineAt ?? rec.startedAt) > QUIET_MS) rec.stop ??= 'The channel went quiet.';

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
      relay.gone = true;
      if (relay.sandbox) endedSandbox = { ...relay };
    }
    // Relays that stopped reporting are gone: their sandbox ended, or the connection did.
    for (const r of rec.relays) if (live(r) && r !== relay && now - (r.lastReportAt ?? r.startedAt) > LOST_MS) r.gone = true;

    if (wasGone) {
      if (body?.final !== true) answer.stop = rec.stop ?? 'Concord has stopped listening.';
    } else if (!relay.gone) {
      const why = rec.stop ?? relay.leaving;
      if (why) answer.stop = why === 'handover' ? 'Handing over to a fresh connection' : why;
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
        if (!rec.introduced && relay.joined && !relay.successor) {
          rec.introduced = true;
          answer.say = [intro(rec.ontologyTitle)];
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
    if (!rec.relays.some(live) && x.status === 'live') {
      ended = true;
      rec.stop ??= x.irc?.error ? `Concord lost the connection: ${x.irc.error}` : 'The connection to the channel ended.';
      if (x.irc) x.irc = { ...x.irc, state: x.irc.error && !x.irc.joinedAt ? 'error' : 'stopped', stoppedAt: clock.iso(), stopReason: x.irc.stopReason ?? rec.stop };
      changed = true;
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
  if (ended) void keepAlive(finish(meetingId)).catch((err) => console.warn(`[irc] ${(err as Error).message}`));
  return answer;
}

/** A call Concord is still following is written up when it leaves, not before (by analysing or proposing from it). */
export function refuseWhileListening(m: Meeting) {
  if (m.source === 'irc' && m.status === 'live')
    throw new HttpError(409, 'Concord is still listening in the channel. Stop listening first, and the call is written up then.');
}

/* ------------------------------------------------------------------------------------------------ stopping */

/** A facilitator stops Concord listening: it leaves at its next report, and the call is then written up. */
export async function stopListening(meetingId: string, user: User): Promise<Meeting> {
  const m0 = await getMeeting(meetingId);
  await requireFacilitator(m0, user, 'stop Concord listening');
  if (m0.source !== 'irc') throw new HttpError(409, 'This call doesn’t follow an IRC channel.');
  if (m0.status !== 'live') return m0;
  let ended = false;
  const m = await meetingLock(meetingId, async () => {
    const x = await getMeeting(meetingId);
    const rec = await readRecord(meetingId);
    const why = `Stopped by ${user.name}.`;
    if (rec) {
      rec.stop ??= why;
      const now = Date.now();
      for (const r of rec.relays) if (live(r) && now - (r.lastReportAt ?? r.startedAt) > LOST_MS) r.gone = true;
      ended = !rec.relays.some(live);
      await put('kv', rec);
    } else ended = true;
    if (x.irc) x.irc = { ...x.irc, state: ended ? 'stopped' : 'stopping', stopReason: x.irc.stopReason ?? rec?.stop ?? why, ...(ended ? { stoppedAt: clock.iso() } : {}) };
    return saveMeeting(x);
  });
  emit(m, { type: 'meeting', meeting: m });
  return ended ? await finish(meetingId) : m;
}

/**
 * A call whose relays all went silent (a sandbox that was stopped, a server that restarted) is ended when someone
 * next looks at it, so it doesn't stay live for ever.
 */
export async function checkLost(m: Meeting, { wait = true }: { wait?: boolean } = {}): Promise<Meeting> {
  if (m.source !== 'irc' || m.status !== 'live') return m;
  const rec = await readRecord(m.id);
  const now = Date.now();
  if (rec && rec.relays.some((r) => live(r) && now - (r.lastReportAt ?? r.startedAt) <= LOST_MS)) return m;
  const x = await meetingLock(m.id, async () => {
    const y = await getMeeting(m.id);
    const r = await readRecord(m.id);
    if (y.status !== 'live') return undefined;
    if (r && r.relays.some((z) => live(z) && Date.now() - (z.lastReportAt ?? z.startedAt) <= LOST_MS)) return undefined;
    if (r) {
      for (const z of r.relays) z.gone = true;
      r.stop ??= 'Concord lost the connection to the channel.';
      await put('kv', r);
    }
    if (y.irc) y.irc = { ...y.irc, state: y.irc.joinedAt ? 'stopped' : 'error', stoppedAt: clock.iso(), stopReason: y.irc.stopReason ?? 'Concord lost the connection to the channel.' };
    return saveMeeting(y);
  });
  if (!x) return await getMeeting(m.id);
  emit(x, { type: 'meeting', meeting: x });
  if (!wait) {
    void keepAlive(finish(m.id)).catch((err) => console.warn(`[irc] ${(err as Error).message}`));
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
      if (x.status !== 'live') return x;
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
