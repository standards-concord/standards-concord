import type { APIResponse, Page } from '@playwright/test';
import { test, expect, signIn, uniq } from './fixtures';

const patch = { op: 'setMetadata', set: { description: 'A register of local venues.' } };
const venue = { op: 'addClass', localName: 'Venue', label: 'venue', definition: 'A place where events take place.' };

async function json(response: APIResponse) {
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

// Give the steward approved requests that can be merged in a chosen order.
async function setup(page: Page, edits: (typeof patch | typeof venue)[], vote = false) {
  await signIn(page, { name: `Version steward ${uniq()}`, role: 'steward' });
  const steward = await page.context().cookies();
  const project = await json(await page.request.post('/api/ontologies', { data: {
    title: `Venue register ${uniq()}`, prefix: `vr${uniq()}`, description: 'Local venues.', governanceTemplate: 'steward-led',
  } }));
  const policy = project.governance;
  for (const level of ['patch', 'minor']) {
    Object.assign(policy.changes[level], { minApprovals: 1, reviewPeriodDays: 0, autoMerge: false });
  }
  policy.automation.autoDraftRelease = false;
  if (vote) Object.assign(policy.releases.patch, { vote: policy.releases.major.vote, autoMerge: false });
  await json(await page.request.put(`/api/ontologies/${project.id}/governance`, { data: { policy } }));

  await signIn(page, { name: `Venue author ${uniq()}`, role: 'contributor' });
  const contributor = await page.context().cookies();
  const requests = [];
  for (const edit of edits) {
    requests.push(await json(await page.request.post(`/api/ontologies/${project.id}/change-requests`, { data: {
      title: edit.op === 'setMetadata' ? 'Clarify scope' : 'Add venues', submit: true, ops: [edit],
    } })));
  }
  await page.context().clearCookies();
  await page.context().addCookies(steward);
  for (const cr of requests) {
    const approved = await json(await page.request.post(`/api/change-requests/${cr.id}/reviews`, { data: { decision: 'approve', round: cr.round } }));
    expect(approved.status).toBe('approved');
  }
  const merge = async (id: string) => expect((await json(await page.request.post(`/api/change-requests/${id}/merge`))).status).toBe('merged');
  await merge(requests[0].id);
  return { project, requests, merge, contributor, steward };
}

async function draftPatch(page: Page, id: string, notes?: string) {
  await page.goto(`/o/${id}/releases`);
  await page.getByRole('button', { name: 'Draft release', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Draft a release' });
  if (notes) await dialog.getByLabel('Release notes').fill(notes);
  await dialog.getByRole('button', { name: 'Draft v0.0.1' }).click();
  await expect(page).toHaveURL(/\/releases\/rel_/);
  // Finish reading this draft before a test introduces a late merge in another session.
  await expect(page.getByRole('group', { name: 'Release status' })).toContainText('v0.0.1');
  return page.url().split('/').pop()!;
}

async function publish(page: Page, version = '0.0.1') {
  await page.getByRole('button', { name: `Publish v${version}` }).click();
  await expect(page.getByRole('group', { name: 'Release status' })).toContainText('Published', { timeout: 30_000 });
}

// A conflicting merge used to leave the old level and edits beside the failure.
test('a request that no longer applies loses its previous check results and approval', async ({ page }) => {
  const { project, requests: [, second] } = await setup(page, [venue, venue]);
  await page.goto(`/o/${project.id}/changes/${second.id}`);
  const level = page.getByRole('button', { name: /^Level: / });
  await expect(level).toHaveAccessibleName(/^Level: minor/);
  await page.getByRole('button', { name: 'Merge into working draft' }).click();
  await expect(page.getByRole('button', { name: /^Status: Needs work/ })).toBeVisible();
  const failed = await json(await page.request.get(`/api/change-requests/${second.id}`));
  expect(failed.validation.lint[0].code).toBe('change-not-applicable');
  for (const key of ['classification', 'diff', 'kgcl', 'analysis']) {
    expect(second).toHaveProperty(key);
    expect(failed[key], key).toBeUndefined();
  }
  expect(failed.approvedAs).toBeUndefined();
  await expect(level).toHaveCount(0);
});

// A late merge used to appear in the graph under the patch number and count again next time.
test('publishing a draft includes late merges in the version, notes and released requests', async ({ page, consoleGuard }) => {
  const { project, requests, merge } = await setup(page, [patch, venue]);
  const id = await draftPatch(page, project.id);
  await merge(requests[1].id);
  // A tab left open during a merge used to publish a different number from the one clicked.
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 409/);
  const response = page.waitForResponse((r) => r.url().endsWith(`/${id}/publish`));
  await page.getByRole('button', { name: 'Publish v0.0.1' }).click();
  expect((await response).status()).toBe(409);
  await expect(page.getByRole('button', { name: 'Publish v0.1.0' })).toBeVisible();
  // Even a fresh read used to offer the old patch number.
  await page.reload();
  await expect(page.getByRole('group', { name: 'Release status' })).toContainText('v0.1.0');
  await expect(page.getByRole('heading', { name: 'Included changes (2)' })).toBeVisible();
  await publish(page, '0.1.0');
  const release = await json(await page.request.get(`/api/releases/${id}`));
  expect(release.version).toBe('0.1.0');
  expect(release.level).toBe('minor');
  expect(release.versionIRI).toBe(`${project.ontologyIRI}/0.1.0`);
  expect(release.changeRequestIds).toEqual(requests.map((c) => c.id));
  expect(release.notes).toContain('Add venues');
  await expect(page.getByRole('heading', { name: 'Included changes (2)' })).toBeVisible();
  for (const cr of requests) {
    expect(await json(await page.request.get(`/api/change-requests/${cr.id}`))).toMatchObject({ status: 'released', releaseId: id });
  }
  const graph = await page.request.get(`/def/${project.slug}/0.1.0.ttl`);
  expect(graph.ok()).toBeTruthy();
  expect(await graph.text()).toContain(':Venue a owl:Class');
});

// A late merge used to go out under notes the steward had written for a different set of changes.
test('a steward can review their own notes before publishing a changed draft', async ({ page, consoleGuard }) => {
  const { project, requests, merge } = await setup(page, [patch, venue]);
  const notes = 'Clarifies the scope of the register.';
  const id = await draftPatch(page, project.id, notes);
  await merge(requests[1].id);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 409/);
  const response = page.waitForResponse((r) => r.url().endsWith(`/${id}/publish`));
  await page.getByRole('button', { name: 'Publish v0.0.1' }).click();
  expect((await response).status()).toBe(409);
  await expect(page.getByText(/Redraft the release and review your release notes/)).toBeVisible();
  expect(await json(await page.request.get(`/api/releases/${id}`))).toMatchObject({ status: 'draft', notes });
});

// A merge during voting used to slip unvoted changes into the published graph.
test('a release vote keeps later changes out until the voted version is published', async ({ page }) => {
  const { project, requests: [first, second], merge } = await setup(page, [patch, venue], true);
  const id = await draftPatch(page, project.id);
  const releaseUrl = page.url();
  await expect(page.getByRole('group', { name: 'Release status' })).toContainText('Voting');
  const hold = page.getByText(/This ontology’s policy holds merges/);
  await expect(hold).toBeVisible();
  await expect(hold.getByRole('link', { name: 'Governance' })).toHaveAttribute('href', `/o/${project.id}/governance`);
  await page.goto(`/o/${project.id}/changes/${second.id}`);
  // The hold is now shown before clicking. A direct request must still be refused.
  await expect(page.getByRole('button', { name: 'Merge into working draft' })).toBeDisabled();
  await expect(hold).toBeVisible();
  await expect(hold.getByRole('link', { name: 'Governance' })).toHaveAttribute('href', `/o/${project.id}/governance`);
  const response = await page.request.post(`/api/change-requests/${second.id}/merge`);
  expect(response.status()).toBe(409);
  expect((await response.json()).error).toMatch(/release 0\.0\.1/i);
  await page.goto(releaseUrl);
  await page.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Release status' })).toContainText('Approved');
  await publish(page);
  expect((await json(await page.request.get(`/api/releases/${id}`))).changeRequestIds).toEqual([first.id]);
  const graph = await page.request.get(`/def/${project.slug}/0.0.1.ttl`);
  expect(graph.ok()).toBeTruthy();
  expect(await graph.text()).not.toContain('owl:Class');
  await merge(second.id);
});

// A first patch used to claim compatibility with the draft placeholder 0.1.0.
test('a first patch has no previous version or compatibility links', async ({ page }) => {
  const { project } = await setup(page, [patch]);
  await draftPatch(page, project.id);
  await publish(page);
  await page.goto(`/o/${project.id}/source?format=turtle&ref=0.0.1`);
  const source = page.getByTestId('source-code');
  await expect(source).toContainText('owl:versionIRI');
  const turtle = await source.innerText();
  expect(turtle).toContain(`${project.ontologyIRI}/0.0.1`);
  expect(turtle).not.toMatch(/owl:(priorVersion|backwardCompatibleWith|incompatibleWith)/);
});

// A contributor must not be able to lift the hold, merge or publish.
test('a contributor can read the merge policy but cannot change it, merge or publish during a vote', async ({ page }) => {
  const { project, requests: [, second], contributor } = await setup(page, [patch, venue], true);
  const id = await draftPatch(page, project.id);
  await page.context().clearCookies();
  await page.context().addCookies(contributor);
  await page.reload();
  await expect(page.getByRole('group', { name: 'Release status' })).toContainText('Voting');
  await expect(page.getByRole('button', { name: 'Publish v0.0.1' })).toBeDisabled();
  expect((await page.request.post(`/api/releases/${id}/publish`)).status()).toBe(403);
  await page.goto(`/o/${project.id}/changes/${second.id}`);
  await expect(page.getByRole('button', { name: 'Merge into working draft' })).toBeDisabled();
  expect((await page.request.post(`/api/change-requests/${second.id}/merge`)).status()).toBe(403);
  await page.goto(`/o/${project.id}/governance`);
  await page.getByRole('button', { name: 'Ownership, oversight and automation' }).click();
  await expect(page.getByText('On: hold merges during a release vote')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit policy' })).toHaveCount(0);
  await expect(page.getByRole('switch', { name: /Hold merges/ })).toHaveCount(0);
  project.governance.automation.holdMergesDuringReleaseVote = false;
  expect((await page.request.put(`/api/ontologies/${project.id}/governance`, { data: { policy: project.governance } })).status()).toBe(403);
});

// With no hold, a merge must start a fresh decision instead of carrying the old approval forward.
test('the steward can turn off the hold and redraft after a merge changes a voted release', async ({ page }) => {
  const { project, requests: [, second] } = await setup(page, [patch, venue], true);
  project.governance.releases.minor = project.governance.releases.patch;
  await json(await page.request.put(`/api/ontologies/${project.id}/governance`, { data: { policy: project.governance } }));
  const old = await draftPatch(page, project.id);
  const url = page.url();
  await page.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Release status' })).toContainText('Approved');
  await page.getByText(/This ontology’s policy holds merges/).getByRole('link', { name: 'Governance' }).click();
  await page.getByRole('button', { name: 'Edit policy' }).click();
  await page.getByRole('button', { name: 'Ownership, oversight and automation' }).click();
  const hold = page.getByRole('switch', { name: 'Hold merges during a release vote' });
  await expect(hold).toBeChecked();
  await hold.click();
  await page.getByRole('button', { name: 'Save policy' }).first().click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await page.goto(`/o/${project.id}/changes/${second.id}`);
  await page.getByRole('button', { name: 'Merge into working draft' }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
  await page.goto(url);
  // The merge ends the ballot at once, keeping its votes; it used to stay open until the governance clock next ran.
  await expect(page.getByRole('group', { name: 'Release status' })).toContainText('Rejected');
  await expect(page.getByText(/Redraft the release for a fresh decision/)).toBeVisible();
  expect((await page.request.post(`/api/releases/${old}/publish`)).status()).toBe(409);
  await page.goto(`/o/${project.id}/releases`);
  await page.getByRole('button', { name: 'Draft release', exact: true }).click();
  await page.getByRole('button', { name: 'Draft v0.1.0' }).click();
  await expect(page.getByRole('group', { name: 'Release status' })).toContainText('Voting');
  const fresh = page.url().split('/').pop();
  expect(fresh).not.toBe(old);
  expect((await json(await page.request.get(`/api/releases/${fresh}`))).votes).toEqual([]);
  expect(await json(await page.request.get(`/api/releases/${old}`))).toMatchObject({ status: 'rejected', votes: [{ choice: 'yes' }] });
});

// Auto-drafting used to replace a failed ballot before a deferred merge ever got a turn.
test('after a failed vote the governance clock merges waiting changes before the next vote', async ({ page }) => {
  const { project, requests: [, second] } = await setup(page, [patch, venue], true);
  const old = await draftPatch(page, project.id);
  const policy = project.governance;
  policy.automation.autoDraftRelease = true;
  policy.changes.minor.autoMerge = true;
  policy.releases.minor = policy.releases.patch;
  await json(await page.request.put(`/api/ontologies/${project.id}/governance`, { data: { policy } }));
  // The clock is shared by every spec, so move it only as far as the 5-day ballot needs, then by one tick.
  const tick = (advanceDays: number) => page.request.post('/api/simulation/clock', { data: { advanceDays } }).then(json);
  await tick(6);
  expect((await json(await page.request.get(`/api/releases/${old}`))).status).toBe('rejected');
  await tick(0.01);
  await page.goto(`/o/${project.id}/changes/${second.id}`);
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
  await page.goto(`/o/${project.id}/releases`);
  const current = page.getByRole('region', { name: 'In progress' });
  await expect(current).toContainText('v0.1.0');
  await expect(current).toContainText('2 changes');
});

// Approval used to be saved but shown as a failed action if a vote held the follow-up merge.
test('publication approval succeeds and explains why the request is waiting to merge', async ({ page }) => {
  const { project, contributor, steward } = await setup(page, [patch], true);
  await page.context().clearCookies();
  await page.context().addCookies(contributor);
  const base = `/api/ontologies/${project.id}`;
  const { useCaseId } = await json(await page.request.post(`${base}/interviews`, { data: {} }));
  const uc = `/api/use-cases/${useCaseId}`;
  await json(await page.request.patch(uc, { data: {
    sections: { name: 'Finding venues' }, terms: [{ label: 'venue', kind: 'class', definition: 'Where events take place.' }],
  } }));
  await json(await page.request.post(`${uc}/visibility`, { data: { visibility: 'public' } }));
  await json(await page.request.post(`${uc}/submit`));
  const cr = await json(await page.request.post(`${base}/synthesise`, { data: { useCaseIds: [useCaseId] } }));
  const path = `/api/change-requests/${cr.id}`;
  const { round } = await json(await page.request.post(`${path}/submit`));
  await page.context().clearCookies();
  await page.context().addCookies(steward);
  await json(await page.request.post(`${path}/reviews`, { data: { decision: 'approve', round } }));
  expect((await json(await page.request.post(`${path}/merge`))).heldForPublication).toBe(true);
  await draftPatch(page, project.id);
  await page.goto(`/o/${project.id}/changes/${cr.id}`);
  await page.getByRole('button', { name: 'Approve exactly this for publishing' }).click();
  await expect(page.getByTestId('publication-approved')).toContainText('Approved by');
  await expect(page.getByRole('button', { name: /^Status: Approved/ })).toBeVisible();
  await expect(page.getByText(/This ontology’s policy holds merges/)).toBeVisible();
});
