import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { UseCase } from '@concord/shared';
import { get } from '../src/db.js';
import { clock } from '../src/clock.js';
// changeRequests first: loading useCases.ts first trips over an import cycle (requirements.ts).
import { getCR, listCRs, needsPublicationApproval } from '../src/services/changeRequests.js';
import { AUTO_DRAFT, autoDraftTick } from '../src/services/autoDraft.js';
import { createProject, updateProject } from '../src/services/ontologies.js';
import { AUTO_DRAFT_NOTE, createUseCase } from '../src/services/useCases.js';
import { createUser } from '../src/services/users.js';

const person = (name: string) => createUser({ name, provider: 'demo', subject: randomUUID(), simulated: true });
const MIN = 60_000;

async function setup(on = true) {
  const owner = await person('Auto-draft owner');
  const project = await createProject({ title: `Auto draft ${randomUUID()}`, description: 'Drafts changes from new use cases.', prefix: 'auto' }, owner);
  project.governance.automation.autoDraftRelease = false;
  project.governance.automation.autoDraftChanges = on;
  await updateProject(project);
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
});
