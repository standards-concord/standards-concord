import type { Page } from '@playwright/test';
import { test, expect, settle, signIn, uniq } from './fixtures';

/**
 * How Concord works (/how-it-works): what a group does and what Concord does, from a call's minutes to a release, what
 * runs where and what it costs. It is written for someone deciding whether to try Concord, who may arrive while the API
 * is down (as the chair of a W3C community group did in December 2026, and saw only "API down"), so it must not need
 * the server. And the action items it promises are picked out of uploaded minutes.
 */

const serverDown = async (page: Page) => {
  await page.route('**/api/**', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Service unavailable' }) }));
};

test('reads in full while the API is down, signed out, and the API-down screen points to it', async ({ page, consoleGuard }) => {
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 503/, /Service unavailable/);
  await serverDown(page);
  await page.goto('/how-it-works');
  await expect(page.getByRole('heading', { level: 1, name: 'How Concord works' })).toBeVisible();
  for (const name of ['From a call’s minutes to a new version', 'An example', 'What runs where', 'What it costs', 'Vocabularies written in RDFS and SKOS'])
    await expect(page.getByRole('heading', { level: 2, name })).toBeVisible();
  // Five steps, each saying what the person does and what Concord does.
  const steps = page.getByRole('region', { name: 'From a call’s minutes to a new version' }).getByRole('listitem');
  await expect(steps).toHaveCount(5);
  await expect(steps.first().getByRole('term')).toHaveText(['You', 'Concord']);
  // The example says plainly that Concord didn't write it.
  await expect(page.getByRole('region', { name: 'An example' }).getByRole('note')).toContainText('Made up for this page');
  const costs = page.getByRole('table', { name: 'Estimated cost of each step' });
  await expect(costs.getByRole('row', { name: /Analysing one call’s minutes/ })).toContainText('$0.20 to $0.50');
  // AI triage runs on every change request unless a group turns it off, so the page prices it (review of the first version).
  await expect(costs.getByRole('row', { name: /AI triage/ })).toContainText('$0.15 to $0.45');
  await expect(costs.getByRole('row', { name: /Reasoner, quality checks, tests, reviews, votes and releases/ })).toContainText('Nothing');

  // The home page can't load without the API, and says where to read meanwhile.
  await page.goto('/');
  await page.getByRole('link', { name: 'how Concord works' }).click();
  await expect(page).toHaveURL(/\/how-it-works$/);
  await expect(page.getByRole('heading', { level: 1, name: 'How Concord works' })).toBeVisible();
});

test('is linked from the sign-in page and from every page’s footer', async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('link', { name: 'How Concord works, in five minutes' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'How Concord works' })).toBeVisible();
  await expect(page).toHaveTitle(/How Concord works/);

  await signIn(page, { name: `Reader ${uniq()}` });
  await page.goto('/');
  await settle(page);
  await page.getByRole('contentinfo').getByRole('link', { name: 'How it works' }).click();
  await expect(page).toHaveURL(/\/how-it-works$/);
});

// What used to go wrong: the analysis found a call's decisions but not its actions, so whoever took the minutes still had
// to remember who had said they would do what.
test('uploaded minutes give back their actions, with who and by when', async ({ page, browser }) => {
  const u = uniq().replace(/[^a-z0-9]/g, '');
  await signIn(page, { name: `Ana Chair ${u.toUpperCase()}` });
  const o = await (await page.request.post('/api/ontologies', { data: { title: `Vocabulary ${u}`, prefix: `h${u}`, description: 'Terms about data.', governanceTemplate: 'steward-led' } })).json();
  await page.goto(`/o/${o.id}/meetings`);
  await settle(page);
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  const d = page.getByRole('dialog', { name: 'Upload a transcript or minutes' });
  await d.getByLabel('Title').fill('December call');
  await d.getByRole('radio', { name: 'Paste text' }).click();
  await d.getByRole('textbox', { name: 'Transcript' }).fill(`Vocabulary call
Present: Ana, Ben

Agreed: reuse core terms, with a table of which law uses which.
Action: Ben drafts the table before the next call.

Actions:
- Ana will email the list by 20 January.`);
  await d.getByRole('button', { name: 'Upload and analyse' }).click();
  await expect(page).toHaveURL(/\/meetings\/[^/]+$/, { timeout: 30_000 });
  const actions = page.getByRole('heading', { name: 'Actions' }).locator('..').getByRole('listitem');
  await expect(actions).toHaveText(['Ben drafts the table before the next call. (Ben, before the next call)', 'Ana will email the list by 20 January. (Ana, by 20 January)'], { timeout: 30_000 });

  // Signed out, there is no way to the group's meetings: the sign-in page asks first.
  const stranger = await (await browser.newContext()).newPage();
  await stranger.goto(page.url());
  await expect(stranger).toHaveURL(/\/login/);
  await expect(stranger.getByText('Ben drafts the table')).toHaveCount(0);
  await stranger.context().close();
});
