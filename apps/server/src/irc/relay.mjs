// Concord's IRC relay (docs/w3c-minutes.md, "Listening to the IRC channel"). It holds one connection to an IRC
// server for one call, joins one channel, and passes what is said there to Concord. All judgement stays in Concord:
// the relay only reports lines, and does what Concord's answer to each report says (leave, change nick, or say a
// line). It sends nothing into the channel that Concord did not ask for.
//
// The same file runs in two places, so it imports nothing but Node's own modules:
//   - inside Concord's server, for a long-running server (Docker) and the tests: runRelay({ ..., report })
//   - on its own in a Vercel Sandbox, for the hosted site: `node relay.mjs`, with its settings in CONCORD_RELAY
//     (JSON), reporting to Concord over HTTPS.

import net from 'node:net';
import tls from 'node:tls';

/** How often lines are passed on, and Concord asked what to do (ms). Also a heartbeat when the channel is quiet. */
const FLUSH_MS = 2000;
/** At most this many lines are held while Concord can't be reached; past it the oldest are dropped. */
const MAX_HELD = 5000;
/** If Concord can't be reached for this long, the relay leaves rather than listen for nobody. */
const GIVE_UP_MS = 5 * 60_000;
/** Lines Concord asks the relay to say go out no faster than this (ms) by default, so it never floods the channel. */
const SAY_GAP_MS = 2000;
/** The most a line Concord says may take, in UTF-8 bytes: an IRC line is 512 bytes with its command and prefix. */
const MAX_LINE = 400;
/** What each report says the relay can do: 2 answers say with { id, text } and acknowledges what it said. */
export const RELAY_VERSION = 2;
/** At most this many lines go in one report; the rest wait for the next. */
const MAX_PER_REPORT = 500;

/** A channel name the relay will join: a plain #name, so it can't be used to send other commands. */
export const CHANNEL = /^#[A-Za-z0-9_.\-]{1,50}$/;
/** A nick the relay will use. */
export const NICK = /^[A-Za-z][A-Za-z0-9_\-\[\]\\`^{}|]{0,29}$/;

/** Splits one IRC protocol line into prefix, command and parameters (RFC 1459 §2.3.1). */
export function parseIrcLine(raw) {
  let rest = raw.replace(/[\r\n]+$/, '');
  let prefix = '';
  if (rest.startsWith('@')) rest = rest.slice(rest.indexOf(' ') + 1 || rest.length); // IRCv3 tags: not used
  if (rest.startsWith(':')) {
    const sp = rest.indexOf(' ');
    prefix = sp < 0 ? rest.slice(1) : rest.slice(1, sp);
    rest = sp < 0 ? '' : rest.slice(sp + 1);
  }
  const params = [];
  while (rest.length) {
    if (rest.startsWith(':')) {
      params.push(rest.slice(1));
      break;
    }
    const sp = rest.indexOf(' ');
    if (sp < 0) {
      params.push(rest);
      break;
    }
    if (sp > 0) params.push(rest.slice(0, sp));
    rest = rest.slice(sp + 1);
  }
  const command = (params.shift() ?? '').toUpperCase();
  const nick = prefix.includes('!') ? prefix.slice(0, prefix.indexOf('!')) : prefix;
  return { prefix, nick, command, params };
}

/** Cuts text to at most this many UTF-8 bytes, never inside a character. */
export function cutBytes(s, max) {
  if (Buffer.byteLength(s, 'utf8') <= max) return s;
  let out = '';
  let n = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (n + b > max) break;
    out += ch;
    n += b;
  }
  return out;
}

/** Text safe to send as one IRC line: no line breaks or control characters (which could start another command). */
export const cleanText = (s) => cutBytes(String(s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim(), MAX_LINE).trim();

/**
 * Runs the relay until Concord tells it to leave, the server drops it, or maxMs passes. Resolves with why it stopped.
 *
 * report(r) is called every FLUSH_MS with { v, lines, events, said, nick, joined, ageMs, final } and answers
 * { stop?: string, nick?: string, say?: (string | { id, text })[] }. said lists the lines with an id that went out
 * since the last report Concord answered, as { id, t }: kept and sent again if a report fails, as lines are. lines are { t, nick, text } for what was said in the channel
 * (t in ms); events are { type: 'joined' | 'error' | 'kicked', ... }.
 */
export async function runRelay(opts) {
  const { host, port, secure = true, channel, realname = 'Concord', maxMs = 4 * 3600_000, report, log = () => {} } = opts;
  const sayGapMs = Number.isFinite(opts.sayGapMs) && opts.sayGapMs >= 200 ? opts.sayGapMs : SAY_GAP_MS;
  if (!CHANNEL.test(channel)) throw new Error(`Not a channel Concord can join: ${channel}`);
  if (!NICK.test(opts.nick)) throw new Error(`Not a nick Concord can use: ${opts.nick}`);
  const started = Date.now();
  let nick = opts.nick;
  let tries = 0;
  let joined = false;
  let lines = [];
  let events = [];
  let stopping = '';
  let lastSaid = 0;
  /** Lines to say, in order: { id?, text }. */
  const toSay = [];
  /** Lines Concord gave an id that have gone out, not yet acknowledged by a report Concord answered. */
  let said = [];
  let buf = '';
  /** Ids of lines already said, so a repeat of one is never said twice. */
  const sentIds = new Set();

  const sock = secure
    ? tls.connect({ host, port, servername: host, rejectUnauthorized: opts.rejectUnauthorized ?? true })
    : net.connect({ host, port });
  sock.setEncoding('utf8');
  sock.setKeepAlive(true, 60_000);
  const send = (s) => {
    if (!sock.destroyed) sock.write(`${s}\r\n`);
  };

  return await new Promise((resolve) => {
    let done = false;
    let timer;
    const finish = (why) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      sock.destroy();
      resolve(why);
    };
    const leave = (why) => {
      if (stopping) return;
      stopping = why;
      send(`QUIT :${cleanText(opts.quitMessage ?? 'Concord has stopped listening')}`);
      // The server closes the connection after QUIT; if it doesn't, close it ourselves. Closing sends the last report.
      setTimeout(() => sock.destroy(), 3000).unref?.();
    };

    sock.on(secure ? 'secureConnect' : 'connect', () => {
      if (opts.password) send(`PASS ${cleanText(opts.password)}`);
      send(`NICK ${nick}`);
      send(`USER concord 0 * :${cleanText(realname)}`);
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const raw = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (raw.trim()) onLine(parseIrcLine(raw));
      }
      // What's left is one unfinished line: a server never sends one this long, so it is dropped rather than held.
      if (buf.length > 64_000) buf = '';
    });
    sock.on('error', (err) => {
      events.push({ type: 'error', error: err.message });
      log(`irc error: ${err.message}`);
    });
    sock.on('close', () => {
      // Tell Concord once more, so it knows the relay is gone, then stop.
      void flush(true).finally(() => finish(stopping || 'disconnected'));
    });

    function onLine(m) {
      switch (m.command) {
        case 'PING':
          send(`PONG :${m.params[0] ?? ''}`);
          return;
        case '001': // welcome: registered
          send(`JOIN ${channel}`);
          return;
        case '433': // nick in use
        case '436':
          if (joined) return;
          if (++tries > 3) {
            events.push({ type: 'error', error: 'Every nick Concord tried is in use.' });
            leave('nick in use');
            return;
          }
          nick = `${opts.nick.slice(0, 27)}${'_'.repeat(tries)}`;
          send(`NICK ${nick}`);
          return;
        case 'NICK':
          if (m.nick === nick) nick = m.params[0] ?? nick;
          return;
        case 'JOIN':
          if (m.nick === nick && (m.params[0] ?? '').toLowerCase() === channel.toLowerCase() && !joined) {
            joined = true;
            events.push({ type: 'joined', nick });
          }
          return;
        case 'KICK':
          if ((m.params[0] ?? '').toLowerCase() === channel.toLowerCase() && m.params[1] === nick) {
            events.push({ type: 'kicked', by: m.nick, reason: cleanText(m.params[2] ?? '') });
            leave('kicked');
          }
          return;
        case 'ERROR':
          events.push({ type: 'error', error: cleanText(m.params[0] ?? 'The server closed the connection.') });
          return;
        case '471': case '473': case '474': case '475': case '477': case '403': case '405': // can't join
          events.push({ type: 'error', error: cleanText(m.params[m.params.length - 1] ?? 'Concord could not join the channel.') });
          leave('could not join');
          return;
        case 'PRIVMSG': {
          const [target, text = ''] = m.params;
          if ((target ?? '').toLowerCase() !== channel.toLowerCase()) return; // never private messages
          let heard = text;
          if (heard.startsWith('\u0001')) {
            // CTCP: only /me (ACTION) is a line people meant the channel to read.
            const action = /^\u0001ACTION (.*?)\u0001?$/.exec(heard);
            if (!action) return;
            heard = `* ${action[1]}`;
          }
          lines.push({ t: Date.now(), nick: m.nick, text: heard.slice(0, 4000) });
          if (lines.length > MAX_HELD) lines = lines.slice(-MAX_HELD);
          return;
        }
        default:
      }
    }

    let flushing;
    let failingSince = 0;
    let lastFlush = 0;
    async function flush(final = false) {
      if (flushing && !final) return;
      // The last report waits for one still under way, so that what it held (lines, acknowledgements) is in one or
      // the other.
      if (flushing) await flushing.catch(() => undefined);
      let done;
      flushing = new Promise((r) => (done = r));
      lastFlush = Date.now();
      // The last report takes everything held: there is no next one.
      const take = final ? MAX_HELD : MAX_PER_REPORT;
      const batch = lines.slice(0, take);
      const evs = events;
      const acks = said;
      lines = lines.slice(take);
      events = [];
      said = [];
      try {
        const answer = (await report({ v: RELAY_VERSION, lines: batch, events: evs, said: acks, nick, joined, ageMs: Date.now() - started, final })) ?? {};
        failingSince = 0;
        if (final) return;
        if (answer.stop) return leave(String(answer.stop));
        if (answer.nick && answer.nick !== nick && NICK.test(answer.nick)) send(`NICK ${answer.nick}`);
        for (const s of answer.say ?? []) {
          const item = typeof s === 'string' ? { text: s } : s && typeof s.text === 'string' ? { id: typeof s.id === 'string' ? s.id.slice(0, 64) : undefined, text: s.text } : undefined;
          // A line Concord already handed over (its report answered, then this one repeated it) is said once.
          if (item?.id && (toSay.some((x) => x.id === item.id) || sentIds.has(item.id))) continue;
          if (item && cleanText(item.text)) toSay.push({ id: item.id, text: cleanText(item.text) });
        }
      } catch (err) {
        // Concord no longer knows this relay (the call was deleted, or it was never Concord's): leave now.
        const status = Number(err?.status);
        if (status === 401 || status === 404) {
          log(`report refused (${status}): leaving`);
          if (!final) leave('Concord no longer knows this call');
          return;
        }
        // Concord didn't answer: keep the lines for the next try, and give up if it stays away.
        lines = batch.concat(lines).slice(-MAX_HELD);
        events = evs.concat(events);
        said = acks.concat(said);
        failingSince ||= Date.now();
        log(`report failed: ${err?.message ?? err}`);
        if (!final && Date.now() - failingSince > GIVE_UP_MS) leave('Concord could not be reached');
      } finally {
        flushing = undefined;
        done();
      }
    }

    timer = setInterval(() => {
      if (stopping) return;
      if (Date.now() - started > maxMs) return leave('time limit');
      if (joined && toSay.length && Date.now() - lastSaid >= sayGapMs) {
        lastSaid = Date.now();
        const next = toSay.shift();
        send(`PRIVMSG ${channel} :${next.text}`);
        if (next.id) {
          said.push({ id: next.id, t: lastSaid });
          sentIds.add(next.id);
        }
      }
      if (Date.now() - lastFlush >= FLUSH_MS || lines.length >= MAX_PER_REPORT) void flush();
    }, Math.min(FLUSH_MS, sayGapMs) / 2);
  });
}

/* ------------------------------------------------------------------------------------------ in a Vercel Sandbox */

const isMain = !!process.env.CONCORD_RELAY && /(^|\/)relay\.mjs$/.test(process.argv[1] ?? '');
if (isMain) {
  const cfg = JSON.parse(process.env.CONCORD_RELAY);
  const report = async (body) => {
    const res = await fetch(cfg.reportUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw Object.assign(new Error(`Concord answered ${res.status}`), { status: res.status });
    return res.json();
  };
  runRelay({ ...cfg, report, log: (s) => console.log(s) }).then(
    (why) => {
      console.log(`relay stopped: ${why}`);
      process.exit(0);
    },
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
