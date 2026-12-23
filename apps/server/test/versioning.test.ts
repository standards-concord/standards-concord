import { randomUUID } from 'node:crypto';
import { beforeAll, expect, it, vi } from 'vitest';
import { OntologyGraph, setMetadata } from '@concord/core';
import { openDb, put } from '../src/db.js';
import { createProject, getProject, updateProject } from '../src/services/ontologies.js';
import * as requests from '../src/services/changeRequests.js';
import { addReview, advance, approvePublication, createChangeRequest, detail, getCR, merge, publicationPreview, triage } from '../src/services/changeRequests.js';
import { ontologyStore } from '../src/services/ontologyStore.js';
import { draftRelease, getRelease, listReleases, publishRelease, releaseDetail, releaseTick, voteOnRelease } from '../src/services/releases.js';
import { createUser } from '../src/services/users.js';
import { matchImport } from '../src/services/importClosure.js';
import { listTemplates } from '../src/services/governance.js';
import { runTick } from '../src/services/simulation.js';
import { clock, DAY_MS } from '../src/clock.js';
import { triageBudget, triageBudgetAvailable } from '../src/services/budget.js';

beforeAll(() => openDb());

async function setup(seedTurtle?: string) {
  const person = (name: string) => createUser({ name, provider: 'demo', subject: randomUUID() });
  const owner = await person('Version steward');
  const author = await person('Version author');
  const project = await createProject({ title: `Version test ${randomUUID()}`, description: 'Venue register.', prefix: 'vr', namespace: `https://example.org/places-${randomUUID()}#`, seedTurtle }, owner);
  const cr = await createChangeRequest(project, author, {
    title: 'Clarify scope', kind: 'editorial', description: '', origin: { type: 'direct' }, submit: true,
    ops: [{ op: 'setMetadata', set: { description: 'A register of local venues.' } }],
  });
  return { owner, author, project, cr };
}

// A storage failure used to leave a passing check's results alongside the new error.
it('clears previous results when the working draft cannot be read for a re-check', async () => {
  const { cr } = await setup();
  expect(cr.validation?.passed).toBe(true);
  const read = vi.spyOn(ontologyStore, 'working').mockRejectedValueOnce(new Error('draft unavailable'));
  try {
    await triage(cr);
  } finally {
    read.mockRestore();
  }
  const failed = await getCR(cr.id);
  expect(failed.validation?.lint.map((i) => i.code)).toEqual(['triage-failed']);
  expect(failed.classification).toBeUndefined();
  expect(failed.diff).toBeUndefined();
  expect(failed.kgcl).toBeUndefined();
  expect(failed.analysis).toBeUndefined();
});

// Only a Turtle seed can supply a header ending in #. The graph used #0.0.1 while the record used /0.0.1.
it('stamps a hash ontology with the same resolvable version IRI as its release record', async () => {
  const iri = 'https://example.org/venues#';
  const seed = OntologyGraph.empty({ iri, namespace: iri, prefix: 'vr', title: 'Venues', description: 'Venue register.' });
  const upstream = 'https://example.org/upstream/2.0.0';
  setMetadata(seed, { versionIRI: upstream });
  const { project, owner, cr } = await setup(await seed.toTurtle());
  expect((await addReview(cr, owner, 'approve', undefined, cr.round)).status).toBe('merged');
  const release = await publishRelease(await draftRelease(project, owner), owner);
  const graph = await ontologyStore.at(project, release.version);
  expect(release.versionIRI).toBe('https://example.org/venues/0.0.1');
  expect(graph.metadata().versionIRI).toBe(release.versionIRI);
  expect(graph.metadata().priorVersion).toBe(upstream);
  expect(matchImport(release.versionIRI, [project])?.version).toBe(release.version);
  expect(await ontologyStore.readReleaseFile(project, release.version, 'index.html')).toContain(release.versionIRI);
});

async function mergedPatch() {
  const ctx = await setup();
  const { project, owner, cr } = ctx;
  expect((await addReview(cr, owner, 'approve', undefined, cr.round)).status).toBe('merged');
  Object.assign(project.governance.changes.minor, { minApprovals: 1, reviewPeriodDays: 0 });
  await updateProject(project);
  return ctx;
}

async function proposeVenue({ project, author }: Awaited<ReturnType<typeof setup>>) {
  return createChangeRequest(project, author, {
    title: 'Add venues', kind: 'feature', description: '', origin: { type: 'direct' }, submit: true,
    ops: [{ op: 'addClass', localName: 'Venue', label: 'venue', definition: 'A place where events take place.' }],
  });
}

// The graph used to include a late auto-merge without recording or numbering it.
it('includes a late auto-merge in the draft version and in the committed release', async () => {
  const ctx = await mergedPatch();
  const { project, owner, cr } = ctx;
  const draft = await draftRelease(project, owner);
  const late = await proposeVenue(ctx);
  expect((await addReview(late, owner, 'approve', undefined, late.round)).status).toBe('merged');
  // Previously the page offered the patch number even though publication recomputed it.
  expect(await releaseDetail(draft)).toMatchObject({ version: '0.1.0', level: 'minor', changeRequestIds: [cr.id, late.id], notes: expect.stringContaining(late.title) });
  // A stale page must not publish a version different from its button.
  await expect(publishRelease(draft, owner, '0.0.1')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('0.1.0') });
  expect((await getRelease(draft.id)).status).toBe('draft');
  const published = await publishRelease(draft, owner, '0.1.0');
  expect(published.version).toBe('0.1.0');
  expect(published.level).toBe('minor');
  expect(published.changeRequestIds).toEqual([cr.id, late.id]);
  expect(published.notes).toContain(late.title);
  expect((await getCR(late.id)).releaseId).toBe(published.id);
  expect((await ontologyStore.at(project, published.version)).isDeclared(project.namespace + 'Venue')).toBe(true);
  await expect(draftRelease(await getProject(project.id), owner)).rejects.toMatchObject({ status: 409 });
});

// A vote can open while a merge is building its commit. The unvoted edit used to land anyway.
it('defers an automatic merge if a release vote opens just before the draft advances', async () => {
  const ctx = await mergedPatch();
  const { project, owner } = ctx;
  const late = await proposeVenue(ctx);
  project.governance.releases.patch.vote = project.governance.releases.major.vote;
  project.governance.releases.patch.autoMerge = false;
  await updateProject(project);
  const head = await ontologyStore.head(project);
  const commit = ontologyStore.commitWorking.bind(ontologyStore);
  let voteId = '';
  const spy = vi.spyOn(ontologyStore, 'commitWorking').mockImplementationOnce(async (...args) => {
    voteId = (await draftRelease(project, owner)).id;
    return commit(...args);
  });
  try {
    expect((await addReview(late, owner, 'approve', undefined, late.round)).status).toBe('approved');
  } finally {
    spy.mockRestore();
  }
  expect(await ontologyStore.head(project)).toBe(head);
  const vote = await voteOnRelease(await getRelease(voteId), owner, 'yes');
  const published = await publishRelease(vote, owner);
  expect((await ontologyStore.at(project, published.version)).isDeclared(project.namespace + 'Venue')).toBe(false);
  expect((await advance(await getCR(late.id))).status).toBe('merged');
});

// A draft's default 0.1.0 used to become the predecessor of the first patch.
it('links to an actual prior release only from the second publication onwards', async () => {
  const ctx = await mergedPatch();
  const { project, owner } = ctx;
  const first = await publishRelease(await draftRelease(project, owner), owner);
  const meta = (await ontologyStore.at(project, first.version)).metadata();
  expect(meta.priorVersion).toBeUndefined();
  expect(meta.backwardCompatibleWith ?? []).toEqual([]);
  expect(meta.incompatibleWith ?? []).toEqual([]);
  const next = await proposeVenue(ctx);
  await addReview(next, owner, 'approve', undefined, next.round);
  const second = await publishRelease(await draftRelease(await getProject(project.id), owner), owner);
  expect((await ontologyStore.at(project, second.version)).metadata()).toMatchObject({
    priorVersion: first.versionIRI, backwardCompatibleWith: [first.versionIRI],
  });
});

// An automatic check after a competing merge used to leave the old level in review.
it('drops an inapplicable proposal’s results without changing the merged classification', async () => {
  const ctx = await mergedPatch();
  const first = await proposeVenue(ctx);
  const second = await proposeVenue(ctx);
  expect(second.classification?.level).toBe('minor');
  await addReview(first, ctx.owner, 'approve', undefined, first.round);
  const failed = await getCR(second.id);
  expect(failed.validation?.lint[0].code).toBe('change-not-applicable');
  expect(failed.classification).toBeUndefined();
  expect(failed.analysis).toBeUndefined();
  expect(failed.kgcl).toBeUndefined();
  expect(failed.diff).toBeUndefined();
  await triage(first);
  expect((await getCR(first.id)).classification?.level).toBe('minor');
});

// Publishing the earlier patch used to bypass the vote required by the new level.
it('requires a redraft if a late merge needs a release vote', async () => {
  const ctx = await mergedPatch();
  const { project, owner } = ctx;
  project.governance.releases.minor.vote = project.governance.releases.major.vote;
  await updateProject(project);
  const draft = await draftRelease(project, owner);
  const late = await proposeVenue(ctx);
  await addReview(late, owner, 'approve', undefined, late.round);
  const head = await ontologyStore.head(project);
  await expect(publishRelease(draft, owner)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/redraft/i) });
  expect(await ontologyStore.head(project)).toBe(head);
  expect(await draftRelease(project, owner)).toMatchObject({ status: 'voting', version: '0.1.0' });
});

// A pre-existing vote could already have been overtaken by a merge. It must neither publish nor block a fresh ballot.
it('redrafts a stale ballot under a new release id without carrying the votes over', async () => {
  const ctx = await mergedPatch();
  const { project, owner } = ctx;
  const patch = await draftRelease(project, owner);
  const late = await proposeVenue(ctx);
  await addReview(late, owner, 'approve', undefined, late.round);
  for (const level of ['patch', 'minor'] as const) {
    Object.assign(project.governance.releases[level], { vote: project.governance.releases.major.vote, autoMerge: false });
  }
  await updateProject(project);
  // Restore the ballot and its vote as they stood before upgrades started holding merges.
  await put('releases', { ...patch, status: 'voting' }, project.id);
  await put('votes', { id: randomUUID(), subjectType: 'release', subjectId: patch.id, userId: owner.id, choice: 'yes', at: patch.createdAt }, patch.id);
  await expect(publishRelease(patch, owner)).rejects.toMatchObject({ status: 409 });
  const fresh = await draftRelease(project, owner);
  expect(fresh.id).not.toBe(patch.id);
  expect(await releaseDetail(fresh)).toMatchObject({ status: 'voting', votes: [], version: '0.1.0' });
  expect(await releaseDetail(await getRelease(patch.id))).toMatchObject({ status: 'rejected', votes: [{ choice: 'yes' }] });
});

// A project created before seedVersionIRI existed has only the graph to identify its upstream version.
it.each([
  ['https://example.org/upstream/2.0.0', 'https://example.org/upstream/2.0.0'],
  ['https://example.org/venues/0.1.0', undefined],
  ['https://example.org/venues/0.0.1', undefined],
])('uses the legacy graph version %s only if it is a real predecessor', async (version, prior) => {
  const iri = 'https://example.org/venues#';
  const seed = OntologyGraph.empty({ iri, namespace: iri, prefix: 'vr', title: 'Venues', description: 'Venue register.' });
  setMetadata(seed, { versionIRI: version });
  const { project, owner, cr } = await setup(await seed.toTurtle());
  delete project.seedVersionIRI;
  await updateProject(project);
  await addReview(cr, owner, 'approve', undefined, cr.round);
  const published = await publishRelease(await draftRelease(project, owner), owner);
  const meta = (await ontologyStore.at(project, published.version)).metadata();
  expect(meta.priorVersion).toBe(prior);
  expect(meta.backwardCompatibleWith ?? []).toEqual(prior ? [prior] : []);
});

async function votingProject(hold?: boolean) {
  const ctx = await mergedPatch();
  const { project } = ctx;
  const policy = project.governance;
  if (hold === undefined) delete policy.automation.holdMergesDuringReleaseVote;
  else policy.automation.holdMergesDuringReleaseVote = hold;
  for (const level of ['patch', 'minor'] as const)
    Object.assign(policy.releases[level], { vote: policy.releases.major.vote, autoMerge: false });
  await updateProject(project);
  return ctx;
}

// A held merge used to spend the editor's budget and run validation before being refused.
it('holds merges by default even on old policies, without charging for a manual attempt', async () => {
  for (const t of listTemplates()) expect(t.automation.holdMergesDuringReleaseVote).toBe(true);
  const ctx = await votingProject();
  const { project, owner } = ctx;
  await draftRelease(project, owner);
  const late = await proposeVenue(ctx);
  const approved = await addReview(late, owner, 'approve', undefined, late.round);
  expect(approved.status).toBe('approved');
  const seq = approved.triageSeq;
  const max = triageBudget.max;
  try {
    triageBudget.max = 2; // The first patch already used one check.
    expect(triageBudgetAvailable(owner)).toBe(true);
    await expect(merge(approved, owner)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/policy/) });
    expect(triageBudgetAvailable(owner)).toBe(true);
    expect((await getCR(late.id)).triageSeq).toBe(seq);
  } finally {
    triageBudget.max = max;
  }
});

// Rejecting and redrafting in the same tick used to leave no opportunity to merge.
it('gives deferred changes a turn on the governance clock after a failed vote', async () => {
  const ctx = await votingProject(true);
  const { project, owner, cr } = ctx;
  expect(project.governance.automation.autoDraftRelease).toBe(true);
  const ballot = await draftRelease(project, owner);
  const late = await proposeVenue(ctx);
  expect((await addReview(late, owner, 'approve', undefined, late.round)).status).toBe('approved');
  await clock.withShift(30 * DAY_MS, async () => {
    await runTick();
    expect((await getRelease(ballot.id)).status).toBe('rejected');
    clock.advance(30 * DAY_MS);
    await runTick();
    expect((await getCR(late.id)).status).toBe('merged');
    expect((await listReleases(project.id)).filter((r) => r.status === 'voting')).toMatchObject([
      { version: '0.1.0', changeRequestIds: [cr.id, late.id] },
    ]);
  });
});

// A saved publication approval used to look like a failed save when its merge was held.
it('keeps publication approval and explains the hold when the vote opened after privacy review began', async () => {
  const ctx = await votingProject(true);
  const { project, owner } = ctx;
  const late = await proposeVenue(ctx);
  await put('changeRequests', { ...late, origin: { type: 'synthesis', useCaseIds: [] } }, project.id);
  const held = await addReview(await getCR(late.id), owner, 'approve', undefined, late.round);
  expect(held.heldForPublication).toBe(true);
  const { fingerprint } = await publicationPreview(held);
  await draftRelease(project, owner);
  const approved = await approvePublication(held, owner, fingerprint);
  expect(await detail(approved)).toMatchObject({ status: 'approved', privacyCleared: { fingerprint }, autoMergeBy: owner.id, mergeHold: expect.stringMatching(/policy/) });
  expect((await getCR(late.id)).privacyCleared?.fingerprint).toBe(fingerprint);
});

// An intervening merge invalidates even a passed vote, whether published by a person or the clock.
it('lets merges proceed with the hold off but never auto-publishes the old vote', async () => {
  const ctx = await votingProject(false);
  const { project, owner, cr } = ctx;
  const old = await voteOnRelease(await draftRelease(project, owner), owner, 'yes');
  expect((await releaseDetail(old)).governance.outcome).toBe('approved');
  const late = await proposeVenue(ctx);
  expect((await addReview(late, owner, 'approve', undefined, late.round)).status).toBe('merged');
  // The merge ends the old ballot at once, keeping its votes (it used to wait for the next clock tick).
  expect(await releaseDetail(await getRelease(old.id))).toMatchObject({
    status: 'rejected', votes: [{ choice: 'yes' }], governance: { next: expect.stringMatching(/redraft/i) },
  });
  await expect(publishRelease(old, owner)).rejects.toMatchObject({ status: 409 });
  project.governance.releases.patch.autoMerge = true;
  project.governance.releases.minor.autoMerge = true;
  await updateProject({ ...await getProject(project.id), governance: project.governance });
  expect((await getProject(project.id)).currentVersion).toBe('0.0.0');
  await releaseTick();
  const fresh = (await listReleases(project.id)).find((r) => r.status === 'voting')!;
  expect(fresh.id).not.toBe(old.id);
  expect(await releaseDetail(fresh)).toMatchObject({ votes: [], changeRequestIds: [cr.id, late.id] });
  expect(await voteOnRelease(fresh, owner, 'yes')).toMatchObject({ status: 'published', version: '0.1.0' });
});

// An automatic publication can be queued behind a merge after the clock checked the vote.
// Only a service test can put the merge exactly between the decision and the lock.
it('records a stale ballot instead of interrupting the clock when a merge wins the publish lock', async () => {
  const ctx = await votingProject(false);
  const { project, owner } = ctx;
  project.governance.changes.minor.autoMerge = false;
  await updateProject(project);
  const late = await proposeVenue(ctx);
  const approved = await addReview(late, owner, 'approve', undefined, late.round);
  const ballot = await voteOnRelease(await draftRelease(project, owner), owner, 'yes');
  project.governance.releases.patch.autoMerge = true;
  await updateProject(project);
  const lock = requests.withOntologyLocks;
  const spy = vi.spyOn(requests, 'withOntologyLocks').mockImplementationOnce(async (id, work) => {
    expect(id).toBe(project.id);
    expect((await merge(approved, owner)).status).toBe('merged');
    return lock(id, work);
  });
  try {
    await releaseTick();
    expect(spy).toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
  expect(await getRelease(ballot.id)).toMatchObject({ status: 'rejected', approval: { next: expect.stringMatching(/redraft/i) } });
  expect((await getProject(project.id)).currentVersion).toBe('0.0.0');
});
