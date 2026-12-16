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
  return { project, requests, merge };
}

async function draftPatch(page: Page, id: string, notes?: string) {
  await page.goto(`/o/${id}/releases`);
  await page.getByRole('button', { name: 'Draft release', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Draft a release' });
  if (notes) await dialog.getByLabel('Release notes').fill(notes);
  await dialog.getByRole('button', { name: 'Draft v0.0.1' }).click();
  await expect(page).toHaveURL(/\/releases\/rel_/);
  return page.url().split('/').pop()!;
}

async function publish(page: Page) {
  await page.getByRole('button', { name: 'Publish v0.0.1' }).click();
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
test('publishing a draft includes late merges in the version, notes and released requests', async ({ page }) => {
  const { project, requests, merge } = await setup(page, [patch, venue]);
  const id = await draftPatch(page, project.id);
  await merge(requests[1].id);
  await publish(page);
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
test('a release vote keeps later changes out until the voted version is published', async ({ page, consoleGuard }) => {
  const { project, requests: [first, second], merge } = await setup(page, [patch, venue], true);
  const id = await draftPatch(page, project.id);
  const releaseUrl = page.url();
  await expect(page.getByRole('group', { name: 'Release status' })).toContainText('Voting');
  await page.goto(`/o/${project.id}/changes/${second.id}`);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 409/);
  const response = page.waitForResponse((r) => r.url().endsWith(`/${second.id}/merge`));
  await page.getByRole('button', { name: 'Merge into working draft' }).click();
  expect((await response).status()).toBe(409);
  await expect(page.getByText(/Release 0\.0\.1 has a vote pending/)).toBeVisible();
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
