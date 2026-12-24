import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { ChangeOp, ChangeRequest, GovernancePolicy, OntologyProject, Role, User } from '@concord/shared';
import { get, put } from '../src/db.js';
import { addReview, addVote, approvePublication, closeWithAnswer, createChangeRequest, detail, getCR, merge, proposeAgain, publicationPreview, submit, tick, withdraw } from '../src/services/changeRequests.js';
import { createProject, setRoles, updateProject } from '../src/services/ontologies.js';
import { createUser } from '../src/services/users.js';

/*
 * What decides a change, and what is said about it. The change page is covered by e2e/change-decisions.spec.ts; these are
 * the parts a browser can't show: what an API caller is told, and a change that carries stored state a page can't create.
 */

type Rule = Partial<GovernancePolicy['changes']['minor']>;
async function setUp(rule: Rule = {}, people: Record<string, Role[]> = {}) {
  const owner = await createUser({ name: 'Olive', provider: 'demo', subject: randomUUID() });
  const project = await createProject({ title: `Decisions ${randomUUID()}`, description: 'How changes are decided.', prefix: 'dc', governanceTemplate: 'steward-led' }, owner);
  project.governance.automation.autoDraftRelease = false;
  for (const r of Object.values(project.governance.changes)) Object.assign(r, { approverRoles: ['reviewer'], minApprovals: 1, reviewPeriodDays: 0, autoMerge: false, lazyConsensus: false, selfApproval: false, vetoRoles: [], vote: undefined }, rule);
  await updateProject(project);
  const who: Record<string, User> = {};
  for (const [name, roles] of Object.entries(people)) {
    who[name] = await createUser({ name, provider: 'demo', subject: randomUUID() });
    await setRoles(project.id, who[name].id, roles);
  }
  return { project, owner, who };
}
const term = (localName: string): ChangeOp => ({ op: 'addClass', localName, label: localName.toLowerCase(), definition: `What the group means by ${localName}.` });
const propose = (project: OntologyProject, by: User, ops: ChangeOp[], more: Partial<Parameters<typeof createChangeRequest>[2]> = {}) =>
  createChangeRequest(project, by, { title: 'A change', description: 'Why.', kind: 'feature', origin: { type: 'direct' }, submit: true, ops, ...more });
const latest = (cr: ChangeRequest) => getCR(cr.id);
const refused = (status: number, message: RegExp) => expect.objectContaining({ status, message: expect.stringMatching(message) });

it('names who a change waits for, and the roles when there are many', async () => {
  const few = await setUp({}, { Rob: ['reviewer'], Ria: ['reviewer'] });
  const cr = await propose(few.project, few.owner, [term('Shift')]);
  expect((await detail(await latest(cr))).governance.next).toMatch(/Rob \(Reviewer\) or Ria \(Reviewer\)|Rob or Ria|Ria or Rob/i);
  const many = await setUp({}, Object.fromEntries(['A', 'B', 'C', 'D'].map((n) => [`Rev ${n}`, ['reviewer'] as Role[]])));
  const next = (await detail(await latest(await propose(many.project, many.owner, [term('Shift')])))).governance.next;
  expect(next).toMatch(/reviewer/i);
  expect(next).not.toMatch(/Rev A/);
});

it('refuses a veto without a reason, and says what to send', async () => {
  const { project, owner, who } = await setUp({ vetoRoles: ['steward'] }, { Vera: ['steward'], Rob: ['reviewer'] });
  const cr = await propose(project, owner, [term('Shift')]);
  await expect(addReview(await latest(cr), who.Vera, 'object')).rejects.toEqual(refused(400, /Say why.*"comment"/));
  await expect(addReview(await latest(cr), who.Vera, 'object', '  ')).rejects.toEqual(refused(400, /Say why/));
  // Without a veto, an objection from before the page asked for a reason still works.
  await addReview(await latest(cr), who.Rob, 'object');
  expect((await latest(cr)).status).toBe('review');
  await addReview(await latest(cr), who.Vera, 'object', 'Out of scope.');
  expect((await latest(cr)).status).toBe('rejected');
});

it('never approves or merges a change with no edits', async () => {
  // Under lazy consensus silence used to approve it, and it merged with nothing in it.
  const { project, owner, who } = await setUp({ lazyConsensus: true, autoMerge: true, minApprovals: 0 }, { Rob: ['reviewer'] });
  const cr = await propose(project, owner, []);
  await tick();
  expect((await latest(cr)).status).toBe('draft');
  await expect(submit(await latest(cr), owner)).rejects.toEqual(refused(409, /no edits/));
  await expect(addReview(await latest(cr), who.Rob, 'approve')).rejects.toMatchObject({ status: 409 });
  // One already in review from before.
  await put('changeRequests', { ...(await latest(cr)), status: 'review', reviewStartedAt: cr.createdAt }, project.id);
  await expect(addReview(await latest(cr), who.Rob, 'approve')).rejects.toEqual(refused(409, /no edits/));
  await tick();
  const after = await detail(await latest(cr));
  expect(['review', 'needs-work']).toContain(after.status);
  expect(after.governance.unmet[0]).toMatch(/no edits/);
});

it('closes a request with no edits with an answer, by its author or an editor only', async () => {
  const { project, owner, who } = await setUp({}, { Cat: ['contributor'], Rob: ['reviewer'], Ed: ['editor'] });
  const cr = await propose(project, who.Cat, []);
  await expect(closeWithAnswer(await latest(cr), who.Rob, 'No.')).rejects.toMatchObject({ status: 403 });
  await closeWithAnswer(await latest(cr), who.Ed, 'Use Session.');
  const done = await detail(await latest(cr));
  expect(done.status).toBe('withdrawn');
  expect(done.closedWith).toMatchObject({ by: who.Ed.id, answer: 'Use Session.' });
  expect(done.reviews.map((r) => r.comment)).toContain('Use Session.');
  await expect(closeWithAnswer(await latest(cr), who.Ed, 'Again.')).rejects.toMatchObject({ status: 409 });
  // A change with edits is decided, not closed.
  await expect(closeWithAnswer(await latest(await propose(project, owner, [term('Shift')])), who.Ed, 'No.')).rejects.toEqual(refused(409, /proposes edits/));
});

it('names the change that merged first when edits no longer apply', async () => {
  const { project, owner, who } = await setUp({}, { Rob: ['reviewer'] });
  const [first, second] = [await propose(project, owner, [term('Shift')]), await propose(project, owner, [term('Shift')])];
  await addReview(await latest(first), who.Rob, 'approve');
  await merge(await latest(first), owner);
  await tick();
  const d = await detail(await latest(second));
  expect(d.overtakenBy).toMatchObject({ id: first.id, number: first.number });
  expect(d.governance.unmet[0]).toBe(`#${first.number} merged first and already changes “shift”, so these edits no longer apply.`);
});

it('proposes a rejected change again as a linked draft, which its writers still can’t sign off', async () => {
  const { project, owner, who } = await setUp({ approverRoles: ['reviewer', 'editor'], vetoRoles: ['steward'] }, { Cat: ['contributor', 'reviewer'], Ed: ['editor'], Vera: ['steward'], Rob: ['reviewer'], Mo: ['member'] });
  const old = await propose(project, who.Cat, [term('Shift')]);
  await expect(proposeAgain(await latest(old), who.Cat)).rejects.toMatchObject({ status: 409 });
  await addReview(await latest(old), who.Vera, 'object', 'Out of scope.');
  await expect(proposeAgain(await latest(old), who.Mo)).rejects.toMatchObject({ status: 403 });
  const again = await proposeAgain(await latest(old), who.Ed);
  expect(again).toMatchObject({ status: 'draft', authorId: who.Ed.id, proposesAgain: { id: old.id, number: old.number } });
  expect(again.ops).toEqual((await latest(old)).ops);
  expect((await detail(await latest(again))).reviews).toEqual([]);
  expect((await detail(await latest(old))).proposedAgainAs).toEqual({ id: again.id, number: again.number });
  await expect(proposeAgain(await latest(old), who.Ed)).rejects.toEqual(refused(409, new RegExp(`#${again.number} already`)));
  await submit(await latest(again), who.Ed);
  // Cat wrote the edits, so Cat's approval is still an approval of their own work.
  await addReview(await latest(again), who.Cat, 'approve');
  expect((await latest(again)).status).toBe('review');
  await addReview(await latest(again), who.Rob, 'approve');
  expect((await latest(again)).status).toBe('approved');
  void owner;
});

it('keeps edits that no longer apply when a change is proposed again, and says why they don’t', async () => {
  const { project, owner, who } = await setUp({}, { Rob: ['reviewer'] });
  const [first, second] = [await propose(project, owner, [term('Shift')]), await propose(project, owner, [term('Shift')])];
  await withdraw(await latest(second), owner);
  await addReview(await latest(first), who.Rob, 'approve');
  await merge(await latest(first), owner);
  const again = await proposeAgain(await latest(second), owner);
  expect(again.status).toBe('draft');
  expect(again.ops).toHaveLength(1);
  expect(again.overtakenBy?.number).toBe(first.number);
});

it('keeps a change held for publication approved, whatever is said about it, until an editor approves what it publishes', async () => {
  const vote = { voterRoles: ['reviewer'] as Role[], quorum: 0.5, threshold: 0.5, durationDays: 7 };
  const { project, owner, who } = await setUp({ minApprovals: 0, vote }, { Rob: ['reviewer'], Cat: ['contributor'] });
  const cr = await propose(project, who.Cat, [term('Shift')]);
  await put('changeRequests', { ...(await latest(cr)), origin: { type: 'synthesis', useCaseIds: [] } }, project.id);
  // It is mentioned from the start, not sprung on the group after the vote.
  expect((await detail(await latest(cr))).governance.unmet.join(' ')).toMatch(/drafted from use cases/);
  await addVote(await latest(cr), who.Rob, 'yes');
  expect((await latest(cr)).status).toBe('approved');
  const held = await merge(await latest(cr), owner);
  expect(held).toMatchObject({ status: 'needs-work', heldForPublication: true });
  const d = await detail(held);
  expect(d.awaitingPublication).toBe(true);
  expect(d.governance.next).toBe('Approved. Waiting for Olive to approve exactly what it publishes.');
  // A comment used to send it back to review and open its vote again.
  await addReview(await latest(cr), who.Cat, 'comment', 'When does this land?');
  await tick();
  expect(await latest(cr)).toMatchObject({ status: 'needs-work', heldForPublication: true });
  await expect(submit(await latest(cr), who.Cat)).rejects.toMatchObject({ status: 409 });
  await approvePublication(await latest(cr), owner, (await publicationPreview(await latest(cr))).fingerprint);
  expect((await latest(cr)).status).toBe('merged');
});

it('reopens the vote on a held change that no longer passes it, under the rules it opened with', async () => {
  const vote = { voterRoles: ['member'] as Role[], quorum: 0.5, threshold: 0.6, durationDays: 7 };
  const { project, owner, who } = await setUp({ minApprovals: 0, vote }, { Ann: ['member'], Bob: ['member'], Cy: ['member'] });
  const cr = await propose(project, owner, [term('Shift')]);
  await put('changeRequests', { ...(await latest(cr)), origin: { type: 'synthesis', useCaseIds: [] } }, project.id);
  await addVote(await latest(cr), who.Ann, 'yes');
  await addVote(await latest(cr), who.Cy, 'no');
  await addVote(await latest(cr), owner, 'abstain');
  await addVote(await latest(cr), who.Bob, 'yes');
  expect((await latest(cr)).status).toBe('approved');
  expect(await merge(await latest(cr), owner)).toMatchObject({ heldForPublication: true });
  // It used to go back to review, forget its vote and be approved by a looser policy saved since, with no vote at all.
  const p = (await get<OntologyProject>('ontologies', project.id))!;
  p.governance.changes.minor.vote = undefined;
  await put('ontologies', p);
  await setRoles(project.id, who.Bob.id, ['contributor']);
  await addReview(await latest(cr), who.Ann, 'comment', 'Bob no longer votes.');
  const now = await latest(cr);
  expect(['voting', 'rejected']).toContain(now.status);
  expect(now.voteRules?.changes.minor.vote).toEqual(vote);
  expect(now.timeline.some((e) => /vote reopened/.test(e.message))).toBe(true);
});

it('lets an editor close a report with an answer only before the group is deciding on its edits', async () => {
  const vote = { voterRoles: ['member'] as Role[], quorum: 0.5, threshold: 0.5, durationDays: 7 };
  const { project, owner, who } = await setUp({ minApprovals: 0, vote }, { Ed: ['editor'], Ann: ['member'], Bob: ['member'] });
  const cr = await propose(project, who.Ann, [term('Shift')]);
  await put('changeRequests', { ...(await latest(cr)), kind: 'bug' }, project.id);
  expect((await latest(cr)).status).toBe('voting');
  await expect(closeWithAnswer(await latest(cr), who.Ed, 'No.')).rejects.toMatchObject({ status: 403 });
  expect(await closeWithAnswer(await latest(cr), owner, 'Already there.')).toMatchObject({ status: 'withdrawn', approval: {} });
});

it('asks for a veto’s reason by the rules the vote opened with, whatever the policy says since', async () => {
  const vote = { voterRoles: ['member'] as Role[], quorum: 0.5, threshold: 0.5, durationDays: 7 };
  const { project, owner, who } = await setUp({ minApprovals: 0, vote, vetoRoles: ['steward'] }, { Vera: ['steward'], Ann: ['member'], Bob: ['member'] });
  const cr = await propose(project, owner, [term('Shift')]);
  const p = (await get<OntologyProject>('ontologies', project.id))!;
  p.governance.changes.minor.vetoRoles = [];
  await put('ontologies', p);
  await expect(addReview(await latest(cr), who.Vera, 'object')).rejects.toMatchObject({ status: 400 });
  expect((await latest(cr)).status).toBe('voting');
});
