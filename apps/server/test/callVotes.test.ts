import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Meeting, OntologyProject, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { get, openDb } from '../src/db.js';
import { lanesIdle } from '../src/services/botLifecycle.js';
import { boardUrl } from '../src/services/boardShare.js';
import { mutateMeeting, stopSimulation } from '../src/services/meetings.js';
import { createProject, setRoles } from '../src/services/ontologies.js';
import { createSession, createUser } from '../src/services/users.js';

/**
 * Voting in a call (services/callVotes.ts). e2e/call-votes.spec.ts drives the call's page and the board; these check
 * who may put a vote to the call, which change requests can be, that the board only ever gets counts, and that a
 * vote in the call is the ordinary vote.
 */

const app = createApp();
const person = (name: string) => createUser({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@mail.example`, provider: 'github', subject: randomUUID() });
let project: OntologyProject;
let owner: User, ada: User, ben: User, cy: User, outsider: User;

async function as(u: User | undefined, method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) {
  const r = request(app)[method](`/api${path}`).set('Cookie', u ? `concord_session=${await createSession(u.id, 'github')}` : '');
  return body ? await r.send(body) : await r;
}

beforeAll(async () => {
  await openDb();
  [owner, ada, ben, cy, outsider] = [await person('Olive Owner'), await person('Ada Member'), await person('Ben Member'), await person('Cy Member'), await person('Otis Outsider')];
  project = await createProject({ title: 'Orchards', description: 'Fruit trees.', prefix: 'orch', governanceTemplate: 'membership-vote' }, owner);
  // Changes go straight to a vote of the members (the owner is one too), open for a week.
  const policy = (await as(owner, 'get', `/ontologies/${project.id}`)).body.governance;
  for (const l of ['patch', 'minor', 'major'])
    Object.assign(policy.changes[l], { minApprovals: 0, reviewPeriodDays: 0, lazyConsensus: false, autoMerge: false, vote: { voterRoles: ['member'], quorum: 0.5, threshold: 0.5, durationDays: 7 } });
  policy.automation.autoDraftRelease = false;
  expect((await as(owner, 'put', `/ontologies/${project.id}/governance`, { policy })).status).toBe(200);
  for (const u of [ada, ben, cy]) await setRoles(project.id, u.id, ['member']);
}, 120_000);

async function propose(what: string) {
  const res = await as(owner, 'post', `/ontologies/${project.id}/change-requests`, {
    title: `Add ${what}`,
    description: 'We need it.',
    submit: true,
    ops: [{ op: 'addClass', localName: `${what}${randomUUID().slice(0, 4)}`, label: what.toLowerCase(), definition: `A ${what.toLowerCase()} in an orchard.` }],
  });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  await lanesIdle();
  return (await as(owner, 'get', `/change-requests/${res.body.id}`)).body as { id: string; number: number; status: string };
}

async function liveCall(): Promise<Meeting> {
  const res = await as(owner, 'post', `/ontologies/${project.id}/meetings/simulate`, { title: `Orchard call ${randomUUID().slice(0, 6)}`, delayMs: 3_600_000 });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body;
}

describe('voting in a call', () => {
  it('a facilitator puts a change request to the call; everyone in it sees how many have voted, and nobody sees how', async () => {
    const cr = await propose('Blossom');
    expect(cr.status).toBe('voting');
    const m = await liveCall();
    // Only the people who run calls put one to it; members follow it; others can't see the call.
    expect((await as(ada, 'put', `/meetings/${m.id}/call-vote`, { changeRequestId: cr.id })).status).toBe(403);
    expect((await as(outsider, 'put', `/meetings/${m.id}/call-vote`, { changeRequestId: cr.id })).status).toBe(404);
    expect((await as(undefined, 'put', `/meetings/${m.id}/call-vote`, { changeRequestId: cr.id })).status).toBe(401);
    const put = await as(owner, 'put', `/meetings/${m.id}/call-vote`, { changeRequestId: cr.id });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.callVote).toMatchObject({ changeRequestId: cr.id, number: cr.number, by: 'Olive Owner', status: 'voting', open: true, cast: 0, eligible: 4 });
    // The call's chat is told where to vote.
    const said = (await get<Meeting>('meetings', m.id))!.facilitatorPrompts.at(-1)!;
    expect(said).toMatchObject({ callVote: cr.id });
    expect(said.text).toMatch(new RegExp(`^Vote on change request #${cr.number} “Add Blossom”: sign in and vote at .*/o/${project.id}/changes/${cr.id}\\. Votes said in the call or typed here don’t count\\.$`));

    // A vote cast on the change request is the one the call counts.
    expect((await as(ada, 'post', `/change-requests/${cr.id}/votes`, { choice: 'no', round: 1 })).status).toBeLessThan(300);
    const seen = (await as(ada, 'get', `/meetings/${m.id}`)).body.callVote;
    expect(seen).toMatchObject({ cast: 1, eligible: 4, open: true });
    // Counts only, to members and on the board shared with the call alike.
    expect(JSON.stringify(seen)).not.toMatch(/"(yes|no|abstain|voters)"/);
    const url = new URL(await boardUrl(m.id));
    const key = new URLSearchParams(url.hash.slice(1)).get('key')!;
    const board = await request(app).get(`/api/call-board/${m.id}`).set('X-Board-Key', key);
    expect(board.status).toBe(200);
    expect(board.body.meeting.callVote).toMatchObject({ number: cr.number, cast: 1, eligible: 4, by: '' });
    expect(JSON.stringify(board.body.meeting.callVote)).not.toMatch(/"(yes|no|abstain|voters)"|Olive|Ada/);
    const updates = await request(app).get(`/api/call-board/${m.id}/updates?from=0`).set('X-Board-Key', key);
    expect(updates.body.meeting.callVote).toMatchObject({ cast: 1 });

    // Decided: the call sees the result.
    for (const u of [ben, cy]) await as(u, 'post', `/change-requests/${cr.id}/votes`, { choice: 'no', round: 1 });
    await lanesIdle();
    expect((await as(ada, 'get', `/meetings/${m.id}`)).body.callVote).toMatchObject({ status: 'rejected' });

    // Taken off the board, by a facilitator only.
    expect((await as(ada, 'delete', `/meetings/${m.id}/call-vote`)).status).toBe(403);
    expect((await as(outsider, 'delete', `/meetings/${m.id}/call-vote`)).status).toBe(404);
    expect((await as(owner, 'delete', `/meetings/${m.id}/call-vote`)).body.callVote).toBeUndefined();
    await stopSimulation(m.id);
  });

  it('only puts a change request still being decided, of this ontology, while the call is on', async () => {
    const m = await liveCall();
    const decided = await propose('Windfall');
    for (const u of [ada, ben]) await as(u, 'post', `/change-requests/${decided.id}/votes`, { choice: 'yes', round: 1 });
    await lanesIdle();
    expect((await as(owner, 'get', `/change-requests/${decided.id}`)).body.status).not.toMatch(/^(review|voting)$/);
    expect((await as(owner, 'put', `/meetings/${m.id}/call-vote`, { changeRequestId: decided.id })).status).toBe(409);
    expect((await as(owner, 'put', `/meetings/${m.id}/call-vote`, { changeRequestId: 'cr_nope' })).status).toBe(404);
    // Nor one of another ontology.
    const elsewhere = await createProject({ title: 'Hedges', description: 'Hedgerows.', prefix: 'hedge', governanceTemplate: 'steward-led' }, owner);
    const theirs = await as(owner, 'post', `/ontologies/${elsewhere.id}/change-requests`, { title: 'Add Hawthorn', description: 'We need it.', submit: true, ops: [{ op: 'addClass', localName: 'Hawthorn', label: 'hawthorn', definition: 'A hedge shrub.' }] });
    await lanesIdle();
    expect((await as(owner, 'put', `/meetings/${m.id}/call-vote`, { changeRequestId: theirs.body.id })).status).toBe(404);
    // One withheld from anyone signed out (it draws on a call whose use cases aren't public) isn't put on a shared board.
    const hidden = await propose('Graft');
    const { changeCR } = await import('../src/services/changeRequests.js');
    await changeCR(hidden.id, (c) => void (c.origin = { type: 'meeting', meetingId: m.id }));
    expect((await as(owner, 'put', `/meetings/${m.id}/call-vote`, { changeRequestId: hidden.id })).status).toBe(409);
    // Once the call is over, nothing more is put to it, and the one put isn't shown.
    const open = await propose('Pruning');
    expect((await as(owner, 'put', `/meetings/${m.id}/call-vote`, { changeRequestId: open.id })).status).toBe(200);
    await mutateMeeting(m.id, (x) => void (x.status = 'processing'));
    expect((await as(owner, 'put', `/meetings/${m.id}/call-vote`, { changeRequestId: open.id })).status).toBe(409);
    expect((await as(owner, 'get', `/meetings/${m.id}`)).body.callVote).toBeUndefined();
    await stopSimulation(m.id);
    // Ended properly, the call lets it go.
    const ended = await liveCall();
    expect((await as(owner, 'put', `/meetings/${ended.id}/call-vote`, { changeRequestId: open.id })).status).toBe(200);
    expect((await as(owner, 'post', `/meetings/${ended.id}/end`)).status).toBeLessThan(300);
    await lanesIdle();
    expect((await get<Meeting>('meetings', ended.id))!.callVote).toBeUndefined();
  });

  it('shows one in review as not yet open, says it once however often it is put, and drops one withheld after it was put, note and all', async () => {
    const steward = await createProject({ title: 'Ponds', description: 'Garden ponds.', prefix: 'pond', governanceTemplate: 'steward-led' }, owner);
    const res = await as(owner, 'post', `/ontologies/${steward.id}/change-requests`, { title: 'Add Lily', description: 'We need it.', submit: true, ops: [{ op: 'addClass', localName: 'Lily', label: 'lily', definition: 'A water plant.' }] });
    await lanesIdle();
    expect((await as(owner, 'get', `/change-requests/${res.body.id}`)).body.status).toBe('review');
    const call = await as(owner, 'post', `/ontologies/${steward.id}/meetings/simulate`, { title: `Pond call ${randomUUID().slice(0, 6)}`, delayMs: 3_600_000 });
    const m = call.body as Meeting;
    expect((await as(owner, 'put', `/meetings/${m.id}/call-vote`, { changeRequestId: res.body.id })).body.callVote).toMatchObject({ status: 'review' });
    expect((await as(owner, 'put', `/meetings/${m.id}/call-vote`, { changeRequestId: res.body.id })).status).toBe(200);
    expect((await get<Meeting>('meetings', m.id))!.facilitatorPrompts.filter((p) => p.callVote)).toHaveLength(1);

    // Withheld from people signed out after it was put (it now draws on this call, whose use cases aren't public):
    // neither it nor the call's note of it is shown, to members or on the shared board.
    const { changeCR } = await import('../src/services/changeRequests.js');
    await changeCR(res.body.id, (c) => void (c.origin = { type: 'meeting', meetingId: m.id }));
    const seen = (await as(owner, 'get', `/meetings/${m.id}`)).body as Meeting;
    expect(seen.callVote).toBeUndefined();
    expect(JSON.stringify(seen.facilitatorPrompts)).not.toContain('Add Lily');
    const listed = (await as(owner, 'get', `/ontologies/${steward.id}/meetings`)).body as Meeting[];
    expect(JSON.stringify(listed.find((x) => x.id === m.id))).not.toContain('Add Lily');
    const url = new URL(await boardUrl(m.id));
    const board = await request(app).get(`/api/call-board/${m.id}`).set('X-Board-Key', new URLSearchParams(url.hash.slice(1)).get('key')!);
    expect(board.status).toBe(200);
    expect(JSON.stringify(board.body)).not.toContain('Add Lily');
    // Nor posted to the call's chat by hand, nor kept in the call in the ontology's record.
    const note = (await get<Meeting>('meetings', m.id))!.facilitatorPrompts.findIndex((p) => p.callVote);
    expect((await as(owner, 'post', `/meetings/${m.id}/prompts/${note}/post`)).status).toBe(409);
    const { recordEntries } = await import('../src/services/record.js');
    const { getProject } = await import('../src/services/ontologies.js');
    let kept = '';
    for await (const e of await recordEntries(await getProject(steward.id), owner)) {
      if (e.name !== 'record/calls.json') continue;
      kept = String(typeof e.body === 'function' ? await e.body() : e.body);
    }
    expect(kept).toContain('A change request was put to the call for a vote. It is no longer shown here.');
    expect(kept).not.toContain('Add Lily');
    await stopSimulation(m.id);
  });
});
