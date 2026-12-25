import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { GovernancePolicy, Release, ReleaseDetail, Role, WaitingItem } from '@concord/shared';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { setRoles } from '../src/services/ontologies.js';

/**
 * "Oversight must approve major releases" was only checked in a vote, so under a policy with no vote on releases a
 * steward published a major one without oversight being asked; and a call for consensus that ended without them left
 * the release open for ever, refusing the approval it was waiting for.
 */
let app: Express;
beforeAll(async () => {
  await openDb();
  app = createApp();
});

let n = 0;
async function person(name: string) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/demo').send({ name: `${name} ${++n}`, role: 'contributor' });
  expect(res.status).toBe(200);
  return { agent, id: res.body.user.id as string };
}
type Person = Awaited<ReturnType<typeof person>>;

/** A group under "final say" with one version out, and a change merged that breaks it. */
async function group(change: (p: GovernancePolicy) => void = () => {}, privilege: GovernancePolicy['odiPrivilege'] = 'final-say') {
  const owner = await person('Owner');
  const o = (await owner.agent.post('/api/ontologies').send({ title: `Oversight ${n}`, description: 'Test.', prefix: `ov${n}`, governanceTemplate: 'solo-maintainer' }).expect(201)).body;
  const policy = o.governance as GovernancePolicy;
  policy.automation.autoDraftRelease = false;
  const govern = (p: GovernancePolicy) => owner.agent.put(`/api/ontologies/${o.id}/governance`).send({ policy: p }).expect(200);
  await govern(policy);
  const add = async (name: string, roles: Role[]) => {
    const p = await person(name);
    await owner.agent.put(`/api/ontologies/${o.id}/members/${p.id}`).send({ roles }).expect(200);
    return p;
  };
  const merge = async (title: string, ops: object[]) => {
    const cr = (await owner.agent.post(`/api/ontologies/${o.id}/change-requests`).send({ title, description: 'Why.', submit: true, ops }).expect(201)).body;
    await owner.agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: 1 }).expect(200);
    const now = (await owner.agent.get(`/api/change-requests/${cr.id}`)).body;
    expect(now.status, JSON.stringify(now.governance)).toBe('merged');
    return now;
  };
  const steward = await add('Steward', ['steward']);
  const oversight = await add('Oversight', ['odi']);
  const draft = async () => (await steward.agent.post(`/api/ontologies/${o.id}/releases`).send({}).expect(201)).body as Release;
  const publish = (id: string) => steward.agent.post(`/api/releases/${id}/publish`).send({});
  await merge('Add Shift and Rota', [
    { op: 'addClass', localName: 'Shift', label: 'shift', definition: 'A period of work.' },
    { op: 'addClass', localName: 'Rota', label: 'rota', definition: 'A list of shifts.' },
  ]);
  await publish((await draft()).id).expect(200);
  // Merged before oversight has a say over major changes, so that only the release's rules are in question.
  await merge('Remove Rota', [{ op: 'removeTerm', iri: `${o.namespace}Rota` }]);
  policy.odiPrivilege = privilege;
  change(policy);
  const start = () => govern(policy);
  const get = async (id: string, p: Person = steward) => (await p.agent.get(`/api/releases/${id}`).expect(200)).body as ReleaseDetail;
  const vote = (p: Person, id: string, choice = 'yes') => p.agent.post(`/api/releases/${id}/votes`).send({ choice });
  const waiting = async (p: Person) => ((await p.agent.get('/api/me/waiting')).body as WaitingItem[]).filter((w) => w.ontologyId === o.id);
  const days = (d: number) => owner.agent.post('/api/simulation/clock').send({ ontologyId: o.id, advanceDays: d }).expect(200);
  return { id: o.id as string, owner, steward, oversight, start, add, govern, policy, draft, publish, get, vote, waiting, days };
}

describe('a major release under oversight’s final say, with no vote in the policy', () => {
  it('waits for oversight, and is published once they say yes', async () => {
    const g = await group();
    await g.start();
    const r = await g.draft();
    expect(r).toMatchObject({ level: 'major', status: 'voting' });
    expect((await g.publish(r.id)).status).toBe(409);
    expect(await g.waiting(g.oversight)).toMatchObject([{ action: 'Vote on', why: 'It needs oversight’s approval' }]);
    expect((await g.vote(g.steward, r.id)).status).toBe(403);
    await g.vote(g.oversight, r.id).expect(200);
    expect((await g.get(r.id)).status).toBe('published');
  });

  it('is rejected when they say no, or nothing in a week', async () => {
    const g = await group();
    await g.start();
    const first = await g.draft();
    await g.vote(g.oversight, first.id, 'no').expect(200);
    expect((await g.get(first.id)).status).toBe('rejected');
    const second = await g.draft();
    await g.days(8);
    expect((await g.get(second.id)).status).toBe('rejected');
  });

  it('is not published from a draft made before the policy asked for it', async () => {
    const g = await group();
    const r = await g.draft();
    expect(r.status).toBe('draft');
    await g.start();
    expect((await g.get(r.id)).redraftReason).toContain('asks for a vote');
    expect((await g.publish(r.id)).status).toBe(409);
    expect(await g.draft()).toMatchObject({ id: r.id, status: 'voting' });
  });

  it('passes with the yes of any one of them, and fails only when none is left to give it', async () => {
    const g = await group();
    await g.start();
    const others = [await person('Second'), await person('Third')];
    // An owner names only the first one: those who have it, if they also manage members, name the rest.
    for (const o of others) await setRoles(g.id, o.id, ['odi']);
    const r = await g.draft();
    await g.vote(g.oversight, r.id, 'no').expect(200);
    expect((await g.get(r.id)).status).toBe('voting');
    await g.vote(others[0], r.id).expect(200);
    expect((await g.get(r.id)).status).toBe('published');
  });

  // It would have stayed open with nobody able to vote or publish, holding up merges.
  it('closes that vote if the policy stops asking for it, so the release can be drafted again', async () => {
    const g = await group();
    await g.start();
    const r = await g.draft();
    await g.govern({ ...g.policy, odiPrivilege: 'none' });
    expect(await g.get(r.id)).toMatchObject({ status: 'rejected', governance: { next: expect.stringContaining('no longer asks for a vote') } });
    const again = await g.draft();
    expect(again.status).toBe('draft');
    await g.publish(again.id).expect(200);
  });

  it('needs nobody else where oversight can only veto', async () => {
    const g = await group(() => {}, 'veto');
    await g.start();
    const r = await g.draft();
    expect(r).toMatchObject({ level: 'major', status: 'draft' });
    await g.publish(r.id).expect(200);
  });
});

it('oversight can still approve a major release after a call for consensus has ended', async () => {
  const g = await group((p) => {
    p.releases.major = { ...p.releases.major, minApprovals: 0, lazyConsensus: true, reviewPeriodDays: 3, vote: { voterRoles: ['steward'], quorum: 0, threshold: 0.5, durationDays: 5, onlyIfOpposed: true } };
  });
  await g.start();
  const r = await g.draft();
  await g.days(4);
  expect((await g.get(r.id)).governance.next).toBe('Waiting for oversight to approve it.');
  expect(await g.waiting(g.oversight)).toMatchObject([{ why: 'It needs oversight’s approval' }]);
  expect((await g.vote(g.steward, r.id)).status).toBe(409);
  // Abstaining settles nothing, so they are still asked.
  await g.vote(g.oversight, r.id, 'abstain').expect(200);
  expect(await g.waiting(g.oversight)).toHaveLength(1);
  await g.vote(g.oversight, r.id).expect(200);
  expect(await g.get(r.id)).toMatchObject({ governance: { outcome: 'approved' } });
});
