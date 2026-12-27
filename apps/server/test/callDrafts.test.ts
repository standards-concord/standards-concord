import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ChangeRequest, Meeting, OntologyProject, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { get, list, openDb } from '../src/db.js';
import { lanesIdle } from '../src/services/botLifecycle.js';
import { callAsk, MAX_DRAFTS } from '../src/services/callDrafts.js';
import { onLiveLine, stopSimulation } from '../src/services/meetings.js';
import { boardMeeting } from '../src/services/boardShare.js';
import { createProject, setRoles } from '../src/services/ontologies.js';
import { createSession, createUser } from '../src/services/users.js';

/**
 * Proposing changes from inside a call (services/callDrafts.ts). e2e/call-drafts.spec.ts drives the call's page; these
 * check what a browser can't: what a spoken line asks for, that a spoken ask drafts and revises, that a draft opens
 * once however many ask, and who may do what.
 */

const app = createApp();
const person = (name: string) => createUser({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@mail.example`, provider: 'github', subject: randomUUID() });
let project: OntologyProject;
let owner: User, member: User, reviewer: User, outsider: User;

beforeAll(async () => {
  await openDb();
  [owner, member, reviewer, outsider] = [await person('Olive Owner'), await person('Mo Member'), await person('Rae Reviewer'), await person('Otis Outsider')];
  project = await createProject({ title: 'Shifts', description: 'Volunteer shifts.', prefix: 'shift', governanceTemplate: 'steward-led' }, owner);
  await setRoles(project.id, member.id, ['member']);
  await setRoles(project.id, reviewer.id, ['member', 'reviewer']);
}, 120_000);

async function as(u: User | undefined, method: 'get' | 'post', path: string, body?: object) {
  const r = request(app)[method](`/api${path}`).set('Cookie', u ? `concord_session=${await createSession(u.id, 'github')}` : '');
  return body ? await r.send(body) : await r;
}

/** A live call whose scripted lines never come (the next is an hour away), for lines of our own. */
async function liveCall(): Promise<Meeting> {
  const res = await as(owner, 'post', `/ontologies/${project.id}/meetings/simulate`, { title: `Shift call ${randomUUID().slice(0, 6)}`, delayMs: 3_600_000 });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body;
}
const say = (m: Meeting, speaker: string, text: string, t = 60) => onLiveLine(m.id, { speaker, text, t });
const read = async (id: string) => (await get<Meeting>('meetings', id))!;

describe('proposing changes from a call', () => {
  it('hears “Concord, propose that…” and “Concord, make…”, however the captions write them, and nothing else', () => {
    expect(callAsk('Concord, propose that we add a class called Shift as a subclass of Session.')).toEqual({ kind: 'propose', text: 'add a class called Shift as a subclass of Session' });
    expect(callAsk('OK concorde can you draft a change to deprecate Placement?')).toEqual({ kind: 'propose', text: 'deprecate Placement' });
    expect(callAsk('Concord please suggest we add a property called shift length')).toEqual({ kind: 'propose', text: 'add a property called shift length' });
    expect(callAsk('Concord, make the definition shorter.')).toEqual({ kind: 'revise', text: 'make the definition shorter' });
    // People talking about Concord, or about proposing, aren't asking it for anything.
    expect(callAsk("Great. I'll ask Concord to write this up as use cases and a draft change request.")).toBeUndefined();
    expect(callAsk('I propose that we add a Shift class.')).toBeUndefined();
    expect(callAsk('Concord is good at this.')).toBeUndefined();
  });

  it('drafts a spoken ask, revises it when asked, and a facilitator opens it as one change request, however many times they click', async () => {
    let m = await liveCall();
    await say(m, 'Aisha Rahman', 'Concord, propose that we add a class called Shift as a subclass of Session.');
    await lanesIdle();
    m = await read(m.id);
    expect(m.callDrafts).toHaveLength(1);
    const [d] = m.callDrafts!;
    expect(d).toMatchObject({ status: 'ready', askedBy: 'Aisha Rahman', request: 'add a class called Shift as a subclass of Session', t: 60, rev: 1 });
    expect(d.ops!.length).toBeGreaterThan(0);
    expect(d.edits!.join(' ')).toMatch(/shift/i);
    // The call hears about it as a point raised, with where to open it.
    expect(m.facilitatorPrompts.at(-1)!.text).toMatch(/^Draft change: .*A facilitator can open it as a change request from the call’s page: .*\/meetings\//);
    // The board shows the draft, in words only.
    const shown = boardMeeting(m).callDrafts![0];
    expect(shown).toMatchObject({ status: 'ready', askedBy: 'Aisha Rahman', edits: d.edits });
    expect(shown).not.toHaveProperty('ops');

    // Revised by voice: the newest draft, asked again with everything said since.
    await say(m, 'Tom Okafor', 'Concord, make the definition shorter.', 90);
    await lanesIdle();
    m = await read(m.id);
    expect(m.callDrafts![0]).toMatchObject({ status: 'ready', rev: 2, revisions: [expect.objectContaining({ text: 'make the definition shorter', by: 'Tom Okafor' })] });
    // Offline, the edits drafted so far are kept, and what the assistant made of the ask is added (here, nothing).
    expect(m.callDrafts![0].ops).toEqual(d.ops);
    expect(m.callDrafts![0].warnings!.join(' ')).toMatch(/offline assistant added what it understood/);
    expect(m.facilitatorPrompts.at(-1)!.text).toMatch(/^Draft revised: /);

    // A member may ask for drafts, but only facilitators open them; outsiders don't see the call at all.
    expect((await as(member, 'post', `/meetings/${m.id}/call-drafts/${d.id}/open`)).status).toBe(403);
    expect((await as(reviewer, 'post', `/meetings/${m.id}/call-drafts/${d.id}/open`)).status).toBe(403);
    expect((await as(outsider, 'post', `/meetings/${m.id}/call-drafts/${d.id}/open`)).status).toBe(404);
    expect((await as(undefined, 'post', `/meetings/${m.id}/call-drafts/${d.id}/open`)).status).toBe(401);

    // Two clicks at once: one change request.
    const [a, b] = await Promise.all([as(owner, 'post', `/meetings/${m.id}/call-drafts/${d.id}/open`), as(owner, 'post', `/meetings/${m.id}/call-drafts/${d.id}/open`)]);
    const ok = [a, b].filter((r) => r.status === 200);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const r of [a, b]) expect([200, 409]).toContain(r.status);
    const again = await as(owner, 'post', `/meetings/${m.id}/call-drafts/${d.id}/open`);
    expect(again.status).toBe(200);
    const crId = again.body.changeRequest.id as string;
    for (const r of ok) expect(r.body.changeRequest.id).toBe(crId);
    const fromCall = (await list<ChangeRequest>('changeRequests', project.id)).filter((c) => c.description.includes(m.title));
    expect(fromCall.map((c) => c.id)).toEqual([crId]);
    const cr = fromCall[0];
    expect(cr).toMatchObject({ authorId: owner.id, status: 'draft', ops: d.ops });
    expect(cr.description).toBe(`Drafted by Concord in the call “${m.title}”. Aisha Rahman asked: “add a class called Shift as a subclass of Session”. Then asked: “make the definition shorter” (Tom Okafor). Opened as a change request by Olive Owner.`);
    m = await read(m.id);
    expect(m.callDrafts![0]).toMatchObject({ status: 'opened', changeRequest: { id: crId, number: cr.number, openedBy: 'Olive Owner' } });
    expect(m.callDrafts![0].openClaim).toBeUndefined();
    // Opened, it is changed as a change request, not from the call.
    await say(m, 'Tom Okafor', 'Concord, rename it to work shift.', 120);
    await lanesIdle();
    expect((await read(m.id)).callDrafts![0].rev).toBe(2);
    await stopSimulation(m.id);
  });

  it('takes asks typed on the call’s page from anyone who can see the call, and keeps at most a call’s worth', async () => {
    const m = await liveCall();
    const res = await as(member, 'post', `/meetings/${m.id}/call-drafts`, { request: 'Add a class called Rota as a subclass of Session' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.callDrafts[0]).toMatchObject({ askedBy: 'Mo Member', status: 'drafting' });
    await lanesIdle();
    const d = (await read(m.id)).callDrafts![0];
    expect(d.status).toBe('ready');
    expect((await as(member, 'post', `/meetings/${m.id}/call-drafts/${d.id}/revise`, { instruction: 'Call it Roster instead' })).body.callDrafts[0]).toMatchObject({ status: 'drafting', rev: 2 });
    await lanesIdle();
    // Others can't see the call, so can't ask; and an empty ask is refused.
    expect((await as(outsider, 'post', `/meetings/${m.id}/call-drafts`, { request: 'Add a class called Leak' })).status).toBe(404);
    expect((await as(undefined, 'post', `/meetings/${m.id}/call-drafts`, { request: 'Add a class called Leak' })).status).toBe(401);
    expect((await as(member, 'post', `/meetings/${m.id}/call-drafts`, { request: '  ' })).status).toBe(400);
    // Others see no claim tokens.
    const seen = await as(member, 'get', `/meetings/${m.id}`);
    expect(seen.body.callDrafts[0]).not.toHaveProperty('openClaim');
    for (let i = 1; i < MAX_DRAFTS; i++) await say(m, 'Aisha Rahman', `Concord, propose that we add a class called Extra ${i}`, 200 + i);
    await lanesIdle();
    expect((await read(m.id)).callDrafts).toHaveLength(MAX_DRAFTS);
    expect((await as(member, 'post', `/meetings/${m.id}/call-drafts`, { request: 'Add a class called One Too Many' })).status).toBe(409);
    await say(m, 'Aisha Rahman', 'Concord, propose that we add a class called Unheard', 400);
    await lanesIdle();
    expect((await read(m.id)).callDrafts).toHaveLength(MAX_DRAFTS);
    await stopSimulation(m.id);
  });
});
