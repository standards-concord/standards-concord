import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ChangeRequest } from '@concord/shared';
import { createApp } from '../src/app.js';
import { detached, get, openDb, put } from '../src/db.js';
import { hierarchyTesting } from '../src/reasoner/pool.js';
import { releaseTesting } from '../src/services/releases.js';

/**
 * Release and change levels follow what the reasoner entails, not only what each edit says (paper M3):
 * a new class Venue under Place, with the existing Person placed under Venue, makes Person ⊑ Place a new
 * entailment. The rules call each edit minor, which used to make a minor release that reclassified Person.
 */
const app = createApp();
type Agent = ReturnType<typeof request.agent>;
const X = 'https://example.org/entail#';

async function login(role: string, name: string): Promise<Agent> {
  const agent = request.agent(app);
  expect((await agent.post('/api/auth/demo').send({ name, role })).status).toBe(200);
  return agent;
}

let steward: Agent;
let contributor: Agent;
let id: string;
let ns: string;

async function propose(title: string, ops: unknown[]) {
  const res = await contributor.post(`/api/ontologies/${id}/change-requests`).send({ title, submit: true, ops });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as ChangeRequest;
}

async function approveAndMerge(cr: ChangeRequest) {
  const approved = await steward.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round });
  expect(approved.body.status, JSON.stringify(approved.body)).toBe('approved');
  const merged = await steward.post(`/api/change-requests/${cr.id}/merge`);
  expect(merged.body.status, JSON.stringify(merged.body)).toBe('merged');
  return merged.body as ChangeRequest;
}

beforeAll(async () => {
  await openDb();
  steward = await login('steward', 'Entailment steward');
  contributor = await login('contributor', 'Entailment author');
  const project = (await steward.post('/api/ontologies').send({ title: 'Entailment register', prefix: 'ent', description: 'Places and people.', governanceTemplate: 'steward-led', namespace: X })).body;
  id = project.id;
  ns = project.namespace ?? X;
  const policy = project.governance;
  for (const level of ['patch', 'minor', 'major']) Object.assign(policy.changes[level], { minApprovals: 1, reviewPeriodDays: 0, autoMerge: false, vote: undefined });
  for (const level of ['patch', 'minor', 'major']) Object.assign(policy.releases[level], { vote: undefined, autoMerge: false });
  policy.automation.autoDraftRelease = false;
  expect((await steward.put(`/api/ontologies/${id}/governance`).send({ policy })).status).toBe(200);
  // Version 0.1.0: Person under Agent, and Place.
  await approveAndMerge(await propose('People and places', [
    { op: 'addClass', localName: 'Agent', label: 'agent', definition: 'Something that can act.' },
    { op: 'addClass', localName: 'Person', label: 'person', definition: 'An agent that is a human being.', subClassOf: [`${ns}Agent`] },
    { op: 'addClass', localName: 'Place', label: 'place', definition: 'A location in space.' },
  ]));
  const first = (await steward.post(`/api/ontologies/${id}/releases`).send({})).body;
  expect(first.version).toBe('0.1.0');
  expect((await steward.post(`/api/releases/${first.id}/publish`)).body.status).toBe('published');
});

describe('entailment-based versioning', () => {
  it('classifies two minor edits that make an existing class a subclass of another as major, and says why', async () => {
    const cr = await propose('Venues', [
      { op: 'addClass', localName: 'Venue', label: 'venue', definition: 'A place where people meet.', subClassOf: [`${ns}Place`] },
      { op: 'setSuperClasses', iri: `${ns}Person`, superClasses: [`${ns}Agent`, `${ns}Venue`] },
    ]);
    expect(cr.classification?.level).toBe('major');
    const rules = cr.classification!.reasons.map((r) => r.rule);
    expect(rules).toContain('entailment-added');
    expect(rules).not.toContain('superclass-added-existing');
    expect(cr.classification!.reasons.find((r) => r.rule === 'entailment-added')!.message).toBe('ent:Person is now entailed to be a subclass of ent:Place, which it was not before this change, through ent:Venue');

    const merged = await approveAndMerge(cr);
    expect(merged.classification?.level).toBe('major');
    // A request classified before the reasoner compared entailments kept its minor level. The release is still major.
    const stored = (await get<ChangeRequest>('changeRequests', cr.id))!;
    await put('changeRequests', { ...stored, classification: { level: 'minor', reasons: stored.classification!.reasons.filter((r) => !r.rule.startsWith('entailment-')) } }, id);

    const plan = (await steward.get(`/api/ontologies/${id}/releases/next`)).body;
    expect(plan).toMatchObject({ changesLevel: 'minor', level: 'major', version: '1.0.0', changeRequestIds: [cr.id] });
    expect(plan.entailments).toEqual([expect.objectContaining({ rule: 'entailment-added', level: 'major', message: 'ent:Person is now entailed to be a subclass of ent:Place, which it was not in 0.1.0, through ent:Venue' })]);

    const draft = (await steward.post(`/api/ontologies/${id}/releases`).send({})).body;
    expect(draft).toMatchObject({ level: 'major', version: '1.0.0' });
    expect(draft.entailments).toEqual(plan.entailments);
    expect(draft.notes).toContain('### Changes in what existing classes entail');
    expect(draft.notes).toContain('- ent:Person is now entailed to be a subclass of ent:Place');
    const published = (await steward.post(`/api/releases/${draft.id}/publish`).send({ expectedVersion: '1.0.0' })).body;
    expect(published).toMatchObject({ status: 'published', version: '1.0.0', level: 'major' });
    const v = await steward.get(`/api/ontologies/${id}/source?format=turtle&ref=1.0.0`);
    expect(v.text).toMatch(/owl:incompatibleWith/);
  });

  it('leaves a release that changes nothing about existing classes at the level of its changes', async () => {
    await approveAndMerge(await propose('Halls', [
      { op: 'addClass', localName: 'Hall', label: 'hall', definition: 'A large room for meetings.', subClassOf: [`${ns}Venue`] },
    ]));
    const plan = (await steward.get(`/api/ontologies/${id}/releases/next`)).body;
    expect(plan).toMatchObject({ changesLevel: 'minor', level: 'minor', version: '1.1.0' });
    expect(plan.entailments).toEqual([]);
  });

  // A check that timed out used to replace the level the reasoner had raised, so the request could merge as minor.
  it('keeps a level the reasoner raised when a later check of the same edits gets no verdict', async () => {
    const cr = await propose('Kiosks', [
      { op: 'addClass', localName: 'Kiosk', label: 'kiosk', definition: 'A small agent-run booth.', subClassOf: [`${ns}Agent`] },
      { op: 'setSuperClasses', iri: `${ns}Place`, superClasses: [`${ns}Kiosk`] },
    ]);
    expect(cr.classification?.level).toBe('major');
    // Move the draft, so the next check can't reuse a cached hierarchy, and make every hierarchy job time out.
    const rooms = await propose('Rooms', [{ op: 'addClass', localName: 'Room', label: 'room', definition: 'A part of a building.' }]);
    Object.assign(hierarchyTesting, { fault: 'hang', timeoutMs: 50 });
    try {
      await approveAndMerge(rooms);
      const again = await steward.post(`/api/change-requests/${cr.id}/retriage`);
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body.classification.level).toBe('major');
      const rules = again.body.classification.reasons.map((r: { rule: string }) => r.rule);
      expect(rules).toContain('entailment-added');
      expect(again.body.classification.reasons.find((r: { rule: string; message: string }) => r.rule === 'entailment-unchecked' && /earlier check/.test(r.message))).toBeTruthy();
    } finally {
      for (const k of Object.keys(hierarchyTesting)) delete (hierarchyTesting as Record<string, unknown>)[k];
    }
  });

  // A merge landing between comparing and drafting used to make drafting reason inside its database transaction.
  it('compares again, outside the transaction, when a merge lands while a release is drafted', async () => {
    const late = await propose('Late kiosks', [{ op: 'addClass', localName: 'Stall', label: 'stall', definition: 'A small market booth.', subClassOf: [`${ns}Room`] }]);
    const approved = await steward.post(`/api/change-requests/${late.id}/reviews`).send({ decision: 'approve', round: late.round });
    expect(approved.body.status).toBe('approved');
    let merged = false;
    releaseTesting.afterCompare = async () => {
      if (merged) return;
      merged = true;
      expect((await steward.post(`/api/change-requests/${late.id}/merge`)).body.status).toBe('merged');
    };
    try {
      const draft = (await steward.post(`/api/ontologies/${id}/releases`).send({})).body;
      expect(draft.changeRequestIds).toContain(late.id);
      // Compared, with the late merge, rather than drafted with a note that it couldn't be.
      expect(draft.level).toBe('minor');
      expect(draft.entailments).toEqual([]);
    } finally {
      delete releaseTesting.afterCompare;
    }
  });

  // A comparison another request had started (the Draft dialog's plan) used to count as known when drafting, so the
  // drafting transaction waited for the reasoner while holding the database's writer lock.
  it('drafts without waiting for a comparison still running elsewhere', async () => {
    const late = await propose('Booths', [{ op: 'addClass', localName: 'Booth', label: 'booth', definition: 'A small enclosed stand.', subClassOf: [`${ns}Room`] }]);
    const approved = await steward.post(`/api/change-requests/${late.id}/reviews`).send({ decision: 'approve', round: late.round });
    expect(approved.body.status).toBe('approved');
    let plan: Promise<request.Response> | undefined;
    let probe: Promise<number> | undefined;
    releaseTesting.afterCompare = async () => {
      if (plan) return;
      // The reasoner is slow from here on (so nothing about the merged draft is cached), and the plan starts
      // comparing the new contents without being awaited.
      Object.assign(hierarchyTesting, { fault: 'hang', timeoutMs: 1500 });
      expect((await steward.post(`/api/change-requests/${late.id}/merge`)).body.status).toBe('merged');
      const started = new Promise<void>((resolve) => { releaseTesting.comparing = resolve; });
      plan = steward.get(`/api/ontologies/${id}/releases/next`).then((r) => r);
      await started;
    };
    // As drafting's transaction opens, something else reads the database. It waits for the connection, so it
    // waits as long as the transaction does.
    releaseTesting.drafting = () => {
      if (probe) return;
      const t0 = Date.now();
      probe = detached(async () => { await get('releases', 'none'); return Date.now() - t0; });
    };
    try {
      const drafted = await steward.post(`/api/ontologies/${id}/releases`).send({});
      expect(drafted.status, JSON.stringify(drafted.body)).toBe(201);
      expect(drafted.body.changeRequestIds).toContain(late.id);
      expect(drafted.body.level).toBe('minor');
      expect(drafted.body.entailments.map((r: { rule: string }) => r.rule)).toEqual(['entailment-unchecked']);
      expect((await plan!).status).toBe(200);
      // Not held for the 1.5 s the reasoner took.
      expect(await probe!).toBeLessThan(750);
    } finally {
      for (const k of Object.keys(releaseTesting)) delete (releaseTesting as Record<string, unknown>)[k];
      for (const k of Object.keys(hierarchyTesting)) delete (hierarchyTesting as Record<string, unknown>)[k];
    }
  });

  // A comparison that timed out used to be asked for again on every view of a stale draft, each time queueing
  // reasoner jobs ahead of everyone's validation.
  it('reuses a recent no-verdict answer when a stale draft is viewed again', async () => {
    const list = (await steward.get(`/api/ontologies/${id}/releases`)).body as { id: string; status: string }[];
    const draft = list.find((r) => r.status === 'draft')!;
    expect(draft).toBeTruthy();
    const more = await propose('Annexes', [{ op: 'addClass', localName: 'Annex', label: 'annex', definition: 'A building joined to a larger one.', subClassOf: [`${ns}Room`] }]);
    let compared = 0;
    releaseTesting.comparing = () => { compared++; };
    Object.assign(hierarchyTesting, { fault: 'hang', timeoutMs: 100 });
    try {
      await approveAndMerge(more);
      compared = 0;
      for (let view = 0; view < 2; view++) {
        const seen = (await steward.get(`/api/releases/${draft.id}`)).body;
        expect(seen.changeRequestIds).toContain(more.id);
        expect(seen.entailments.map((r: { rule: string }) => r.rule)).toEqual(['entailment-unchecked']);
      }
      expect(compared).toBe(1);
    } finally {
      for (const k of Object.keys(releaseTesting)) delete (releaseTesting as Record<string, unknown>)[k];
      for (const k of Object.keys(hierarchyTesting)) delete (hierarchyTesting as Record<string, unknown>)[k];
    }
  });

  it('only works out the next release for people who are signed in', async () => {
    expect((await request(app).get(`/api/ontologies/${id}/releases/next`)).status).toBe(401);
  });
});
