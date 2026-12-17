import type { APIResponse, BrowserContext, Page } from '@playwright/test';
import { test, expect, signIn, uniq } from './fixtures';

/**
 * Change and release levels follow what the reasoner entails. Two edits the rules each call minor (a new class
 * Venue under Place, and the existing Person placed under Venue) make Person a subclass of Place: data about
 * people is now also data about places. They used to be classified minor, and released as a minor version.
 */

async function json(response: APIResponse) {
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

// An ontology of its own at 0.1.0 (Agent, Person under Agent, Place), with one approval for any level and no votes.
async function setup(page: Page) {
  await signIn(page, { name: `Entailment steward ${uniq()}`, role: 'steward' });
  const steward = await page.context().cookies();
  const project = await json(await page.request.post('/api/ontologies', { data: {
    title: `People and places ${uniq()}`, prefix: `pp${uniq()}`, description: 'People and the places they meet.', governanceTemplate: 'steward-led',
  } }));
  const policy = project.governance;
  for (const level of ['patch', 'minor', 'major']) {
    Object.assign(policy.changes[level], { minApprovals: 1, reviewPeriodDays: 0, autoMerge: false, vote: undefined });
    Object.assign(policy.releases[level], { vote: undefined, autoMerge: false });
  }
  policy.automation.autoDraftRelease = false;
  await json(await page.request.put(`/api/ontologies/${project.id}/governance`, { data: { policy } }));
  const ns: string = project.namespace;
  await signIn(page, { name: `Entailment author ${uniq()}`, role: 'contributor' });
  const contributor = await page.context().cookies();
  const propose = async (title: string, ops: unknown[]) => await json(await page.request.post(`/api/ontologies/${project.id}/change-requests`, { data: { title, submit: true, ops } }));
  const base = await propose('People and places', [
    { op: 'addClass', localName: 'Agent', label: 'agent', definition: 'Something that can act.' },
    { op: 'addClass', localName: 'Person', label: 'person', definition: 'An agent that is a human being.', subClassOf: [`${ns}Agent`] },
    { op: 'addClass', localName: 'Place', label: 'place', definition: 'A location in space.' },
  ]);
  await as(page, steward);
  await json(await page.request.post(`/api/change-requests/${base.id}/reviews`, { data: { decision: 'approve', round: base.round } }));
  await json(await page.request.post(`/api/change-requests/${base.id}/merge`));
  const first = await json(await page.request.post(`/api/ontologies/${project.id}/releases`, { data: {} }));
  expect((await json(await page.request.post(`/api/releases/${first.id}/publish`, { data: { expectedVersion: '0.1.0' } }))).version).toBe('0.1.0');

  await as(page, contributor);
  const cr = await propose('Venues for people', [
    { op: 'addClass', localName: 'Venue', label: 'venue', definition: 'A place where people meet.', subClassOf: [`${ns}Place`] },
    { op: 'setSuperClasses', iri: `${ns}Person`, superClasses: [`${ns}Agent`, `${ns}Venue`] },
  ]);
  return { project, cr, steward, contributor };
}

type Cookies = Awaited<ReturnType<BrowserContext['cookies']>>;
async function as(page: Page, cookies: Cookies) {
  await page.context().clearCookies();
  await page.context().addCookies(cookies);
}

test('a change that makes an existing class a subclass of another is major, and the author sees why but cannot merge it', async ({ page }) => {
  const { project, cr } = await setup(page);
  await page.goto(`/o/${project.id}/changes/${cr.id}`);
  const level = page.getByRole('button', { name: /^Level: major/ });
  await expect(level).toBeVisible();
  await level.click();
  const why = page.getByRole('dialog', { name: /^Level: / });
  await expect(why.getByText(/checked against what the reasoner entails before and after the change/)).toBeVisible();
  await expect(why.getByText(/:Person is now entailed to be a subclass of .*:Place, which it was not before this change, through .*:Venue/)).toBeVisible();
  await expect(why.getByText('entailment-added')).toBeVisible();
  await page.keyboard.press('Escape');
  // A contributor can't merge it, from the page or the API.
  await expect(page.getByRole('button', { name: 'Merge into working draft' })).toHaveCount(0);
  expect((await page.request.post(`/api/change-requests/${cr.id}/merge`)).status()).toBe(403);
});

test('the steward merges it and the next release is a major version, as the draft dialog says before drafting', async ({ page }) => {
  const { project, cr, steward } = await setup(page);
  await as(page, steward);
  await json(await page.request.post(`/api/change-requests/${cr.id}/reviews`, { data: { decision: 'approve', round: cr.round } }));
  await page.goto(`/o/${project.id}/changes/${cr.id}`);
  await page.getByRole('button', { name: 'Merge into working draft' }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();

  await page.goto(`/o/${project.id}/releases`);
  await page.getByRole('button', { name: 'Draft release', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Draft a release' });
  await expect(dialog.getByText('v1.0.0', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Draft v1.0.0' }).click();
  await expect(page).toHaveURL(/\/releases\/rel_/);
  const status = page.getByRole('group', { name: 'Release status' });
  await expect(status).toContainText('v1.0.0');
  await expect(status).toContainText('Major');
  await page.getByRole('button', { name: 'Publish v1.0.0' }).click();
  await expect(status).toContainText('Published', { timeout: 30_000 });
  const turtle = await (await page.request.get(`/def/${project.slug}/1.0.0.ttl`)).text();
  expect(turtle).toContain('owl:incompatibleWith');
});

test('a contributor sees the level of the next release but cannot draft or publish it', async ({ page, consoleGuard }) => {
  const { project, cr, steward, contributor } = await setup(page);
  await as(page, steward);
  await json(await page.request.post(`/api/change-requests/${cr.id}/reviews`, { data: { decision: 'approve', round: cr.round } }));
  await json(await page.request.post(`/api/change-requests/${cr.id}/merge`));
  await as(page, contributor);
  const plan = await json(await page.request.get(`/api/ontologies/${project.id}/releases/next`));
  expect(plan).toMatchObject({ level: 'major', changesLevel: 'major', version: '1.0.0' });
  await page.goto(`/o/${project.id}/releases`);
  await page.getByRole('button', { name: 'Draft release', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Draft a release' });
  await expect(dialog.getByRole('button', { name: 'Draft v1.0.0' })).toBeVisible();
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 403/);
  await dialog.getByRole('button', { name: 'Draft v1.0.0' }).click();
  await expect(dialog.getByText(/^Only .* can draft a release/)).toBeVisible();
  expect((await page.request.post(`/api/ontologies/${project.id}/releases`, { data: {} })).status()).toBe(403);
});

// When the plan fails, the dialog falls back to the changes' own level and still drafts; the server compares then.
test('the draft dialog still drafts when the plan of the next release cannot be worked out', async ({ page, consoleGuard }) => {
  const { project, steward, contributor } = await setup(page);
  const ns: string = project.namespace;
  await as(page, contributor);
  const halls = await json(await page.request.post(`/api/ontologies/${project.id}/change-requests`, { data: { title: 'Halls', submit: true, ops: [
    { op: 'addClass', localName: 'Hall', label: 'hall', definition: 'A large room for meetings.', subClassOf: [`${ns}Place`] },
  ] } }));
  await as(page, steward);
  await json(await page.request.post(`/api/change-requests/${halls.id}/reviews`, { data: { decision: 'approve', round: halls.round } }));
  await json(await page.request.post(`/api/change-requests/${halls.id}/merge`));

  await page.route('**/api/ontologies/*/releases/next', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The reasoner is unavailable' }) }));
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 500/);
  await page.goto(`/o/${project.id}/releases`);
  await page.getByRole('button', { name: 'Draft release', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Draft a release' });
  await expect(dialog.getByRole('note')).toHaveText(/could not be asked what these changes entail/);
  await dialog.getByRole('button', { name: 'Draft v0.2.0' }).click();
  await expect(page).toHaveURL(/\/releases\/rel_/);
  const status = page.getByRole('group', { name: 'Release status' });
  await expect(status).toContainText('v0.2.0');
  await expect(status).toContainText('Minor');
});
