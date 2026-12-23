import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { aiDrafter, aiUseSummary, type Release, type Review } from '@concord/shared';
import { put } from '../src/db.js';
import { clock } from '../src/clock.js';
import { newId } from '../src/ids.js';
import { createApp, baselineRevision, reportAs, revisionOf, startRunAs } from '../src/services/appChecks.js';
import { addReview, addVote, createChangeRequest, detail, getCR, merge, reviewsFor, revise, updateOps } from '../src/services/changeRequests.js';
import { createFork, discardForkChanges, editFork, proposeFork, syncFork } from '../src/services/forks.js';
import { reportGap } from '../src/services/agents.js';
import { createUseCase, crForViewer, synthesise, withdrawUseCase } from '../src/services/useCases.js';
import { createProject, setRoles, updateProject } from '../src/services/ontologies.js';
import { publishRelease } from '../src/services/releases.js';
import { createUser } from '../src/services/users.js';
import { addPass, releaseAiUse } from '../src/services/aiDisclosure.js';
import { ontologyStore } from '../src/services/ontologyStore.js';

const person = (name: string) => createUser({ name, provider: 'demo', subject: randomUUID(), simulated: true });

async function setup(rule: Record<string, unknown> = {}) {
  const owner = await person('Disclosure owner');
  const reviewer = await person('Disclosure reviewer');
  const project = await createProject({ title: `AI disclosure ${randomUUID()}`, description: 'Say what the AI did.', prefix: 'disc' }, owner);
  project.governance.requireValidation = false;
  // These tests are not about approval: they store a draft and publish it, which a policy with a vote on it refuses.
  project.governance.odiPrivilege = 'none';
  project.governance.releases.major.vote = undefined;
  project.governance.automation.autoDraftRelease = false;
  for (const r of Object.values(project.governance.changes)) Object.assign(r, { minApprovals: 1, reviewPeriodDays: 0, autoMerge: false, lazyConsensus: false, vote: undefined, ...rule });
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
    // A release right after this shipped used to say "No change ... had its edits drafted with AI" about changes nobody recorded.
    expect(aiUseSummary({ none: 0, reviewed: 0, unreviewed: 0, unknown: 2, models: [] })).toBe('Concord did not record whether AI drafted the edits of the 2 changes in this version.');
    expect(aiUseSummary({ none: 1, reviewed: 0, unreviewed: 0, unknown: 1, models: [] })).toBe('People wrote the edits of 1 change. 1 change merged before Concord recorded whether AI drafted it.');
    expect(aiUseSummary({ none: 3, reviewed: 0, unreviewed: 0, unknown: 0, models: [] })).toBe('People wrote the edits of every change in this version (3 changes).');
    expect(aiUseSummary({ none: 0, reviewed: 0, unreviewed: 0, unknown: 0, models: [] })).toBeUndefined();
    expect(aiUseSummary({ none: 0, reviewed: 1, unreviewed: 2, unknown: 0, models: ['claude-x', 'simulated'] })).toBe('3 of 3 changes had edits drafted with AI (claude-x, and the offline stand-in). Someone other than the author approved 1. 2 merged without anyone other than the author approving them themselves.');
  });

  describe('who counts as checking AI-drafted edits', () => {
    // Everyone must vote: a vote closes as soon as its result is certain, and with a lower quorum the first of two yes votes would settle it.
    const vote = { voterRoles: ['member'], quorum: 1, threshold: 0.5, durationDays: 5 };

    it('a change merged with no one else approving it is not reviewed', async () => {
      const { owner, project } = await setup({ minApprovals: 0 });
      const cr = await drafted(project, owner, 'Unchecked');
      expect((await merge(await getCR(cr.id), owner)).status).toBe('merged');
      expect((await getCR(cr.id)).aiDisclosure).toBe('ai-unreviewed');
    });

    it('an author’s approval of their own change, where the policy lets it count, is not someone checking it', async () => {
      const { owner, project } = await setup({ selfApproval: true, approverRoles: ['owner'] });
      const cr = await drafted(project, owner, 'SelfApproved');
      await addReview(await getCR(cr.id), owner, 'approve', undefined, cr.round);
      expect((await getCR(cr.id)).status).toBe('approved');
      expect((await merge(await getCR(cr.id), owner)).status).toBe('merged');
      expect((await getCR(cr.id)).aiDisclosure).toBe('ai-unreviewed');
    });

    it('an approval from before the edits changed does not count', async () => {
      const { owner, reviewer, project } = await setup({ minApprovals: 0 });
      const cr = await drafted(project, owner, 'Stale');
      await addReview(await getCR(cr.id), reviewer, 'approve', undefined, cr.round);
      await updateOps(await getCR(cr.id), owner, { ops: [{ op: 'addClass', localName: 'Stale', label: 'stale', definition: 'Rewritten after the approval.' }] });
      expect((await merge(await getCR(cr.id), owner)).status).toBe('merged');
      expect((await getCR(cr.id)).aiDisclosure).toBe('ai-unreviewed');
    });

    // The owner (the author) and one other person can vote, so the vote closes once both have; the author's own vote never counts as checking.
    it('yes votes from the author and a co-writer of the edits do not count as checking them', async () => {
      const { owner, project } = await setup({ minApprovals: 0, vote });
      const coWriter = await person('Co-writer');
      await setRoles(project.id, coWriter.id, ['editor', 'member']);
      const cr = await drafted(project, owner, 'CoWritten');
      await updateOps(await getCR(cr.id), coWriter, { ops: [{ op: 'addClass', localName: 'CoWritten', label: 'co-written', definition: 'Rewritten by a co-writer.' }] });
      await addVote(await getCR(cr.id), coWriter, 'yes', undefined, (await getCR(cr.id)).round);
      await addVote(await getCR(cr.id), owner, 'yes', undefined, (await getCR(cr.id)).round);
      expect((await merge(await getCR(cr.id), owner)).status).toBe('merged');
      const merged = await getCR(cr.id);
      expect(merged.aiDisclosure).toBe('ai-unreviewed');
      expect(merged.aiDrafting?.editedBy).toEqual([coWriter.id]);
    });

    it('a yes vote from someone who did not write the edits counts as checking them', async () => {
      const { owner, project } = await setup({ minApprovals: 0, vote });
      const voter = await person('Independent voter');
      await setRoles(project.id, voter.id, ['member']);
      const cr = await drafted(project, owner, 'VotedFor');
      await addVote(await getCR(cr.id), voter, 'yes', undefined, cr.round);
      await addVote(await getCR(cr.id), owner, 'yes', undefined, cr.round);
      expect((await merge(await getCR(cr.id), owner)).status).toBe('merged');
      const merged = await getCR(cr.id);
      expect(merged.aiDisclosure).toBe('ai-reviewed');
      expect(merged.approvedAs?.approvers ?? []).toEqual([]);
    });
  });

  it('records each AI pass: drafting, then a revision', async () => {
    const { owner, project } = await setup();
    const cr = await drafted(project, owner, 'Revised');
    const revised = await revise(await getCR(cr.id), owner, 'Add a class Rewritten');
    expect(revised.aiDrafting).toMatchObject({ tasks: ['draft-change', 'revise'], simulated: true });
    expect(revised.aiDrafting!.promptHashes).toHaveLength(2);
    expect(revised.aiDrafting!.promptHashes![0]).not.toBe(revised.aiDrafting!.promptHashes![1]);
  });

  it('records synthesis from use cases, and nothing for an agent report that proposes no edits', async () => {
    const { owner, project } = await setup();
    await createUseCase(project, owner, { status: 'triage', visibility: 'public', sections: { name: 'Volunteer shifts', goal: 'Coordinators plan shifts.' }, terms: [{ label: 'Rota slot', kind: 'class', definition: 'A period a volunteer is scheduled to work.' }] } as Parameters<typeof createUseCase>[2]);
    const synthesised = await synthesise(project, owner);
    expect(synthesised.ops.length).toBeGreaterThan(0);
    expect(synthesised.aiDrafting).toMatchObject({ tasks: ['synthesise'], simulated: true });
    const report = await reportGap(project, owner, { agentName: 'Test agent', kind: 'missing-concept', summary: 'Nothing covers rota swaps', details: 'Volunteers swap rotas.' });
    const opened = await getCR(report.changeRequestId!);
    expect(opened.ops).toEqual([]);
    expect(opened.aiDrafting).toBeUndefined();
  });

  // Edits drafted on a fork from plain language used to reach the change request as if a person wrote them.
  it('carries AI drafting on a fork to the change request it is proposed as', async () => {
    const { project } = await setup();
    const forker = await person('Forker');
    const fork = await createFork(project, forker, { name: `ai-${randomUUID().slice(0, 6)}` });
    await editFork(fork, forker, { description: 'Add a class Placement' });
    const { changeRequest } = await proposeFork(fork, forker, { title: 'Placements from the fork' });
    expect(changeRequest.aiDrafting).toMatchObject({ tasks: ['draft-change'], simulated: true });
  });

  it('updates the open request when a fork is drafted with AI later, and forgets it once the fork\'s edits have landed', async () => {
    const { owner, reviewer, project } = await setup();
    const forker = await person('Second forker');
    const fork = await createFork(project, forker, { name: `ai-${randomUUID().slice(0, 6)}` });
    await editFork(fork, forker, { ops: [{ op: 'addClass', localName: 'ByHandFirst', label: 'by hand first', definition: 'Written by a person on the fork.' }] });
    const first = (await proposeFork(fork, forker, { title: 'From the fork' })).changeRequest;
    expect(first.aiDrafting).toBeUndefined();
    await editFork(fork, forker, { description: 'Add a class Drafted' });
    const second = (await proposeFork(fork, forker, { title: 'From the fork' })).changeRequest;
    expect(second.id).toBe(first.id);
    expect(second.aiDrafting).toMatchObject({ tasks: ['draft-change'] });
    await addReview(await getCR(second.id), reviewer, 'approve', undefined, (await getCR(second.id)).round);
    expect((await merge(await getCR(second.id), owner)).status).toBe('merged');
    expect((await getCR(second.id)).aiDisclosure).toBe('ai-reviewed');
    // Hand-written edits after the AI-drafted ones landed used to be disclosed as AI-drafted too.
    await syncFork(fork, forker);
    await editFork(fork, forker, { ops: [{ op: 'addClass', localName: 'ByHandLater', label: 'by hand later', definition: 'Written by a person after the merge.' }] });
    const later = (await proposeFork(fork, forker, { title: 'Later, by hand' })).changeRequest;
    expect(later.id).not.toBe(first.id);
    expect(later.aiDrafting).toBeUndefined();
  });

  it('forgets a fork\'s AI drafting once its edits have merged, even before the fork is synced', async () => {
    const { owner, reviewer, project } = await setup();
    const forker = await person('Unsynced forker');
    const fork = await createFork(project, forker, { name: `ai-${randomUUID().slice(0, 6)}` });
    await editFork(fork, forker, { description: 'Add a class Landed' });
    const cr = (await proposeFork(fork, forker, { title: 'Landed' })).changeRequest;
    await addReview(await getCR(cr.id), reviewer, 'approve', undefined, cr.round);
    expect((await merge(await getCR(cr.id), owner)).status).toBe('merged');
    await editFork(fork, forker, { ops: [{ op: 'addClass', localName: 'Unsynced', label: 'unsynced', definition: 'Written by a person before syncing.' }] });
    expect((await proposeFork(fork, forker, { title: 'By hand' })).changeRequest.aiDrafting).toBeUndefined();
  });

  it('forgets a fork\'s AI drafting when its edits are discarded', async () => {
    const { project } = await setup();
    const forker = await person('Third forker');
    const fork = await createFork(project, forker, { name: `ai-${randomUUID().slice(0, 6)}` });
    await editFork(fork, forker, { description: 'Add a class Discarded' });
    await discardForkChanges(fork, forker, 'all');
    await editFork(fork, forker, { ops: [{ op: 'addClass', localName: 'Kept', label: 'kept', definition: 'Written by a person after the discard.' }] });
    expect((await proposeFork(fork, forker, { title: 'By hand' })).changeRequest.aiDrafting).toBeUndefined();
  });

  it('a revision with AI of edits a person wrote is recorded as AI drafting', async () => {
    const { owner, project } = await setup();
    const cr = await createChangeRequest(project, owner, { title: 'By hand', description: '', kind: 'feature', origin: { type: 'direct' }, submit: true, ops: [{ op: 'addClass', localName: 'Handmade', label: 'handmade', definition: 'Written by a person.' }] });
    expect(cr.aiDrafting).toBeUndefined();
    expect((await revise(await getCR(cr.id), owner, 'Add a class Machinemade')).aiDrafting).toMatchObject({ tasks: ['revise'] });
  });

  // A later autopilot record for someone who had approved themselves used to mark them as approved by autopilot.
  it('a person\'s own approval counts even when autopilot recorded one for them later', async () => {
    const { owner, reviewer, project } = await setup();
    const cr = await drafted(project, owner, 'OwnSay');
    await addReview(await getCR(cr.id), reviewer, 'approve', undefined, cr.round);
    const mine = (await reviewsFor(cr.id)).find((r) => r.userId === reviewer.id)!;
    const later: Review = { ...mine, id: newId('rev'), at: clock.iso(), seq: (mine.seq ?? 0) + 100, autopilot: { revision: 'stale', apps: [{ id: 'app', name: 'Reviewer’s app' }] } };
    await put('reviews', later, cr.id);
    expect((await merge(await getCR(cr.id), owner)).status).toBe('merged');
    const merged = await getCR(cr.id);
    expect(merged.aiDisclosure).toBe('ai-reviewed');
    expect(merged.approvedAs?.approvers).toEqual([{ userId: reviewer.id, name: reviewer.name }]);
  });

  // A revision by a second model used to replace the first model's name, so a release listed only the last one.
  it('keeps every model that drafted a pass, and names them all', () => {
    const at = clock.iso();
    const both = addPass({ model: 'model-a', models: ['model-a'], tasks: ['draft-change'], at }, { model: 'model-b', models: ['model-b'], tasks: ['revise'], at });
    expect(both.models).toEqual(['model-a', 'model-b']);
    const mixed = addPass({ model: 'simulated', models: ['simulated'], simulated: true, tasks: ['draft-change'], at }, { model: 'model-b', models: ['model-b'], tasks: ['revise'], at });
    expect(mixed.simulated).toBeUndefined();
    expect(aiDrafter(mixed)).toBe('AI (model-b, and the offline stand-in)');
    expect(releaseAiUse([{ aiDrafting: both, aiDisclosure: 'ai-reviewed' }, { aiDrafting: mixed, aiDisclosure: 'ai-reviewed' }]).models).toEqual(['model-a', 'model-b', 'simulated']);
    // Records made before the list existed still count their one model.
    expect(releaseAiUse([{ aiDrafting: { model: 'model-c', tasks: ['draft-change'], at }, aiDisclosure: 'ai-unreviewed' }]).models).toEqual(['model-c']);
  });

  // Hand-written fork edits after an AI draft used to reach the change request without the person's name.
  it('records the fork owner\'s own edits after an AI draft on the change request', async () => {
    const { project } = await setup();
    const forker = await person('Editing forker');
    const fork = await createFork(project, forker, { name: `ai-${randomUUID().slice(0, 6)}` });
    await editFork(fork, forker, { description: 'Add a class Drafted' });
    await editFork(fork, forker, { ops: [{ op: 'addClass', localName: 'ByHand', label: 'by hand', definition: 'Added by the fork owner.' }] });
    expect((await proposeFork(fork, forker, { title: 'Mixed' })).changeRequest.aiDrafting).toMatchObject({ tasks: ['draft-change'], editedBy: [forker.id] });
  });

  it('shows nothing about AI drafting on a change whose use case is no longer shared', async () => {
    const { owner, project } = await setup();
    const outsider = await person('Outside reader');
    const source = await createUseCase(project, owner, { status: 'triage', visibility: 'public', sections: { name: 'Hidden source' } });
    const cr = await createChangeRequest(project, owner, { title: '', description: '', kind: 'feature', origin: { type: 'chat', useCaseId: source.id }, naturalLanguage: 'Add a class Hidden', submit: true });
    expect(cr.aiDrafting).toBeTruthy();
    await withdrawUseCase(source, owner);
    const hidden = await crForViewer(await getCR(cr.id), outsider);
    expect(hidden.withheld).toBe(true);
    expect(hidden.aiDrafting).toBeUndefined();
    expect(hidden.aiDisclosure).toBeUndefined();
  });
});
