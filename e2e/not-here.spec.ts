// AUTHORED-BY Claude Opus 5.6
import type { Page } from '@playwright/test';
import { test, expect, demoOntology, settle, signIn, uniq } from './fixtures';

/** Links that lead to nothing the person may see, and what the browser tab is called. */

const notHere = (page: Page) => page.getByRole('alert').filter({ hasText: 'This isn’t here, or isn’t shared with you.' });

test('something that is not there or not shared says so, with a way back instead of Retry', async ({ page, consoleGuard }) => {
  // Each said "Something went wrong. useCase uc_… not found" and offered a Retry that couldn't help.
  consoleGuard.allow(/status of 404/);
  await signIn(page, { name: `Lost ${uniq()}`, role: 'contributor' });
  const { id } = await demoOntology(page.request);
  const card = notHere(page);
  for (const path of ['use-cases/uc_missing', 'changes/cr_missing', 'meetings/mtg_missing', 'releases/rel_missing', 'forks/missing']) {
    await page.goto(`/o/${id}/${path}`);
    await expect(card, path).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry' }), path).toHaveCount(0);
    await expect(page.getByRole('main'), path).not.toContainText(/not found|_missing/);
  }
  await card.getByRole('link', { name: 'Back to the ontology' }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${id}$`));
  await expect(page.getByRole('heading', { name: 'Changes in progress' })).toBeVisible();
});

test('a missing ontology or federation leads back to the home page', async ({ page, consoleGuard }) => {
  consoleGuard.allow(/status of 404/);
  await signIn(page, { name: `Lost ${uniq()}`, role: 'contributor' });
  const card = notHere(page);
  for (const path of ['/o/ont_missing', '/o/ont_missing/changes', '/f/missing']) {
    await page.goto(path);
    await expect(card, path).toBeVisible();
    await expect(card.getByRole('link', { name: 'Back to the home page' }), path).toBeVisible();
  }
  await card.getByRole('link').click();
  await expect(page.getByRole('heading', { name: 'Ontologies', exact: true })).toBeVisible();
});

test('every page names its browser tab', async ({ page }) => {
  // Every one was called "Concord", so tabs, history and screen readers couldn't tell them apart.
  await page.goto('/login');
  await expect(page).toHaveTitle('Sign in · Concord');
  await signIn(page, { name: `Titles ${uniq()}`, role: 'editor' });
  const { id, title } = await demoOntology(page.request);
  const { slug } = await (await page.request.get(`/api/ontologies/${id}`)).json();
  for (const [path, name] of [['/privacy', 'Privacy policy'], ['/settings', 'Profile'], ['/connect', 'Connect an agent'], ['/f', 'Federations'], ['/nowhere', 'Page not found'], [`/o/${id}/changes`, `Change requests · ${title}`], [`/o/${slug}/governance`, `Governance · ${title}`]]) {
    await page.goto(path);
    await expect(page, path).toHaveTitle(`${name} · Concord`);
  }
  // And it follows moves made without loading the page again.
  await page.getByRole('link', { name: 'Overview', exact: true }).click();
  await expect(page).toHaveTitle(`${title} · Concord`);
  const [release] = await (await page.request.get(`/api/ontologies/${id}/releases`)).json();
  await page.goto(`/o/${id}/releases/${release.id}`);
  await expect(page).toHaveTitle(`Release ${release.version} · ${title} · Concord`);
  const [change] = await (await page.request.get(`/api/ontologies/${id}/change-requests`)).json();
  await page.goto(`/o/${id}/changes/${change.id}`);
  await expect(page).toHaveTitle(`#${change.number}: ${change.title} · ${title} · Concord`);
  await page.getByRole('link', { name: 'Concord: home' }).click();
  await expect(page).toHaveTitle('Concord');
  await settle(page);
});
