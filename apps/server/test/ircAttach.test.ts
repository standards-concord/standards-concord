// AUTHORED-BY Claude Opus 5.5
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Meeting, OntologyProject, TranscriptLine, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { get, openDb, put } from '../src/db.js';
import { createHash } from 'node:crypto';
import { boardMeeting } from '../src/services/boardShare.js';
import { checkLost } from '../src/services/ircListen.js';
import { meetingLock } from '../src/services/meetings.js';
import { createProject, setRoles } from '../src/services/ontologies.js';
import { createSession, createUser } from '../src/services/users.js';
// @ts-expect-error: a plain .mjs test helper without types
import { startIrcStub } from '../../../e2e/irc-stub.mjs';

/**
 * Concord reading the group's IRC channel beside a call its bot is in (services/ircListen.ts attachChannel,
 * mergeIntoCall), here a simulated call kept open: what is typed shows with the call, leaving the channel doesn't end
 * the call, and when the call ends the channel's lines go into the transcript after the spoken lines before them, with
 * the minutes read from what the channel marked. Also: a platform administrator allows the channel first (the
 * default), one Concord per channel, and who may do it.
 */

type Stub = {
  port: number;
  say(channel: string, nick: string, text: string): void;
  state(): { clients: { nick: string; channels: string[] }[]; said: { nick: string; channel: string; text: string }[] };
  reset(): void;
  close(): Promise<void>;
};

const app = createApp();
const ADMIN_EMAIL = `admin.${randomUUID().slice(0, 6)}@mail.example`;
const person = (name: string, email?: string) => createUser({ name, email: email ?? `${name.toLowerCase().replace(/\W+/g, '.')}.${randomUUID().slice(0, 4)}@mail.example`, provider: 'github', subject: randomUUID() });
let owner: User, editor: User, member: User, admin: User;
let irc: Stub;
const { scribeTest: _scribeTest, ...saved } = { ...config.irc };
const savedAdmins = [...config.adminEmails];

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
const concordIn = (channel: string) => irc.state().clients.some((c) => c.nick === 'concord' && c.channels.includes(channel));

async function group(channel: string) {
  const p: OntologyProject = await createProject({ title: `Harbour ${randomUUID().slice(0, 4)}`, description: 'Harbour data.', prefix: 'hb', governanceTemplate: 'steward-led' }, owner);
  await setRoles(p.id, editor.id, ['editor']);
  await setRoles(p.id, member.id, ['member']);
  expect((await as(owner, 'patch', `/ontologies/${p.id}`, { ircChannel: channel })).status).toBe(200);
  return p;
}
const SCRIPT: TranscriptLine[] = [
  { speaker: 'Ana Ruiz', text: 'Let us start with berth codes.' },
  { speaker: 'Tom Okafor', text: 'We need codes for berths with tidal limits.' },
  { speaker: 'Ana Ruiz', text: 'Agreed, they follow the port authority list.' },
  { speaker: 'Tom Okafor', text: 'I can draft the list this week.' },
];
/** A simulated call that stays live after its script: one spoken line every `delayMs`. */
async function call(p: OntologyProject, delayMs = 600) {
  const r = await as(owner, 'post', `/ontologies/${p.id}/meetings/simulate`, { title: 'Harbour weekly', lines: SCRIPT, delayMs, keepOpen: true });
  expect(r.status).toBe(201);
  return r.body as Meeting;
}
const spokenCount = async (id: string) => (await meeting(id)).transcript.filter((l) => l.from !== 'irc').length;

beforeAll(async () => {
  await openDb();
  [owner, editor, member] = [await person('Olive Owner'), await person('Eda Editor'), await person('Mo Member')];
  admin = await person('Ada Admin', ADMIN_EMAIL);
  irc = (await startIrcStub()) as Stub;
}, 120_000);
beforeEach(() => {
  Object.assign(config.irc, { enabled: true, server: { host: '127.0.0.1', port: irc.port, secure: false }, runner: 'in-process', relayMaxMs: undefined, nick: 'concord', approval: 'none' });
  config.adminEmails.splice(0, config.adminEmails.length, ...savedAdmins, ADMIN_EMAIL);
  irc.reset();
});
afterAll(async () => {
  Object.assign(config.irc, saved);
  config.adminEmails.splice(0, config.adminEmails.length, ...savedAdmins);
  await irc.close();
});

describe('reading the channel beside a call', () => {
  it('keeps what is typed with the call, and merges it after the spoken lines before it when the call ends', async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const m = await call(p);
    await until('the first spoken line', async () => (await spokenCount(m.id)) >= 1);
    const read = await as(owner, 'put', `/meetings/${m.id}/irc`, { mode: 'listen' });
    expect(read.status).toBe(200);
    expect((read.body as Meeting).irc).toMatchObject({ channel, attached: true });
    await until('Concord in the channel', () => concordIn(channel));
    await until('listening', async () => (await meeting(m.id)).irc?.state === 'listening');
    // It says once who it is, and that it only listens.
    await until('the introduction', () => irc.state().said.some((s) => s.nick === 'concord' && /only listens/.test(s.text)));

    const before = await spokenCount(m.id);
    irc.say(channel, 'ana', 'Topic: Berth codes');
    irc.say(channel, 'ana', 'RESOLVED: berth codes follow the port authority lsit');
    irc.say(channel, 'ana', 's/lsit/list/');
    await until('the channel’s lines with the call', async () => (await meeting(m.id)).transcript.filter((l) => l.from === 'irc').length >= 3);
    const live = await meeting(m.id);
    expect(live.status).toBe('live');
    expect(live.transcript.find((l) => l.from === 'irc' && l.text === 'Topic: Berth codes')).toMatchObject({ speaker: 'ana' });
    // The board (and Concord's voice, which reads it) knows they were typed, not said.
    expect(boardMeeting(live).transcript.filter((l) => l.from === 'irc')).toHaveLength(3);

    await until('the rest of the script', async () => (await spokenCount(m.id)) === SCRIPT.length);
    const quiet = await meeting(m.id);
    irc.say(channel, 'ana', 'ACTION: tom to draft the berth code list');
    await until('the action', async () => (await meeting(m.id)).transcript.some((l) => l.text.startsWith('ACTION:')));
    // Typing doesn't count as the call going on (a calendar call ends after 10 minutes with nothing said), and
    // doesn't bring the co-lead's prompts forward: those used to count every line, typed or said.
    const typedOn = await meeting(m.id);
    expect(typedOn.lastLineAt).toBe(quiet.lastLineAt);
    expect(typedOn.promptedAtLine ?? 0).toBeLessThanOrEqual(SCRIPT.length);

    expect((await as(owner, 'post', `/meetings/${m.id}/end`)).status).toBe(200);
    const done = await until('merged', async () => {
      const x = await meeting(m.id);
      return x.irc?.merged !== undefined && x;
    });
    await until('Concord gone', () => !concordIn(channel));
    // Spoken lines as they were, in order; the channel's lines after the spoken lines that came before them.
    const said = done.transcript.filter((l) => l.from !== 'irc').map((l) => l.text);
    expect(said).toEqual(SCRIPT.map((l) => l.text));
    const at = (pred: (l: TranscriptLine) => boolean) => done.transcript.findIndex(pred);
    const topic = at((l) => l.from === 'irc' && l.mark === 'topic');
    const decision = at((l) => l.from === 'irc' && l.mark === 'decision');
    const action = at((l) => l.from === 'irc' && l.mark === 'action');
    expect(topic).toBeGreaterThan(-1);
    expect(done.transcript.slice(0, topic).filter((l) => l.from !== 'irc')).toHaveLength(before);
    expect(decision).toBeGreaterThan(topic);
    expect(done.transcript.slice(0, action).filter((l) => l.from !== 'irc')).toHaveLength(SCRIPT.length);
    // Corrections applied; no correction line kept.
    expect(done.transcript[decision].text).toMatch(/port authority list$/);
    expect(done.transcript.some((l) => l.text.startsWith('s/'))).toBe(false);
    // The minutes are what the channel marked, pointing at their own lines.
    expect(done.minutes?.decisions.map((d) => d.text)).toEqual([expect.stringMatching(/berth codes follow the port authority list/)]);
    expect(done.minutes?.decisions[0].line).toBe(decision);
    expect(done.minutes?.actions[0]).toMatchObject({ line: action });
    // Nobody typed present+, so the minutes say who took part: the call's speakers, with "ana" read as Ana Ruiz.
    expect(done.minutes).toMatchObject({ present: ['Ana Ruiz', 'Tom Okafor'], presentFrom: 'took-part' });
    expect(done.irc).toMatchObject({ state: 'stopped', merged: 3 });
    // Only its one line was ever said in the channel.
    expect(irc.state().said.filter((s) => s.nick === 'concord' && s.channel === channel)).toHaveLength(1);
    // A page that was following the call gets the merged transcript whole, once; then only what is new again.
    const reset = await as(owner, 'get', `/meetings/${m.id}/updates?from=2`);
    expect(reset.body.from).toBe(0);
    expect(reset.body.lines).toHaveLength(done.transcript.length);
    expect((await as(owner, 'get', `/meetings/${m.id}/updates?from=2&merged=1`)).body.from).toBe(2);
    // A relay's report after the merge (one that was slow to hear the call had ended) adds nothing.
    await meetingLock(m.id, async () => {
      const rec = (await get<{ id: string; relays: { keyHash: string }[] }>('kv', `irc:${m.id}`))!;
      rec.relays[0].keyHash = createHash('sha256').update('late-key').digest('hex');
      await put('kv', rec);
    });
    const late = await request(app).post(`/api/irc/relay/${m.id}`).set('Authorization', 'Bearer late-key').send({ lines: [{ t: Date.now(), nick: 'ana', text: 'RESOLVED: too late' }], events: [], nick: 'concord', joined: true, ageMs: 1 });
    expect(late.status).toBe(200);
    expect(late.body.stop).toBeTruthy();
    expect((await meeting(m.id)).transcript.some((l) => l.text.includes('too late'))).toBe(false);
    // And it is analysed as any other call.
    await until('analysed', async () => (await meeting(m.id)).status === 'analysed', 30_000);
  }, 60_000);

  it('leaving the channel doesn’t end the call; it can read it again; an editor may, a member may not', async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    // Keeping a scripted call open is for those who run calls.
    expect((await as(member, 'post', `/ontologies/${p.id}/meetings/simulate`, { title: 'x', keepOpen: true })).status).toBe(403);
    const m = await call(p, 300);
    expect((await as(member, 'put', `/meetings/${m.id}/irc`, {})).status).toBe(403);
    expect((await as(editor, 'put', `/meetings/${m.id}/irc`, {})).status).toBe(200);
    await until('listening', async () => (await meeting(m.id)).irc?.state === 'listening');
    // Writing in the channel isn't switched on here (IRC_SCRIBE=write).
    expect((await as(editor, 'put', `/meetings/${m.id}/irc`, { mode: 'scribe' })).status).toBe(409);
    irc.say(channel, 'gareth', 'concord, bye');
    await until('left', async () => (await meeting(m.id)).irc?.state === 'stopped');
    await until('Concord gone', () => !concordIn(channel));
    expect((await meeting(m.id)).status).toBe('live');
    expect((await as(member, 'post', `/meetings/${m.id}/irc/stop`)).status).toBe(403);

    // Read again: what was heard before is kept.
    expect((await as(owner, 'put', `/meetings/${m.id}/irc`, {})).status).toBe(200);
    await until('listening again', async () => (await meeting(m.id)).irc?.state === 'listening');
    irc.say(channel, 'ana', 'RESOLVED: keep it simple');
    await until('the line', async () => (await meeting(m.id)).transcript.some((l) => l.text === 'RESOLVED: keep it simple'));
    expect((await as(editor, 'post', `/meetings/${m.id}/irc/stop`)).status).toBe(200);
    await until('left again', async () => (await meeting(m.id)).irc?.state === 'stopped');
    expect((await meeting(m.id)).status).toBe('live');
    expect((await as(owner, 'post', `/meetings/${m.id}/end`)).status).toBe(200);
    const done = await until('merged', async () => {
      const x = await meeting(m.id);
      return x.irc?.merged !== undefined && x;
    });
    expect(done.transcript.filter((l) => l.from === 'irc').map((l) => l.text)).toEqual(['concord, bye', expect.stringMatching(/keep it simple/)]);
    expect(done.minutes?.decisions.map((d) => d.text)).toEqual([expect.stringMatching(/keep it simple/)]);
  }, 60_000);

  it('a channel that only kept attendance has minutes with that list, even when emptied again, and not who took part', async () => {
    // Only present+ typed used to give no minutes at all; a list emptied by present- was then replaced by who spoke.
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const m = await call(p, 300);
    expect((await as(owner, 'put', `/meetings/${m.id}/irc`, {})).status).toBe(200);
    await until('listening', async () => (await meeting(m.id)).irc?.state === 'listening');
    irc.say(channel, 'ana', 'present+ Kim');
    irc.say(channel, 'ana', 'present- Kim');
    await until('heard', async () => ((await get<{ log: unknown[] }>('kv', `irc:${m.id}`))?.log.length ?? 0) >= 2);
    expect((await as(owner, 'post', `/meetings/${m.id}/end`)).status).toBe(200);
    const done = await until('merged', async () => {
      const x = await meeting(m.id);
      return x.irc?.merged !== undefined && x;
    });
    expect(done.minutes).toBeDefined();
    expect(done.minutes?.present).toEqual([]);
    expect(done.minutes?.presentFrom).toBeUndefined();
  }, 60_000);

  it('a relay that goes silent leaves the call going', async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const m = await call(p, 300);
    expect((await as(owner, 'put', `/meetings/${m.id}/irc`, {})).status).toBe(200);
    await until('listening', async () => (await meeting(m.id)).irc?.state === 'listening');
    // Its reports stop (a sandbox stopped, a server restarted): taken as gone when someone next looks.
    await meetingLock(m.id, async () => {
      const rec = (await get<{ id: string; relays: { lastReportAt?: number; startedAt: number }[] }>('kv', `irc:${m.id}`))!;
      rec.relays = rec.relays.map((r) => ({ ...r, lastReportAt: Date.now() - 10 * 60_000, startedAt: Date.now() - 10 * 60_000 }));
      await put('kv', rec);
    });
    const after = await checkLost(await meeting(m.id));
    expect(after.irc?.state).toBe('stopped');
    // The relay itself is told to leave at its next report.
    await until('Concord gone', () => !concordIn(channel));
    expect((await meeting(m.id)).status).toBe('live');
    await as(owner, 'post', `/meetings/${m.id}/end`);
  }, 60_000);

  it('only a call Concord’s bot is in, while it is on', async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const up = await as(owner, 'post', `/ontologies/${p.id}/meetings/upload`, { transcript: 'Ana: hello\nTom: hi' });
    expect(up.status).toBe(201);
    const r = await as(owner, 'put', `/meetings/${(up.body as Meeting).id}/irc`, {});
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/only while the call is on|bot isn’t in this call/);
    config.irc.enabled = false;
    const m = await call(p, 300);
    expect((await as(owner, 'put', `/meetings/${m.id}/irc`, {})).status).toBe(409);
    config.irc.enabled = true;
    // A call that is ending (its script stopped, the bot on its way out) is still live for a moment: not joined for it.
    // Read as it ended, Concord used to join the channel and say its line for a call that was over.
    await meetingLock(m.id, async () => {
      const x = await meeting(m.id);
      x.simulation!.stopped = true;
      await put('meetings', x, x.ontologyId);
    });
    const ending = await as(owner, 'put', `/meetings/${m.id}/irc`, {});
    expect(ending.status).toBe(409);
    expect(concordIn(channel)).toBe(false);
    await as(owner, 'post', `/meetings/${m.id}/end`);
  }, 30_000);
});

describe('allowing a channel, and one Concord per channel', () => {
  it('with approval by an administrator (the default), Concord joins only a channel one allowed for the group', async () => {
    config.irc.approval = 'admin';
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const p = await group(channel);
    const refused = await as(owner, 'post', `/ontologies/${p.id}/meetings/irc`, {});
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/administrator must allow/);
    const m = await call(p, 300);
    expect((await as(owner, 'put', `/meetings/${m.id}/irc`, {})).body.error).toMatch(/administrator must allow/);
    // Only an administrator allows it: not the group's owner.
    expect((await as(owner, 'put', `/ontologies/${p.id}/irc-allowed`, { channel })).status).toBe(403);
    expect((await as(admin, 'put', `/ontologies/${p.id}/irc-allowed`, { channel })).status).toBe(200);
    expect((await get<OntologyProject>('ontologies', p.id))?.ircAllowed).toMatchObject({ channel, by: admin.id });
    expect((await as(owner, 'put', `/meetings/${m.id}/irc`, {})).status).toBe(200);
    await until('listening', async () => (await meeting(m.id)).irc?.state === 'listening');
    // No longer allowed: the Concord there leaves, and the call goes on.
    expect((await as(admin, 'put', `/ontologies/${p.id}/irc-allowed`, { channel: null })).status).toBe(200);
    await until('left', async () => (await meeting(m.id)).irc?.state === 'stopped');
    await until('Concord gone', () => !concordIn(channel));
    expect((await meeting(m.id)).irc?.stopReason).toMatch(/no longer allows Concord/);
    expect((await meeting(m.id)).status).toBe('live');
    expect((await as(owner, 'put', `/meetings/${m.id}/irc`, {})).body.error).toMatch(/administrator must allow/);
    await as(owner, 'post', `/meetings/${m.id}/end`);
    await until('merged', async () => (await meeting(m.id)).irc?.merged !== undefined);
    // Changing the group's channel needs allowing again.
    await as(owner, 'patch', `/ontologies/${p.id}`, { ircChannel: `${channel}-2` });
    expect((await as(owner, 'post', `/ontologies/${p.id}/meetings/irc`, {})).body.error).toMatch(/administrator must allow/);
  }, 60_000);

  it('a second group naming the same channel is refused while Concord is there for the first', async () => {
    const channel = `#harbour-${randomUUID().slice(0, 6)}`;
    const a = await group(channel);
    const b = await group(channel);
    const first = await as(owner, 'post', `/ontologies/${a.id}/meetings/irc`, {});
    expect(first.status).toBe(201);
    await until('listening', async () => (await meeting(first.body.id)).irc?.state === 'listening');
    const m = await call(b, 300);
    const second = await as(owner, 'put', `/meetings/${m.id}/irc`, {});
    expect(second.status).toBe(409);
    expect(second.body.error).toMatch(/already in .* for another call/);
    expect((await as(owner, 'post', `/ontologies/${b.id}/meetings/irc`, {})).status).toBe(409);
    expect((await as(owner, 'post', `/meetings/${first.body.id}/irc/stop`)).status).toBe(200);
    await until('the first left', async () => (await meeting(first.body.id)).irc?.state === 'stopped');
    expect((await as(owner, 'put', `/meetings/${m.id}/irc`, {})).status).toBe(200);
    await until('listening for the second', async () => (await meeting(m.id)).irc?.state === 'listening');
    await as(owner, 'post', `/meetings/${m.id}/end`);
  }, 60_000);
});
