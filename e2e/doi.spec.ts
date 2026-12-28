import type { APIResponse, Page } from '@playwright/test';
import { test, expect, settle, signIn, uniq } from './fixtures';

/**
 * DOIs through Zenodo: an owner whose ontology has a home on GitHub is shown how to switch the repository on at
 * Zenodo, says they did, and from then on each version's DOI is found and shown on the version's page, in the app
 * and in public. The stand-in (e2e/github-stub.mjs) plays GitHub and DataCite, where Zenodo registers its DOIs.
 */
const STUB = `http://localhost:${process.env.E2E_GITHUB_STUB_PORT ?? 8799}`;

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()}: ${response.status()} ${await response.text()}`).toBeTruthy();
  return await response.json();
}

/** A new ontology of the signed-in owner's, with merges needing nobody else, and a home on GitHub. */
async function ontologyWithHome(page: Page) {
  const o = await json(await page.request.post('/api/ontologies', { data: { title: `Plots ${uniq()}`, prefix: `do${uniq()}`.replace(/[^a-z0-9]/g, ''), description: 'Who rents which plot.', governanceTemplate: 'steward-led' } }));
  const policy = structuredClone(o.governance);
  for (const level of ['patch', 'minor', 'major']) {
    Object.assign(policy.changes[level], { approverRoles: ['owner'], minApprovals: 0, reviewPeriodDays: 0, autoMerge: false });
    delete policy.changes[level].vote;
  }
  Object.assign(policy.automation, { autoDraftRelease: false, appAutopilot: false });
  await json(await page.request.put(`/api/ontologies/${o.id}/governance`, { data: { policy } }));
  const org = `plot-society-${uniq()}`;
  await page.request.post(`${STUB}/__app/next-install`, { data: { repos: [], account: { login: org, type: 'Organization' } } });
  const { url } = await json(await page.request.post(`/api/ontologies/${o.id}/github/connect`, { data: { mode: 'new', name: o.slug } }));
  await page.goto(url);
  await expect(page).toHaveURL(new RegExp(`/o/${o.id}\\?github=connected`));
  return { ...o, repo: `${org}/${o.slug}` } as { id: string; slug: string; repo: string };
}

async function publishVersion(page: Page, ontologyId: string) {
  const cr = await json(await page.request.post(`/api/ontologies/${ontologyId}/change-requests`, { data: { title: 'Add plots', description: 'Plots.', submit: true, ops: [{ op: 'addClass', localName: 'Plot', label: 'plot', definition: 'A piece of land someone rents.' }] } }));
  await json(await page.request.post(`/api/change-requests/${cr.id}/merge`));
  const draft = await json(await page.request.post(`/api/ontologies/${ontologyId}/releases`, { data: { notes: 'Plots.' } }));
  return (await json(await page.request.post(`/api/releases/${draft.id}/publish`, { data: {} }))) as { id: string; version: string };
}

const details = async (page: Page, id: string) => {
  await page.goto(`/o/${id}`);
  await settle(page);
  const button = page.getByRole('button', { name: /Ontology details/ });
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
  return page.getByRole('group', { name: 'DOIs' });
};

test('an owner switches DOIs on, and each new version’s DOI appears on its page, in the app and in public', async ({ page }) => {
  await signIn(page, { name: `DOI owner ${uniq()}`, role: 'steward' });
  const o = await ontologyWithHome(page);
  let row = await details(page, o.id);
  await expect(row).toContainText('Not set up.');
  await row.getByRole('button', { name: 'Get a DOI' }).click();
  const d = page.getByRole('dialog', { name: 'Get a DOI from Zenodo' });
  await expect(d.getByRole('link', { name: 'Open Zenodo’s GitHub page' })).toHaveAttribute('href', 'https://zenodo.org/account/settings/github/');
  await expect(d).toContainText(o.repo);
  await d.getByRole('button', { name: 'I’ve switched it on' }).click();
  await expect(row).toContainText('On: the next version you publish gets a DOI from Zenodo.');

  // A version is published; Zenodo archives its GitHub release and registers a DOI.
  const release = await publishVersion(page, o.id);
  const minted = await json(await page.request.post(`${STUB}/__datacite/mint`, { data: { repo: o.repo, version: release.version } }));
  row = await details(page, o.id);
  await row.getByRole('button', { name: 'Look for new DOIs' }).click();
  await expect(row.getByRole('status')).toHaveText('Found a new DOI.');
  await expect(row.getByRole('link', { name: minted.conceptDoi })).toHaveAttribute('href', `https://doi.org/${minted.conceptDoi}`);

  await page.goto(`/o/${o.id}/releases/${release.id}`);
  const doi = page.getByRole('group', { name: 'This version’s DOI' });
  await expect(doi.getByRole('link', { name: minted.doi })).toHaveAttribute('href', `https://doi.org/${minted.doi}`);

  // In public, the citation carries it.
  await page.context().clearCookies();
  await page.goto(`/def/${o.slug}/${release.version}#tab-download`);
  await expect(page.getByRole('link', { name: minted.doi })).toBeVisible();
});

test('an owner adds a DOI by hand; a contributor sees DOIs but can’t switch them on or add one', async ({ page, browser, consoleGuard }) => {
  // The DOI that isn't one is refused on purpose.
  consoleGuard.allow(/status of 400/);
  await signIn(page, { name: `DOI owner ${uniq()}`, role: 'steward' });
  const o = await ontologyWithHome(page);
  const release = await publishVersion(page, o.id);
  await page.goto(`/o/${o.id}/releases/${release.id}`);
  const doi = page.getByRole('group', { name: 'This version’s DOI' });
  await doi.getByRole('button', { name: 'Add a DOI by hand' }).click();
  await doi.getByRole('textbox', { name: 'DOI' }).fill('https://doi.org/10.5281/zenodo.555');
  await doi.getByRole('button', { name: 'Save' }).click();
  await expect(doi).toContainText('DOI: 10.5281/zenodo.555 (added by hand)');
  // Something that isn't a DOI is refused with how one looks; Remove takes it away again.
  await doi.getByRole('button', { name: 'Change' }).click();
  await doi.getByRole('textbox', { name: 'DOI' }).fill('zenodo 555');
  await doi.getByRole('button', { name: 'Save' }).click();
  await expect(doi.getByText('A DOI looks like 10.5281/zenodo.1234567.')).toBeVisible();
  await doi.getByRole('button', { name: 'Remove' }).click();
  await expect(doi.getByRole('button', { name: 'Add a DOI by hand' })).toBeVisible();
  await doi.getByRole('button', { name: 'Add a DOI by hand' }).click();
  await doi.getByRole('textbox', { name: 'DOI' }).fill('10.5281/zenodo.555');
  await doi.getByRole('button', { name: 'Save' }).click();
  await expect(doi).toContainText('DOI: 10.5281/zenodo.555 (added by hand)');

  // Turned on, then off again from the details.
  await json(await page.request.put(`/api/ontologies/${o.id}/zenodo`, { data: { on: true } }));
  const row = await details(page, o.id);
  await row.getByRole('button', { name: 'Turn off' }).click();
  await expect(row).toContainText('Not set up.');

  const other = await browser.newPage();
  try {
    await signIn(other, { name: `DOI reader ${uniq()}`, role: 'contributor' });
    await other.goto(`/o/${o.id}/releases/${release.id}`);
    const seen = other.getByRole('group', { name: 'This version’s DOI' });
    await expect(seen.getByRole('link', { name: '10.5281/zenodo.555' })).toBeVisible();
    await expect(seen.getByRole('button')).toHaveCount(0);
    const row = await details(other, o.id);
    await expect(other.getByText('Created', { exact: true })).toBeVisible();
    await expect(row).toHaveCount(0);
    expect((await other.request.put(`/api/ontologies/${o.id}/zenodo`, { data: { on: true } })).status()).toBe(403);
    expect((await other.request.put(`/api/ontologies/${o.id}/releases/${release.id}/doi`, { data: { doi: '10.5281/zenodo.9' } })).status()).toBe(403);
  } finally {
    await other.close();
  }
});
