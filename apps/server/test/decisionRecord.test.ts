import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import type { ActivityItem, ChangeRequest, ChangeRequestDetail, GovernanceEvaluation, GovernancePolicy, OntologyProject, Role } from '@concord/shared';
import { rejectionText, whyRejected } from '@concord/shared';
import { createApp } from '../src/app.js';
import { get, openDb, put } from '../src/db.js';
import { advance, getCR } from '../src/services/changeRequests.js';
import { template } from '../src/services/governance.js';
import { policyChange } from '../src/services/policyChange.js';
import { recordEntries } from '../src/services/record.js';
import { getUser } from '../src/services/users.js';

/**
 * Votes that keep their rules, decisions that keep their record, and what someone who has left still counts for. The
 * browser tests (e2e/decision-record.spec.ts) cover what people see; here is what a browser can't make: changes
 * stored before any of this was kept, and evaluations with an outcome that needs several people and a lot of time.
 */
const app = createApp();
let n = 0;
beforeAll(async () => {
  await openDb();
  await person('Warm up');
}, 180_000);

async function person(name: string) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/demo').send({ name: `${name} ${++n}`, role: 'contributor' });
  expect(res.status).toBe(200);
  return { agent, id: res.body.user.id as string, name: res.body.user.name as string };
}
type Person = Awaited<ReturnType<typeof person>>;

const VOTE = { voterRoles: ['member'] as Role[], quorum: 0.5, threshold: 0.5, durationDays: 7 };
async function group(minor: Partial<GovernancePolicy['changes']['minor']>, roles: Record<string, Role[]>) {
  const owner = await person('Owner');
  const o = (await owner.agent.post('/api/ontologies').send({ title: `Decisions ${n}`, description: 'Test.', prefix: `dr${n}`, governanceTemplate: 'steward-led' }).expect(201)).body as OntologyProject;
  const policy = structuredClone(o.governance);
  policy.changes.minor = { ...policy.changes.minor, approverRoles: ['reviewer'], minApprovals: 0, reviewPeriodDays: 0, lazyConsensus: false, autoMerge: true, vetoRoles: [], vote: undefined, ...minor };
  policy.automation.autoDraftRelease = false;
  const govern = (p: GovernancePolicy) => owner.agent.put(`/api/ontologies/${o.id}/governance`).send({ policy: p }).expect(200);
  await govern(policy);
  const people: Record<string, Person> = {};
  for (const [name, r] of Object.entries(roles)) {
    people[name] = await person(name);
    await owner.agent.put(`/api/ontologies/${o.id}/members/${people[name].id}`).send({ roles: r }).expect(200);
  }
  const propose = async () => (await owner.agent.post(`/api/ontologies/${o.id}/change-requests`).send({ title: `Add thing ${++n}`, description: 'Why.', submit: true, ops: [{ op: 'addClass', localName: `Thing${n}`, label: `thing ${n}`, definition: 'A thing.' }] }).expect(201)).body as ChangeRequest;
  const show = async (id: string, who = owner) => (await who.agent.get(`/api/change-requests/${id}`)).body as ChangeRequestDetail;
  const review = (who: Person, id: string, decision: string) => who.agent.post(`/api/change-requests/${id}/reviews`).send({ decision, comment: 'Because.', round: 1 }).expect(200);
  const vote = (who: Person, id: string, choice: string) => who.agent.post(`/api/change-requests/${id}/votes`).send({ choice, round: 1 }).expect(200);
  const leave = (who: Person) => who.agent.delete(`/api/ontologies/${o.id}/members/${who.id}`).expect(204);
  return { id: o.id, owner, policy, govern, people, propose, show, review, vote, leave };
}
const FOUR = { Ann: ['member'], Bob: ['member'], Cat: ['member'], Dan: ['member'] } satisfies Record<string, Role[]>;

it('gives a vote opened before its rules were kept the policy it ran under, when that policy is replaced', async () => {
  const g = await group({ vote: VOTE }, FOUR);
  const cr = await g.propose();
  expect((await getCR(cr.id)).voteRules?.changes.minor.vote).toEqual(VOTE);
  await g.vote(g.people.Ann, cr.id, 'no');
  const { voteRules: _, ...older } = await getCR(cr.id);
  await put('changeRequests', older, g.id);
  const { changes } = template('solo-maintainer');
  await g.govern({ ...g.policy, name: 'Quick', changes });
  await advance(await getCR(cr.id));
  const now = await g.show(cr.id);
  expect(now).toMatchObject({ status: 'voting', governance: { vote: { no: 1, eligible: 5 } } });
  expect(now.timeline.at(-1)!.message).toContain('keeps the rules its vote opened with');
  // Saving something that has nothing to do with changes says nothing more.
  await g.govern({ ...g.policy, name: 'Quick', changes, automation: { ...g.policy.automation, reminders: false } });
  expect((await g.show(cr.id)).timeline).toHaveLength(now.timeline.length);
});

it('decides a change still in review by the new policy', async () => {
  const g = await group({ minApprovals: 2 }, { Rae: ['reviewer'] });
  const cr = await g.propose();
  await g.review(g.people.Rae, cr.id, 'approve');
  expect((await g.show(cr.id)).status).toBe('review');
  await g.govern({ ...g.policy, changes: { ...g.policy.changes, minor: { ...g.policy.changes.minor, minApprovals: 1 } } });
  await advance(await getCR(cr.id));
  const now = await g.show(cr.id);
  expect(now).toMatchObject({ status: 'merged', approvalSource: 'recorded', governance: { requiredApprovals: 1 } });
  expect(now.timeline.some((e) => /follows the new rules from now on/.test(e.message))).toBe(true);
});

it('owns up to a change decided before the decision was kept, on the page and in decisions.md', async () => {
  const g = await group({ vote: VOTE }, FOUR);
  const cr = await g.propose();
  for (const who of ['Ann', 'Bob', 'Cat'] as const) await g.vote(g.people[who], cr.id, 'no');
  expect(await g.show(cr.id)).toMatchObject({ status: 'rejected', approvalSource: 'recorded' });
  const decisions = async () => {
    for await (const f of await recordEntries((await get<OntologyProject>('ontologies', g.id))!, (await getUser(g.owner.id))!)) if (f.name === 'decisions.md') return String(f.body);
    throw new Error('no decisions.md');
  };
  expect(await decisions()).toContain('- Why: At least 50% of the yes and no votes had to be in favour.');
  const { approval: _, ...older } = await getCR(cr.id);
  await put('changeRequests', older, g.id);
  expect((await g.show(cr.id)).approvalSource).toBe('current-policy');
  expect(await decisions()).toContain('- Why: not recorded.');
});

it('does not let someone who has left hold a change up, but still puts a change they objected to to the vote', async () => {
  const roles = { Rae: ['reviewer', 'member'], Sid: ['member'] } satisfies Record<string, Role[]>;
  const g = await group({ minApprovals: 1 }, { ...roles, Una: ['reviewer'] });
  const cr = await g.propose();
  await g.review(g.people.Una, cr.id, 'approve');
  expect((await g.show(cr.id)).status).toBe('merged');
  const held = await g.propose();
  await g.review(g.people.Rae, held.id, 'request-changes');
  expect((await g.show(held.id)).status).toBe('needs-work');
  await g.leave(g.people.Rae);
  await advance(await getCR(held.id));
  const freed = await g.show(held.id);
  expect(freed.status).toBe('review');
  // They keep their name, for whoever can see the members.
  expect(freed.people?.[g.people.Rae.id]?.name).toBe(g.people.Rae.name);

  const lazy = await group({ lazyConsensus: true, reviewPeriodDays: 0, vote: { ...VOTE } }, roles);
  await lazy.govern({ ...lazy.policy, changes: { ...lazy.policy.changes, minor: { ...lazy.policy.changes.minor, reviewPeriodDays: 3 } } });
  const opposed = await lazy.propose();
  await lazy.review(lazy.people.Sid, opposed.id, 'object');
  await lazy.leave(lazy.people.Sid);
  await put('changeRequests', { ...(await getCR(opposed.id)), reviewStartedAt: '2020-01-01T00:00:00Z' }, lazy.id);
  await advance(await getCR(opposed.id));
  expect(await lazy.show(opposed.id)).toMatchObject({ status: 'voting', governance: { vote: { eligible: 2 } } });
});

it('names no members to someone signed out', async () => {
  const g = await group({ vote: VOTE }, FOUR);
  await g.leave(g.people.Ann);
  const seen = await request(app).get(`/api/activity?ontologyId=${g.id}`);
  if (seen.status === 200) expect((seen.body as ActivityItem[]).filter((a) => a.type.startsWith('member.'))).toEqual([]);
  const types = ((await g.owner.agent.get(`/api/activity?ontologyId=${g.id}`)).body as ActivityItem[]).map((a) => a.type);
  expect(types).toEqual(expect.arrayContaining(['member.roles', 'member.left', 'governance.updated']));
});

it('gives the reasons that apply, and no others', () => {
  const rule = { approverRoles: [], minApprovals: 0, reviewPeriodDays: 0, lazyConsensus: false, vetoRoles: [], autoMerge: false, vote: { ...VOTE, quorum: 0.8 } };
  const g = (vote: Partial<NonNullable<GovernanceEvaluation['vote']>>, more: Partial<GovernanceEvaluation> = {}) =>
    ({ rule, vetoedBy: [], unmet: ['x', 'y'], next: 'The vote did not pass.', vote: { open: false, eligible: 5, cast: 5, yes: 4, no: 1, abstain: 0, quorumMet: true, thresholdMet: true, ...vote }, ...more }) as GovernanceEvaluation;
  // Oversight never answered: this read "Rejected by vote: 4 in favour, 0 against".
  expect(rejectionText(g({}, { oversight: 'missing' }))).toBe('4 in favour, 1 against. Oversight had to approve it, and did not.');
  // Voted down early: turnout is not why, and nor is oversight.
  expect(whyRejected(g({ cast: 3, yes: 0, no: 3, quorumMet: false, thresholdMet: false, settled: 'fail' }, { oversight: 'missing' }))).toEqual(['At least 50% of the yes and no votes had to be in favour.']);
  expect(whyRejected(g({ eligible: 0, cast: 0, yes: 0, no: 0, quorumMet: false, thresholdMet: false }))).toEqual(['Nobody held a role that could vote.']);
  const closed = 'The merged changes no longer match the release vote.';
  expect(rejectionText(g({}, { unmet: [closed], next: closed }))).toBe(closed);
  expect(whyRejected(g({}, { unmet: [] }))).toEqual([]);
});

it('says what a new policy changes, from what to what, and stops before it is a list', () => {
  const a = template('steward-led');
  const b = structuredClone(a);
  b.changes.minor.minApprovals = 1;
  b.odiPrivilege = 'veto';
  expect(policyChange(a, { ...b, name: 'Ours' })).toBe('changed the governance policy from “Steward-led” to “Ours”: minor changes need 1 sign-off (before, 2); oversight can veto (before, it had no special powers)');
  expect(policyChange(a, structuredClone(a))).toBe('changed the governance policy “Steward-led”');
  expect(policyChange(a, template('w3c-process'))).toMatch(/and \d+ more differences$/);
});

it('keeps oversight out of the hands of whoever runs the group', async () => {
  const g = await group({}, { Stu: ['steward'], Ola: ['member'] });
  const set = (by: Person, who: Person, roles: Role[]) => by.agent.put(`/api/ontologies/${g.id}/members/${who.id}`).send({ roles }).then((r) => r.status);
  expect(await set(g.owner, g.owner, ['owner', 'odi'])).toBe(403);
  expect(await set(g.owner, g.people.Ola, ['odi'])).toBe(200);
  // A steward can't take it away, by their roles or by removing them. An owner can, or a group could be stuck without them.
  expect(await set(g.people.Stu, g.people.Ola, ['member'])).toBe(403);
  await g.people.Stu.agent.delete(`/api/ontologies/${g.id}/members/${g.people.Ola.id}`).expect(403);
  expect(await set(g.owner, g.people.Ola, ['member'])).toBe(200);
  expect(await set(g.owner, g.owner, ['owner', 'odi'])).toBe(403);
});
