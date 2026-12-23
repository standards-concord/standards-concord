import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { GovernancePolicy, OwnershipTransferView, Role, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { accountForIdentity } from '../src/auth.js';
import { clock, DAY_MS } from '../src/clock.js';
import { get, openDb, put } from '../src/db.js';
import { template } from '../src/services/governance.js';
import { addReview, createChangeRequest, getCR, submit, tick, updateOps, withdraw } from '../src/services/changeRequests.js';
import { createProject, ensureContributor, getProject, members, removeMember, rolesFor, setRoles, updateProject } from '../src/services/ontologies.js';
import { advanceOwnershipTransfer, changeMemberRoles, leaveOrRemove, ownershipTick, transferOwnership, transferVoteRule, transferVoteResult } from '../src/services/ownership.js';
import { defaultStartupTasks } from '../src/startup.js';
import { createUser, listActivity } from '../src/services/users.js';

const app = createApp();
type Agent = ReturnType<typeof request.agent>;
interface Person { agent: Agent; user: User }
async function person(name: string): Promise<Person> {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/demo').send({ name, role: 'contributor' });
  expect(res.status).toBe(200);
  return { agent, user: res.body.user };
}
let n = 0;
/** A group under a policy, owned by the first person, with the others in the roles given. */
async function group(governance: GovernancePolicy, ...others: Role[][]) {
  n++;
  const owner = await person(`Owner ${n}`);
  const p = await createProject({ title: `Ownership ${n}`, description: 'Test.', prefix: `ow${n}`, domain: 'tests' }, owner.user);
  await updateProject({ ...(await getProject(p.id)), governance });
  const rest: Person[] = [];
  for (const [i, roles] of others.entries()) {
    const m = await person(`Member ${n}.${i}`);
    await setRoles(p.id, m.user.id, roles);
    rest.push(m);
  }
  const url = `/api/ontologies/${p.id}`;
  return { id: p.id, url, owner, rest };
}
const policy = (over: Partial<GovernancePolicy['ownership']>, base = template('steward-led')): GovernancePolicy => ({ ...base, ownership: { ...base.ownership, ...over } });
const ownersOf = async (id: string) => (await members(id)).filter((m) => m.roles.includes('owner')).map((m) => m.userId).sort();
/** The two records of who owns it always agree. */
const inStep = async (id: string) => expect([...(await getProject(id)).ownerIds].sort()).toEqual(await ownersOf(id));
const view = async (who: Person, url: string) => (await who.agent.get(`${url}/ownership-transfer`)).body as OwnershipTransferView;

beforeAll(async () => {
  await openDb();
});
const offset = clock.offsetMs;
afterEach(() => { clock.offsetMs = offset; });

describe('owners and members', () => {
  // A steward could demote or remove the owner; then nobody could change the policy, and ownerIds still named them.
  it('a steward cannot change or remove an owner, nor make one', async () => {
    const { id, url, owner, rest: [steward, other] } = await group(policy({ model: 'group' }), ['steward'], ['member']);
    expect((await steward.agent.put(`${url}/members/${owner.user.id}`).send({ roles: ['member'] })).status).toBe(403);
    expect((await steward.agent.put(`${url}/members/${owner.user.id}`).send({ roles: ['owner'] })).status).toBe(403);
    expect((await steward.agent.delete(`${url}/members/${owner.user.id}`)).status).toBe(403);
    expect((await steward.agent.put(`${url}/members/${other.user.id}`).send({ roles: ['owner'] })).status).toBe(403);
    // Everyone else is still theirs to manage.
    expect((await steward.agent.put(`${url}/members/${other.user.id}`).send({ roles: ['reviewer'] })).status).toBe(200);
    expect((await steward.agent.delete(`${url}/members/${other.user.id}`)).status).toBe(204);
    expect(await ownersOf(id)).toEqual([owner.user.id]);
    await inStep(id);
  });

  it('the only owner cannot step down or leave, and is pointed at transferring ownership', async () => {
    const { id, url, owner } = await group(policy({ model: 'group' }), ['steward']);
    for (const res of [await owner.agent.put(`${url}/members/${owner.user.id}`).send({ roles: ['steward'] }), await owner.agent.delete(`${url}/members/${owner.user.id}`)]) {
      expect(res.status).toBe(409);
      expect(res.body.error).toContain('Transfer ownership');
    }
    expect(await ownersOf(id)).toEqual([owner.user.id]);
  });

  it('an owner makes another, either can then leave, and ownerIds follows each step', async () => {
    const { id, url, owner, rest: [second] } = await group(policy({ model: 'group' }), ['editor']);
    expect((await owner.agent.put(`${url}/members/${second.user.id}`).send({ roles: ['editor', 'owner'] })).status).toBe(200);
    expect(await ownersOf(id)).toHaveLength(2);
    await inStep(id);
    expect((await owner.agent.delete(`${url}/members/${owner.user.id}`)).status).toBe(204);
    expect(await ownersOf(id)).toEqual([second.user.id]);
    await inStep(id);
    expect((await listActivity(id)).some((a) => a.type === 'member.left' && a.actorId === owner.user.id)).toBe(true);
  });

  it('two owners leaving at the same moment leave one behind', async () => {
    const { id, owner, rest: [second] } = await group(policy({ model: 'group' }), ['owner']);
    const results = await Promise.allSettled([owner, second].map((o) => leaveOrRemove(id, o.user, o.user.id)));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await ownersOf(id)).toHaveLength(1);
    await inStep(id);
    const [a, b] = [await person('Down A'), await person('Down B')];
    const g = await group(policy({ model: 'group' }));
    await setRoles(g.id, a.user.id, ['owner']);
    await removeMember(g.id, g.owner.user.id);
    await setRoles(g.id, b.user.id, ['owner']);
    const downs = await Promise.allSettled([a, b].map((o) => changeMemberRoles(g.id, o.user, o.user.id, ['member'])));
    expect(downs.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('the roles chips follow the policy: one owner under a single owner, and no way round a vote', async () => {
    const single = await group(policy({ model: 'single' }), ['editor']);
    const refused = await single.owner.agent.put(`${single.url}/members/${single.rest[0].user.id}`).send({ roles: ['owner'] });
    expect([refused.status, refused.body.error]).toEqual([409, 'This ontology has a single owner. Use Transfer ownership to hand it over.']);
    const voted = await group(template('working-group'), ['editor']);
    const round = await voted.owner.agent.put(`${voted.url}/members/${voted.rest[0].user.id}`).send({ roles: ['owner'] });
    expect(round.status).toBe(409);
    expect(round.body.error).toContain('Members vote on a new owner');
  });

  it('anyone can leave, and only themselves', async () => {
    const { url, id, rest: [a, b] } = await group(policy({}), ['member'], ['member']);
    expect((await a.agent.delete(`${url}/members/${b.user.id}`)).status).toBe(403);
    expect((await a.agent.delete(`${url}/members/${a.user.id}`)).status).toBe(204);
    // A second click finds nothing to do.
    expect((await a.agent.delete(`${url}/members/${a.user.id}`)).status).toBe(204);
    expect(await rolesFor(id, a.user.id)).toEqual([]);
    expect((await request(app).delete(`${url}/members/${b.user.id}`)).status).toBe(401);
  });

  it('ownership written before the two agreed is put right by the next save, even from an old copy', async () => {
    const { id, owner, rest: [second] } = await group(policy({ model: 'group' }), ['editor']);
    const old = await getProject(id);
    await setRoles(id, second.user.id, ['owner']);
    await updateProject({ ...old, domain: 'saved from a copy read earlier' });
    expect((await getProject(id)).ownerIds.sort()).toEqual([owner.user.id, second.user.id].sort());
    await put('ontologies', { ...(await getProject(id)), ownerIds: [second.user.id, 'usr_gone'] });
    await updateProject(await getProject(id));
    await inStep(id);
  });
});

describe('transferring ownership directly', () => {
  it('needs a member, moves the single ownership and leaves no one without a role', async () => {
    const { id, url, owner, rest: [next] } = await group(policy({}), ['editor']);
    const stranger = await person('Stranger');
    expect((await owner.agent.post(`${url}/ownership-transfer`).send({ toUserId: stranger.user.id })).status).toBe(409);
    await setRoles(id, owner.user.id, ['owner']);
    expect((await owner.agent.post(`${url}/ownership-transfer`).send({ toUserId: next.user.id })).body).toEqual({ status: 'transferred' });
    expect(await ownersOf(id)).toEqual([next.user.id]);
    expect(await rolesFor(id, owner.user.id)).toEqual(['member']);
    await inStep(id);
  });
});

// This used to save a record nothing read and answer "vote-opened": there was no vote anywhere.
describe('transfers the members vote on', () => {
  const wg = () => template('working-group');

  it('opens a vote members see and decide, and hands ownership over when it passes', async () => {
    const { id, url, owner, rest: [a, b, c] } = await group(wg(), ['editor', 'member'], ['member'], ['contributor']);
    const started = await owner.agent.post(`${url}/ownership-transfer`).send({ toUserId: a.user.id });
    expect(started.body.status).toBe('vote-opened');
    const open = await view(b, url);
    expect(open).toMatchObject({ id: started.body.voteId, status: 'open', needs: 'member-vote', to: { id: a.user.id }, from: { id: owner.user.id }, canVote: true, canCancel: false, tally: { eligible: 3, cast: 0 } });
    expect(open.rule).toEqual(transferVoteRule(wg()));
    expect((await view(c, url)).canVote).toBe(false);
    const votes = `${url}/ownership-transfer/${open.id}/votes`;
    expect((await c.agent.post(votes).send({ choice: 'yes' })).status).toBe(403);
    // One at a time.
    expect((await owner.agent.post(`${url}/ownership-transfer`).send({ toUserId: b.user.id })).status).toBe(409);
    expect((await b.agent.post(votes).send({ choice: 'no' })).body).toMatchObject({ status: 'open', myVote: 'no', tally: { no: 1 } });
    // A changed vote replaces the first.
    expect((await b.agent.post(votes).send({ choice: 'yes' })).body).toMatchObject({ status: 'open', tally: { yes: 1, no: 0 } });
    const last = await a.agent.post(votes).send({ choice: 'yes' });
    expect(last.body).toMatchObject({ status: 'completed', reason: 'members voted for it (2 yes, 0 no, 2 of 3 voted)' });
    expect(await ownersOf(id)).toEqual([owner.user.id, a.user.id].sort());
    await inStep(id);
    expect((await b.agent.post(votes).send({ choice: 'no' })).status).toBe(409);
    expect((await listActivity(id)).map((x) => x.type)).toEqual(expect.arrayContaining(['ownership.proposed', 'ownership.transferred']));
  });

  it('is turned down by the votes, or at its deadline when too few voted, and a new one can start', async () => {
    const { url, id, owner, rest: [a, b] } = await group(wg(), ['member'], ['member']);
    const start = async () => (await owner.agent.post(`${url}/ownership-transfer`).send({ toUserId: a.user.id })).body.voteId as string;
    const first = await start();
    for (const p of [owner, b]) await p.agent.post(`${url}/ownership-transfer/${first}/votes`).send({ choice: 'no' });
    expect(await view(a, url)).toMatchObject({ status: 'declined', reason: 'the vote did not pass (0 yes, 2 no, 2 of 3 voted)' });
    const second = await start();
    await b.agent.post(`${url}/ownership-transfer/${second}/votes`).send({ choice: 'yes' });
    expect(await ownershipTick()).toBe(0);
    clock.advance(transferVoteRule(wg()).durationDays * DAY_MS + 1000);
    expect((await view(b, url)).canVote).toBe(false);
    expect(await ownershipTick()).toBe(1);
    expect((await view(b, url)).reason).toContain('too few members voted (1 yes, 0 no, 1 of 3 voted, 50% needed)');
    expect(await ownersOf(id)).toEqual([owner.user.id]);
    // A page still showing the first proposal can't vote on another.
    await start();
    expect((await b.agent.post(`${url}/ownership-transfer/${first}/votes`).send({ choice: 'yes' })).status).toBe(404);
  });

  it('ends if the proposed owner leaves, the proposer is no longer an owner, or the proposer cancels', async () => {
    const { url, id, owner, rest: [a, b] } = await group(wg(), ['member'], ['owner', 'member']);
    const start = async () => (await owner.agent.post(`${url}/ownership-transfer`).send({ toUserId: a.user.id })).body.voteId as string;
    let t = await start();
    expect((await b.agent.delete(`${url}/ownership-transfer/${t}`)).status).toBe(403);
    expect((await owner.agent.delete(`${url}/ownership-transfer/${t}`)).body).toMatchObject({ status: 'cancelled' });
    t = await start();
    await b.agent.post(`${url}/ownership-transfer/${t}/votes`).send({ choice: 'yes' });
    expect((await a.agent.delete(`${url}/members/${a.user.id}`)).status).toBe(204);
    expect(await view(b, url)).toMatchObject({ status: 'cancelled', reason: `${a.user.name} is no longer in the group` });
    expect(await rolesFor(id, a.user.id)).toEqual([]);
    await setRoles(id, a.user.id, ['member']);
    await start();
    expect((await owner.agent.put(`${url}/members/${owner.user.id}`).send({ roles: ['member'] })).status).toBe(200);
    expect((await view(b, url)).reason).toContain('is no longer an owner');
  });

  it('only one opens when two are started at once', async () => {
    const { id, owner, rest: [a, b] } = await group(wg(), ['member'], ['member']);
    const results = await Promise.allSettled([a, b].map((m) => transferOwnership(id, owner.user, m.user.id)));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('is refused where nobody could vote', async () => {
    const base = wg();
    const nobody = { ...base, releases: { ...base.releases, major: { ...base.releases.major, vote: { ...base.releases.major.vote!, voterRoles: ['odi'] as Role[] } } } };
    const { url, owner, rest: [a] } = await group(nobody, ['member']);
    const res = await owner.agent.post(`${url}/ownership-transfer`).send({ toUserId: a.user.id });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('nobody here holds a voting role (Oversight)');
    expect(await view(owner, url)).toBeNull();
  });

  it('ignores records written before there was a vote', async () => {
    const { url, id, owner, rest: [a] } = await group(wg(), ['member']);
    await put('kv', { id: `xfer_old_${n}`, kind: 'ownership-transfer', ontologyId: id, from: owner.user.id, to: a.user.id, needs: 'member-vote', at: clock.iso() } as never);
    expect(await view(owner, url)).toBeNull();
    expect(await advanceOwnershipTransfer(id)).toBe(false);
    expect((await owner.agent.post(`${url}/ownership-transfer`).send({ toUserId: a.user.id })).body.status).toBe('vote-opened');
  });

  it('votes as on major releases, else major changes, else a stated default', () => {
    const p = template('steward-led');
    const releaseVote = p.releases.major.vote!;
    expect(transferVoteRule(p)).toEqual({ ...releaseVote });
    p.releases.major.vote = undefined;
    p.changes.major.vote = { voterRoles: ['reviewer'], quorum: 0.2, threshold: 0.6, durationDays: 0 };
    expect(transferVoteRule(p)).toEqual({ voterRoles: ['reviewer'], quorum: 0.2, threshold: 0.6, durationDays: 1 });
    p.changes.major.vote = undefined;
    expect(transferVoteRule(p)).toEqual({ voterRoles: ['owner', 'steward', 'editor', 'reviewer', 'member'], quorum: 0.5, threshold: 0.5, durationDays: 7 });
  });

  it('does not pass on silence when the rule has no quorum', () => {
    const t = { rule: { voterRoles: ['member' as const], threshold: 0.5, quorum: 0, durationDays: 7 }, votes: [], closesAt: '2026-03-08T00:00:00.000Z' };
    const ms = [{ ontologyId: 'o', userId: 'a', roles: ['member' as const], addedAt: '' }];
    expect(transferVoteResult(t, ms, '2026-03-02T00:00:00.000Z')).toBeUndefined();
    expect(transferVoteResult(t, ms, '2026-03-08T00:00:00.000Z')).toBe('fail');
  });
});

describe('transfers oversight approves', () => {
  const odi = () => template('odi-stewarded');

  it('is refused while nobody else holds oversight, instead of waiting for ever', async () => {
    const { url, id, owner, rest: [a] } = await group(odi(), ['member']);
    const ask = () => owner.agent.post(`${url}/ownership-transfer`).send({ toUserId: a.user.id });
    expect((await ask()).status).toBe(409);
    // Nor can the owner, or the person proposed, be their own oversight.
    await setRoles(id, owner.user.id, ['owner', 'odi']);
    await setRoles(id, a.user.id, ['member', 'odi']);
    const res = await ask();
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('nobody else in this group holds the oversight role');
  });

  it('completes when oversight approves, ends when it declines or runs out of time', async () => {
    const { url, id, owner, rest: [a, o] } = await group(odi(), ['editor'], ['odi']);
    const start = async () => {
      const res = await owner.agent.post(`${url}/ownership-transfer`).send({ toUserId: a.user.id });
      expect(res.body.status).toBe('awaiting-odi-approval');
      return `${url}/ownership-transfer/${res.body.voteId}`;
    };
    let t = await start();
    expect(await view(o, url)).toMatchObject({ canDecide: true, canVote: false });
    expect((await owner.agent.post(`${t}/decision`).send({ approve: true })).status).toBe(403);
    expect((await o.agent.post(`${t}/decision`).send({})).status).toBe(400);
    expect((await o.agent.post(`${t}/votes`).send({ choice: 'yes' })).status).toBe(409);
    expect((await o.agent.post(`${t}/decision`).send({ approve: false })).body).toMatchObject({ status: 'declined' });
    t = await start();
    clock.advance(15 * DAY_MS);
    await ownershipTick();
    expect((await view(o, url)).status).toBe('expired');
    t = await start();
    expect((await o.agent.post(`${t}/decision`).send({ approve: true })).body).toMatchObject({ status: 'completed' });
    // A single owner: the one before gives way.
    expect(await ownersOf(id)).toEqual([a.user.id]);
    await inStep(id);
  });
});

// Anyone trying the demo can act as a simulated member. One given a role while the group was a demo account's used to
// keep it after a real person took over, so a stranger could review, vote and merge there.
describe('simulated members leave when a real person comes to own the group', () => {
  const simulated = async (id: string) => (await members(id)).filter((m) => m.userId.startsWith('sim-'));
  const withPersonas = async () => {
    const g = await group(policy({ model: 'group', transfer: 'owner-decides' }), ['editor']);
    for (const [who, roles] of [['Editor', ['editor', 'reviewer']], ['Owner', ['owner']]] as [string, Role[]][]) {
      const u = { id: `sim-${who}-${g.id}`, name: `Persona ${who}`, simulated: true, providers: [], createdAt: clock.iso() } as unknown as User;
      await put('users', u);
      await setRoles(g.id, u.id, roles);
    }
    expect(await simulated(g.id)).toHaveLength(2);
    return g;
  };

  it('by being handed it, once, with a note in the history', async () => {
    const g = await withPersonas();
    // Passed between demo accounts, they stay: it is still a demo group.
    await g.owner.agent.post(`${g.url}/ownership-transfer`).send({ toUserId: g.rest[0].user.id }).expect(200);
    expect(await simulated(g.id)).toHaveLength(2);
    const real = await createUser({ name: 'Real Person', provider: 'github', subject: `real-${g.id}` });
    await setRoles(g.id, real.id, ['member']);
    await g.owner.agent.post(`${g.url}/ownership-transfer`).send({ toUserId: real.id }).expect(200);
    expect(await simulated(g.id)).toEqual([]);
    await inStep(g.id);
    expect((await listActivity(g.id)).filter((a) => a.message.startsWith('simulated members left')).map((a) => a.message)).toEqual([expect.stringContaining('Persona Editor')]);
  });

  it('by signing in for real with the demo account that owns it', async () => {
    const g = await withPersonas();
    const user = await accountForIdentity({ provider: 'github', subject: `linked-${g.id}`, name: 'Now Real' }, g.owner.user);
    expect(user.id).toBe(g.owner.user.id);
    expect(await simulated(g.id)).toEqual([]);
  });

  // In data from before the two were kept in step, a person can be named in ownerIds while a persona holds the role.
  it('but not the only owner a group has, whoever ownerIds names', async () => {
    const g = await withPersonas();
    const real = await createUser({ name: 'Once An Owner', provider: 'github', subject: `once-${g.id}` });
    await removeMember(g.id, g.owner.user.id);
    await setRoles(g.id, real.id, ['member']);
    await put('ontologies', { ...(await getProject(g.id)), ownerIds: [real.id] });
    await (await defaultStartupTasks()).find((t) => t.name === 'simulated-members')!.run();
    expect(await ownersOf(g.id)).toEqual([`sim-Owner-${g.id}`]);
  });

  it('and nor can they come back by taking part, though anyone else can', async () => {
    const g = await withPersonas();
    await accountForIdentity({ provider: 'github', subject: `closed-${g.id}`, name: 'Now Real' }, g.owner.user);
    const persona = (await get<User>('users', `sim-Editor-${g.id}`))!;
    await expect(ensureContributor(await getProject(g.id), persona)).rejects.toMatchObject({ status: 403 });
    const passer = await person('Passer-by');
    await ensureContributor(await getProject(g.id), passer.user);
    expect(await rolesFor(g.id, passer.user.id)).toEqual(['contributor']);
    // An agent's request is checked where the change is made, not only on the page's route.
    await expect(createChangeRequest(await getProject(g.id), persona, { title: 'Add Rota', description: '', kind: 'feature', origin: { type: 'agent', agentName: 'Any' }, ops: [{ op: 'addClass', localName: 'Rota', label: 'Rota', definition: 'A list of who is on duty when.' }], submit: true })).rejects.toMatchObject({ status: 403 });
  });

  it('and can no longer change or withdraw what they had proposed', async () => {
    const g = await withPersonas();
    const persona = (await get<User>('users', `sim-Editor-${g.id}`))!;
    const cr = await createChangeRequest(await getProject(g.id), persona, { title: 'Add Rota', description: '', kind: 'feature', origin: { type: 'direct' }, ops: [{ op: 'addClass', localName: 'Rota', label: 'Rota', definition: 'A list of who is on duty when.' }] });
    await accountForIdentity({ provider: 'github', subject: `authored-${g.id}`, name: 'Now Real' }, g.owner.user);
    await expect(submit(cr, persona)).rejects.toMatchObject({ status: 403 });
    await expect(updateOps(cr, persona, { title: 'Else' })).rejects.toMatchObject({ status: 403 });
    await expect((async () => withdraw(cr, persona))()).rejects.toMatchObject({ status: 403 });
  });

  // An objection or a request for changes outlasts its author's membership, and only they can lift it.
  it('and what they said on open changes no longer holds them up', async () => {
    const g = await withPersonas();
    const persona = (await get<User>('users', `sim-Editor-${g.id}`))!;
    const cr = await createChangeRequest(await getProject(g.id), g.owner.user, { title: 'Add Rota', description: '', kind: 'feature', origin: { type: 'direct' }, ops: [{ op: 'addClass', localName: 'Rota', label: 'Rota', definition: 'A list of who is on duty when.' }], submit: true });
    await addReview(await getCR(cr.id), persona, 'request-changes', 'Not like this.', cr.round ?? 1);
    expect((await getCR(cr.id)).status).toBe('needs-work');
    await accountForIdentity({ provider: 'github', subject: `freed-${g.id}`, name: 'Now Real' }, g.owner.user);
    await tick(g.id);
    expect((await getCR(cr.id)).status).toBe('review');
  });

  it('in groups handed over before this, when the server starts', async () => {
    const g = await withPersonas();
    await put('users', { ...(await get<User>('users', g.owner.user.id))!, providers: [{ provider: 'github', subject: `before-${g.id}` }] });
    await (await defaultStartupTasks()).find((t) => t.name === 'simulated-members')!.run();
    expect(await simulated(g.id)).toEqual([]);
    expect((await members(g.id)).map((m) => m.userId).sort()).toEqual([g.owner.user.id, g.rest[0].user.id].sort());
  });
});

it('deleting an ontology’s row does not break the tick', async () => {
  const u = await createUser({ name: 'Orphan', provider: 'demo', subject: `orphan-${Date.now()}` });
  await put('kv', { id: 'ownership-transfer:ont_missing', transferId: 'x', ontologyId: 'ont_missing', from: u.id, to: u.id, needs: 'member-vote', at: clock.iso(), closesAt: clock.iso(), votes: [], status: 'open' } as never, 'ownership-transfers');
  await expect(ownershipTick()).resolves.toBe(0);
  expect(await get('kv', 'ownership-transfer:ont_missing')).toBeTruthy();
});

// While the demo is being reset nothing has its address, and a group's ontology that took it stopped it being seeded.
it('keeps the demo’s address for the demo', async () => {
  const { user } = await person('Volunteer Lead');
  const p = await createProject({ title: 'Volunteering', description: 'Ours.', prefix: 'mine', domain: 'tests' }, user);
  expect(p.slug).not.toBe('volunteering');
});
