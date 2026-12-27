import { createHmac } from 'node:crypto';
import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect, settle, signIn, uniq } from './fixtures';

/**
 * A home on GitHub for an ontology, through the "Concord publishing" app: an owner picks a new repository's name,
 * chooses the account on GitHub's install page (the stand-in in e2e/github-stub.mjs sends the browser straight
 * back), and Concord creates the repository there with only a placeholder README, which the first release replaces.
 * Someone who doesn't own the ontology isn't offered it, and the server refuses them too.
 */
const STUB = `http://localhost:${process.env.E2E_GITHUB_STUB_PORT ?? 8799}`;

interface StubRepo { id: string; full_name: string; description?: string; private?: boolean; files: Record<string, Record<string, string>> }
const stubRepos = async (request: APIRequestContext) => ((await (await request.get(`${STUB}/__app`)).json()) as { repos: StubRepo[] }).repos;
const nextInstall = (request: APIRequestContext, account: string, repos: string[] = [], empty: string[] = []) => request.post(`${STUB}/__app/next-install`, { data: { repos, empty, account: { login: account, type: 'Organization' } } });
// The test-only secret playwright.config.ts gives the server (GITHUB_PUBLISH_APP_WEBHOOK_SECRET).
const WEBHOOK_SECRET = 'e2e-only-github-publish-webhook-secret';

async function newOntology(page: Page, title: string) {
  const res = await page.request.post('/api/ontologies', { data: { title, description: 'Who rents which allotment plot.', prefix: `gh${uniq()}`.replace(/[^a-z0-9]/g, '') } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as { id: string; slug: string };
}

async function openDetails(page: Page, id: string) {
  await page.goto(`/o/${id}`);
  await settle(page);
  const details = page.getByRole('button', { name: /Ontology details/ });
  if ((await details.getAttribute('aria-expanded')) !== 'true') await details.click();
}

test('an owner gives an ontology a new repository on GitHub, and sees it there', async ({ page, consoleGuard }) => {
  // The name with a space is refused on purpose.
  consoleGuard.allow(/status of 400/);
  await signIn(page, { name: `Plot keeper ${uniq()}`, role: 'steward' });
  const title = `Allotment plots ${uniq()}`;
  const o = await newOntology(page, title);
  const org = `plot-society-${uniq()}`.toLowerCase();
  await nextInstall(page.request, org);
  await openDetails(page, o.id);
  await expect(page.getByText('Not on GitHub yet.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Give it a home on GitHub' }).click();

  const d = page.getByRole('dialog', { name: 'Give it a home on GitHub' });
  await expect(d.getByRole('radio', { name: 'A new repository, made for it' })).toBeChecked();
  await expect(d.getByRole('link', { name: 'make a free organisation on GitHub' })).toHaveAttribute('href', /\/account\/organizations\/new\?plan=free$/);
  const name = d.getByRole('textbox', { name: 'Repository name' });
  await expect(name).toHaveValue(o.slug);
  await name.fill('plots vocabulary');
  await d.getByRole('button', { name: 'Continue on GitHub' }).click();
  await expect(d.getByText('A repository name can have letters, digits, ., - and _ only.')).toBeVisible();
  const repo = `plots-${uniq()}`.toLowerCase();
  await name.fill(repo);
  await d.getByRole('button', { name: 'Continue on GitHub' }).click();

  // Installed on GitHub and straight back, with the repository made in the chosen organisation.
  await expect(page).toHaveURL(new RegExp(`/o/${o.id}\\?github=connected`));
  await expect(page.getByRole('status').filter({ hasText: 'It has a home on GitHub now.' })).toBeVisible();
  await expect(page.getByRole('link', { name: `github.com/${org}/${repo}` })).toHaveAttribute('href', `https://github.com/${org}/${repo}`);
  await expect(page.getByRole('status', { name: 'How publishing to GitHub is going' })).toContainText('Each version is published there once it’s released.');
  const made = (await stubRepos(page.request)).find((r) => r.full_name === `${org}/${repo}`);
  expect(made).toMatchObject({ description: title, private: false });
  expect(Object.keys(made!.files.main)).toEqual(['README.md']);
  expect(made!.files.main['README.md']).toContain('Its first version will appear here once it is published.');
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${o.id}$`));

  // Stopping keeps the repository on GitHub and offers the set-up again.
  await page.getByRole('button', { name: 'Stop publishing there' }).click();
  const stop = page.getByRole('dialog', { name: 'Stop publishing to GitHub?' });
  await expect(stop).toContainText(`github.com/${org}/${repo}`);
  await stop.getByRole('button', { name: 'Stop publishing' }).click();
  await expect(page.getByRole('button', { name: 'Give it a home on GitHub' })).toBeVisible();
  expect((await stubRepos(page.request)).some((r) => r.full_name === `${org}/${repo}`)).toBe(true);
});

test('a repository name that is taken comes back as a message, and the ontology stays without one', async ({ page }) => {
  await signIn(page, { name: `Plot keeper ${uniq()}`, role: 'steward' });
  const org = `plot-society-${uniq()}`.toLowerCase();
  const first = await newOntology(page, `Plots ${uniq()}`);
  const second = await newOntology(page, `Plots ${uniq()}`);
  const repo = `plots-${uniq()}`.toLowerCase();
  for (const o of [first, second]) {
    await nextInstall(page.request, org);
    await openDetails(page, o.id);
    await page.getByRole('button', { name: 'Give it a home on GitHub' }).click();
    const d = page.getByRole('dialog', { name: 'Give it a home on GitHub' });
    await d.getByRole('textbox', { name: 'Repository name' }).fill(repo);
    await d.getByRole('button', { name: 'Continue on GitHub' }).click();
    await expect(page).toHaveURL(new RegExp(`/o/${o.id}\\?github`));
  }
  await expect(page.getByRole('status').filter({ hasText: 'Couldn’t set up the home on GitHub' })).toContainText(`already a repository called ${org}/${repo}`);
  await expect(page.getByRole('button', { name: 'Give it a home on GitHub' })).toBeVisible();
});

test('someone who doesn’t own the ontology isn’t offered a home on GitHub, and the server refuses them', async ({ page, browser }) => {
  await signIn(page, { name: `Plot keeper ${uniq()}`, role: 'steward' });
  const o = await newOntology(page, `Plots ${uniq()}`);
  const other = await browser.newPage();
  try {
    await signIn(other, { name: `Passer-by ${uniq()}`, role: 'editor' });
    await openDetails(other, o.id);
    await expect(other.getByText('Created', { exact: true })).toBeVisible();
    await expect(other.getByRole('button', { name: 'Give it a home on GitHub' })).toHaveCount(0);
    expect((await other.request.post(`/api/ontologies/${o.id}/github/connect`, { data: { mode: 'new', name: 'theirs' } })).status()).toBe(403);
    expect((await other.request.delete(`/api/ontologies/${o.id}/github`)).status()).toBe(403);
  } finally {
    await other.close();
  }
});

test('an owner connects an empty repository they have; once it is deleted on GitHub, the Overview says so', async ({ page }) => {
  await signIn(page, { name: `Plot keeper ${uniq()}`, role: 'steward' });
  const o = await newOntology(page, `Plots ${uniq()}`);
  const org = `plot-society-${uniq()}`.toLowerCase();
  const repo = `${org}/theirs-${uniq()}`.toLowerCase();
  await nextInstall(page.request, org, [repo], [repo]);
  await openDetails(page, o.id);
  await page.getByRole('button', { name: 'Give it a home on GitHub' }).click();
  const d = page.getByRole('dialog', { name: 'Give it a home on GitHub' });
  await d.getByRole('radio', { name: 'An empty one I already have' }).check();
  await d.getByRole('textbox', { name: 'Repository name' }).fill(repo.split('/')[1]);
  await d.getByRole('button', { name: 'Continue on GitHub' }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${o.id}\\?github=connected`));
  await expect(page.getByRole('link', { name: `github.com/${repo}` })).toBeVisible();

  // GitHub says the repository was deleted (signed with the publishing App's secret).
  const home = (await (await page.request.get(`/api/ontologies/${o.id}/github`)).json()) as { repo: { name: string } };
  const repoId = (await stubRepos(page.request)).find((r) => r.full_name === repo)!;
  const installation = ((await (await page.request.get(`${STUB}/__app`)).json()) as { installations: { id: string; repos: string[] }[] }).installations.find((i) => i.repos.includes(repo))!;
  expect(home.repo.name).toBe(repo);
  const body = JSON.stringify({ action: 'deleted', installation: { id: Number(installation.id) }, repository: { id: Number(repoId.id), full_name: repo } });
  const delivered = await page.request.post('/api/github-publish/webhook', { headers: { 'content-type': 'application/json', 'x-github-event': 'repository', 'x-hub-signature-256': `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}` }, data: body });
  expect(delivered.status()).toBe(200);
  await openDetails(page, o.id);
  await expect(page.getByRole('status', { name: 'How publishing to GitHub is going' })).toHaveText('The repository was deleted on GitHub.');
  await expect(page.getByRole('button', { name: 'Set it up again' })).toBeVisible();
});

