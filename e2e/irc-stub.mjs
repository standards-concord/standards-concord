// A small IRC server for the tests: enough of the protocol for Concord's relay (registration, JOIN, PRIVMSG, NICK,
// PING, QUIT, KICK), plus a way for a test to speak in a channel as someone else and to see what Concord did.
//
//   import { startIrcStub } from './irc-stub.mjs'   (the server's own tests)
//   node e2e/irc-stub.mjs <irc port> <control port> (the browser tests: playwright.config.ts starts it)
//
// Control (HTTP, JSON):
//   POST /say   { channel, nick, text }   someone says text in channel (Concord hears it)
//   POST /kick  { channel, nick, by }     someone removes a nick from the channel
//   GET  /state                            { clients: [{ nick, channels }], said: [{ nick, channel, text }], quits: [nick], commands: [line] }
//   POST /reset                            forget what was said and who quit
//   (in-process only) drop(nick)           the nick's connection is lost, without a QUIT

import http from 'node:http';
import net from 'node:net';

export async function startIrcStub({ port = 0, host = '127.0.0.1' } = {}) {
  const clients = new Set();
  const said = [];
  const quits = [];
  const log = [];
  const send = (c, line) => {
    if (!c.sock.destroyed) c.sock.write(`${line}\r\n`);
  };
  const inChannel = (ch) => [...clients].filter((c) => c.channels.has(ch.toLowerCase()));
  const byNick = (nick) => [...clients].find((c) => c.nick?.toLowerCase() === nick.toLowerCase());

  const server = net.createServer((sock) => {
    const c = { sock, nick: undefined, user: false, channels: new Set(), registered: false };
    clients.add(c);
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const raw = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (raw) onLine(c, raw);
      }
    });
    sock.on('close', () => leaveAll(c, 'gone'));
    sock.on('error', () => undefined);
  });

  function leaveAll(c, why) {
    if (!clients.has(c)) return;
    clients.delete(c);
    for (const ch of c.channels) for (const o of inChannel(ch)) send(o, `:${c.nick}!u@stub QUIT :${why}`);
    c.channels.clear();
  }
  function onLine(c, raw) {
    log.push(raw);
    const [head, ...trail] = raw.split(' :');
    const parts = head.split(' ');
    const cmd = parts[0].toUpperCase();
    const text = trail.join(' :');
    switch (cmd) {
      case 'NICK': {
        const want = parts[1];
        if (byNick(want) && byNick(want) !== c) return send(c, `:stub 433 ${c.nick ?? '*'} ${want} :Nickname is already in use`);
        const old = c.nick;
        c.nick = want;
        if (c.registered) {
          for (const o of clients) if (o === c || [...o.channels].some((ch) => c.channels.has(ch))) send(o, `:${old}!u@stub NICK :${want}`);
        } else if (c.user) welcome(c);
        return;
      }
      case 'USER':
        c.user = true;
        if (c.nick && !c.registered) welcome(c);
        return;
      case 'JOIN': {
        const ch = parts[1].toLowerCase();
        c.channels.add(ch);
        for (const o of inChannel(ch)) send(o, `:${c.nick}!u@stub JOIN ${parts[1]}`);
        send(c, `:stub 366 ${c.nick} ${parts[1]} :End of /NAMES list.`);
        return;
      }
      case 'PRIVMSG': {
        const ch = parts[1];
        said.push({ nick: c.nick, channel: ch, text });
        for (const o of inChannel(ch)) if (o !== c) send(o, `:${c.nick}!u@stub PRIVMSG ${ch} :${text}`);
        return;
      }
      case 'PING':
        return send(c, `:stub PONG stub :${text || parts[1] || ''}`);
      case 'QUIT':
        quits.push(c.nick);
        // Gone from its channels at once, as on a real server: not only once its side of the connection closes too
        // (Concord's relay reports its last before closing, so a test could see the call end with it still listed).
        leaveAll(c, text || 'Quit');
        send(c, 'ERROR :Closing link');
        c.sock.end();
        return;
      default:
    }
  }
  function welcome(c) {
    c.registered = true;
    send(c, `:stub 001 ${c.nick} :Welcome to the test IRC server`);
  }

  await new Promise((resolve) => server.listen(port, host, resolve));
  return {
    port: server.address().port,
    say(channel, nick, text) {
      for (const o of inChannel(channel)) send(o, `:${nick}!u@stub PRIVMSG ${channel} :${text}`);
    },
    kick(channel, nick, by = 'chair') {
      const c = byNick(nick);
      if (!c) return;
      for (const o of inChannel(channel)) send(o, `:${by}!u@stub KICK ${channel} ${nick} :out`);
      c.channels.delete(channel.toLowerCase());
    },
    /** The connection of a nick is lost (no QUIT): as when the network drops. */
    drop(nick) {
      const c = byNick(nick);
      if (c) c.sock.destroy();
    },
    state: () => ({ clients: [...clients].map((c) => ({ nick: c.nick, channels: [...c.channels] })), said: [...said], quits: [...quits], commands: [...log] }),
    reset() {
      said.length = 0;
      quits.length = 0;
      log.length = 0;
    },
    close: () =>
      new Promise((resolve) => {
        for (const c of clients) c.sock.destroy();
        server.close(() => resolve());
      }),
  };
}

const main = process.argv[1] && /irc-stub\.mjs$/.test(process.argv[1]);
if (main) {
  const irc = await startIrcStub({ port: Number(process.argv[2] ?? 6668) });
  const control = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const b = body ? JSON.parse(body) : {};
    const json = (v) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(v));
    };
    if (req.method === 'POST' && req.url === '/say') return json((irc.say(b.channel, b.nick, b.text), { ok: true }));
    if (req.method === 'POST' && req.url === '/kick') return json((irc.kick(b.channel, b.nick, b.by), { ok: true }));
    if (req.method === 'POST' && req.url === '/reset') return json((irc.reset(), { ok: true }));
    if (req.method === 'GET' && req.url === '/state') return json(irc.state());
    if (req.method === 'GET' && req.url === '/') return json({ ok: true });
    res.statusCode = 404;
    res.end();
  });
  control.listen(Number(process.argv[3] ?? 6669), '127.0.0.1', () => console.log(`irc stub on ${irc.port}, control on ${process.argv[3] ?? 6669}`));
}
