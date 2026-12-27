import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ChangeRequest, Meeting, OntologyProject, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { get, list, openDb } from '../src/db.js';
import { lanesIdle } from '../src/services/botLifecycle.js';
import { callAsk, MAX_DRAFTS, MAX_REVISIONS } from '../src/services/callDrafts.js';
import { mutateMeeting, onLiveLine, stopSimulation } from '../src/services/meetings.js';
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

async function as(u: User | undefined, method: 'get' | 'post' | 'patch', path: string, body?: object) {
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
    // Talk about Concord that has its words in it: an ask starts the line with its name (these used to be heard).
    expect(callAsk('The Concord change request we opened last week is still in review.')).toBeUndefined();
    expect(callAsk('Does Concord make these public?')).toBeUndefined();
    expect(callAsk('Concord also has a review step for this.')).toBeUndefined();
    expect(callAsk('The Concord draft looks good to me.')).toBeUndefined();
    expect(callAsk('Concord draft looks good to me.')).toBeUndefined();
    // How people actually ask.
    expect(callAsk('Hey Concord, could you please propose adding a Shift class?')).toEqual({ kind: 'propose', text: 'adding a Shift class' });
    expect(callAsk('Concord, add a class called Rota as a subclass of Session.')).toEqual({ kind: 'propose', text: 'add a class called Rota as a subclass of Session' });
    expect(callAsk('OK Concord, also add a property called shift length.')).toEqual({ kind: 'revise', text: 'also add a property called shift length' });
    // Captions don't break lines where sentences start, so an ask after another sentence is heard too.
    expect(callAsk('Yeah, I agree. Concord, propose that we add a class called Shift.')).toEqual({ kind: 'propose', text: 'add a class called Shift' });
    expect(callAsk('OK great. Concord, make the definition shorter.')).toEqual({ kind: 'revise', text: 'make the definition shorter' });
    expect(callAsk('Yes. The Concord draft looks good to me.')).toBeUndefined();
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
    expect(cr.description).toBe(`Drafted by Concord in the call “${m.title}”. Aisha Rahman asked: “add a class called Shift as a subclass of Session”. Then asked: “make the definition shorter” (Tom Okafor). Opened as a change request by Olive Owner. Names of people who spoke are as the call’s captions gave them.`);
    m = await read(m.id);
    expect(m.callDrafts![0]).toMatchObject({ status: 'opened', changeRequest: { id: crId, number: cr.number, openedBy: 'Olive Owner' } });
    expect(m.callDrafts![0].openClaim).toBeUndefined();
    // Opened, it is changed as a change request, not from the call: typed or spoken.
    expect((await as(owner, 'post', `/meetings/${m.id}/call-drafts/${d.id}/revise`, { instruction: 'Rename it to work shift' })).status).toBe(409);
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
    // While a facilitator's click is opening it, it can't be changed, and nobody (facilitators included) sees the claim's token.
    await mutateMeeting(m.id, (x) => void (x.callDrafts![0].openClaim = { token: 'secret-claim', until: Date.now() + 60_000 }));
    for (const who of [member, owner]) expect(JSON.stringify((await as(who, 'get', `/meetings/${m.id}`)).body)).not.toContain('secret-claim');
    expect((await as(member, 'post', `/meetings/${m.id}/call-drafts/${d.id}/revise`, { instruction: 'Call it Shift rota' })).status).toBe(409);
    // A claim that ran out is let go by the next ask, so the run that made it can't then mark the draft opened.
    await mutateMeeting(m.id, (x) => void (x.callDrafts![0].openClaim = { token: 'old-claim', until: Date.now() - 1 }));
    expect((await as(member, 'post', `/meetings/${m.id}/call-drafts/${d.id}/revise`, { instruction: 'Call it Shift rota' })).status).toBe(200);
    expect((await read(m.id)).callDrafts![0].openClaim).toBeUndefined();
    await lanesIdle();
    for (let i = 1; i < MAX_DRAFTS; i++) await say(m, 'Aisha Rahman', `Concord, propose that we add a class called Extra ${i}`, 200 + i);
    await lanesIdle();
    expect((await read(m.id)).callDrafts).toHaveLength(MAX_DRAFTS);
    expect((await as(member, 'post', `/meetings/${m.id}/call-drafts`, { request: 'Add a class called One Too Many' })).status).toBe(409);
    await say(m, 'Aisha Rahman', 'Concord, propose that we add a class called Unheard', 400);
    await lanesIdle();
    expect((await read(m.id)).callDrafts).toHaveLength(MAX_DRAFTS);
    // An opened draft is no longer waiting, so it makes room for another.
    expect((await as(owner, 'post', `/meetings/${m.id}/call-drafts/${d.id}/open`)).status).toBe(200);
    expect((await as(member, 'post', `/meetings/${m.id}/call-drafts`, { request: 'Add a class called Room Made' })).status).toBe(200);
    await lanesIdle();
    await stopSimulation(m.id);
  });

  it('takes a run of asks one drafting run at a time, caps them, and starts again when a run stopped', async () => {
    const m = await liveCall();
    await as(member, 'post', `/meetings/${m.id}/call-drafts`, { request: 'Add a class called Venue as a subclass of Session' });
    await lanesIdle();
    const id = (await read(m.id)).callDrafts![0].id;
    // Asks while it is drafting are taken up by the run that is going: none is lost, and the last answer has them all.
    await Promise.all(['Also add a property called capacity', 'Also add a property called address', 'Rename it to Place'].map((instruction) => as(member, 'post', `/meetings/${m.id}/call-drafts/${id}/revise`, { instruction })));
    await lanesIdle();
    let d = (await read(m.id)).callDrafts![0];
    expect(d).toMatchObject({ status: 'ready', rev: 4, applied: 3 });
    expect(d.revisions).toHaveLength(3);
    expect(d.startedAt).toBeUndefined();
    // At most so many changes to one draft.
    for (let i = d.revisions.length; i < MAX_REVISIONS; i++) expect((await as(member, 'post', `/meetings/${m.id}/call-drafts/${id}/revise`, { instruction: `Also add a property called p${i}` })).status).toBe(200);
    await lanesIdle();
    expect((await as(member, 'post', `/meetings/${m.id}/call-drafts/${id}/revise`, { instruction: 'Also add one more' })).status).toBe(409);
    await say(m, 'Aisha Rahman', 'Concord, also add a property called unheard', 300);
    await lanesIdle();
    expect((await read(m.id)).callDrafts![0].revisions).toHaveLength(MAX_REVISIONS);

    // A drafting run that stopped (its server went away) doesn't hold the draft for ever: it can't be opened, and an
    // ask to change it starts it again.
    await as(member, 'post', `/meetings/${m.id}/call-drafts`, { request: 'Add a class called Stalled as a subclass of Session' });
    await lanesIdle();
    await mutateMeeting(m.id, (x) => void Object.assign(x.callDrafts![1], { status: 'drafting', startedAt: Date.now() - 10 * 60_000 }));
    const stuck = (await read(m.id)).callDrafts![1];
    const refused = await as(owner, 'post', `/meetings/${m.id}/call-drafts/${stuck.id}/open`);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/stopped drafting/);
    expect((await as(member, 'post', `/meetings/${m.id}/call-drafts/${stuck.id}/revise`, { instruction: 'Call it Paused' })).status).toBe(200);
    await lanesIdle();
    d = (await read(m.id)).callDrafts![1];
    expect(d).toMatchObject({ status: 'ready', applied: 1 });

    // After the call, a draft is still made, but nothing more is said in the call.
    await as(owner, 'post', `/meetings/${m.id}/end`);
    await lanesIdle();
    const points = (await read(m.id)).facilitatorPrompts.length;
    expect((await as(member, 'post', `/meetings/${m.id}/call-drafts`, { request: 'Add a class called Afterwards as a subclass of Session' })).status).toBe(200);
    await lanesIdle();
    const after = await read(m.id);
    expect(after.callDrafts!.at(-1)!.status).toBe('ready');
    expect(after.facilitatorPrompts).toHaveLength(points);
  });

  it('forgets an ask when the line it was heard in is removed from the transcript', async () => {
    const m = await liveCall();
    await say(m, 'Aisha Rahman', 'Concord, propose that we add a class called Secret Project as a subclass of Session.', 30);
    await say(m, 'Tom Okafor', 'Concord, propose that we add a class called Kept as a subclass of Session.', 40);
    await lanesIdle();
    await say(m, 'Tom Okafor', 'Concord, also add a property called private note.', 50);
    await lanesIdle();
    expect((await as(owner, 'post', `/meetings/${m.id}/end`)).status).toBeLessThan(300);
    await lanesIdle();
    // What the drafter wrote from the removed ask goes too, as does a note quoting an ask it couldn't take.
    await mutateMeeting(m.id, (x) => {
      const kept = x.callDrafts!.find((d) => d.request.includes('Kept'))!;
      Object.assign(kept, { title: 'Kept, with a private note', summary: 'Adds Kept and a private note property.', warnings: ['private note may clash'], error: 'Concord couldn’t make the change asked for (“Secret Project too”): offline. Ask again.' });
    });
    const ended = await read(m.id);
    const at = (text: string) => ended.transcript.findIndex((l) => l.text.includes(text));
    const lines = ['Secret Project', 'private note'].map((w) => ({ index: at(w), was: ended.transcript[at(w)].text, remove: true }));
    const res = await as(owner, 'patch', `/meetings/${m.id}`, { lines });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const left = (await read(m.id)).callDrafts!;
    // The draft asked for in a removed line is gone; the one whose change was asked for there drops that ask, and has
    // to be drafted again from what is left.
    expect(JSON.stringify(left)).not.toMatch(/Secret Project|private note/i);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ request: 'add a class called Kept as a subclass of Session', revisions: [], status: 'failed' });
    expect(left[0].ops).toBeUndefined();
    await lanesIdle();
  });
});
