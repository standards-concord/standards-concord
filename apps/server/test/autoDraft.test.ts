import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { OntologyProject, UseCase } from '@concord/shared';
import { get } from '../src/db.js';
import { clock } from '../src/clock.js';
// changeRequests first: loading useCases.ts first trips over an import cycle (requirements.ts).
import { addReview, detail, getCR, listCRs, needsPublicationApproval, submit } from '../src/services/changeRequests.js';
import { AUTO_DRAFT, autoDraftDeps, autoDraftTick } from '../src/services/autoDraft.js';
import { createProject, setGovernance, updateProject } from '../src/services/ontologies.js';
import { AUTO_DRAFT_NOTE, createUseCase, ModelUnavailableError, setVisibility, synthesise, withdrawUseCase } from '../src/services/useCases.js';
import { createUser } from '../src/services/users.js';

const person = (name: string) => createUser({ name, provider: 'demo', subject: randomUUID(), simulated: true });
const MIN = 60_000;

// One ontology is drafted for per tick, so each test switches its ontologies off afterwards, and puts drafting back.
const made: OntologyProject[] = [];
const realSynthesise = autoDraftDeps.synthesise;
afterEach(async () => {
  autoDraftDeps.synthesise = realSynthesise;
  for (const p of made.splice(0)) {
    const fresh = (await get<OntologyProject>('ontologies', p.id))!;
    fresh.governance.automation.autoDraftChanges = false;
    await updateProject(fresh);
  }
});

async function setup(on = true) {
  const owner = await person('Auto-draft owner');
  const project = await createProject({ title: `Auto draft ${randomUUID()}`, description: 'Drafts changes from new use cases.', prefix: 'auto' }, owner);
  project.governance.automation.autoDraftRelease = false;
  project.governance.automation.autoDraftChanges = on;
  await updateProject(project);
  made.push(project);
  return { owner, project };
}

let n = 0;
const useCase = (project: Awaited<ReturnType<typeof setup>>['project'], owner: Awaited<ReturnType<typeof person>>, init: Partial<UseCase> = {}) =>
  createUseCase(project, owner, {
    status: 'triage',
    visibility: 'public',
    sections: { name: `Volunteer shifts ${++n}`, goal: 'Coordinators plan shifts.' },
    terms: [{ label: `Rota slot ${n}`, kind: 'class', definition: 'A period a volunteer is scheduled to work.' }],
    ...init,
  } as Parameters<typeof createUseCase>[2]);

const stored = async (id: string) => (await get<UseCase>('useCases', id))!;
const attemptsToday = async (ontologyId: string) => (await get<{ at: string[] }>('kv', `auto-draft:${ontologyId}`))?.at.length ?? 0;

describe('drafting change requests from new use cases without being asked', () => {
  it('is off unless the policy turns it on: nothing waits and nothing is drafted', async () => {
    const { owner, project } = await setup(false);
    const u = await useCase(project, owner);
    expect((await stored(u.id)).autoDraft).toBeUndefined();
    clock.advance(AUTO_DRAFT.maxWaitMs + MIN);
    await autoDraftTick();
    expect(await listCRs(project.id)).toHaveLength(0);
  });

  it('waits until new use cases stop arriving, then drafts one unpublished request from all of them', async () => {
    const { owner, project } = await setup();
    const a = await useCase(project, owner);
    clock.advance(5 * MIN);
    const b = await useCase(project, owner);
    expect((await stored(a.id)).autoDraft?.queuedAt).toBeTruthy();
    // b arrived 0 minutes ago: still waiting for the quiet period.
    await autoDraftTick();
    expect(await listCRs(project.id)).toHaveLength(0);
    clock.advance(AUTO_DRAFT.quietMs + MIN);
    expect(await autoDraftTick()).toBeGreaterThanOrEqual(1);
    const crs = await listCRs(project.id);
    expect(crs).toHaveLength(1);
    const cr = await getCR(crs[0].id);
    expect(cr.authorId).toBe('usr_concord');
    expect(cr.origin).toEqual({ type: 'synthesis', useCaseIds: [a.id, b.id] });
    expect(cr.description.startsWith(AUTO_DRAFT_NOTE)).toBe(true);
    expect(cr.status).toBe('draft');
    // Unpublished until an editor, steward or owner approves exactly what it publishes.
    expect(needsPublicationApproval(cr)).toBe(true);
    expect(cr.privacyCleared).toBeUndefined();
    // Triage is still a person's decision.
    for (const id of [a.id, b.id]) {
      const u = await stored(id);
      expect(u.status).toBe('triage');
      expect(u.changeRequestIds).toEqual([cr.id]);
    }
    // Never drafted from again.
    clock.advance(AUTO_DRAFT.maxWaitMs + MIN);
    await autoDraftTick();
    expect(await listCRs(project.id)).toHaveLength(1);
  });

  it('only drafts from use cases that become ready while it is on, not ones already there', async () => {
    const { owner, project } = await setup(false);
    const before = await useCase(project, owner);
    project.governance.automation.autoDraftChanges = true;
    await updateProject(project);
    const draft = await useCase(project, owner, { status: 'draft' });
    expect((await stored(draft.id)).autoDraft).toBeUndefined();
    const group = await useCase(project, owner, { visibility: 'group' });
    expect((await stored(group.id)).autoDraft).toBeUndefined();
    clock.advance(AUTO_DRAFT.maxWaitMs + MIN);
    await autoDraftTick();
    expect(await listCRs(project.id)).toHaveLength(0);
    expect((await stored(before.id)).autoDraft).toBeUndefined();
  });

  it('drafts at most a few requests a day, and picks up the rest the next day', async () => {
    const { owner, project } = await setup();
    for (let i = 0; i < AUTO_DRAFT.perDay + 1; i++) {
      await useCase(project, owner);
      clock.advance(AUTO_DRAFT.quietMs + MIN);
      await autoDraftTick();
    }
    expect(await listCRs(project.id)).toHaveLength(AUTO_DRAFT.perDay);
    clock.advance(24 * 60 * MIN);
    await autoDraftTick();
    expect(await listCRs(project.id)).toHaveLength(AUTO_DRAFT.perDay + 1);
  });

  it('drafts nothing once the policy is turned off, even for use cases already waiting', async () => {
    const { owner, project } = await setup();
    await useCase(project, owner);
    project.governance.automation.autoDraftChanges = false;
    await updateProject(project);
    clock.advance(AUTO_DRAFT.maxWaitMs + MIN);
    await autoDraftTick();
    expect(await listCRs(project.id)).toHaveLength(0);
  });

  it('puts at most a batch of use cases in one request', async () => {
    const { owner, project } = await setup();
    for (let i = 0; i < AUTO_DRAFT.batch + 2; i++) await useCase(project, owner);
    clock.advance(AUTO_DRAFT.quietMs + MIN);
    await autoDraftTick();
    const [cr] = await listCRs(project.id);
    expect(cr.origin.type === 'synthesis' && cr.origin.useCaseIds).toHaveLength(AUTO_DRAFT.batch);
    clock.advance(AUTO_DRAFT.quietMs + MIN);
    await autoDraftTick();
    expect(await listCRs(project.id)).toHaveLength(2);
  });

  it('counts a failed attempt against the day and the use case, and gives up after the last one', async () => {
    const { owner, project } = await setup();
    const u = await useCase(project, owner);
    autoDraftDeps.synthesise = async () => {
      throw new Error('drafting failed');
    };
    clock.advance(AUTO_DRAFT.quietMs + MIN);
    expect(await autoDraftTick()).toBe(0);
    expect((await stored(u.id)).autoDraft?.attempts).toBe(1);
    expect(await attemptsToday(project.id)).toBe(1);
    // Claimed: not tried again straight away.
    await autoDraftTick();
    expect(await attemptsToday(project.id)).toBe(1);
    for (let i = 0; i < 3; i++) {
      clock.advance(AUTO_DRAFT.claimMs + MIN);
      await autoDraftTick();
    }
    expect((await stored(u.id)).autoDraft?.attempts).toBe(AUTO_DRAFT.maxAttempts);
    expect(await attemptsToday(project.id)).toBe(AUTO_DRAFT.maxAttempts);
    expect(await listCRs(project.id)).toHaveLength(0);
  });

  it('stores nothing and keeps the use cases waiting while the model is unavailable', async () => {
    const { owner, project } = await setup();
    const u = await useCase(project, owner);
    autoDraftDeps.synthesise = async () => {
      throw new ModelUnavailableError();
    };
    clock.advance(AUTO_DRAFT.quietMs + MIN);
    await autoDraftTick();
    expect(await listCRs(project.id)).toHaveLength(0);
    // The day's attempt is used, the use case's is given back.
    expect(await attemptsToday(project.id)).toBe(1);
    expect((await stored(u.id)).autoDraft?.attempts).toBe(0);
    autoDraftDeps.synthesise = realSynthesise;
    clock.advance(AUTO_DRAFT.claimMs + MIN);
    await autoDraftTick();
    expect(await listCRs(project.id)).toHaveLength(1);
  });

  it('drafts once when two runs overlap', async () => {
    const { owner, project } = await setup();
    await useCase(project, owner);
    clock.advance(AUTO_DRAFT.quietMs + MIN);
    await Promise.all([autoDraftTick(), autoDraftTick()]);
    expect(await listCRs(project.id)).toHaveLength(1);
    expect(await attemptsToday(project.id)).toBe(1);
  });

  it('leaves out a use case withdrawn while waiting, and one withdrawn while drafting, and drafts from the rest', async () => {
    const { owner, project } = await setup();
    const gone = await useCase(project, owner);
    const kept = await useCase(project, owner);
    await withdrawUseCase(await stored(gone.id), owner);
    expect((await stored(gone.id)).autoDraft).toBeUndefined();
    const late = await useCase(project, owner);
    // Withdrawn while the model drafts: nothing is stored from that batch.
    autoDraftDeps.synthesise = async (...args) => {
      await withdrawUseCase(await stored(late.id), owner);
      return realSynthesise(...args);
    };
    clock.advance(AUTO_DRAFT.quietMs + MIN);
    await autoDraftTick();
    expect(await listCRs(project.id)).toHaveLength(0);
    autoDraftDeps.synthesise = realSynthesise;
    clock.advance(AUTO_DRAFT.claimMs + MIN);
    await autoDraftTick();
    const crs = await listCRs(project.id);
    expect(crs).toHaveLength(1);
    expect(crs[0].origin).toEqual({ type: 'synthesis', useCaseIds: [kept.id] });
  });

  it('skips a use case someone drafted from by hand while it waited', async () => {
    const { owner, project } = await setup();
    const u = await useCase(project, owner);
    await synthesise(project, owner, [u.id]);
    clock.advance(AUTO_DRAFT.maxWaitMs + MIN);
    await autoDraftTick();
    const crs = await listCRs(project.id);
    expect(crs).toHaveLength(1);
    expect(crs[0].authorId).toBe(owner.id);
  });

  it('makes whoever submits Concord’s draft one of its writers, so their own approval is not independent', async () => {
    const { owner, project } = await setup();
    await useCase(project, owner);
    clock.advance(AUTO_DRAFT.quietMs + MIN);
    await autoDraftTick();
    const [drafted] = await listCRs(project.id);
    const submitted = await submit(await getCR(drafted.id), owner);
    expect(submitted.authorId).toBe('usr_concord');
    expect((await getCR(drafted.id)).revisedBy).toContain(owner.id);
    // Their approval is not counted.
    const round = (await detail(await getCR(drafted.id))).round;
    await addReview(await getCR(drafted.id), owner, 'approve', undefined, round);
    expect((await detail(await getCR(drafted.id))).governance.approvals).toBe(0);
  });

  it('does not draft from use cases that waited while it was off, once it is turned on again', async () => {
    const { owner, project } = await setup();
    const old = await useCase(project, owner);
    const off = (await get<OntologyProject>('ontologies', project.id))!;
    await setGovernance(off, { ...off.governance, automation: { ...off.governance.automation, autoDraftChanges: false } }, owner);
    clock.advance(10 * 24 * 60 * MIN);
    const on = (await get<OntologyProject>('ontologies', project.id))!;
    await setGovernance(on, { ...on.governance, automation: { ...on.governance.automation, autoDraftChanges: true } }, owner);
    expect((await get<OntologyProject>('ontologies', project.id))!.governance.automation.autoDraftChangesSince).toBeTruthy();
    await autoDraftTick();
    expect(await listCRs(project.id)).toHaveLength(0);
    const fresh = await useCase(project, owner);
    clock.advance(AUTO_DRAFT.quietMs + MIN);
    await autoDraftTick();
    const crs = await listCRs(project.id);
    expect(crs).toHaveLength(1);
    expect(crs[0].origin).toEqual({ type: 'synthesis', useCaseIds: [fresh.id] });
    expect((await stored(old.id)).changeRequestIds ?? []).toHaveLength(0);
  });

  it('queues a use case afresh when it stops being public and becomes public again', async () => {
    const { owner, project } = await setup();
    const u = await useCase(project, owner);
    const first = (await stored(u.id)).autoDraft!.queuedAt;
    await setVisibility(await stored(u.id), owner, 'group');
    expect((await stored(u.id)).autoDraft).toBeUndefined();
    clock.advance(AUTO_DRAFT.maxWaitMs + MIN);
    await setVisibility(await stored(u.id), owner, 'public');
    expect((await stored(u.id)).autoDraft!.queuedAt > first).toBe(true);
    // A new arrival waits for the quiet period again.
    await autoDraftTick();
    expect(await listCRs(project.id)).toHaveLength(0);
  });

  it('gives up on a use case the model never drafts from, and then drafts the ones batched with it', async () => {
    const { owner, project } = await setup();
    const refused = await useCase(project, owner);
    clock.advance(MIN);
    const fine = await useCase(project, owner);
    autoDraftDeps.synthesise = async (p, actor, ids, opts) => {
      if (ids?.includes(refused.id)) throw new ModelUnavailableError();
      return realSynthesise(p, actor, ids, opts);
    };
    // Ten days of ticks, every half hour.
    for (let i = 0; i < 10 * 48; i++) {
      clock.advance(AUTO_DRAFT.claimMs + MIN);
      await autoDraftTick();
      if ((await listCRs(project.id)).length) break;
    }
    expect((await stored(refused.id)).autoDraft).toMatchObject({ attempts: AUTO_DRAFT.maxAttempts, givenBack: AUTO_DRAFT.maxGiveBacks });
    const crs = await listCRs(project.id);
    expect(crs).toHaveLength(1);
    expect(crs[0].origin).toEqual({ type: 'synthesis', useCaseIds: [fine.id] });
  });
});
