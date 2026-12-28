// AUTHORED-BY Claude Opus 5.5
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Meeting, OntologyProject, TranscriptLine, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { get, openDb, put } from '../src/db.js';
import { meetingLock } from '../src/services/meetings.js';
import { llm } from '../src/llm/provider.js';
import { createHash } from 'node:crypto';
import { channelAsk, relayReport } from '../src/services/ircListen.js';
import * as scribe from '../src/services/ircScribe.js';
import { createProject, setRoles } from '../src/services/ontologies.js';
import { createSession, createUser } from '../src/services/users.js';
import { parseIrcEvents, scribeCommand } from '../src/services/w3cMinutes.js';
// @ts-expect-error: a plain .mjs test helper without types
import { startIrcStub } from '../../../e2e/irc-stub.mjs';

/**
 * Concord writing the minutes in a group's IRC channel (services/ircScribe.ts, ircListen.ts): short summaries of each
 * turn, in order; decisions only when a facilitator clicks; standing down for a person who scribes; stopping and
 * pausing from the channel and the call. Against the IRC stand-in, with a simulated call kept open and the offline
 * stand-in for the model (IRC_SCRIBE_TEST).
 */

type Stub = {
  port: number;
  say(channel: string, nick: string, text: string): void;
  drop(nick: string): void;
  kick(channel: string, nick: string, by?: string): void;
  state(): { clients: { nick: string; channels: string[] }[]; said: { nick: string; channel: string; text: string }[] };
  reset(): void;
  close(): Promise<void>;
};

const app = createApp();
const person = (name: string) => createUser({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}.${randomUUID().slice(0, 4)}@mail.example`, provider: 'github', subject: randomUUID() });
let owner: User, editor: User, member: User;
let irc: Stub;
const { scribeTest: _getter, ...saved } = { ...config.irc };

async function as(u: User, method: 'get' | 'post' | 'patch' | 'put' | 'delete', p: string, body?: object) {
  const r = request(app)[method](`/api${p}`).set('Cookie', `concord_session=${await createSession(u.id, 'github')}`);
  return body ? await r.send(body) : await r;
}
async function until<T>(what: string, f: () => Promise<T | undefined | false> | T | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const meeting = async (id: string) => (await get<Meeting>('meetings', id))!;
const wrote = (channel: string) => irc.state().said.filter((s) => s.nick.startsWith('concord') && s.channel === channel).map((s) => s.text);

async function group(channel: string) {
  const p: OntologyProject = await createProject({ title: `Harbour ${randomUUID().slice(0, 4)}`, description: 'Harbour data.', prefix: 'hb', governanceTemplate: 'steward-led' }, owner);
  await setRoles(p.id, editor.id, ['editor']);
  await setRoles(p.id, member.id, ['member']);
  expect((await as(owner, 'patch', `/ontologies/${p.id}`, { ircChannel: channel })).status).toBe(200);
  return p;
}
/** A simulated call that stays live after its script. */
async function call(p: OntologyProject, lines: TranscriptLine[], delayMs = 400) {
  const r = await as(owner, 'post', `/ontologies/${p.id}/meetings/simulate`, { title: 'Harbour weekly', lines, delayMs, keepOpen: true });
  expect(r.status).toBe(201);
  return r.body as Meeting;
}
const spokenCount = async (id: string) => (await meeting(id)).transcript.filter((l) => l.from !== 'irc').length;
async function writing(m: Meeting, who = owner) {
  const r = await as(who, 'put', `/meetings/${m.id}/irc`, { mode: 'scribe', acknowledgePublic: true });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  await until('writing', async () => (await meeting(m.id)).irc?.scribe?.state === 'writing');
}

beforeAll(async () => {
  await openDb();
  [owner, editor, member] = [await person('Olive Owner'), await person('Eda Editor'), await person('Mo Member')];
  irc = (await startIrcStub()) as Stub;
}, 120_000);
beforeEach(() => {
  Object.assign(config.irc, { enabled: true, write: true, server: { host: '127.0.0.1', port: irc.port, secure: false }, runner: 'in-process', relayMaxMs: undefined, nick: 'concord', approval: 'none', sayGapMs: 200 });
  process.env.IRC_SCRIBE_TEST = 'on';
  irc.reset();
});
afterAll(async () => {
  Object.assign(config.irc, saved);
  delete process.env.IRC_SCRIBE_TEST;
  await irc.close();
});

describe('Concord as scribe', () => {
  it('writes one short summary per turn, in order, and keeps them out of the transcript when the call ends', async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const m = await call(p, [
      { speaker: 'Ana Ruiz', text: 'Well, we should model a berth as a kind of place. It has a code.' },
      { speaker: 'Ana Ruiz', text: 'And a tidal limit.' },
      { speaker: 'Tom Okafor', text: 'Sure. The codes come from the port authority list.' },
      { speaker: 'Mei Chen', text: 'Thanks.' },
      { speaker: 'Ana Ruiz', text: 'Let us agree to add a tidal limit flag.' },
    ]);
    await writing(m);
    // It says who it is, and that it scribes.
    await until('the introduction', () => wrote(channel).includes('scribe+'));
    expect(wrote(channel)[0]).toMatch(/^Concord is taking notes for Olive Owner: short AI summaries/);
    await until('the summaries', () => wrote(channel).filter((t) => /^\w+: says /.test(t)).length >= 2 && wrote(channel).some((t) => t.startsWith('TomOkafor:')));
    const lines = wrote(channel);
    // One summary per turn (the backchannel "Thanks." writes nothing), in order.
    const tom = lines.findIndex((t) => t.startsWith('TomOkafor: says the codes come from the port authority list'));
    expect(tom).toBeGreaterThan(-1);
    expect(lines.filter((t) => t.startsWith('MeiChen:'))).toEqual([]);
    // The page shows what it wrote, once the relay has said it did.
    const view = await until('said on the page', async () => {
      const v = await as(member, 'get', `/meetings/${m.id}/updates?from=0`);
      return v.body.irc.written.some((w: { text: string; status: string }) => w.text.startsWith('TomOkafor:') && w.status === 'said') && v;
    });
    // Suggestions are only for the people who run the call.
    expect(view.body.irc.suggestions).toBeUndefined();

    await until('the last summary', () => wrote(channel).some((t) => t.startsWith('AnaRuiz: says let us agree')), 30_000);
    expect((await as(owner, 'post', `/meetings/${m.id}/end`)).status).toBe(200);
    const done = await until('merged', async () => {
      const x = await meeting(m.id);
      return x.irc?.merged !== undefined && x;
    });
    // Summaries are kept with the call, not in its transcript (what they summarise is there already).
    expect(done.transcript.filter((l) => l.from === 'irc')).toEqual([]);
    expect(done.irc?.wrote?.filter((w) => w.kind === 'summary').map((w) => w.text)).toEqual(expect.arrayContaining([expect.stringMatching(/^TomOkafor: says/)]));
    // As scribe, Concord is in the minutes' header.
    expect(done.minutes?.scribes).toContain('Concord');
  }, 90_000);

  it('writes a decision only when a facilitator puts it in the minutes, once, and writes a topic', async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const m = await call(p, [
      { speaker: 'Ana Ruiz', text: 'Let’s agree to add an expenses flag.' },
      { speaker: 'Tom Okafor', text: 'I will draft the expenses flag definition.' },
    ]);
    await writing(m);
    const suggestions = await until('a suggestion', async () => {
      const s = (await as(owner, 'get', `/meetings/${m.id}/updates?from=0`)).body.irc?.suggestions;
      return s?.some((g: { kind: string }) => g.kind === 'decision') && s;
    });
    // Nothing RESOLVED until someone clicks.
    expect(wrote(channel).some((t) => t.startsWith('RESOLVED'))).toBe(false);
    const g = suggestions.find((x: { kind: string }) => x.kind === 'decision');
    expect(g.text).toBe('Add an expenses flag');
    // A member may not; a double click writes one line.
    expect((await as(member, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'decision', text: g.text, suggestion: g.id, clientId: 'c1' })).status).toBe(403);
    expect((await as(owner, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'decision', text: g.text, suggestion: g.id, clientId: 'c1' })).status).toBe(200);
    expect((await as(owner, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'decision', text: g.text, suggestion: g.id, clientId: 'c1' })).status).toBe(200);
    expect((await as(owner, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'decision', text: g.text, suggestion: g.id, clientId: 'c2' })).status).toBe(409);
    expect((await as(editor, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'topic', text: 'Expenses', clientId: 'c3' })).status).toBe(200);
    await until('the lines', () => wrote(channel).includes('Topic: Expenses'));
    expect(wrote(channel).filter((t) => t === 'RESOLVED: Add an expenses flag')).toHaveLength(1);
    // The channel is on it already.
    expect((await as(editor, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'topic', text: 'expenses', clientId: 'c4' })).status).toBe(409);
    expect((await meeting(m.id)).irc?.scribe?.topic).toBe('Expenses');

    expect((await as(owner, 'post', `/meetings/${m.id}/end`)).status).toBe(200);
    const done = await until('merged', async () => {
      const x = await meeting(m.id);
      return x.irc?.merged !== undefined && x;
    });
    // The clicked lines are in the minutes, in place.
    expect(done.minutes?.decisions.map((d) => d.text)).toEqual(['Add an expenses flag']);
    expect(done.transcript.find((l) => l.from === 'irc' && l.mark === 'decision')).toBeTruthy();
    expect(done.irc?.wrote?.find((w) => w.kind === 'decision')).toMatchObject({ by: owner.id });
  }, 90_000);

  it('stands down for a person who scribes, and only Write again starts it again', async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const lines = Array.from({ length: 30 }, (_, i) => ({ speaker: i % 2 ? 'Tom Okafor' : 'Ana Ruiz', text: `Point number ${i} about berths.` }));
    // Slow enough to stay under fifteen lines a minute.
    const m = await call(p, lines, 4500);
    await writing(m);
    await until('a summary', () => wrote(channel).some((t) => / says point number/.test(t)));
    irc.say(channel, 'harsh', 'scribe+ harsh');
    // (concord_ when a relay from an earlier call has only just left the stand-in.)
    await until('standing down', () => wrote(channel).some((t) => /^scribe- concord_*$/.test(t)));
    expect((await meeting(m.id)).irc?.scribe).toMatchObject({ state: 'stood-down', why: 'harsh is scribing' });
    await until('its notice', () => wrote(channel).some((t) => t === 'Concord will only listen from here: harsh is scribing.'));
    const count = wrote(channel).length;
    await new Promise((r) => setTimeout(r, 3000));
    expect(wrote(channel)).toHaveLength(count);
    // A facilitator's line is refused while someone else scribes.
    expect((await as(owner, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'decision', text: 'x' })).status).toBe(409);
    expect((await as(member, 'post', `/meetings/${m.id}/irc/resume`)).status).toBe(403);
    expect((await as(owner, 'post', `/meetings/${m.id}/irc/resume`)).status).toBe(200);
    await until('scribe+ again', () => wrote(channel).slice(count).includes('scribe+'));
    await until('summaries again', () => wrote(channel).slice(count).some((t) => / says point number/.test(t)), 30_000);
    expect((await as(owner, 'post', `/meetings/${m.id}/end`)).status).toBe(200);
    await until('merged', async () => (await meeting(m.id)).irc?.merged !== undefined);
  }, 90_000);

  it('“concord, stop” in the channel stops the notes and it stays; “concord, bye” makes it leave; the call goes on', async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const lines = Array.from({ length: 30 }, (_, i) => ({ speaker: i % 2 ? 'Tom Okafor' : 'Ana Ruiz', text: `Point number ${i} about berths.` }));
    const m = await call(p, lines, 4500);
    await writing(m);
    await until('a summary', () => wrote(channel).some((t) => / says point number/.test(t)));
    irc.say(channel, 'mei', 'concord, stop');
    await until('stopped', () => wrote(channel).some((t) => t.startsWith('Concord has stopped taking notes (asked by mei)')));
    expect((await meeting(m.id)).irc).toMatchObject({ state: 'listening', scribe: { state: 'paused' } });
    const count = wrote(channel).length;
    await new Promise((r) => setTimeout(r, 3000));
    expect(wrote(channel)).toHaveLength(count);
    irc.say(channel, 'mei', 'concord, bye');
    await until('left', async () => (await meeting(m.id)).irc?.state === 'stopped');
    expect((await meeting(m.id)).status).toBe('live');
    // Once it has left, nothing said in the call is summarised (it used to go on sending speech to the model).
    const slots = async () => ((await get<{ scribe: scribe.ScribeRecord }>('kv', `irc:${m.id}`))!.scribe.slots.length);
    const left = await slots();
    const spoken = await spokenCount(m.id);
    await until('more speech', async () => (await spokenCount(m.id)) >= spoken + 2, 20_000);
    expect(await slots()).toBe(left);
    expect((await as(owner, 'post', `/meetings/${m.id}/end`)).status).toBe(200);
  }, 90_000);

  it('“off the record” said in the call pauses it, and nothing said after it is written, before or after Resume', async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const m = await call(p, [
      { speaker: 'Ana Ruiz', text: 'We should model a berth as a kind of place.' },
      { speaker: 'Tom Okafor', text: 'This is off the record, but the budget is cut.' },
      { speaker: 'Ana Ruiz', text: 'The secret plan is to merge with the other port.' },
      { speaker: 'Tom Okafor', text: 'Right.' },
    ], 1500);
    await writing(m);
    await until('paused', async () => (await meeting(m.id)).irc?.scribe?.state === 'paused', 30_000);
    expect((await meeting(m.id)).irc?.scribe?.why).toBe('Tom Okafor said “off the record” in the call');
    await until('the rest of the script', async () => (await spokenCount(m.id)) === 4, 30_000);
    expect((await as(owner, 'post', `/meetings/${m.id}/irc/resume`)).status).toBe(200);
    await until('taking notes again', () => wrote(channel).includes('(Concord is taking notes again.)'));
    await new Promise((r) => setTimeout(r, 3000));
    expect(wrote(channel).some((t) => /budget|secret|merge/.test(t))).toBe(false);
    expect(wrote(channel)).toContain('(Concord has paused its notes.)');
    expect((await as(owner, 'post', `/meetings/${m.id}/end`)).status).toBe(200);
  }, 90_000);

  it('comes back after a lost connection and carries on writing, but not after being removed from the channel', async () => {
    // A dropped connection used to end Concord's notes for the rest of the call.
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const m = await call(p, Array.from({ length: 30 }, (_, i) => ({ speaker: i % 2 ? 'Ana Ruiz' : 'Tom Okafor', text: `Point number ${i} about berths and their codes.` })), 1500);
    await writing(m);
    await until('introduced', () => wrote(channel).includes('scribe+'));
    const inIt = () => irc.state().clients.filter((c) => c.nick?.startsWith('concord') && c.channels.includes(channel)).map((c) => c.nick!);
    const [first] = await until('in the channel', () => inIt().length === 1 && inIt());
    irc.drop(first);
    await until('gone', () => inIt().length === 0);
    // A decision put in while it is away goes out once it is back, once.
    expect((await as(owner, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'decision', text: 'Berths keep their codes', clientId: randomUUID() })).status).toBe(200);
    // Back within a few seconds, writing again, with what was said meanwhile.
    await until('back', () => inIt().length === 1, 30_000);
    const before = wrote(channel).length;
    await until('writing again', () => wrote(channel).length > before + 1, 30_000);
    await until('the decision', () => wrote(channel).includes('RESOLVED: Berths keep their codes'), 30_000);
    await new Promise((r) => setTimeout(r, 3000));
    expect(wrote(channel).filter((t) => t === 'RESOLVED: Berths keep their codes')).toHaveLength(1);
    const x = await meeting(m.id);
    expect(x.irc?.state).toBe('listening');
    expect(x.irc?.scribe?.state).toBe('writing');
    // Removed by a person: that is an answer, and it stays out.
    irc.kick(channel, inIt()[0], 'mei');
    await until('stopped', async () => (await meeting(m.id)).irc?.state === 'stopped', 30_000);
    await new Promise((r) => setTimeout(r, 7000));
    expect(inIt()).toEqual([]);
    await as(owner, 'post', `/meetings/${m.id}/end`);
  }, 120_000);

  it('stopped while it waits to reconnect, it doesn’t come back', async () => {
    // A reconnect waiting out its delay used to start anyway after a stop, and join the channel for a moment.
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const m = await call(p, Array.from({ length: 30 }, (_, i) => ({ speaker: i % 2 ? 'Ana Ruiz' : 'Tom Okafor', text: `Point number ${i} about berths and their codes.` })), 1500);
    await writing(m);
    await until('introduced', () => wrote(channel).includes('scribe+'));
    const inIt = () => irc.state().clients.filter((c) => c.nick?.startsWith('concord') && c.channels.includes(channel)).map((c) => c.nick!);
    const [first] = await until('in the channel', () => inIt().length === 1 && inIt());
    irc.drop(first);
    await until('gone', () => inIt().length === 0);
    // The reconnect is listed (it waits 5 s before it starts).
    await until('waiting to reconnect', async () => ((await get<{ relays: unknown[] }>('kv', `irc:${m.id}`))?.relays.length ?? 0) >= 2);
    expect((await as(owner, 'post', `/meetings/${m.id}/irc/stop`)).status).toBe(200);
    // From the stop to past the first reconnect's delay (5 s), watched all the way: nobody joined, not even for a moment.
    const seen: string[][] = [];
    for (const until = Date.now() + 9000; Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
      const nicks = irc.state().clients.filter((c) => c.nick?.startsWith('concord') && c.channels.includes(channel)).map((c) => c.nick!);
      if (nicks.length) seen.push(nicks);
    }
    expect(seen).toEqual([]);
    await until('stopped', async () => (await meeting(m.id)).irc?.state === 'stopped', 15_000);
    expect((await meeting(m.id)).irc?.state).toBe('stopped');
    await as(owner, 'post', `/meetings/${m.id}/end`);
  }, 120_000);

  it('won’t write the minutes of a real call in the demo or for a simulated member, even on a test server, or without a real model', async () => {
    // Refusing these used to depend on IRC_SCRIBE_TEST, which also lets the tests' simulated calls through.
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const m = await call(p, [{ speaker: 'Ana Ruiz', text: 'Hello there, berths.' }], 400);
    // The same call as if Concord's bot were in it (a real call).
    await meetingLock(m.id, async () => {
      const x = await meeting(m.id);
      await put('meetings', { ...x, source: 'google-meet-bot', bot: { provider: 'recall', phase: 'booked', status: 'in-call' } } as unknown as Meeting);
    });
    const tryIt = () => as(owner, 'put', `/meetings/${m.id}/irc`, { mode: 'scribe', acknowledgePublic: true });
    // No real model on this server (the offline stand-in): refused.
    let r = await tryIt();
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/needs its AI/);
    // In the demo: refused, whatever the model.
    const project = (await get<OntologyProject>('ontologies', p.id))!;
    await put('ontologies', { ...project, demo: true });
    r = await tryIt();
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/only for real calls/);
    await put('ontologies', project);
    expect((await meeting(m.id)).irc?.scribe).toBeUndefined();
  }, 30_000);

  it('keeps a line put in that the channel never got in the minutes, marked as not confirmed there', async () => {
    // Such a line used to be lost when the call ended before it was said.
    config.irc.sayGapMs = 120_000; // the relay says its first line, then waits: what follows stays unsaid
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const m = await call(p, [{ speaker: 'Ana Ruiz', text: 'Hello there, berths.' }], 400);
    await writing(m);
    const text = `Add a berth depth ${randomUUID().slice(0, 4)}`;
    expect((await as(owner, 'post', `/meetings/${m.id}/irc/lines`, { kind: 'decision', text })).status).toBe(200);
    expect((await as(owner, 'post', `/meetings/${m.id}/end`)).status).toBe(200);
    const done = await until('merged', async () => {
      const x = await meeting(m.id);
      return x.irc?.merged !== undefined && x;
    }, 30_000);
    expect(wrote(channel).some((t) => t.includes(text))).toBe(false);
    expect(done.irc?.wrote?.find((w) => w.text.includes(text))).toMatchObject({ kind: 'decision', unsaid: true });
    expect(done.minutes?.decisions?.map((d) => d.text)).toEqual(expect.arrayContaining([expect.stringContaining(text)]));
    // Concord's scribe+ never went out either, but it was the scribe: its line is read as the scribe's.
    expect(done.irc?.wrote?.filter((w) => w.unsaid)).toHaveLength(1);
  }, 60_000);

  it('believes a relay counted gone about what it said, and never repeats the lines of one that crashed', async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const m = await call(p, [{ speaker: 'Ana Ruiz', text: 'Hello there, berths.' }], 400);
    await writing(m);
    await until('introduced', () => wrote(channel).includes('scribe+'));
    const key = (k: string) => createHash('sha256').update(k).digest('hex');
    // Two relays from an earlier handover: one counted gone that still holds a line, one live that holds another.
    await meetingLock(m.id, async () => {
      const rec = (await get<{ id: string; relays: object[]; scribe: scribe.ScribeRecord }>('kv', `irc:${m.id}`))!;
      rec.relays.push({ id: 'oldgone', keyHash: key('k-gone'), nick: 'concord__', startedAt: Date.now() - 60_000, joined: true, v: 2, gone: true });
      rec.relays.push({ id: 'oldcrash', keyHash: key('k-crash'), nick: 'concord___', startedAt: Date.now() - 60_000, joined: true, v: 2 });
      rec.scribe.slots.push({ id: 'Sgone', kind: 'proposal', status: 'unconfirmed', text: 'PROPOSED: said late', handedTo: 'oldgone', line: 'PROPOSED: said late', at: Date.now() });
      rec.scribe.slots.push({ id: 'Scrash', kind: 'proposal', status: 'handed', text: 'PROPOSED: maybe said', handedTo: 'oldcrash', line: 'PROPOSED: maybe said', at: Date.now() });
      await put('kv', rec);
    });
    const report = { v: 2, lines: [], events: [], nick: 'concord__', joined: true, ageMs: 60_000, final: true };
    // The relay counted gone says it said its line (its report was late): it is in the log as said.
    await relayReport(m.id, 'k-gone', { ...report, said: [{ id: 'Sgone', t: Date.now() }] } as never);
    // The crashed one's last report is made up for it, with no acknowledgements: its line may be out, so it isn't given again.
    await relayReport(m.id, 'k-crash', { ...report, nick: 'concord___' } as never);
    const slots = async () => (await get<{ scribe: scribe.ScribeRecord }>('kv', `irc:${m.id}`))!.scribe.slots;
    expect((await slots()).find((x) => x.id === 'Sgone')?.status).toBe('said');
    await until('maybe said', async () => (await slots()).find((x) => x.id === 'Scrash')?.status === 'unconfirmed');
    await new Promise((r) => setTimeout(r, 2500));
    expect(wrote(channel).filter((t) => t.includes('maybe said'))).toEqual([]);
    expect((await as(owner, 'post', `/meetings/${m.id}/end`)).status).toBe(200);
    const done = await until('merged', async () => {
      const x = await meeting(m.id);
      return x.irc?.merged !== undefined && x;
    }, 30_000);
    expect(done.irc?.wrote?.find((w) => w.text === 'PROPOSED: said late')?.unsaid).toBeUndefined();
  }, 60_000);

  it('won’t switch writing on while the relay in the channel is an older one that can’t say what it said', async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const m = await call(p, [{ speaker: 'Ana Ruiz', text: 'Hello there, berths.' }], 400);
    expect((await as(owner, 'put', `/meetings/${m.id}/irc`, { mode: 'listen' })).status).toBe(200);
    await until('listening', async () => (await meeting(m.id)).irc?.state === 'listening');
    await meetingLock(m.id, async () => {
      const rec = (await get<{ id: string; relays: { v?: number }[] }>('kv', `irc:${m.id}`))!;
      for (const r of rec.relays) r.v = 1;
      await put('kv', rec);
    });
    const r = await as(owner, 'put', `/meetings/${m.id}/irc`, { mode: 'scribe', acknowledgePublic: true });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/older one/);
    await as(owner, 'post', `/meetings/${m.id}/end`);
  }, 30_000);

  it('is refused without the box ticked, when writing is off, for a member, and for a simulated call outside the tests', async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const m = await call(p, [{ speaker: 'Ana Ruiz', text: 'Hello.' }], 400);
    expect((await as(owner, 'put', `/meetings/${m.id}/irc`, { mode: 'scribe' })).status).toBe(400);
    expect((await as(member, 'put', `/meetings/${m.id}/irc`, { mode: 'scribe', acknowledgePublic: true })).status).toBe(403);
    config.irc.write = false;
    expect((await as(owner, 'put', `/meetings/${m.id}/irc`, { mode: 'scribe', acknowledgePublic: true })).status).toBe(409);
    config.irc.write = true;
    delete process.env.IRC_SCRIBE_TEST;
    const r = await as(owner, 'put', `/meetings/${m.id}/irc`, { mode: 'scribe', acknowledgePublic: true });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/not simulated ones/);
    // The pause and the lines need a scribe.
    expect((await as(owner, 'post', `/meetings/${m.id}/irc/pause`)).status).toBe(409);
    expect((await as(owner, 'post', `/ontologies/${p.id}/meetings/${m.id}/end`)).status).toBeLessThan(500);
    await as(owner, 'post', `/meetings/${m.id}/end`);
  }, 30_000);
});

describe('what the code holds the model to', () => {
  it('names people safely, and never as a command', () => {
    expect(scribe.ircName('Harsh Pandit')).toBe('HarshPandit');
    expect(scribe.ircName('ana ruiz')).toBe('AnaRuiz');
    expect(scribe.ircName('+44 7700 900123')).toBe('Participant');
    expect(scribe.ircName('ana@example.org')).toBe('Participant');
    expect(scribe.ircName('Topic')).toBe('Participant');
    expect(scribe.ircName('Zakim')).toBe('Participant');
    expect(scribe.ircName('Concord')).toBe('Participant');
    expect(scribe.ircName('李 小龙')).toBe('李小龙');
  });
  it('writes a summary as Name: text, at most 400 characters, in two lines by bytes when it must', () => {
    expect(scribe.summaryLines('Ana', 'suggests a berth class', false)).toEqual(['Ana: suggests a berth class']);
    expect(scribe.summaryLines('Ana', 'adds a tidal limit', true)).toEqual(['... adds a tidal limit']);
    const long = scribe.summaryLines('Ana', 'word '.repeat(200), false);
    expect(long).toHaveLength(2);
    expect(long.join(' ').length).toBeLessThanOrEqual(420);
    const cjk = scribe.summaryLines('Li', '港口'.repeat(150), false);
    expect(cjk).toHaveLength(2);
    for (const l of cjk) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(350);
    expect(scribe.summaryLines('Ana', '   ', false)).toEqual([]);
  });
  it('knows the speaker’s own words, a backchannel, and who is scribing', () => {
    expect(scribe.sharedRun('says we should model a berth as a kind of place today', 'I think we should model a berth as a kind of place today really')).toBeGreaterThanOrEqual(8);
    expect(scribe.sharedRun('suggests treating berths as places', 'I think we should model a berth as a kind of place')).toBeLessThan(8);
    expect(scribe.backchannel('Yes, thanks.')).toBe(true);
    expect(scribe.backchannel('Yes, but the codes differ.')).toBe(false);
    expect(scribeCommand('scribe+ harsh', 'mei')).toBe('harsh');
    expect(scribeCommand('scribe+', 'mei')).toBe('mei');
    expect(scribeCommand('scribenick: harsh', 'mei')).toBe('harsh');
    expect(scribeCommand('scribe: concord', 'mei')).toBeUndefined();
    expect(scribeCommand('scribe+', 'concord_', ['concord_'])).toBeUndefined();
    expect(channelAsk('concord, stop', ['concord'])).toBe('stop');
    expect(channelAsk('concord: off the record', ['concord'])).toBe('stop');
    expect(channelAsk('concord, bye', ['concord'])).toBe('leave');
    expect(channelAsk('concordance is a word', ['concord'])).toBeUndefined();
  });
  it('reads a log Concord scribed: its lines after scribe+ are the scribe’s, and not after scribe-', () => {
    const t = (i: number) => i;
    const parsed = parseIrcEvents([
      { nick: 'concord', text: 'Concord is taking notes for Olive.', t: t(0) },
      { nick: 'concord', text: 'scribe+', t: t(1) },
      { nick: 'concord', text: 'AnaRuiz: says berths are places', t: t(2) },
      { nick: 'concord', text: 'RESOLVED: berths are places', t: t(3) },
      { nick: 'concord', text: 'scribe- concord', t: t(4) },
      { nick: 'concord', text: 'TomOkafor: says nothing', t: t(5) },
    ])!;
    expect(parsed.header.scribes).toEqual(['Concord']);
    expect(parsed.lines.map((l) => [l.speaker, l.text])).toEqual([
      ['AnaRuiz', 'says berths are places'],
      [expect.any(String), 'berths are places'],
    ]);
    // Without scribe+, its lines are a bot's and dropped.
    expect(parseIrcEvents([{ nick: 'concord', text: 'AnaRuiz: says berths are places', t: 0 }])).toBeUndefined();
  });
  it('with a real model, an answer the stand-in gave (the call failed, or the spending limit) writes nothing', async () => {
    const provider = config.llm.provider;
    config.llm.provider = 'anthropic';
    const spy = vi.spyOn(llm, 'json').mockResolvedValue({ value: { turns: [{ id: 'a', text: 'says berths are places' }] }, simulated: true } as never);
    try {
      const r = await scribe.summarise({ token: 't', items: [{ id: 'a', speaker: 'Ana', speech: 'Berths are places.' }] }, { title: 'x', terms: [], recent: [] });
      expect(r.failed).toBe(true);
      // An echo of the speaker's words is asked for once more, and left out if it still echoes.
      spy.mockResolvedValue({ value: { turns: [{ id: 'a', text: 'says we should model a berth as a kind of place today' }] }, simulated: false } as never);
      const e = await scribe.summarise({ token: 't', items: [{ id: 'a', speaker: 'Ana', speech: 'we should model a berth as a kind of place today' }] }, { title: 'x', terms: [], recent: [] });
      expect(spy).toHaveBeenCalledTimes(3);
      expect(e.turns.get('a')).toBe('');
    } finally {
      spy.mockRestore();
      config.llm.provider = provider;
    }
  });
  it('goes out in turn order, two at a time, and three failures pause it', () => {
    const x = { irc: { mode: 'scribe', channel: '#x', server: 's', state: 'listening', startedBy: 'u', startedAt: '', scribe: { state: 'writing', switchedOnBy: 'u', switchedOnAt: '', written: 0, skipped: 0 } }, status: 'live' } as unknown as Meeting;
    const sc = scribe.newScribe(0);
    const now = Date.now();
    scribe.addSpoken(sc, x, { speaker: 'Ana', text: 'one' }, now);
    scribe.addSpoken(sc, x, { speaker: 'Tom', text: 'two' }, now);
    scribe.addSpoken(sc, x, { speaker: 'Ana', text: 'three' }, now);
    scribe.closeTurn(sc, now);
    const [run] = scribe.planRuns(sc, now);
    expect(run.items.map((i) => i.speech)).toEqual(['one', 'two', 'three']);
    // The second and third came back; the first hasn't: nothing goes out past it.
    const [a, b, c] = sc.slots;
    a.claim = 'other';
    scribe.applyRun(sc, x, run.token, { turns: new Map([[b.id, 'says two'], [c.id, 'says three']]) }, now);
    expect(scribe.handOut(sc, 'r1')).toEqual([]);
    a.claim = run.token;
    scribe.applyRun(sc, x, run.token, { turns: new Map([[a.id, 'says one']]) }, now);
    expect(scribe.handOut(sc, 'r1').map((l) => l.text)).toEqual(['Ana: says one', 'Tom: says two']);
    // Not acknowledged yet: the next answer gives the same two again (the relay says each once), and nothing more.
    expect(scribe.handOut(sc, 'r1').map((l) => l.text)).toEqual(['Ana: says one', 'Tom: says two']);
    scribe.acknowledge(sc, x, [{ id: a.id, t: now }], now);
    expect(scribe.handOut(sc, 'r1').map((l) => l.text)).toEqual(['Tom: says two', 'Ana: says three']);
    // A relay that leaves saying so gives back what it didn't say.
    scribe.relayLeft(sc, 'r1');
    expect(sc.slots.filter((s) => s.status === 'ready')).toHaveLength(2);
    for (let i = 0; i < 3; i++) {
      scribe.addSpoken(sc, x, { speaker: i % 2 ? 'Ana' : 'Tom', text: `more ${i}` }, now);
      scribe.closeTurn(sc, now);
      for (const r of scribe.planRuns(sc, now)) scribe.applyRun(sc, x, r.token, { turns: new Map(), failed: true }, now);
    }
    expect(x.irc?.scribe).toMatchObject({ state: 'paused', why: 'Concord couldn’t summarise' });
  });

  const writingCall = () => ({ irc: { mode: 'scribe', channel: '#x', server: 's', state: 'listening', startedBy: 'u', startedAt: '', scribe: { state: 'writing', switchedOnBy: 'u', switchedOnAt: '', written: 0, skipped: 0 } }, status: 'live' }) as unknown as Meeting;
  it('never leaves one person’s words under another’s name when a line before them is skipped', () => {
    // It used to fix "... " when drafting: a skipped first part left the second under the speaker before.
    const x = writingCall();
    const sc = scribe.newScribe(0);
    const now = Date.now();
    scribe.addSpoken(sc, x, { speaker: 'Bob', text: 'first point' }, now);
    scribe.closeTurn(sc, now);
    for (let i = 0; i < 2; i++) {
      scribe.addSpoken(sc, x, { speaker: 'Alice', text: `part ${i}` }, now);
      scribe.closeTurn(sc, now);
    }
    const [run] = scribe.planRuns(sc, now);
    scribe.applyRun(sc, x, run.token, { turns: new Map(run.items.map((i) => [i.id, `says ${i.speech}`])) }, now);
    const [bob, alice1] = sc.slots;
    expect(scribe.handOut(sc, 'r1').map((l) => l.text)).toEqual(['Bob: says first point', 'Alice: says part 0']);
    scribe.acknowledge(sc, x, [{ id: bob.id, t: now }, { id: alice1.id, t: now }], now);
    expect(scribe.handOut(sc, 'r1').map((l) => l.text)).toEqual(['... says part 1']);
    // Now with Alice's first part skipped: her second goes out with her name.
    const sc2 = scribe.newScribe(0);
    scribe.addSpoken(sc2, x, { speaker: 'Bob', text: 'first point' }, now);
    scribe.closeTurn(sc2, now);
    for (let i = 0; i < 2; i++) {
      scribe.addSpoken(sc2, x, { speaker: 'Alice', text: `part ${i}` }, now);
      scribe.closeTurn(sc2, now);
    }
    const [run2] = scribe.planRuns(sc2, now);
    scribe.applyRun(sc2, x, run2.token, { turns: new Map(run2.items.map((i) => [i.id, `says ${i.speech}`])) }, now);
    sc2.slots[1].status = 'skipped';
    expect(scribe.handOut(sc2, 'r1').map((l) => l.text)).toEqual(['Bob: says first point', 'Alice: says part 1']);
  });

  it('skips the second line of a summary with its first, and never on its own once the first is out', () => {
    const x = writingCall();
    const sc = scribe.newScribe(0);
    const now = Date.now();
    scribe.addSpoken(sc, x, { speaker: 'Ana', text: 'long' }, now);
    scribe.closeTurn(sc, now);
    const [run] = scribe.planRuns(sc, now);
    scribe.applyRun(sc, x, run.token, { turns: new Map([[run.items[0].id, 'word '.repeat(90)]]) }, now);
    expect(sc.slots.map((s) => !!s.part2)).toEqual([false, true]);
    // Nine more waiting: the backlog rule skips the oldest, and its second line with it.
    for (let i = 0; i < 9; i++) {
      scribe.addSpoken(sc, x, { speaker: i % 2 ? 'Ana' : 'Tom', text: `more ${i}` }, now);
      scribe.closeTurn(sc, now);
    }
    scribe.tick(sc, x, now, () => false);
    expect(sc.slots.slice(0, 2).map((s) => s.status)).toEqual(['skipped', 'skipped']);
    // One notice, at most once in five minutes.
    expect(sc.slots.filter((s) => s.kind === 'notice').map((s) => s.text)).toEqual(['(Concord skipped part of the discussion here.)']);
    for (let i = 0; i < 4; i++) {
      scribe.addSpoken(sc, x, { speaker: i % 2 ? 'Ana' : 'Tom', text: `yet more ${i}` }, now);
      scribe.closeTurn(sc, now);
    }
    scribe.tick(sc, x, now + 1000, () => false);
    expect(sc.slots.filter((s) => s.kind === 'notice')).toHaveLength(1);
  });

  it('gives a line again when its answer was lost, says nothing past another relay’s held line, and keeps fifteen a minute', () => {
    const x = writingCall();
    const sc = scribe.newScribe(0);
    const now = Date.now();
    for (let i = 0; i < 20; i++) scribe.writeLine(sc, x, 'proposal', `idea ${i}`, undefined, 'u', now);
    const first = scribe.handOut(sc, 'r1');
    expect(first.map((l) => l.text)).toEqual(['PROPOSED: idea 0', 'PROPOSED: idea 1']);
    // The answer never reached the relay: the next answer carries the same lines (it used to stall for good).
    expect(scribe.handOut(sc, 'r1').map((l) => l.text)).toEqual(['PROPOSED: idea 0', 'PROPOSED: idea 1']);
    // A new relay in a handover gets nothing while the old one, still there, holds lines: the order holds.
    expect(scribe.handOut(sc, 'r2', (id) => id === 'r1')).toEqual([]);
    // The old one went without saying: its lines may have gone out, so they are never said again.
    scribe.tick(sc, x, now, (id) => id === 'r1');
    expect(sc.slots.slice(0, 2).map((s) => s.status)).toEqual(['unconfirmed', 'unconfirmed']);
    expect(scribe.scribeView(sc, false).written.filter((l) => l.status === 'unconfirmed')).toHaveLength(2);
    let said = 0;
    for (let k = 0; k < 20; k++) {
      const out = scribe.handOut(sc, 'r2', () => true);
      if (!out.length) break;
      said += scribe.acknowledge(sc, x, out.map((l) => ({ id: l.id, t: now })), now).length;
    }
    expect(said).toBe(15);
    // A minute later, more.
    scribe.tick(sc, x, now + 61_000, () => false);
    expect(scribe.handOut(sc, 'r2', () => true).length).toBeGreaterThan(0);
  });

  it('the relay sends its acknowledgements again after a report fails, and says each line once', async () => {
    const { runRelay } = await import('../src/irc/relay.mjs');
    const channel = `#relay-${randomUUID().slice(0, 6)}`;
    const reports: { said?: { id: string }[]; final?: boolean }[] = [];
    let acks = 0;
    const run = runRelay({
      host: '127.0.0.1', port: irc.port, secure: false, channel, nick: `rl${randomUUID().slice(0, 6)}`, sayGapMs: 200, maxMs: 40_000,
      report: async (r) => {
        reports.push(r);
        if (!r.joined) return {};
        if (!r.said?.some((a) => a.id === 'L1')) return acks ? {} : { say: [{ id: 'L1', text: 'PROPOSED: one line' }] };
        acks += 1;
        // The report carrying the acknowledgement fails once: the next carries it again.
        if (acks === 1) throw new Error('lost');
        // Concord gives the line again (as if its answer had been lost): it is not said twice.
        if (acks === 2) return { say: [{ id: 'L1', text: 'PROPOSED: one line' }] };
        return { stop: 'done' };
      },
    });
    await run;
    const said = irc.state().said.filter((x) => x.channel === channel).map((x) => x.text);
    expect(said).toEqual(['PROPOSED: one line']);
    expect(acks).toBeGreaterThanOrEqual(2);
    expect(reports.every((x) => (x as { v?: number }).v === 2)).toBe(true);
  }, 60_000);

  it('names the speaker again when the line before may never have reached the channel', () => {
    // A relay that vanished mid-handover used to leave the next "... " line under the speaker before.
    const x = writingCall();
    const sc = scribe.newScribe(0);
    const now = Date.now();
    for (const [sp, t] of [['Bob', 'x'], ['Alice', 'a'], ['Alice', 'b']]) {
      scribe.addSpoken(sc, x, { speaker: sp, text: t }, now);
      scribe.closeTurn(sc, now);
    }
    const [run] = scribe.planRuns(sc, now);
    scribe.applyRun(sc, x, run.token, { turns: new Map(run.items.map((i) => [i.id, `says ${i.speech}`])) }, now);
    expect(scribe.handOut(sc, 'r1').map((l) => l.text)).toEqual(['Bob: says x', 'Alice: says a']);
    scribe.acknowledge(sc, x, [{ id: sc.slots[0].id, t: now }], now);
    // r1 goes without saying Alice's first line: the next goes to r2 with her name.
    scribe.tick(sc, x, now, (id) => id === 'r1');
    expect(scribe.handOut(sc, 'r2').map((l) => l.text)).toEqual(['Alice: says b']);
    // The second line of a long summary whose first may not be out gets the name too, and still fits.
    const sc2 = scribe.newScribe(0);
    scribe.addSpoken(sc2, x, { speaker: 'Alice', text: 'long' }, now);
    scribe.closeTurn(sc2, now);
    const [run2] = scribe.planRuns(sc2, now);
    scribe.applyRun(sc2, x, run2.token, { turns: new Map([[run2.items[0].id, 'mot '.repeat(95)]]) }, now);
    // Its first line was handed to r1, which vanished; the second wasn't handed yet.
    scribe.handOut(sc2, 'r1');
    Object.assign(sc2.slots[0], { status: 'unconfirmed' });
    Object.assign(sc2.slots[1], { status: 'ready', handedTo: undefined, line: undefined });
    const [second] = scribe.handOut(sc2, 'r2');
    expect(second.text).toMatch(/^Alice: mot/);
    expect(Buffer.byteLength(second.text)).toBeLessThanOrEqual(350);
  });

  it('counts a two-line summary once towards the backlog', () => {
    const x = writingCall();
    const sc = scribe.newScribe(0);
    const now = Date.now();
    for (let i = 0; i < 8; i++) {
      scribe.addSpoken(sc, x, { speaker: i % 2 ? 'Ana' : 'Tom', text: `long ${i}` }, now);
      scribe.closeTurn(sc, now);
    }
    for (const r of scribe.planRuns(sc, now)) scribe.applyRun(sc, x, r.token, { turns: new Map(r.items.map((i) => [i.id, 'word '.repeat(90)])) }, now);
    expect(sc.slots.filter((s) => s.part2)).toHaveLength(8);
    scribe.tick(sc, x, now, () => false);
    expect(sc.slots.filter((s) => s.status === 'skipped')).toEqual([]);
    expect(x.irc?.scribe?.skipped).toBe(0);
  });

  it('treats "sorry, go on" and "can you hear me now?" as backchannel, and keeps an acronym’s capitals', () => {
    // A long trial call wrote "says sorry, go on" and "says cC BY is simpler".
    for (const t of ['Sorry, go on.', 'Can you hear me now? Good.', 'Mm-hm.', 'Go ahead, please.']) expect(scribe.backchannel(t), t).toBe(true);
    expect(scribe.backchannel('Sorry, I disagree with the berth codes.')).toBe(false);
    const [a, b, c] = scribe.standIn([{ id: 'a', speaker: 'Ana', speech: 'CC BY is simpler for reuse.' }, { id: 'b', speaker: 'Tom', speech: 'Pilots use both.' }, { id: 'c', speaker: 'Mei', speech: 'A window depends on the day.' }] as never).turns;
    expect([a.text, b.text, c.text]).toEqual(['says CC BY is simpler for reuse', 'says pilots use both', 'says a window depends on the day']);
  });

  it('says scribe+ for a new nick before writing under it, once', () => {
    // A connection that came back as concord_ (the lost one still held concord) wrote lines the channel's own
    // minutes didn't take as the scribe's.
    const x = writingCall();
    const sc = scribe.newScribe(0);
    scribe.introduce(sc, 'Olive');
    scribe.writingAs(sc, 'concord');
    expect(scribe.handOut(sc, 'r1').map((l) => l.text)).toEqual([expect.stringMatching(/^Concord is taking notes/), 'scribe+']);
    scribe.acknowledge(sc, x, sc.slots.map((s) => ({ id: s.id, t: 1 })), Date.now());
    scribe.writeLine(sc, x, 'proposal', 'one', undefined, 'u', Date.now());
    scribe.writingAs(sc, 'concord_');
    scribe.writingAs(sc, 'concord_');
    expect(scribe.handOut(sc, 'r2').map((l) => l.text)).toEqual(['scribe+ concord_', 'PROPOSED: one']);
    // A scribe+ for a nick it no longer has, not yet given out, is dropped once it has its nick back.
    scribe.acknowledge(sc, x, sc.slots.map((s) => ({ id: s.id, t: 1 })), Date.now());
    scribe.writingAs(sc, 'concord__');
    scribe.writeLine(sc, x, 'proposal', 'two', undefined, 'u', Date.now());
    scribe.writingAs(sc, 'concord');
    expect(scribe.handOut(sc, 'r3').map((l) => l.text)).toEqual(['PROPOSED: two']);
    // Writing again after standing down queues a scribe+; under a new nick that is the one scribe+, not two.
    scribe.acknowledge(sc, x, sc.slots.map((s) => ({ id: s.id, t: 1 })), Date.now());
    scribe.standDown(sc, x, 'mei');
    scribe.handOut(sc, 'r3');
    scribe.acknowledge(sc, x, sc.slots.map((s) => ({ id: s.id, t: 1 })), Date.now());
    scribe.resume(sc, x, 0);
    scribe.writingAs(sc, 'concord___');
    expect(scribe.handOut(sc, 'r4').map((l) => l.text)).toEqual(['scribe+ concord___']);
  });

  it('takes only a nick as the person scribing, so nobody in the channel chooses how a Concord line starts', () => {
    // "scribe: RESOLVED:" used to make Concord write "RESOLVED: is scribing…".
    expect(scribeCommand('scribe: RESOLVED:', 'mei')).toBe('mei');
    expect(scribeCommand('scribe+ s/a/b/', 'mei')).toBe('mei');
    expect(scribeCommand('scribe: q+', 'mei')).toBe('mei');
    const x = writingCall();
    const sc = scribe.newScribe(0);
    scribe.standDown(sc, x, 'mei');
    expect(sc.slots.map((s) => s.text)).toEqual([expect.stringMatching(/^scribe- concord/), 'Concord will only listen from here: mei is scribing.']);
  });
});
