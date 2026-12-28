import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Meeting, OntologyProject, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { get, openDb, put, remove } from '../src/db.js';
import { cleanText, parseIrcLine } from '../src/irc/relay.mjs';
import { running } from '../src/services/ircListen.js';
import { llm } from '../src/llm/provider.js';
import { meetingLock } from '../src/services/meetings.js';
import { createProject, setRoles } from '../src/services/ontologies.js';
import { createSession, createUser } from '../src/services/users.js';
// @ts-expect-error: a plain .mjs test helper without types
import { startIrcStub } from '../../../e2e/irc-stub.mjs';

/**
 * Concord listening to a group's IRC channel (services/ircListen.ts, irc/relay.mjs), against a small IRC server of
 * the tests' own: who may set the channel and start or stop listening, what Concord says in the channel (once, who it
 * is), what it keeps, leaving when asked, and handing over to a fresh connection without losing or doubling a line.
 */

/**
 * A stand-in for Vercel Sandbox (@vercel/sandbox), for the hosted site's path: each "sandbox" runs relay.mjs on its own,
 * as `node relay.mjs` would in a real one, reporting to this server over HTTP.
 */
const fake = vi.hoisted(() => ({ made: [] as { name: string; opts: Record<string, unknown>; dir?: string; child?: ChildProcess; stopped: boolean }[] }));
vi.mock('@vercel/sandbox', () => {
  class Sandbox {
    constructor(public box: (typeof fake.made)[number]) {}
    get name() {
      return this.box.name;
    }
    static async create(opts: Record<string, unknown>) {
      const box = { name: `sbx_${fake.made.length + 1}`, opts, stopped: false };
      fake.made.push(box);
      return new Sandbox(box);
    }
    static async get({ name }: { name: string }) {
      const box = fake.made.find((b) => b.name === name);
      if (!box) throw new Error('no such sandbox');
      return new Sandbox(box);
    }
    async writeFiles(files: { path: string; content: Buffer }[]) {
      this.box.dir ??= await fsp.mkdtemp(path.join(os.tmpdir(), 'sbx-'));
      for (const f of files) await fsp.writeFile(path.join(this.box.dir, f.path), f.content);
    }
    async runCommand({ cmd, args, env }: { cmd: string; args: string[]; env: Record<string, string> }) {
      this.box.child = spawn(cmd, args, { cwd: this.box.dir, env: { ...process.env, ...env }, stdio: 'ignore' });
    }
    async stop() {
      this.box.stopped = true;
      this.box.child?.kill();
    }
  }
  return { Sandbox };
});

type Stub = {
  port: number;
  say(channel: string, nick: string, text: string): void;
  kick(channel: string, nick: string, by?: string): void;
  state(): { clients: { nick: string; channels: string[] }[]; said: { nick: string; channel: string; text: string }[]; quits: string[]; commands: string[] };
  reset(): void;
  close(): Promise<void>;
};

const app = createApp();
const person = (name: string) => createUser({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}.${randomUUID().slice(0, 4)}@mail.example`, provider: 'github', subject: randomUUID() });
let owner: User, editor: User, member: User;
let irc: Stub;
const { scribeTest: _scribeTest, ...saved } = { ...config.irc };

async function as(u: User | undefined, method: 'get' | 'post' | 'patch' | 'delete', p: string, body?: object) {
  const r = request(app)[method](`/api${p}`).set('Cookie', u ? `concord_session=${await createSession(u.id, 'github')}` : '');
  return body ? await r.send(body) : await r;
}
async function until<T>(what: string, f: () => Promise<T | undefined | false> | T | undefined | false, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const meeting = async (id: string) => (await get<Meeting>('meetings', id))!;
type Rec = { id: string; relays: { nick: string; gone?: boolean; lastReportAt?: number; nickAsks?: number }[]; log: unknown[]; lastLineAt?: number; startedAt: number };
const record = (id: string) => get<Rec>('kv', `irc:${id}`);
/** Changes what Concord keeps about a call, as its own reports do: under the call's lock. */
const changeRecord = (id: string, f: (r: Rec) => void) =>
  meetingLock(id, async () => {
    const r = (await record(id))!;
    f(r);
    await put('kv', r);
  });
/** Someone in the channel, on their own connection. */
async function ircPerson(nick: string, channel: string) {
  const sock = net.connect({ host: '127.0.0.1', port: irc.port });
  await new Promise((r) => sock.once('connect', r));
  sock.write(`NICK ${nick}\r\nUSER ${nick} 0 * :${nick}\r\nJOIN ${channel}\r\n`);
  await until(`${nick} in the channel`, () => inChannel(channel, nick));
  return { say: (text: string) => sock.write(`PRIVMSG ${channel} :${text}\r\n`), close: () => sock.destroy() };
}
const inChannel = (channel: string, nick: string) => irc.state().clients.some((c) => c.nick === nick && c.channels.includes(channel));

async function group(channel: string) {
  const p: OntologyProject = await createProject({ title: `Harbour ${randomUUID().slice(0, 4)}`, description: 'Harbour data.', prefix: 'hb', governanceTemplate: 'steward-led' }, owner);
  await setRoles(p.id, editor.id, ['editor']);
  await setRoles(p.id, member.id, ['member']);
  expect((await as(owner, 'patch', `/ontologies/${p.id}`, { ircChannel: channel })).status).toBe(200);
  return p;
}

beforeAll(async () => {
  await openDb();
  [owner, editor, member] = [await person('Olive Owner'), await person('Eda Editor'), await person('Mo Member')];
  irc = (await startIrcStub()) as Stub;
}, 120_000);
beforeEach(() => {
  Object.assign(config.irc, { enabled: true, server: { host: '127.0.0.1', port: irc.port, secure: false }, runner: 'in-process', relayMaxMs: undefined, nick: 'concord', approval: 'none' });
  irc.reset();
});
afterAll(async () => {
  Object.assign(config.irc, saved);
  await irc.close();
});

describe('the relay', () => {
  it('reads IRC protocol lines', () => {
    expect(parseIrcLine(':mei!m@host PRIVMSG #hdcg :ACTION: tom to draft it')).toEqual({ prefix: 'mei!m@host', nick: 'mei', command: 'PRIVMSG', params: ['#hdcg', 'ACTION: tom to draft it'] });
    expect(parseIrcLine('PING :irc.example.org')).toMatchObject({ command: 'PING', params: ['irc.example.org'] });
    expect(parseIrcLine('@time=x :srv 001 concord :Welcome')).toMatchObject({ command: '001', params: ['concord', 'Welcome'] });
    // Servers end lines with \r\n: a \r left on the channel name meant Concord never saw itself join.
    expect(parseIrcLine(':concord!u@h JOIN #hdcg\r').params).toEqual(['#hdcg']);
  });
  // A line break in text Concord says would let it start a second command (QUIT, JOIN elsewhere): it can't.
  it('never sends a line break or control character', () => {
    expect(cleanText('hello\r\nQUIT :bye\u0001')).toBe('hello QUIT :bye');
    expect(cleanText('x'.repeat(900))).toHaveLength(400);
  });
});

describe('setting the channel', () => {
  it('owners and stewards set it; others cannot; a bad name is refused', async () => {
    const p = await group('#harbour-a');
    expect((await as(owner, 'get', `/ontologies/${p.id}`)).body.ircChannel).toBe('#harbour-a');
    expect((await as(editor, 'patch', `/ontologies/${p.id}`, { ircChannel: '#other' })).status).toBe(403);
    expect((await as(member, 'patch', `/ontologies/${p.id}`, { ircChannel: '#other' })).status).toBe(403);
    const bad = await as(owner, 'patch', `/ontologies/${p.id}`, { ircChannel: '#a b\r\nQUIT' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/channel name/);
    expect((await as(owner, 'patch', `/ontologies/${p.id}`, { ircChannel: 'harbour-b' })).body.ircChannel).toBe('#harbour-b');
    expect((await as(owner, 'patch', `/ontologies/${p.id}`, { ircChannel: '' })).body.ircChannel).toBeUndefined();
  });
});

describe('listening', () => {
  it('a facilitator starts it; Concord joins, says once who it is, keeps what is said, and leaves when anyone asks', async () => {
    const p = await group('#harbour-c');
    expect((await as(member, 'post', `/ontologies/${p.id}/meetings/irc`, {})).status).toBe(403);
    const started = await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, { title: 'Harbour weekly' });
    expect(started.status).toBe(201);
    const id = started.body.id as string;
    expect(started.body).toMatchObject({ source: 'irc', status: 'live', title: 'Harbour weekly', irc: { channel: '#harbour-c', state: expect.stringMatching(/starting|listening/) } });
    await until('Concord in the channel', () => inChannel('#harbour-c', 'concord'));
    // Only one listener per group at a time.
    expect((await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).status).toBe(409);

    await until('the introduction', () => irc.state().said.some((s) => s.nick === 'concord'));
    irc.say('#harbour-c', 'ana', 'Topic: Berth codes');
    irc.say('#harbour-c', 'ana', 'tom: we need codes for berths with tidal limits');
    irc.say('#harbour-c', 'ana', 'RESOLVED: berth codes follow the port authority list');
    irc.say('#harbour-c', 'ana', 'ACTION: tom to draft the code list');
    irc.say('#harbour-c', 'ana', 's/tidal limits/tide limits/');
    const live = await until('lines kept', async () => ((await meeting(id)).transcript.length >= 5 ? meeting(id) : undefined));
    expect(live.irc?.state).toBe('listening');
    expect(live.transcript[1]).toMatchObject({ speaker: 'ana', text: expect.stringContaining('tidal') });
    // The minutes are worked out once, at the end, when corrections can be applied to every line.
    expect(live.minutes).toBeUndefined();

    irc.say('#harbour-c', 'gareth', 'concord, bye');
    const done = await until('the call written up', async () => ((await meeting(id)).status === 'analysed' ? meeting(id) : undefined), 30_000);
    expect(irc.state().quits).toContain('concord');
    expect(done.irc).toMatchObject({ state: 'stopped', stopReason: 'Asked to leave in the channel by gareth.' });
    // Read again as a whole: the correction is applied, and the decision and action are as the scribe marked them.
    expect(done.transcript.some((l) => /tide limits/.test(l.text))).toBe(true);
    expect(done.transcript.some((l) => /^s\//.test(l.text))).toBe(false);
    expect(done.minutes?.decisions?.map((d) => d.text)).toEqual(['berth codes follow the port authority list']);
    // It spoke once: the introduction. Nothing it heard, and none of the minutes, went back into the channel.
    const own = irc.state().said.filter((s) => s.nick === 'concord');
    expect(own).toHaveLength(1);
    expect(own[0].text).toMatch(/only listens/);
    // The raw channel log isn't kept once the call is written up, and deleting the call forgets the rest.
    expect((await record(id))?.log).toEqual([]);
    expect((await as(owner, 'delete', `/meetings/${id}`)).status).toBeLessThan(300);
    expect(await record(id)).toBeUndefined();
  });

  // Reading the channel beside a bot call (0.91.0) made these checks look at whether Concord was in the channel, so a
  // call whose write-up failed once (left live, Concord already gone) could never be finished again.
  it('a call whose write-up failed once is written up when someone next looks at it', async () => {
    const p = await group('#harbour-w');
    const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
    await until('Concord in the channel', () => inChannel('#harbour-w', 'concord'));
    irc.say('#harbour-w', 'ana', 'RESOLVED: berth codes follow the port authority list');
    await until('the line', async () => (await meeting(id)).transcript.length >= 1);
    const spy = vi.spyOn(llm, 'json').mockRejectedValueOnce(new Error('the model is down'));
    try {
      await as(owner, 'post', `/meetings/${id}/irc/stop`);
      await until('the write-up failed', async () => {
        const x = await meeting(id);
        return x.status === 'live' && x.irc?.state === 'stopped' && !spy.mock.results.some((r) => r.type === 'incomplete') && spy.mock.calls.length > 0;
      });
    } finally {
      spy.mockRestore();
    }
    await until('settled', async () => (await meeting(id)).status !== 'processing');
    expect((await as(owner, 'get', `/meetings/${id}`)).status).toBe(200);
    await until('the call written up', async () => (await meeting(id)).status === 'analysed', 30_000);
  });

  // Taking the channel from a call whose relay had gone silent ended that call inside the new call's transaction, and its
  // write-up, started in the background, was refused once the transaction ended: it stayed live until someone looked.
  it('another group taking the channel from a call whose connection was lost writes that call up', async () => {
    const a = await group('#harbour-x');
    const first = (await as(editor, 'post', `/ontologies/${a.id}/meetings/irc`, {})).body.id as string;
    await until('Concord in the channel', () => inChannel('#harbour-x', 'concord'));
    irc.say('#harbour-x', 'ana', 'RESOLVED: berth codes follow the port authority list');
    await until('the line', async () => (await meeting(first)).transcript.length >= 1);
    // Its reports stop reaching Concord (a key Concord no longer knows), and it hasn't reported for a while.
    await changeRecord(first, (r) => r.relays.forEach((x) => Object.assign(x, { keyHash: 'gone', lastReportAt: Date.now() - 100_000, startedAt: Date.now() - 100_000 })));
    const b = await group('#harbour-x');
    const second = await as(editor, 'post', `/ontologies/${b.id}/meetings/irc`, {});
    expect(second.status).toBe(201);
    // Written up without anyone opening it.
    await until('the first call written up', async () => (await meeting(first)).status === 'analysed', 30_000);
    await as(owner, 'post', `/meetings/${second.body.id}/irc/stop`);
    await until('the second call written up', async () => (await meeting(second.body.id)).status !== 'live', 30_000);
  });

  // Dropping lines both relays heard during a handover used to drop the same person saying the same thing twice.
  it('keeps the same words said twice (q+, +1)', async () => {
    const p = await group('#harbour-q');
    const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
    await until('Concord in the channel', () => inChannel('#harbour-q', 'concord'));
    for (const t of ['q+', 'q-', 'q+', '+1', '+1']) irc.say('#harbour-q', 'ana', t);
    const live = await until('every line', async () => ((await meeting(id)).transcript.length >= 5 ? meeting(id) : undefined));
    expect(live.transcript.map((l) => l.text)).toEqual(['q+', 'q-', 'q+', '+1', '+1']);
    await as(owner, 'post', `/meetings/${id}/irc/stop`);
    await until('the call written up', async () => (await meeting(id)).status === 'analysed', 30_000);
  });

  // A report that only matched a line the other relay had passed on didn't write that down, so the same words said
  // again a moment later, heard by that relay alone, were taken for the same line and dropped.
  it('during a handover, a line both relays heard is kept once, and the same words said again are kept', async () => {
    const p = await group('#harbour-k');
    const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
    await until('Concord listening', async () => (await meeting(id)).irc?.state === 'listening');
    // A second relay, as during a handover, reporting with a key of the test's own.
    const key = `cnc_${randomUUID()}`;
    await changeRecord(id, (r) => void r.relays.push({ id: 'second', keyHash: createHash('sha256').update(key).digest('hex'), nick: 'concord_', startedAt: Date.now(), lastReportAt: Date.now(), joined: true } as Rec['relays'][number]));
    const report = (lines: { t: number; nick: string; text: string }[]) =>
      request(app).post(`/api/irc/relay/${id}`).set('Authorization', `Bearer ${key}`).send({ lines, events: [], nick: 'concord_', joined: true, ageMs: 1000, final: false });
    irc.say('#harbour-k', 'ana', '+1');
    await until('the first relay’s line', async () => (await meeting(id)).transcript.length === 1);
    const t = Date.now();
    expect((await report([{ t, nick: 'ana', text: '+1' }])).status).toBe(200); // the same line: one +1
    expect((await meeting(id)).transcript).toHaveLength(1);
    expect((await report([{ t: t + 1000, nick: 'ana', text: '+1' }])).status).toBe(200); // said again: two
    expect((await meeting(id)).transcript.map((l) => l.text)).toEqual(['+1', '+1']);
    await changeRecord(id, (r) => void (r.relays.find((x) => (x as { id?: string }).id === 'second')!.gone = true));
    await as(owner, 'post', `/meetings/${id}/irc/stop`);
    await until('the call written up', async () => (await meeting(id)).status === 'analysed', 30_000);
  });

  // A relay Concord had counted as gone was answered with nothing: it stayed in the channel, didn't hear "bye", and its
  // lines landed in a call that was already written up.
  it('tells a relay it counts as gone to leave, and keeps nothing it hears', async () => {
    const p = await group('#harbour-r');
    const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
    await until('Concord in the channel', () => inChannel('#harbour-r', 'concord'));
    await changeRecord(id, (r) => void (r.relays[0].gone = true));
    irc.say('#harbour-r', 'ana', 'RESOLVED: heard after Concord counted the relay gone');
    await until('Concord gone', () => !inChannel('#harbour-r', 'concord'));
    const done = await until('the call ended', async () => ((await meeting(id)).status !== 'live' ? meeting(id) : undefined), 30_000);
    expect(done.transcript.some((l) => /counted the relay gone/.test(l.text))).toBe(false);
  });

  it('leaves when the channel goes quiet, and after four hours', async () => {
    for (const [channel, change, reason] of [
      ['#harbour-s', (r: Rec) => void (r.lastLineAt = Date.now() - 21 * 60_000), 'The channel went quiet.'],
      ['#harbour-t', (r: Rec) => void (r.startedAt = Date.now() - 4 * 3600_000 - 1000), 'Concord follows a call for four hours at most.'],
    ] as const) {
      const p = await group(channel);
      const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
      await until('Concord in the channel', () => inChannel(channel, 'concord'));
      await changeRecord(id, change);
      const done = await until('the call ended', async () => ((await meeting(id)).status !== 'live' ? meeting(id) : undefined), 30_000);
      expect(done.irc?.stopReason).toBe(reason);
      expect(inChannel(channel, 'concord')).toBe(false);
    }
  });

  // With someone holding the nick, Concord used to send NICK concord every second for the whole call, and dropped
  // that person's lines as its own.
  it('with the nick taken, stays concord_, asks for it back rarely, and keeps the holder’s lines', async () => {
    const holder = await ircPerson('concord', '#harbour-u');
    try {
      const p = await group('#harbour-u');
      const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
      await until('Concord in the channel', () => inChannel('#harbour-u', 'concord_'));
      holder.say('present+ the person called concord');
      await until('their line', async () => (await meeting(id)).transcript.some((l) => l.speaker === 'concord'));
      await new Promise((r) => setTimeout(r, 6000));
      // Its own first try, its fallback, and one ask to take the nick back: not one a second.
      const asks = irc.state().commands.filter((c) => c === 'NICK concord').length;
      expect(asks).toBeLessThanOrEqual(3);
      expect((await record(id))?.relays[0].nickAsks).toBe(1);
      expect(inChannel('#harbour-u', 'concord_')).toBe(true);
      await as(owner, 'post', `/meetings/${id}/irc/stop`);
      await until('the call written up', async () => (await meeting(id)).status === 'analysed', 30_000);
    } finally {
      holder.close();
    }
  }, 60_000);

  // A successor that couldn't join was started again at every report, every two seconds, until the first relay's limit.
  it('a handover that fails is not retried at every report', async () => {
    const holders = await Promise.all(['concord_', 'concord__', 'concord___', 'concord____'].map((n) => ircPerson(n, '#harbour-z')));
    try {
      config.irc.relayMaxMs = 40_000;
      const p = await group('#harbour-z');
      const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
      await until('Concord in the channel', () => inChannel('#harbour-z', 'concord'));
      await until('a successor tried', async () => ((await record(id))?.relays.length ?? 0) >= 2, 45_000);
      // The first carries on meanwhile (its own limit is at 35 s; the handover started at 30 s).
      expect(inChannel('#harbour-z', 'concord')).toBe(true);
      // Two more reports' time: before, each started another successor.
      await new Promise((r) => setTimeout(r, 4500));
      const r = (await record(id))!;
      expect(r.relays).toHaveLength(2);
      expect((r as Rec & { handovers?: number }).handovers).toBe(1);
      config.irc.relayMaxMs = undefined;
      await as(owner, 'post', `/meetings/${id}/irc/stop`);
      await until('the call written up', async () => (await meeting(id)).status === 'analysed', 30_000);
    } finally {
      config.irc.relayMaxMs = undefined;
      for (const h of holders) h.close();
    }
  }, 120_000);

  it('cannot be written up while Concord is still listening', async () => {
    const p = await group('#harbour-v');
    const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
    await until('Concord listening', async () => (await meeting(id)).irc?.state === 'listening');
    const early = await as(owner, 'post', `/meetings/${id}/analyse`);
    expect(early.status).toBe(409);
    // Proposing from it would write it up too.
    expect((await as(owner, 'post', `/meetings/${id}/propose`)).status).toBe(409);
    expect((await meeting(id)).irc?.state).toBe('listening');
    await as(owner, 'post', `/meetings/${id}/irc/stop`);
    await until('the call written up', async () => (await meeting(id)).status === 'analysed', 30_000);
  });

  it('a facilitator stops it; someone else cannot', async () => {
    const p = await group('#harbour-d');
    const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
    await until('Concord in the channel', () => inChannel('#harbour-d', 'concord'));
    irc.say('#harbour-d', 'ana', 'present+ ana');
    await until('a line', async () => (await meeting(id)).transcript.length > 0);
    expect((await as(member, 'post', `/meetings/${id}/irc/stop`)).status).toBe(403);
    const stop = await as(owner, 'post', `/meetings/${id}/irc/stop`);
    expect(stop.status).toBe(200);
    expect(stop.body.irc.state).toMatch(/stopping|stopped/);
    await until('Concord gone', () => !inChannel('#harbour-d', 'concord'));
    const done = await until('the call written up', async () => ((await meeting(id)).status === 'analysed' ? meeting(id) : undefined), 30_000);
    expect(done.irc?.stopReason).toBe('Stopped by Olive Owner.');
  });

  it('is refused when the server has it switched off, or the group has no channel', async () => {
    const p = await group('#harbour-e');
    config.irc.enabled = false;
    const off = await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {});
    expect(off.status).toBe(409);
    expect(off.body.error).toMatch(/isn’t switched on/);
    config.irc.enabled = true;
    await as(owner, 'patch', `/ontologies/${p.id}`, { ircChannel: '' });
    expect((await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.error).toMatch(/Set the group’s IRC channel first/);
  });

  it('takes reports only with the relay’s own key', async () => {
    const p = await group('#harbour-f');
    const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
    await until('Concord in the channel', () => inChannel('#harbour-f', 'concord'));
    const forged = await request(app).post(`/api/irc/relay/${id}`).set('Authorization', 'Bearer cnc_not-the-key').send({ lines: [{ t: Date.now(), nick: 'x', text: 'RESOLVED: forged' }], events: [], nick: 'concord', joined: true, ageMs: 0, final: false });
    expect(forged.status).toBe(401);
    expect((await request(app).post(`/api/irc/relay/${id}`).send({})).status).toBe(401);
    await as(owner, 'post', `/meetings/${id}/irc/stop`);
    await until('the call written up', async () => (await meeting(id)).status === 'analysed', 30_000);
    expect((await meeting(id)).transcript.some((l) => /forged/.test(l.text))).toBe(false);
  });

  it('leaves when removed from the channel', async () => {
    const p = await group('#harbour-g');
    const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
    await until('Concord in the channel', () => inChannel('#harbour-g', 'concord'));
    irc.kick('#harbour-g', 'concord', 'chairbot');
    const done = await until('the call ended', async () => ((await meeting(id)).status !== 'live' ? meeting(id) : undefined), 30_000);
    expect(done.irc?.stopReason).toBe('Removed from the channel by chairbot.');
  });

  // A relay with a time limit (a Vercel Sandbox: 45 minutes on the free plan) is replaced before it runs out.
  it('hands over to a fresh connection, keeping every line once', { timeout: 120_000 }, async () => {
    // Lead ten seconds: the successor starts at 30 s, and the first relay's own limit is 35 s, so it leaves because it
    // was told to, with time to spare on a slow machine.
    config.irc.relayMaxMs = 40_000;
    const p = await group('#harbour-h');
    const before = new Set(running.keys());
    const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
    const first = [...running.entries()].find(([k]) => !before.has(k))![1];
    await until('Concord in the channel', () => inChannel('#harbour-h', 'concord'));
    let n = 0;
    const talk = setInterval(() => irc.say('#harbour-h', 'ana', `line ${++n}`), 250);
    try {
      // The second connection joins as concord_, the first leaves, and the second takes the nick back.
      await until('the successor', () => inChannel('#harbour-h', 'concord_'), 45_000);
      await until('the first gone, the nick back', () => irc.state().quits.includes('concord') && inChannel('#harbour-h', 'concord') && !inChannel('#harbour-h', 'concord_'), 20_000);
      await new Promise((r) => setTimeout(r, 1500));
      // The first left because Concord handed over, not at its own limit.
      expect(await first).toBe('Handing over to a fresh connection');
    } finally {
      clearInterval(talk);
    }
    const said = n;
    await until('every line kept', async () => (await meeting(id)).transcript.length >= said - 1, 10_000);
    const texts = (await meeting(id)).transcript.map((l) => l.text);
    expect(new Set(texts).size).toBe(texts.length);
    expect(texts.length).toBeGreaterThanOrEqual(said - 1);
    // Introduced once, by the first connection only.
    expect(irc.state().said.filter((s) => /only listens/.test(s.text))).toHaveLength(1);
    config.irc.relayMaxMs = undefined;
    await as(owner, 'post', `/meetings/${id}/irc/stop`);
    await until('the call written up', async () => (await meeting(id)).status === 'analysed', 30_000);
  });
});

describe('on the hosted site (a Vercel Sandbox per call)', () => {
  let server: ReturnType<typeof app.listen>;
  const publicUrl = config.publicUrl;
  beforeAll(async () => {
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    config.publicUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    config.publicUrl = publicUrl;
    for (const b of fake.made) b.child?.kill();
    await new Promise((r) => server.close(r));
  });

  it('runs the relay on its own in a sandbox that reaches only the IRC server and Concord, and stops it after', async () => {
    config.irc.runner = 'vercel-sandbox';
    const p = await group('#harbour-w');
    const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
    const box = fake.made.at(-1)!;
    // Not kept after the call, and allowed to reach only Concord by name and the IRC server by address.
    expect(box.opts).toMatchObject({ persistent: false, networkPolicy: { allow: ['127.0.0.1'], subnets: { allow: ['127.0.0.1/32'] } }, tags: { meeting: id } });
    await until('Concord in the channel', () => inChannel('#harbour-w', 'concord'));
    irc.say('#harbour-w', 'ana', 'ACTION: ana to send the berth list');
    await until('the line', async () => (await meeting(id)).transcript.length > 0);
    irc.say('#harbour-w', 'ana', 'concord, bye');
    const done = await until('the call written up', async () => ((await meeting(id)).status === 'analysed' ? meeting(id) : undefined), 30_000);
    expect(done.minutes?.actions?.map((a) => a.text)).toEqual(['ana to send the berth list']);
    expect(irc.state().quits).toContain('concord');
    await until('the sandbox stopped', () => box.stopped);
  }, 60_000);

  it('a sandbox that dies without a word: the call ends when someone opens it, and a new one can start', async () => {
    config.irc.runner = 'vercel-sandbox';
    const p = await group('#harbour-x');
    const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
    const box = fake.made.at(-1)!;
    await until('Concord in the channel', () => inChannel('#harbour-x', 'concord'));
    box.child!.kill('SIGKILL');
    await until('Concord gone', () => !inChannel('#harbour-x', 'concord'));
    // As if its last report were long ago (a relay counts as lost after 90 seconds of silence).
    await changeRecord(id, (r) => r.relays.forEach((x) => (x.lastReportAt = Date.now() - 100_000)));
    // A new start ends the lost call first, rather than refuse because one is "already listening".
    const again = await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {});
    expect(again.status).toBe(201);
    const lost = await until('the lost call ended', async () => ((await meeting(id)).status !== 'live' ? meeting(id) : undefined), 30_000);
    expect(lost.irc?.stopReason).toBe('Concord lost the connection to the channel.');
    await until('the new one in the channel', () => inChannel('#harbour-x', 'concord'));
    await as(owner, 'post', `/meetings/${again.body.id}/irc/stop`);
    await until('the new call written up', async () => (await meeting(again.body.id)).status === 'analysed', 30_000);
  }, 60_000);

  // A relay Concord no longer knew (its key refused) kept trying for five minutes, sitting in the channel.
  it('a relay Concord no longer knows leaves at once', async () => {
    config.irc.runner = 'vercel-sandbox';
    const p = await group('#harbour-y');
    const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
    await until('Concord in the channel', () => inChannel('#harbour-y', 'concord'));
    await meetingLock(id, () => remove('kv', `irc:${id}`));
    await until('Concord gone', () => !inChannel('#harbour-y', 'concord'), 10_000);
    await as(owner, 'post', `/meetings/${id}/irc/stop`);
    await until('the call written up', async () => (await meeting(id)).status === 'analysed', 30_000);
  }, 30_000);
});
