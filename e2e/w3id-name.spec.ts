import type { Page } from '@playwright/test';
import { test, expect, settle, signIn, uniq } from './fixtures';

/**
 * A w3id.org name of an ontology's own (https://w3id.org/<name>): chosen in the New ontology form, asked for by an
 * owner from their own GitHub account (Concord fills in GitHub's new-file page for them), and shown as working once
 * w3id.org sends it to the ontology's page. The stand-in GitHub (e2e/github-stub.mjs) plays perma-id/w3id.org,
 * where `dpv` is already taken, and w3id.org itself.
 */
const STUB = `http://localhost:${process.env.E2E_GITHUB_STUB_PORT ?? 8799}`;

async function startWithName(page: Page, title: string) {
  await page.goto('/');
  await page.getByRole('button', { name: 'New ontology', exact: true }).click();
  const d = page.getByRole('dialog', { name: 'New ontology' });
  await d.getByLabel('Title').fill(title);
  await d.getByLabel('Description').fill('Who rents which allotment plot.');
  await d.getByRole('radio', { name: /A w3id\.org name of its own/ }).check();
  return d;
}

test('an owner gives a new ontology a w3id.org name, asks w3id.org for it on GitHub, and sees it start working', async ({ page }) => {
  await signIn(page, { name: `Plot keeper ${uniq()}`, role: 'steward' });
  const d = await startWithName(page, `Allotment plots ${uniq()}`);
  const name = d.getByRole('textbox', { name: 'Name on w3id.org' });
  const create = d.getByRole('button', { name: 'Create ontology' });
  await name.fill('dpv');
  await expect(d.getByText('w3id.org/dpv is already registered. Try another name.')).toBeVisible();
  await expect(create).toBeDisabled();
  await name.fill('Plots!');
  await expect(d.getByText(/Use 3 to 40 lowercase letters/)).toBeVisible();
  const chosen = `plots-${uniq()}`;
  await name.fill(chosen);
  await expect(d.getByText(`https://w3id.org/${chosen} is free.`)).toBeVisible();
  await create.click();
  await expect(page).toHaveURL(/\/o\/ont_[^/]+$/);
  await settle(page);

  // The address doesn't work yet, so the owner sees it without opening anything, and is offered the request.
  const status = page.getByRole('group', { name: 'Whether the address works' });
  await expect(page.getByText(`https://w3id.org/${chosen}`, { exact: true })).toBeVisible();
  await expect(status.getByText('Doesn’t work yet: w3id.org has to add it.')).toBeVisible();
  await status.getByRole('button', { name: 'Ask w3id.org' }).click();
  const ask = page.getByRole('dialog', { name: `Ask w3id.org for w3id.org/${chosen}` });
  await ask.getByLabel('Your GitHub username').fill('plot-keeper');
  await ask.getByRole('button', { name: 'Prepare the request' }).click();
  const open = ask.getByRole('link', { name: 'Open the request on GitHub' });
  const href = new URL((await open.getAttribute('href'))!);
  expect(`${href.origin}${href.pathname}`).toBe('https://github.com/perma-id/w3id.org/new/master');
  expect(href.searchParams.get('filename')).toBe(`ids/${chosen}/.htaccess`);
  await ask.getByText(`The file (ids/${chosen}/.htaccess)`).click();
  const file = await ask.getByLabel('The w3id.org file').innerText();
  expect(file).toBe(href.searchParams.get('value'));
  expect(file).toContain('# GitHub username: plot-keeper');
  expect(file).not.toMatch(/^\s*Options\b/m);
  // Preparing the request sends nothing, so the Overview mustn't say it was asked until the owner says they sent it.
  await expect(status.getByText('Doesn’t work yet: w3id.org has to add it.')).toBeVisible();
  await ask.getByRole('button', { name: 'I’ve sent it' }).click();
  await expect(status.getByText(/^Asked w3id\.org on .+ Waiting for its volunteers/)).toBeVisible();
  await expect(status.getByRole('link', { name: 'Look for the request on GitHub' })).toHaveAttribute('href', new RegExp(`github\\.com/perma-id/w3id\\.org/pulls\\?q=.*author%3Aplot-keeper`));

  // w3id.org's volunteers merge it: the address now sends visitors to this ontology's page.
  const target = /RewriteRule \^\$ (\S+) \[R=303,L\]/.exec(file)![1];
  await page.request.post(`${STUB}/__w3id/merge`, { data: { name: chosen, target } });
  await status.getByRole('button', { name: 'Check again' }).click();
  await expect(page.getByText('Works: it leads to this ontology’s public page.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ask w3id.org' })).toHaveCount(0);
});

test('someone who doesn’t own the ontology sees whether its address works, but can’t ask w3id.org for it', async ({ page, browser }) => {
  await signIn(page, { name: `Plot owner ${uniq()}`, role: 'steward' });
  const d = await startWithName(page, `Shared plots ${uniq()}`);
  const chosen = `shared-plots-${uniq()}`;
  await d.getByRole('textbox', { name: 'Name on w3id.org' }).fill(chosen);
  await expect(d.getByText(`https://w3id.org/${chosen} is free.`)).toBeVisible();
  await d.getByRole('button', { name: 'Create ontology' }).click();
  await expect(page).toHaveURL(/\/o\/ont_[^/]+$/);
  const id = page.url().split('/o/')[1];

  const other = await browser.newContext();
  const visitor = await other.newPage();
  await signIn(visitor, { name: `Plot visitor ${uniq()}`, role: 'contributor' });
  await visitor.goto(`/o/${id}`);
  await settle(visitor);
  await visitor.getByRole('button', { name: 'Ontology details' }).click();
  await expect(visitor.getByRole('group', { name: 'Whether the address works' }).getByText('Doesn’t work yet: w3id.org has to add it.')).toBeVisible();
  await expect(visitor.getByRole('button', { name: 'Ask w3id.org' })).toHaveCount(0);
  await expect(visitor.getByRole('button', { name: 'Check again' })).toHaveCount(0);
  expect((await visitor.request.post(`/api/ontologies/${id}/w3id/request`, { data: { github: 'visitor' } })).status()).toBe(403);
  await other.close();
});

test('a new ontology with a Concord address works straight away, with nothing to ask for', async ({ page }) => {
  await signIn(page, { name: `Concord address ${uniq()}`, role: 'steward' });
  await page.goto('/');
  await page.getByRole('button', { name: 'New ontology', exact: true }).click();
  const d = page.getByRole('dialog', { name: 'New ontology' });
  await d.getByLabel('Title').fill(`Shared address ${uniq()}`);
  await d.getByLabel('Description').fill('Uses the Concord address.');
  await expect(d.getByRole('radio', { name: /A Concord address/ })).toBeChecked();
  await d.getByRole('button', { name: 'Create ontology' }).click();
  await expect(page).toHaveURL(/\/o\/ont_[^/]+$/);
  await settle(page);
  await page.getByRole('button', { name: 'Ontology details' }).click();
  await expect(page.getByText('Works: it leads to this ontology’s public page.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ask w3id.org' })).toHaveCount(0);
});

test('an ontology brought in with a w3id.org address of its own isn’t offered a w3id.org request', async ({ page }) => {
  // It used to offer its owner to ask w3id.org for a name someone else already runs (DPV's, say).
  await signIn(page, { name: `Importer ${uniq()}`, role: 'steward' });
  const ns = `https://w3id.org/imported-${uniq()}#`;
  const turtle = `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix x: <${ns}> .
x:Plot a owl:Class ; rdfs:label "plot"@en ; skos:definition "A piece of land someone rents."@en .`;
  const made = await page.request.post('/api/ontologies', { data: { title: `Imported plots ${uniq()}`, description: 'Brought in.', prefix: 'ip', turtle, license: 'https://creativecommons.org/licenses/by/4.0/' } });
  expect(made.status()).toBe(201);
  const { id } = await made.json();
  await page.goto(`/o/${id}`);
  await settle(page);
  const details = page.getByRole('button', { name: 'Ontology details' });
  await expect(details).toHaveAttribute('aria-expanded', 'false');
  await details.click();
  await expect(page.getByText(ns.replace(/#$/, ''), { exact: true })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Whether the address works' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ask w3id.org' })).toHaveCount(0);
  expect((await page.request.post(`/api/ontologies/${id}/w3id/request`, { data: { github: 'importer' } })).status()).toBe(400);
});
