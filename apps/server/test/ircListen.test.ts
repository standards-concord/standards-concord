import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Meeting, OntologyProject, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { get, openDb } from '../src/db.js';
import { cleanText, parseIrcLine } from '../src/irc/relay.mjs';
import { createProject, setRoles } from '../src/services/ontologies.js';
import { createSession, createUser } from '../src/services/users.js';
// @ts-expect-error: a plain .mjs test helper without types
import { startIrcStub } from '../../../e2e/irc-stub.mjs';

/**
 * Concord listening to a group's IRC channel (services/ircListen.ts, irc/relay.mjs), against a small IRC server of
 * the tests' own: who may set the channel and start or stop listening, what Concord says in the channel (once, who it
 * is), what it keeps, leaving when asked, and handing over to a fresh connection without losing or doubling a line.
 */

type Stub = {
  port: number;
  say(channel: string, nick: string, text: string): void;
  kick(channel: string, nick: string, by?: string): void;
  state(): { clients: { nick: string; channels: string[] }[]; said: { nick: string; channel: string; text: string }[]; quits: string[] };
  reset(): void;
  close(): Promise<void>;
};

const app = createApp();
const person = (name: string) => createUser({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}.${randomUUID().slice(0, 4)}@mail.example`, provider: 'github', subject: randomUUID() });
let owner: User, editor: User, member: User;
let irc: Stub;
const saved = { ...config.irc };

async function as(u: User | undefined, method: 'get' | 'post' | 'patch', p: string, body?: object) {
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
  Object.assign(config.irc, { enabled: true, server: { host: '127.0.0.1', port: irc.port, secure: false }, runner: 'in-process', relayMaxMs: undefined, nick: 'concord' });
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
    // What the scribe marked shows while the call is on.
    expect(live.minutes?.actions?.[0]?.text).toMatch(/draft the code list/);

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
  it('hands over to a fresh connection, keeping every line once', async () => {
    config.irc.relayMaxMs = 8000;
    const p = await group('#harbour-h');
    const id = (await as(editor, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.id as string;
    await until('Concord in the channel', () => inChannel('#harbour-h', 'concord'));
    let n = 0;
    const talk = setInterval(() => irc.say('#harbour-h', 'ana', `line ${++n}`), 250);
    try {
      // The second connection joins as concord_, the first leaves, and the second takes the nick back.
      await until('the successor', () => inChannel('#harbour-h', 'concord_'), 20_000);
      await until('the first gone, the nick back', () => irc.state().quits.includes('concord') && inChannel('#harbour-h', 'concord') && !inChannel('#harbour-h', 'concord_'), 20_000);
      await new Promise((r) => setTimeout(r, 1500));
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
