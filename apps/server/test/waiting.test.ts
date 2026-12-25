// AUTHORED-BY Claude Opus 5.6
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ApprovalRule, ChangeRequest, GovernancePolicy, Release, Role, UseCase, WaitingItem } from '@concord/shared';
import { createApp } from '../src/app.js';
import { clock, DAY_MS } from '../src/clock.js';
import * as db from '../src/db.js';
import { holdReleaseIfDraftHeld } from '../src/public/holds.js';
import { getProject, setRoles } from '../src/services/ontologies.js';
import { ontologyStore } from '../src/services/ontologyStore.js';
import { seedDemo } from '../src/services/simulation.js';
import { askOf, remindAt } from '../src/services/waiting.js';
import { entriesFor } from '../src/services/waitingFeed.js';

/* ------------------------------ the rule ------------------------------ */

const rule = (r: Partial<ApprovalRule>): ApprovalRule => ({
  approverRoles: ['steward'],
  minApprovals: 1,
  reviewPeriodDays: 0,
  lazyConsensus: false,
  vetoRoles: [],
  autoMerge: false,
  ...r,
});

// The shape of the built-in working-group policy: editors and reviewers approve minor changes,
// and a major change goes to a vote of members, editors, reviewers and stewards.
const policy = {
  odiPrivilege: 'none',
  changes: {
    patch: rule({ approverRoles: ['editor', 'steward'], autoMerge: true }),
    minor: rule({ approverRoles: ['editor', 'reviewer', 'steward'] }),
    major: rule({ vote: { voterRoles: ['member', 'editor', 'reviewer', 'steward'], quorum: 0.5, threshold: 2 / 3, durationDays: 7 } }),
  },
} as unknown as GovernancePolicy;

const cr = (status: ChangeRequest['status'], level: 'patch' | 'minor' | 'major', authorId = 'someone') =>
  ({ status, authorId, classification: { level } }) as unknown as ChangeRequest;
const ask = (c: ChangeRequest, roles: Role[], me = 'me', p: GovernancePolicy = policy, isAdmin = false, odi = false) =>
  askOf(c, p, { roles, me, isAdmin, odiApproved: odi });

describe('askOf', () => {
  it('asks the roles the policy lets vote, and nobody else', () => {
    expect(ask(cr('voting', 'major'), ['editor'])).toBe('Vote on');
    expect(ask(cr('voting', 'major'), ['reviewer'])).toBe('Vote on');
    expect(ask(cr('voting', 'major'), ['member'])).toBe('Vote on');
    // The server rejects an owner's vote when owners are not voters.
    expect(ask(cr('voting', 'major'), ['owner'])).toBeUndefined();
    expect(ask(cr('voting', 'major'), ['contributor'])).toBeUndefined();
    // Someone who only acts as an agent is never counted, so is never asked, even when agents are listed.
    const agents = { ...policy, changes: { ...policy.changes, major: rule({ vote: { voterRoles: ['member', 'agent'], quorum: 0.5, threshold: 0.5, durationDays: 7 } }) } } as GovernancePolicy;
    expect(ask(cr('voting', 'major'), ['agent'], 'me', agents)).toBeUndefined();
    expect(ask(cr('voting', 'major'), ['agent', 'member'], 'me', agents)).toBe('Vote on');
  });

  it('asks every member but the author to review, since any member’s objection or request for changes counts', () => {
    expect(ask(cr('review', 'minor'), ['reviewer'])).toBe('Review');
    // Not an approver of patches, but a request for changes would still send the change back.
    expect(ask(cr('review', 'patch'), ['reviewer'])).toBe('Review');
    expect(ask(cr('review', 'minor'), ['member'])).toBe('Review');
    expect(ask(cr('review', 'minor'), ['contributor'])).toBe('Review');
    expect(ask(cr('review', 'minor', 'me'), ['editor'])).toBeUndefined();
    // The server only takes reviews from members.
    expect(ask(cr('review', 'minor'), [])).toBeUndefined();
    expect(ask(cr('review', 'minor'), [], 'me', policy, true)).toBeUndefined();
  });

  it('asks editors, stewards and owners to merge unless the policy merges automatically', () => {
    expect(ask(cr('approved', 'minor'), ['owner'])).toBe('Merge');
    expect(ask(cr('approved', 'minor'), ['editor'])).toBe('Merge');
    expect(ask(cr('approved', 'minor'), ['member'])).toBeUndefined();
    expect(ask(cr('approved', 'patch'), ['editor'])).toBeUndefined();
  });

  it('asks the author, or an editor, to revise work sent back', () => {
    expect(ask(cr('needs-work', 'minor', 'me'), ['contributor'])).toBe('Revise');
    expect(ask(cr('needs-work', 'minor'), ['editor'])).toBe('Revise');
    expect(ask(cr('needs-work', 'minor'), ['member'])).toBeUndefined();
  });

  it('keeps asking the ODI to approve a major change under final say while the vote runs', () => {
    const finalSay = { ...policy, odiPrivilege: 'final-say', changes: { ...policy.changes, major: rule({ approverRoles: ['steward'], vote: { voterRoles: ['member'], quorum: 0.5, threshold: 0.5, durationDays: 7 } }) } } as GovernancePolicy;
    expect(ask(cr('voting', 'major'), ['odi'], 'me', finalSay)).toBe('Approve');
    expect(ask(cr('voting', 'major'), ['odi', 'member'], 'me', finalSay)).toBe('Approve');
    // Once the ODI has approved, a voter is asked to vote and the ODI is not asked again.
    expect(ask(cr('voting', 'major'), ['odi'], 'me', finalSay, false, true)).toBeUndefined();
    expect(ask(cr('voting', 'major'), ['odi', 'member'], 'me', finalSay, false, true)).toBe('Vote on');
    // Only final say over a major change needs the ODI's approval.
    expect(ask(cr('voting', 'major'), ['odi'], 'me', { ...finalSay, odiPrivilege: 'veto' } as GovernancePolicy)).toBeUndefined();
    expect(ask(cr('voting', 'major'), ['member'], 'me', finalSay)).toBe('Vote on');
  });

  it('asks platform administrators to merge and revise, as the server allows, but not to vote', () => {
    expect(ask(cr('approved', 'minor'), [], 'me', policy, true)).toBe('Merge');
    expect(ask(cr('needs-work', 'minor'), [], 'me', policy, true)).toBe('Revise');
    expect(ask(cr('voting', 'major'), [], 'me', policy, true)).toBeUndefined();
  });

  it('asks nothing while triage runs', () => {
    expect(ask(cr('triage', 'minor'), ['steward', 'owner'])).toBeUndefined();
  });

  it('stops asking once someone has had their say, holds merges during a release vote, and never asks a co-author to review', () => {
    const p = policy;
    expect(askOf(cr('review', 'minor'), p, { roles: ['reviewer'], me: 'me', reviewed: true })).toBeUndefined();
    expect(askOf(cr('voting', 'major'), p, { roles: ['member'], me: 'me', voted: true })).toBeUndefined();
    expect(askOf(cr('approved', 'minor'), p, { roles: ['owner'], me: 'me', mergesHeld: true })).toBeUndefined();
    expect(askOf({ ...cr('review', 'minor'), revisedBy: ['me'] }, p, { roles: ['editor'], me: 'me' })).toBeUndefined();
  });

  it('asks an editor to approve what a held change publishes, rather than anyone to revise it', () => {
    const held = { ...cr('needs-work', 'minor', 'me'), heldForPublication: true };
    expect(ask(held, ['contributor'])).toBeUndefined();
    expect(ask(held, ['editor'])).toBe('Approve');
  });
});

/* ------------------------------ the API ------------------------------- */

const app = createApp();
type Agent = ReturnType<typeof request.agent>;
interface Person { agent: Agent; id: string; name: string }
let n = 0;
async function person(role = 'contributor'): Promise<Person> {
  const agent = request.agent(app);
  const name = `Waiting ${role} ${++n}`;
  const { body } = await agent.post('/api/auth/demo').send({ name, role }).expect(200);
  return { agent, id: body.user.id, name };
}
const waiting = async (p: Person, ontologyId: string) => ((await p.agent.get('/api/me/waiting').expect(200)).body as WaitingItem[]).filter((w) => w.ontologyId === ontologyId);
const said = (items: WaitingItem[]) => items.map((w) => `${w.action} ${w.subject}`);

/** An ontology of its own, whose minor changes wait for one reviewer and then a manual merge. */
async function setUp(minor: Partial<ApprovalRule> = {}, release: Partial<ApprovalRule> = {}) {
  const owner = await person('steward');
  const title = `Waiting ${++n}`;
  const made = await owner.agent.post('/api/ontologies').send({ title, description: 'For testing what is waiting.', prefix: `wt${n}`, governanceTemplate: 'steward-led' }).expect(201);
  const id: string = made.body.id;
  const p = structuredClone(made.body.governance) as GovernancePolicy;
  p.changes.minor = rule({ approverRoles: ['reviewer'], ...minor });
  p.releases.minor = rule({ approverRoles: ['steward'], ...release });
  p.automation = { ...p.automation, autoDraftRelease: false, reminders: true };
  const govern = (next: GovernancePolicy) => owner.agent.put(`/api/ontologies/${id}/governance`).send({ policy: next }).expect(200);
  await govern(p);
  const author = await person();
  const reviewer = await person();
  const voter = await person();
  for (const [who, roles] of [[author, ['contributor']], [reviewer, ['reviewer']], [voter, ['member']]] as [Person, Role[]][])
    await owner.agent.put(`/api/ontologies/${id}/members/${who.id}`).send({ roles }).expect(200);
  const propose = async (by = author) => {
    const r = await by.agent
      .post(`/api/ontologies/${id}/change-requests`)
      .send({ title: `Add shift ${++n}`, description: 'Why.', submit: true, ops: [{ op: 'addClass', localName: `Shift${n}`, label: `shift ${n}`, definition: 'A period of time a volunteer is scheduled to work.' }] })
      .expect(201);
    return r.body as ChangeRequest;
  };
  return { id, title, owner, author, reviewer, voter, policy: p, govern, propose };
}
const review = (p: Person, c: { id: string }, decision: string, round = 1, comment?: string) => p.agent.post(`/api/change-requests/${c.id}/reviews`).send({ decision, round, comment }).expect(200);

beforeAll(async () => {
  await db.openDb();
  await seedDemo();
});
afterEach(() => void vi.restoreAllMocks());

describe('GET /api/me/waiting', () => {
  it('follows a change from review to merge, asking each person only for what they can do', async () => {
    const t = await setUp({ reviewPeriodDays: 4, minApprovals: 2, approverRoles: ['reviewer', 'member'] });
    const c = await t.propose();
    const name = `#${c.number}: ${c.title}`;
    const [ask] = await waiting(t.reviewer, t.id);
    expect(ask).toMatchObject({ action: 'Review', subject: name, ontologyTitle: t.title, link: `/o/${t.id}/changes/${c.id}` });
    expect(Date.parse(ask.deadline!) - Date.parse(ask.since)).toBe(4 * DAY_MS);
    expect(ask.remindedAt).toBeUndefined();
    expect(await waiting(t.author, t.id)).toEqual([]);
    // A comment is not a review; a review is, and they aren't asked again.
    await review(t.reviewer, c, 'comment', 1, 'Looks promising');
    expect(said(await waiting(t.reviewer, t.id))).toEqual([`Review ${name}`]);
    await review(t.reviewer, c, 'approve');
    expect(await waiting(t.reviewer, t.id)).toEqual([]);
    expect(said(await waiting(t.voter, t.id))).toEqual([`Review ${name}`]);
    // Asking about one ontology gives the same answer.
    expect((await t.voter.agent.get(`/api/me/waiting?ontologyId=${t.id}`).expect(200)).body).toEqual(await waiting(t.voter, t.id));
    await request(app).get('/api/me/waiting').expect(401);
  });

  it('asks for the manual merge, then to publish the draft release, of people who can', async () => {
    const t = await setUp();
    const c = await t.propose();
    await review(t.reviewer, c, 'approve');
    expect(said(await waiting(t.owner, t.id))).toEqual([`Merge #${c.number}: ${c.title}`]);
    expect(said(await waiting(t.voter, t.id))).toEqual([]);
    await t.owner.agent.post(`/api/change-requests/${c.id}/merge`).expect(200);
    expect(await waiting(t.owner, t.id)).toEqual([]);
    const r = (await t.owner.agent.post(`/api/ontologies/${t.id}/releases`).send({}).expect(201)).body;
    expect(said(await waiting(t.owner, t.id))).toEqual([`Review draft release v${r.version} (1 change)`]);
    expect(await waiting(t.voter, t.id)).toEqual([]);
    // More merges before it is published: it is the same ask, for what it would publish now.
    const [before] = await waiting(t.owner, t.id);
    const more = await t.propose();
    await review(t.reviewer, more, 'approve');
    await t.owner.agent.post(`/api/change-requests/${more.id}/merge`).expect(200);
    expect(await waiting(t.owner, t.id)).toEqual([{ ...before, subject: `draft release v${r.version} (2 changes)` }]);
    // A draft with nothing in it is never waiting.
    await db.put('changeRequests', { ...(await db.mustGet<ChangeRequest>('changeRequests', more.id)), status: 'withdrawn' }, t.id);
    await db.put('changeRequests', { ...(await db.mustGet<ChangeRequest>('changeRequests', c.id)), status: 'withdrawn' }, t.id);
    expect(await waiting(t.owner, t.id)).toEqual([]);
  });

  it('asks voters about an open release vote until they vote, and holds merge requests meanwhile', async () => {
    const t = await setUp({}, { vote: { voterRoles: ['member', 'reviewer'], quorum: 0.5, threshold: 0.5, durationDays: 5 } });
    const [one, two] = [await t.propose(), await t.propose()];
    await review(t.reviewer, one, 'approve');
    await t.owner.agent.post(`/api/change-requests/${one.id}/merge`).expect(200);
    const r = (await t.owner.agent.post(`/api/ontologies/${t.id}/releases`).send({}).expect(201)).body;
    expect(r.status).toBe('voting');
    await review(t.reviewer, two, 'approve');
    const [ask] = await waiting(t.voter, t.id);
    expect(ask).toMatchObject({ kind: 'release', action: 'Vote on', subject: `release v${r.version}`, why: 'The vote is open', link: `/o/${t.id}/releases/${r.id}` });
    expect(Date.parse(ask.deadline!) - Date.parse(ask.since)).toBe(5 * DAY_MS);
    // The owner is a member too. The second change is approved, but can't be merged while the vote is open.
    expect(said(await waiting(t.owner, t.id))).toEqual([`Vote on release v${r.version}`]);
    await t.voter.agent.post(`/api/releases/${r.id}/votes`).send({ choice: 'yes' }).expect(200);
    expect(await waiting(t.voter, t.id)).toEqual([]);
    // Once it has passed, a steward publishes it.
    await t.reviewer.agent.post(`/api/releases/${r.id}/votes`).send({ choice: 'yes' }).expect(200);
    expect(said(await waiting(t.owner, t.id))).toEqual([`Publish release v${r.version}`]);
  });

  // Oversight used to be left out, so a major release waited for a yes that nobody had asked for.
  it('asks oversight with the final say to vote on a major release, and not on a minor one', async () => {
    for (const level of ['major', 'minor'] as const) {
      const t = await setUp({}, { vote: { voterRoles: ['member'], quorum: 0.5, threshold: 0.5, durationDays: 5 } });
      await t.govern({ ...t.policy, odiPrivilege: 'final-say', releases: { ...t.policy.releases, major: t.policy.releases.minor } });
      const oversight = await person();
      await setRoles(t.id, oversight.id, ['odi']);
      const c = await t.propose();
      await review(t.reviewer, c, 'approve');
      await t.owner.agent.post(`/api/change-requests/${c.id}/merge`).expect(200);
      const r = (await t.owner.agent.post(`/api/ontologies/${t.id}/releases`).send({}).expect(201)).body as Release;
      await db.put('releases', { ...(await db.mustGet<Release>('releases', r.id)), level }, t.id);
      expect(said(await waiting(oversight, t.id))).toEqual(level === 'major' ? [`Vote on release v${r.version}`] : []);
      expect((await oversight.agent.post(`/api/releases/${r.id}/votes`).send({ choice: 'yes' })).status).toBe(level === 'major' ? 200 : 403);
      expect(await waiting(oversight, t.id)).toEqual([]);
    }
  });

  it('asks members to vote on a proposed owner until they do, or oversight to decide', async () => {
    const t = await setUp();
    await t.govern({ ...t.policy, ownership: { model: 'group', transfer: 'member-vote' } });
    await t.owner.agent.post(`/api/ontologies/${t.id}/ownership-transfer`).send({ toUserId: t.reviewer.id }).expect(200);
    const [ask] = await waiting(t.voter, t.id);
    expect(ask).toMatchObject({ kind: 'ownership', action: 'Vote on', subject: `making ${t.reviewer.name} an owner`, link: `/o/${t.id}/governance` });
    expect(ask.deadline).toBeTruthy();
    // A contributor has no vote, so isn't asked.
    expect(await waiting(t.author, t.id)).toEqual([]);
    const { body } = await t.voter.agent.get(`/api/ontologies/${t.id}/ownership-transfer`);
    await t.voter.agent.post(`/api/ontologies/${t.id}/ownership-transfer/${body.id}/votes`).send({ choice: 'yes' }).expect(200);
    expect(await waiting(t.voter, t.id)).toEqual([]);
    await t.owner.agent.delete(`/api/ontologies/${t.id}/ownership-transfer/${body.id}`);

    const o = await setUp();
    await o.govern({ ...o.policy, ownership: { model: 'group', transfer: 'odi-approval' } });
    const oversight = await person();
    await setRoles(o.id, oversight.id, ['odi']);
    await o.owner.agent.post(`/api/ontologies/${o.id}/ownership-transfer`).send({ toUserId: o.reviewer.id }).expect(200);
    expect(said(await waiting(oversight, o.id))).toEqual([`Decide making ${o.reviewer.name} an owner`]);
    expect(await waiting(o.voter, o.id)).toEqual([]);
  });

  it('tells an author what others said about their change until they open it, even after they leave the group', async () => {
    // Nothing told the author that someone had commented, or sent their change back.
    const t = await setUp({ reviewPeriodDays: 3 });
    const c = await t.propose();
    const name = `#${c.number}: ${c.title}`;
    await review(t.voter, c, 'comment', 1, 'A private thought');
    const [news] = await waiting(t.author, t.id);
    expect(news).toMatchObject({ action: 'Look at', subject: name, why: `${t.voter.name} commented` });
    expect(JSON.stringify(news)).not.toContain('private thought');
    expect(await waiting(t.owner, t.id)).toHaveLength(1); // Their own review, and no news of someone else's change.

    const entries = (await t.author.agent.get(`/api/change-requests/${c.id}`).expect(200)).body.timeline.length;
    // Someone else can't mark it seen.
    await t.voter.agent.post(`/api/change-requests/${c.id}/seen`).send({ entries }).expect(204);
    expect(await waiting(t.author, t.id)).toHaveLength(1);
    await t.author.agent.post(`/api/change-requests/${c.id}/seen`).send({ entries }).expect(204);
    expect(await waiting(t.author, t.id)).toEqual([]);

    await t.owner.agent.delete(`/api/ontologies/${t.id}/members/${t.author.id}`).expect(204);
    await review(t.reviewer, c, 'request-changes', 1, 'Tighten it');
    const [sent] = await waiting(t.author, t.id);
    expect(sent).toMatchObject({ action: 'Revise', subject: name, why: 'It was sent back to you', news: { text: `${t.reviewer.name} requested changes` } });
    // Having opened it, the change still needs revising.
    await t.author.agent.post(`/api/change-requests/${c.id}/seen`).send({ entries: 1000 }).expect(204);
    expect((await waiting(t.author, t.id))[0]).toMatchObject({ action: 'Revise' });
    expect((await waiting(t.author, t.id))[0].news).toBeUndefined();
  });

  it('says when their change was rejected, for 30 days', async () => {
    const t = await setUp({ reviewPeriodDays: 3, vetoRoles: ['owner'] });
    const c = await t.propose();
    expect((await review(t.owner, c, 'object', 1, 'No')).body.status).toBe('rejected');
    const [news] = await waiting(t.author, t.id);
    expect(news.why).toBe(`It was rejected. ${t.owner.name} objected`);
    vi.spyOn(clock, 'now').mockReturnValue(new Date(Date.parse(news.since) + 31 * DAY_MS));
    expect(await waiting(t.author, t.id)).toEqual([]);
  });

  it('shows nothing of a change drafted from a use case the person may not see', async () => {
    const t = await setUp({ reviewPeriodDays: 3 });
    const c = await t.propose();
    const secret: UseCase = { id: `uc_wait_${n}`, ontologyId: t.id, authorId: t.owner.id, title: 'Hidden', visibility: 'private', status: 'triage', source: 'form', sections: {}, competencyQuestions: [], createdAt: clock.iso(), updatedAt: clock.iso() } as unknown as UseCase;
    await db.put('useCases', secret, t.id);
    await db.put('changeRequests', { ...(await db.mustGet<ChangeRequest>('changeRequests', c.id)), useCaseIds: [secret.id] }, t.id);
    expect(await waiting(t.reviewer, t.id)).toEqual([]);
    expect(said(await waiting(t.owner, t.id))).toEqual([`Review #${c.number}: ${c.title}`]);
    // Its author is only told that it was sent back, as its own page tells them.
    await db.put('changeRequests', { ...(await db.mustGet<ChangeRequest>('changeRequests', c.id)), status: 'needs-work' }, t.id);
    const mine = await waiting(t.author, t.id);
    expect(mine).toHaveLength(1);
    expect(mine[0].subject).toMatch(/^#\d+: Withheld/);
    expect(JSON.stringify(mine)).not.toContain(c.title);
  });

  // Commenting used to leave the ask there: only a decision that doesn't count for them cleared it.
  it('stops asking for a review once someone whose approval doesn’t count has commented, until there are new edits', async () => {
    const t = await setUp({ reviewPeriodDays: 3 });
    const c = await t.propose();
    const name = `Review #${c.number}: ${c.title}`;
    await review(t.voter, c, 'comment', 1, 'Fine by me');
    expect(await waiting(t.voter, t.id)).toEqual([]);
    await review(t.reviewer, c, 'comment', 1, 'Still reading');
    expect(said(await waiting(t.reviewer, t.id))).toEqual([name]);
    await t.author.agent.patch(`/api/change-requests/${c.id}`).send({ ops: [{ op: 'addClass', localName: `Rota${n}`, label: `rota ${n}`, definition: 'A list of who works when, for one place.' }] }).expect(200);
    expect(said(await waiting(t.voter, t.id))).toEqual([name]);
  });

  it('tells people who took part in a change of later comments until they open it, and nobody else', async () => {
    const t = await setUp({ reviewPeriodDays: 3 });
    const c = await t.propose();
    await review(t.voter, c, 'comment', 1, 'What is a shift?');
    await review(t.author, c, 'comment', 1, 'A private answer');
    const [news] = await waiting(t.voter, t.id);
    expect(news).toMatchObject({ action: 'Look at', subject: `#${c.number}: ${c.title}`, why: `${t.author.name} commented` });
    expect(JSON.stringify(news)).not.toContain('private answer');
    // Someone who has said nothing is only asked to review, and approvals of someone else's change aren't replies.
    expect((await waiting(t.owner, t.id)).map((w) => w.news)).toEqual([undefined]);
    const seen = (id: string, p = t.voter) => p.agent.post('/api/me/waiting/seen').send({ ontologyId: t.id, id }).expect(204);
    await seen('nonsense');
    await seen(news.id, t.owner);
    expect(await waiting(t.voter, t.id)).toHaveLength(1);
    await seen(news.id);
    expect(await waiting(t.voter, t.id)).toEqual([]);
    await review(t.reviewer, c, 'approve');
    expect(await waiting(t.voter, t.id)).toEqual([]);
  });

  it('tells an author that their changes merged, then once in which release they were published', async () => {
    const t = await setUp();
    const merged = [];
    for (let i = 0; i < 4; i++) {
      const c = await t.propose();
      await review(t.reviewer, c, 'approve');
      await t.owner.agent.post(`/api/change-requests/${c.id}/merge`).expect(200);
      merged.push(c);
    }
    expect((await waiting(t.author, t.id)).map((w) => w.why)).toEqual(merged.map(() => `It was merged. ${t.reviewer.name} approved`));
    // Whoever merged it isn't told, nor is the reviewer.
    expect(await waiting(t.reviewer, t.id)).toEqual([]);
    for (const c of merged) await t.author.agent.post(`/api/change-requests/${c.id}/seen`).send({ entries: 1000 }).expect(204);
    expect(await waiting(t.author, t.id)).toEqual([]);
    const r = (await t.owner.agent.post(`/api/ontologies/${t.id}/releases`).send({}).expect(201)).body;
    await t.owner.agent.post(`/api/releases/${r.id}/publish`).send({}).expect(200);
    const [news, ...more] = await waiting(t.author, t.id);
    expect(more).toEqual([]);
    expect(news).toMatchObject({ kind: 'release', action: 'Look at', subject: `release v${r.version}`, why: 'It was published, with your changes #1, #2, #3 and 1 more in it', link: `/o/${t.id}/releases/${r.id}` });
    expect((await waiting(t.author, t.id))[0].id).toBe(news.id);
    await t.author.agent.post('/api/me/waiting/seen').send({ ontologyId: t.id, id: news.id }).expect(204);
    expect(await waiting(t.author, t.id)).toEqual([]);
  });

  it('does not tell someone that their own approval merged their change', async () => {
    const t = await setUp({ selfApproval: true, autoMerge: true, approverRoles: ['owner'], minApprovals: 1 });
    const c = await t.propose(t.owner);
    await review(t.owner, c, 'approve');
    expect((await db.mustGet<ChangeRequest>('changeRequests', c.id)).status).toBe('merged');
    expect((await waiting(t.owner, t.id)).filter((w) => w.kind === 'change')).toEqual([]);
  });

  it('asks those who can triage about use cases, and tells the author the outcome', async () => {
    const t = await setUp();
    const uc = async (name: string, visibility: string, more = {}) =>
      db.put('useCases', { id: `uc_triage_${++n}`, number: n, ontologyId: t.id, authorId: t.author.id, visibility, status: 'triage', source: 'form', sections: { name }, competencyQuestions: [], terms: [], completeness: 1, createdAt: clock.iso(), updatedAt: clock.iso(), ...more } as unknown as UseCase, t.id);
    const one = await uc('Plan a rota', 'public');
    // Neither can be triaged, or even seen, by anyone but its author.
    await uc('Secret', 'private');
    await uc('Taken back', 'group', { withdrawnAt: clock.iso() });
    const [ask, ...rest] = await waiting(t.owner, t.id);
    expect(rest).toEqual([]);
    expect(ask).toMatchObject({ kind: 'use-case', action: 'Decide on', subject: `use case UC-${one.number}: Plan a rota`, link: `/o/${t.id}/use-cases/${one.id}` });
    for (const p of [t.author, t.reviewer, t.voter]) expect(await waiting(p, t.id)).toEqual([]);
    const two = await uc('Only for the group', 'group', { updatedAt: '2099-01-01T00:00:00.000Z' });
    const both = await waiting(t.owner, t.id);
    expect(both).toMatchObject([{ subject: '2 use cases', link: `/o/${t.id}/use-cases` }]);
    expect(both[0].id).not.toBe(ask.id);
    await t.owner.agent.post(`/api/use-cases/${two.id}/triage`).send({ status: 'out-of-scope', note: 'A private note' }).expect(200);
    expect(await waiting(t.owner, t.id)).toEqual([ask]);
    await t.owner.agent.post(`/api/use-cases/${one.id}/triage`).send({ status: 'accepted' }).expect(200);
    expect(await waiting(t.owner, t.id)).toEqual([]);
    const told = await waiting(t.author, t.id);
    expect(told.map((w) => w.why).sort()).toEqual(['It is out of scope for this ontology', 'It was accepted']);
    // The feed can be read by others, so one shared only with the group goes by its number.
    expect(JSON.stringify(told)).not.toMatch(/Only for the group|private note/);
    for (const w of told) await t.author.agent.post('/api/me/waiting/seen').send({ ontologyId: t.id, id: w.id }).expect(204);
    expect(await waiting(t.author, t.id)).toEqual([]);
  });

  it('tells editors, stewards and owners of reports from the public page, without what they say', async () => {
    const t = await setUp();
    const report = (createdAt = clock.iso()) => db.put('publicReports', { id: `prp_${++n}`, ontologyId: t.id, termIri: 'x', termName: 'Shift', version: 'draft', title: 'My address is wrong', description: 'Call me', createdAt }, t.id);
    const first = await report('2026-12-24T01:00:00.000Z');
    const [ask] = await waiting(t.owner, t.id);
    expect(ask).toMatchObject({ kind: 'report', action: 'Check', subject: 'a problem reported from the public page', link: `/o/${t.id}/changes` });
    const second = await report();
    expect(said(await waiting(t.owner, t.id))).toEqual(['Check 2 problems reported from the public page']);
    expect(JSON.stringify(await waiting(t.owner, t.id))).not.toMatch(/address|Call me/);
    for (const p of [t.author, t.reviewer, t.voter]) expect(await waiting(p, t.id)).toEqual([]);
    await t.owner.agent.post(`/api/ontologies/${t.id}/public-reports/${second.id}/dismiss`).expect(200);
    expect(await waiting(t.owner, t.id)).toEqual([ask]);
    await t.owner.agent.post(`/api/ontologies/${t.id}/public-reports/${first.id}/dismiss`).expect(200);
    expect(await waiting(t.owner, t.id)).toEqual([]);
  });

  // Both used to end in silence, so nobody knew to try again.
  it('tells those who can act of a release or a proposed owner that was turned down or ran out of time', async () => {
    const t = await setUp({}, { vote: { voterRoles: ['member'], quorum: 0.5, threshold: 0.5, durationDays: 5 } });
    const c = await t.propose();
    await review(t.reviewer, c, 'approve');
    await t.owner.agent.post(`/api/change-requests/${c.id}/merge`).expect(200);
    const r = (await t.owner.agent.post(`/api/ontologies/${t.id}/releases`).send({}).expect(201)).body as Release;
    for (const p of [t.voter, t.owner]) await p.agent.post(`/api/releases/${r.id}/votes`).send({ choice: 'no' });
    expect((await db.mustGet<Release>('releases', r.id)).status).toBe('rejected');
    const [news, ...rest] = await waiting(t.owner, t.id);
    expect(rest).toEqual([]);
    expect(news).toMatchObject({ kind: 'release', action: 'Look at', subject: `release v${r.version}`, why: 'It was not approved, so it was not published' });
    expect(await waiting(t.voter, t.id)).toEqual([]);
    await t.owner.agent.post('/api/me/waiting/seen').send({ ontologyId: t.id, id: news.id }).expect(204);
    expect(await waiting(t.owner, t.id)).toEqual([]);

    await t.govern({ ...t.policy, ownership: { model: 'group', transfer: 'odi-approval' } });
    const oversight = await person();
    await setRoles(t.id, oversight.id, ['odi']);
    await t.owner.agent.post(`/api/ontologies/${t.id}/ownership-transfer`).send({ toUserId: t.reviewer.id }).expect(200);
    const { body } = await t.owner.agent.get(`/api/ontologies/${t.id}/ownership-transfer`);
    await oversight.agent.post(`/api/ontologies/${t.id}/ownership-transfer/${body.id}/decision`).send({ approve: false }).expect(200);
    expect(await waiting(t.owner, t.id)).toMatchObject([{ action: 'Look at', subject: `making ${t.reviewer.name} an owner`, why: `It did not go ahead: declined by ${oversight.name} for oversight`, link: `/o/${t.id}/governance` }]);
    expect(await waiting(t.reviewer, t.id)).toEqual([]);
  });

  it('does not turn a month of old events into news the first time someone looks', async () => {
    const t = await setUp();
    const c = await t.propose();
    await review(t.reviewer, c, 'approve');
    await t.owner.agent.post(`/api/change-requests/${c.id}/merge`).expect(200);
    const stored = await db.mustGet<ChangeRequest>('changeRequests', c.id);
    await db.put('changeRequests', { ...stored, timeline: stored.timeline.map((e) => ({ ...e, at: '2026-12-23T00:00:00.000Z' })) }, t.id);
    // Replies have always been news; merges are from now on.
    expect((await waiting(t.author, t.id)).map((w) => w.why)).toEqual([`${t.reviewer.name} approved`]);
  });

  it('reads only the ontologies the person has a part in', async () => {
    const [t, other] = [await setUp(), await setUp()];
    await other.propose();
    const outsider = await person();
    const mine = await t.propose();
    const read = vi.spyOn(await db.rawStore(), 'list');
    const found = (await t.reviewer.agent.get('/api/me/waiting').expect(200)).body as WaitingItem[];
    expect(found.some((w) => w.link.endsWith(mine.id))).toBe(true);
    expect(read.mock.calls.filter(([collection, parent]) => collection === 'changeRequests' && (parent === other.id || parent === undefined))).toEqual([]);
    expect((await waiting(outsider, t.id))).toEqual([]);
    const listed = (await t.reviewer.agent.get('/api/ontologies').expect(200)).body as { id: string; myRoles?: Role[] }[];
    expect(listed.find((o) => o.id === t.id)!.myRoles).toEqual(['reviewer']);
    expect(listed.find((o) => o.id === other.id)).not.toHaveProperty('myRoles');
  });
});

/* ------------------------------ the feed ------------------------------ */

const pathOf = (url: string) => new URL(url).pathname;
const newFeed = async (p: Person) => pathOf((await p.agent.post('/api/me/feed').send({}).expect(201)).body.url);
const read = async (path: string) => (await request(app).get(path).buffer(true).parse((res, done) => { let s = ''; res.on('data', (d) => (s += d)); res.on('end', () => done(null, s)); }).expect(200)).body as string;
const idsOf = (atom: string) => [...atom.matchAll(/<entry><id>(.*?)<\/id>/g)].map((m) => m[1]);

describe('the private feed', () => {
  it('is made, replaced and turned off by its owner, and its secret is never stored or shown again', async () => {
    const p = await person();
    expect((await p.agent.get('/api/me/feed')).body).toEqual({ on: false });
    const first = await newFeed(p);
    expect(first).toMatch(/^\/feeds\/[A-Za-z0-9_-]{43}\.atom$/);
    expect((await p.agent.get('/api/me/feed')).body).toEqual({ on: true, createdAt: expect.any(String) });
    expect(JSON.stringify(await (await db.rawStore()).rows())).not.toContain(first.slice(7, -5));
    const res = await request(app).get(first).expect(200);
    expect(res.headers).toMatchObject({ 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex', 'content-type': expect.stringContaining('application/atom+xml') });
    const second = await newFeed(p);
    await request(app).get(first).expect(404);
    await request(app).get(second).expect(200);
    await p.agent.delete('/api/me/feed').expect(204);
    const gone = await request(app).get(second).expect(404);
    // An address that was never one, or isn't even the right shape, gets the same answer.
    for (const bad of [`/feeds/${'x'.repeat(43)}.atom`, '/feeds/nope']) expect((await request(app).get(bad).expect(404)).text).toBe(gone.text);
    await request(app).post('/api/me/feed').send({}).expect(401);
  });

  it('has one entry when something starts waiting and a second once its reminder is due, with ids that stay the same', async () => {
    const t = await setUp({ reviewPeriodDays: 4 });
    const c = await t.propose();
    const path = await newFeed(t.reviewer);
    const before = await read(path);
    const title = `Review #${c.number}: ${c.title}`;
    expect(before).toContain(`<title>${title}</title>`);
    expect(before).toContain(`/o/${t.id}/changes/${c.id}"`);
    expect(idsOf(await read(path))).toEqual(idsOf(before));

    const at = (days: number) => vi.spyOn(clock, 'now').mockReturnValue(new Date(Date.parse(c.reviewStartedAt ?? c.statusSince) + days * DAY_MS));
    at(2.9);
    expect(await read(path)).not.toContain('Closing soon: ' + title);
    at(3.1);
    const late = await read(path);
    expect(late).toContain(`Closing soon: ${title}`);
    expect(idsOf(late)).toEqual(expect.arrayContaining(idsOf(before)));
    expect(new Set(idsOf(late)).size).toBe(idsOf(late).length);
    at(3.5);
    expect(idsOf(await read(path))).toEqual(idsOf(late));
    // The setting used to do nothing at all: off now means no reminder, and the first entry stays.
    await t.govern({ ...t.policy, automation: { ...t.policy.automation, reminders: false } });
    const off = await read(path);
    expect(off).not.toContain('Closing soon: ' + title);
    expect(off).toContain(`<title>${title}</title>`);
  });

  it('never carries what the person may not see, nor an administrator’s reach', async () => {
    const t = await setUp({ reviewPeriodDays: 3 });
    const c = await t.propose();
    const path = await newFeed(t.reviewer);
    expect(await read(path)).toContain(c.title);
    const secret = { id: `uc_feed_${n}`, ontologyId: t.id, authorId: t.owner.id, title: 'Hidden', visibility: 'private', status: 'triage', source: 'form', sections: {}, competencyQuestions: [], createdAt: clock.iso(), updatedAt: clock.iso() };
    await db.put('useCases', secret, t.id);
    await db.put('changeRequests', { ...(await db.mustGet<ChangeRequest>('changeRequests', c.id)), useCaseIds: [secret.id] }, t.id);
    await db.put('users', { ...(await db.mustGet<{ id: string }>('users', t.reviewer.id)), isPlatformAdmin: true });
    expect(await read(path)).not.toContain(c.title);
  });

  it('escapes titles, and keeps the secret out of the error log', async () => {
    const t = await setUp({ reviewPeriodDays: 3 });
    const c = await t.propose();
    await db.put('changeRequests', { ...(await db.mustGet<ChangeRequest>('changeRequests', c.id)), title: 'A <b>&\u0007"title"' }, t.id);
    const path = await newFeed(t.reviewer);
    expect(await read(path)).toContain('A &lt;b&gt;&amp;&quot;title&quot;');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(await db.rawStore(), 'listWhere').mockRejectedValue(new Error(`failed on ${path}`));
    await request(app).get(path).expect(500);
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).toContain('[redacted]');
    expect(JSON.stringify(log.mock.calls)).not.toContain(path.slice(7, -5));
  });

  it('refuses a client that asks too often', async () => {
    for (let i = 0; i < 60; i++) await request(app).get('/feeds/nope').set('X-Forwarded-For', '203.0.113.9');
    await request(app).get('/feeds/nope').set('X-Forwarded-For', '203.0.113.9').expect(429);
  });
});

describe('versions held from the public', () => {
  const held = async (id: string, versions: string[], approved: string[] = []) =>
    db.put('kv', { id: `public-hold:${id}`, ontologyId: id, versions, since: '2026-12-01T00:00:00.000Z', approved: approved.map((version) => ({ version, by: 'x', at: '2026-12-02T00:00:00.000Z', fingerprint: 'f' })) });
  const asks = async (p: Person, id: string) => (await waiting(p, id)).filter((w) => w.kind === 'publication');

  // They used to show only on Governance, so public pages could stay closed with nobody told.
  it('ask whoever can approve them, once for all of them, until the last is approved', async () => {
    const t = await setUp();
    expect(await asks(t.owner, t.id)).toEqual([]);
    await held(t.id, ['draft', '1.0.0']);
    const [ask, ...more] = await asks(t.owner, t.id);
    expect(more).toEqual([]);
    expect(ask).toMatchObject({ action: 'Approve', subject: 'what 2 versions publish', link: `/o/${t.id}/governance`, since: '2026-12-01T00:00:00.000Z' });
    await t.owner.agent.put(`/api/ontologies/${t.id}/members/${t.reviewer.id}`).send({ roles: ['steward'] }).expect(200);
    expect(said(await asks(t.reviewer, t.id))).toEqual(['Approve what 2 versions publish']);
    // The server refuses anyone else's approval, so they aren't asked.
    for (const p of [t.author, t.voter]) expect(await asks(p, t.id)).toEqual([]);

    // What is left is still the same ask, so a feed doesn't repeat it.
    await held(t.id, ['draft'], ['1.0.0']);
    const [left] = await asks(t.owner, t.id);
    expect(left).toMatchObject({ id: ask.id, subject: 'what the working draft publishes' });
    const [review] = (await t.owner.agent.get(`/api/ontologies/${t.id}/public-holds`).expect(200)).body;
    await t.owner.agent.post(`/api/ontologies/${t.id}/public-holds/draft/approve`).send({ fingerprint: review.fingerprint }).expect(200);
    expect(await asks(t.owner, t.id)).toEqual([]);

    // A release made later from a held draft is something new to approve.
    await held(t.id, ['draft'], ['1.0.0']);
    const before = clock.iso();
    await holdReleaseIfDraftHeld(await getProject(t.id), '1.1.0');
    const [again] = await asks(t.owner, t.id);
    expect(again.subject).toBe('what 2 versions publish');
    expect(again.id).not.toBe(ask.id);
    // Dated when it was held, not when the first ones were, or a feed reader would file it among the old entries.
    expect(again.since >= before).toBe(true);
  });

  it('leave the rest of the list alone when an ontology whose hold isn’t recorded can’t be read', async () => {
    const t = await setUp();
    const c = await t.propose();
    await t.owner.agent.put(`/api/ontologies/${t.id}/members/${t.reviewer.id}`).send({ roles: ['steward'] }).expect(200);
    await db.put('ontologies', { ...(await getProject(t.id)), publishedWithApproval: undefined });
    const versions = vi.spyOn(ontologyStore, 'versions').mockRejectedValue(new Error('unreadable'));
    expect(said(await waiting(t.reviewer, t.id))).toEqual([`Review #${c.number}: ${c.title}`]);
    expect(versions).toHaveBeenCalled();
  });

  it('ask nobody once the ontology is archived, when nothing can be approved', async () => {
    const t = await setUp();
    await held(t.id, ['draft']);
    await t.owner.agent.post(`/api/ontologies/${t.id}/archive`).expect(200);
    expect(await waiting(t.owner, t.id)).toEqual([]);
  });
});

describe('reminders', () => {
  it('fall due a day before the end, or in the last quarter of a shorter period', () => {
    const start = '2026-12-01T00:00:00.000Z';
    expect(remindAt(start, '2026-12-08T00:00:00.000Z')).toBe('2026-12-07T00:00:00.000Z');
    expect(remindAt(start, '2026-12-05T00:00:00.000Z')).toBe('2026-12-04T00:00:00.000Z');
    expect(remindAt(start, '2026-12-02T00:00:00.000Z')).toBe('2026-12-01T18:00:00.000Z');
  });

  it('give a reply its own entry unless the change being sent back already says it', () => {
    const item: WaitingItem = { id: 'x', ontologyId: 'o', ontologyTitle: 'O', kind: 'change', action: 'Revise', subject: '#1: T', why: 'It was sent back to you', link: '/l', since: '2026-12-01T00:00:00.000Z' };
    const news = (at: string) => ({ ...item, news: { id: 'n', text: 'Mei commented', at } });
    expect(entriesFor([news('2026-12-01T00:00:00.000Z')])).toHaveLength(1);
    expect(entriesFor([news('2026-12-02T00:00:00.000Z')]).map((e) => e.key)).toEqual(['n', 'x']);
  });
});
