import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { GovernancePolicy, ReleaseDetail, Role } from '@concord/shared';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';

/**
 * The policy page has always said that one objection from a veto role blocks a release, but there was no way to make
 * one: an owner's or oversight's No was counted like any other, and a release with no vote rule could not be stopped.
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
  return { agent, id: res.body.user.id as string, name: res.body.user.name as string };
}
type Person = Awaited<ReturnType<typeof person>>;

/** A group with one merged change. A steward publishes; oversight holds the veto. */
async function group(change: (p: GovernancePolicy) => void = () => {}) {
  const owner = await person('Owner');
  const o = (await owner.agent.post('/api/ontologies').send({ title: `Vetoes ${n}`, description: 'Test.', prefix: `ve${n}`, governanceTemplate: 'solo-maintainer' }).expect(201)).body;
  const policy = o.governance as GovernancePolicy;
  policy.automation.autoDraftRelease = false;
  policy.odiPrivilege = 'veto';
  for (const level of ['patch', 'minor', 'major'] as const) policy.releases[level].vetoRoles = [];
  change(policy);
  await owner.agent.put(`/api/ontologies/${o.id}/governance`).send({ policy }).expect(200);
  const add = async (name: string, roles: Role[]) => {
    const p = await person(name);
    await owner.agent.put(`/api/ontologies/${o.id}/members/${p.id}`).send({ roles }).expect(200);
    return p;
  };
  const merge = async (word: string) => {
    const cr = (await owner.agent.post(`/api/ontologies/${o.id}/change-requests`).send({ title: `Add ${word}`, description: 'Why.', submit: true, ops: [{ op: 'addClass', localName: word, label: word.toLowerCase(), definition: `What the group means by ${word}.` }] })).body;
    await owner.agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: 1 }).expect(200);
    expect((await owner.agent.get(`/api/change-requests/${cr.id}`)).body.status).toBe('merged');
  };
  const steward = await add('Steward', ['steward']);
  const oversight = await add('Oversight', ['odi']);
  await merge('Shift');
  const draft = async (p: Person = steward) => p.agent.post(`/api/ontologies/${o.id}/releases`).send({});
  return { id: o.id as string, owner, steward, oversight, add, merge, draft };
}
const veto = (p: Person, id: string, reason = 'The definition is wrong.') => p.agent.post(`/api/releases/${id}/veto`).send({ reason });

describe('a veto stops a release', () => {
  it('that has no vote rule, and says who stopped it and why', async () => {
    const g = await group();
    const r = (await g.draft()).body as ReleaseDetail;
    expect(r.status).toBe('draft');
    const out = (await veto(g.oversight, r.id).expect(200)).body as ReleaseDetail;
    expect(out).toMatchObject({ status: 'rejected', approvalSource: 'recorded', veto: { userId: g.oversight.id, reason: 'The definition is wrong.' } });
    expect(out.veto!.ended).toBeUndefined();
    expect(out.governance).toMatchObject({ outcome: 'rejected', vetoedBy: [g.oversight.id] });
    expect(out.governance.unmet).toEqual(['Vetoed by a holder of a veto role (oversight).']);
    await g.steward.agent.post(`/api/releases/${r.id}/publish`).send({}).expect(409);
  });

  it('whatever the votes say, without being counted as one', async () => {
    const g = await group((p) => {
      p.releases.minor.vote = { voterRoles: ['steward', 'owner'], threshold: 0.5, quorum: 1, durationDays: 5 };
      p.releases.minor.autoMerge = false;
    });
    const r = (await g.draft()).body as ReleaseDetail;
    expect(r.status).toBe('voting');
    await g.steward.agent.post(`/api/releases/${r.id}/votes`).send({ choice: 'yes' }).expect(200);
    const passed = (await g.owner.agent.post(`/api/releases/${r.id}/votes`).send({ choice: 'yes' }).expect(200)).body as ReleaseDetail;
    expect(passed.governance.outcome).toBe('approved');
    const out = (await veto(g.oversight, r.id).expect(200)).body as ReleaseDetail;
    expect(out.status).toBe('rejected');
    expect(out.governance.vote).toMatchObject({ yes: 2, no: 0, cast: 2 });
  });

  it('and stops the same changes being drafted again, until it is lifted', async () => {
    const g = await group();
    const r = (await g.draft()).body as ReleaseDetail;
    await veto(g.oversight, r.id).expect(200);
    const again = await g.draft();
    expect(again.status).toBe(409);
    expect(again.body.error).toContain(`${g.oversight.name} vetoed release ${r.version}, which has the same changes: “The definition is wrong.”`);
    // Only whoever made it can lift it.
    await g.steward.agent.delete(`/api/releases/${r.id}/veto`).expect(409);
    const lifted = (await g.oversight.agent.delete(`/api/releases/${r.id}/veto`).expect(200)).body as ReleaseDetail;
    expect(lifted).toMatchObject({ status: 'rejected', veto: { ended: 'lifted' } });
    expect((await g.draft()).status).toBe(201);
  });

  it('until something else merges', async () => {
    const g = await group();
    const r = (await veto(g.oversight, (await g.draft()).body.id).expect(200)).body as ReleaseDetail;
    await g.merge('Rota');
    expect((await g.draft()).status).toBe(201);
    expect((await g.oversight.agent.get(`/api/releases/${r.id}`)).body.veto.ended).toBe('moved-on');
  });

  it('covers what its holder saw, and records that', async () => {
    const g = await group();
    const r = (await g.draft()).body as ReleaseDetail;
    await g.merge('Rota');
    const send = (ids: string[]) => g.oversight.agent.post(`/api/releases/${r.id}/veto`).send({ reason: 'No.', changeRequestIds: ids });
    await send(r.changeRequestIds).expect(409);
    const now = (await g.oversight.agent.get(`/api/releases/${r.id}`)).body as ReleaseDetail;
    expect(now.changeRequestIds).toHaveLength(2);
    const out = (await send(now.changeRequestIds).expect(200)).body as ReleaseDetail;
    expect(out).toMatchObject({ status: 'rejected', changeRequestIds: now.changeRequestIds });
    expect(out.notes).toContain('Add Rota');
  });

  it('or its holder has no veto any more', async () => {
    const g = await group();
    await veto(g.oversight, (await g.draft()).body.id).expect(200);
    await g.owner.agent.put(`/api/ontologies/${g.id}/members/${g.oversight.id}`).send({ roles: ['contributor'] }).expect(200);
    expect((await g.draft()).status).toBe(201);
  });
});

describe('a veto is refused', () => {
  it('from anyone the policy gives none, without a reason, and once the release is out', async () => {
    const g = await group();
    const r = (await g.draft()).body as ReleaseDetail;
    expect((await veto(g.steward, r.id)).body.error).toBe('Only oversight can veto this release');
    await veto(g.steward, r.id).expect(403);
    await veto(g.oversight, r.id, ' ').expect(400);
    await request(app).post(`/api/releases/${r.id}/veto`).send({ reason: 'x' }).expect(401);
    await g.steward.agent.post(`/api/releases/${r.id}/publish`).send({}).expect(200);
    await veto(g.oversight, r.id).expect(409);
  });

  it('for a No vote, which still counts as one vote even from a veto role', async () => {
    const g = await group((p) => {
      p.releases.minor.vetoRoles = ['owner'];
      p.releases.minor.vote = { voterRoles: ['steward', 'owner', 'odi'], threshold: 0.5, quorum: 0.5, durationDays: 5 };
      p.releases.minor.autoMerge = false;
    });
    const r = (await g.draft()).body as ReleaseDetail;
    const out = (await g.owner.agent.post(`/api/releases/${r.id}/votes`).send({ choice: 'no' }).expect(200)).body as ReleaseDetail;
    expect(out).toMatchObject({ status: 'voting', governance: { vetoedBy: [] } });
  });
});
