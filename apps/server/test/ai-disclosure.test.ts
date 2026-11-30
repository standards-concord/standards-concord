import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { aiUseSummary, type Release } from '@concord/shared';
import { put } from '../src/db.js';
import { clock } from '../src/clock.js';
import { newId } from '../src/ids.js';
import { createApp, baselineRevision, reportAs, revisionOf, startRunAs } from '../src/services/appChecks.js';
import { addReview, createChangeRequest, detail, getCR, merge, updateOps } from '../src/services/changeRequests.js';
import { createProject, setRoles, updateProject } from '../src/services/ontologies.js';
import { publishRelease } from '../src/services/releases.js';
import { createUser } from '../src/services/users.js';
import { releaseAiUse } from '../src/services/aiDisclosure.js';
import { ontologyStore } from '../src/services/ontologyStore.js';

const person = (name: string) => createUser({ name, provider: 'demo', subject: randomUUID(), simulated: true });

async function setup() {
  const owner = await person('Disclosure owner');
  const reviewer = await person('Disclosure reviewer');
  const project = await createProject({ title: `AI disclosure ${randomUUID()}`, description: 'Say what the AI did.', prefix: 'disc' }, owner);
  project.governance.requireValidation = false;
  project.governance.automation.autoDraftRelease = false;
  for (const rule of Object.values(project.governance.changes)) Object.assign(rule, { minApprovals: 1, reviewPeriodDays: 0, autoMerge: false, lazyConsensus: false, vote: undefined });
  await updateProject(project);
  await setRoles(project.id, reviewer.id, ['reviewer']);
  return { owner, reviewer, project };
}

const drafted = (project: Awaited<ReturnType<typeof setup>>['project'], owner: Awaited<ReturnType<typeof person>>, name: string) =>
  createChangeRequest(project, owner, { title: '', description: '', kind: 'feature', origin: { type: 'direct' }, naturalLanguage: `Add a class ${name}`, submit: true });

describe('saying what the AI did', () => {
  it('records that the offline stand-in drafted edits from a plain-language request, and nothing for edits a person wrote', async () => {
    const { owner, project } = await setup();
    const ai = await drafted(project, owner, 'Shift');
    expect(ai.ops.length).toBeGreaterThan(0);
    expect(ai.aiDrafting).toMatchObject({ model: 'simulated', simulated: true, tasks: ['draft-change'] });
    expect(ai.aiDrafting!.promptHashes).toHaveLength(1);
    expect(ai.aiDrafting!.promptHashes![0]).toMatch(/^[0-9a-f]{12}$/);
    const written = await createChangeRequest(project, owner, { title: 'By hand', description: '', kind: 'feature', origin: { type: 'direct' }, ops: [{ op: 'addClass', localName: 'ByHand', label: 'By hand', definition: 'A term a person wrote.' }] });
    expect(written.aiDrafting).toBeUndefined();
  });

  it('keeps the record when a person rewrites the edits, and names them', async () => {
    const { owner, reviewer, project } = await setup();
    await setRoles(project.id, reviewer.id, ['editor']);
    const ai = await drafted(project, owner, 'Rota');
    await updateOps(await getCR(ai.id), reviewer, { ops: [{ op: 'addClass', localName: 'Rota', label: 'Rota', definition: 'A schedule of shifts, rewritten by a person.' }] });
    expect((await getCR(ai.id)).aiDrafting).toMatchObject({ tasks: ['draft-change'], editedBy: [reviewer.id] });
  });

  it.each(['human', 'autopilot'] as const)('freezes at merge whether someone other than the author approved AI-drafted edits themselves (%s)', async (mode) => {
    const { owner, reviewer, project } = await setup();
    const cr = await drafted(project, owner, mode === 'human' ? 'Volunteer' : 'Helper');
    if (mode === 'autopilot') {
      const app = await createApp(project, reviewer, { name: 'Reviewer’s app', autopilot: { enabled: true } });
      const attempt = await startRunAs(app.id);
      await reportAs(app.id, { attempt, target: 'baseline', revision: await baselineRevision(project), outcome: 'passed' });
      await reportAs(app.id, { attempt, target: cr.id, revision: await revisionOf(cr), outcome: 'passed' });
    } else {
      await addReview(await getCR(cr.id), reviewer, 'approve', undefined, cr.round);
    }
    expect((await merge(await getCR(cr.id), owner)).status).toBe('merged');
    const merged = await detail(await getCR(cr.id));
    expect(merged.aiDisclosure).toBe(mode === 'human' ? 'ai-reviewed' : 'ai-unreviewed');
    expect(merged.approvedAs?.approvers).toEqual([{ userId: reviewer.id, name: reviewer.name, ...(mode === 'autopilot' ? { autopilot: true } : {}) }]);
  });

  it('records how AI was used across a release, and says it in a sentence', async () => {
    const { owner, reviewer, project } = await setup();
    const ai = await drafted(project, owner, 'Placement');
    await addReview(await getCR(ai.id), reviewer, 'approve', undefined, ai.round);
    await merge(await getCR(ai.id), owner);
    const byHand = await createChangeRequest(project, owner, { title: 'By hand', description: '', kind: 'feature', origin: { type: 'direct' }, submit: true, ops: [{ op: 'addClass', localName: 'Venue', label: 'Venue', definition: 'A place, added by a person.' }] });
    await addReview(await getCR(byHand.id), reviewer, 'approve', undefined, byHand.round);
    await merge(await getCR(byHand.id), owner);
    const now = clock.iso();
    const r: Release = { id: newId('rel'), ontologyId: project.id, version: '1.0.0', level: 'major', status: 'draft', changeRequestIds: [ai.id, byHand.id], notes: 'First release.', notesBy: owner.id, versionIRI: `${project.ontologyIRI}/1.0.0`, createdBy: owner.id, createdAt: now, statusSince: now };
    await put('releases', r, project.id);
    const published = await publishRelease(r, owner);
    expect(published.aiUse).toEqual({ none: 1, reviewed: 1, unreviewed: 0, unknown: 0, models: ['simulated'] });
    expect(aiUseSummary(published.aiUse)).toBe('1 of 2 changes had edits drafted by the offline stand-in (no AI model). Someone other than the author approved it. People wrote the edits of 1 change.');
    // The public page stored with the release says so too.
    expect(await ontologyStore.readReleaseFile(project, '1.0.0', 'index.html')).toContain('How AI was used in this version');
  });

  it('counts changes merged before anything was recorded as unknown, never as written by a person', () => {
    expect(releaseAiUse([{}, { aiDisclosure: 'none' }])).toEqual({ none: 1, reviewed: 0, unreviewed: 0, unknown: 1, models: [] });
    expect(aiUseSummary({ none: 0, reviewed: 0, unreviewed: 0, unknown: 2, models: [] })).toBe('No change in this version had its edits drafted with AI, though 2 changes merged before Concord recorded this.');
    expect(aiUseSummary({ none: 0, reviewed: 0, unreviewed: 0, unknown: 0, models: [] })).toBeUndefined();
    expect(aiUseSummary({ none: 0, reviewed: 1, unreviewed: 2, unknown: 0, models: ['claude-x', 'simulated'] })).toBe('3 of 3 changes had edits drafted with AI (claude-x, and the offline stand-in). Someone other than the author approved 1. 2 merged without anyone other than the author approving them themselves.');
  });
});
