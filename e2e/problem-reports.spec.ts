import type { Page } from '@playwright/test';
import { test, expect, asOwnVisitor, returningVisitor, settle, signIn, uniq } from './fixtures';

async function ownOntology(page: Page) {
  await signIn(page, { name: `Reports owner ${uniq()}`, role: 'steward' });
  const res = await page.request.post('/api/ontologies', { data: {
    title: `Seed swaps ${uniq()}`, prefix: 'seed', description: 'Seeds people swap.', governanceTemplate: 'steward-led',
    namespace: `https://example.org/seed-${uniq()}#`,
  } });
  expect(res.ok(), await res.text()).toBeTruthy();
  const o = await res.json();
  const policy = o.governance;
  Object.assign(policy.changes.minor, { minApprovals: 1, reviewPeriodDays: 0, autoMerge: true, selfApproval: true });
  expect((await page.request.put(`/api/ontologies/${o.id}/governance`, { data: { policy } })).ok()).toBeTruthy();
  const cr = await (await page.request.post(`/api/ontologies/${o.id}/change-requests`, { data: { title: 'Seeds', submit: true, ops: [{ op: 'addClass', localName: 'Seed', label: 'seed', definition: 'A thing that grows into a plant.' }] } })).json();
  const approved = await page.request.post(`/api/change-requests/${cr.id}/reviews`, { data: { decision: 'approve', round: cr.round } });
  expect((await approved.json()).status).toBe('merged');
  return o as { id: string; slug: string; title: string };
}

async function report(page: Page, slug: string, text: string) {
  await asOwnVisitor(page.context());
  await page.goto('about:blank');
  await page.goto(`/def/${slug}/draft#Seed`);
  await page.getByRole('link', { name: 'Report a problem with this term' }).click();
  const dialog = page.getByRole('dialog', { name: 'Report a problem with “seed”' });
  await dialog.getByLabel('What’s the problem?').fill(text);
  // The form refuses anything sent within three seconds of opening.
  await page.waitForTimeout(3_100);
  await dialog.getByRole('button', { name: 'Send report' }).click();
  const link = dialog.locator('[data-report-ref]');
  await expect(link).toHaveAttribute('href', /\/-\/report\/prp_\w+\.[\w-]{32}$/);
  return (await link.getAttribute('href'))!;
}

// A public report used to show only on Changes, so nobody was asked to look at it, and its reference led nowhere.
test('someone without an account can follow what became of their report, and the editors are asked to look at it', async ({ page, browser, consoleGuard }) => {
  consoleGuard.allow(/status of 404/);
  test.slow();
  const o = await ownOntology(page);
  const context = await browser.newContext();
  await returningVisitor(context);
  const visitor = await context.newPage();
  const first = await report(visitor, o.slug, 'It leaves out bulbs and cuttings, which people swap too.');
  const second = await report(visitor, o.slug, 'The page should be green, because seeds are.');
  await visitor.goto(first);
  await expect(visitor.getByRole('heading', { level: 1, name: 'Received' })).toBeVisible();

  // The owner is asked on the home page and the Overview, without a stranger's words being repeated there.
  await page.goto('/');
  const waiting = page.getByTestId('waiting');
  // The list folds after its first few, and other specs' changes in the shared demo may come first.
  await expect(waiting.getByRole('link').first()).toBeVisible();
  const all = waiting.getByRole('button', { name: /^Show all/ });
  if (await all.count()) await all.click();
  await expect(waiting.getByRole('link', { name: 'Check 2 problems reported from the public page' })).toBeVisible();
  await expect(waiting).not.toContainText('bulbs');
  await page.goto(`/o/${o.id}`);
  await page.getByTestId('overview-asks').getByRole('link', { name: 'Check 2 problems reported from the public page' }).click();
  const queue = page.getByRole('region', { name: /Reports from the public page/ });
  await queue.locator('[data-public-report]').filter({ hasText: 'green' }).getByRole('button', { name: 'Dismiss' }).click();
  const dialog = page.getByRole('dialog', { name: 'Dismiss this report?' });
  await dialog.getByLabel('Why? (optional)').fill('The colour of the page isn’t part of the standard.');
  await dialog.getByRole('button', { name: 'Dismiss report' }).click();
  await expect(queue.locator('[data-public-report]')).toHaveCount(1);
  await queue.getByRole('button', { name: 'Open as bug report' }).click();
  await expect(page).toHaveURL(/\/changes\/cr_/);

  await visitor.goto(first);
  await expect(visitor.getByRole('heading', { level: 1, name: 'Opened as change #2' })).toBeVisible();
  // Which group member opened it, and what they wrote, isn't public.
  await expect(visitor.locator('body')).not.toContainText('Reports owner');
  await visitor.goto(second);
  await expect(visitor.getByRole('heading', { level: 1, name: 'Dismissed' })).toBeVisible();
  await expect(visitor.locator('body')).toContainText('The colour of the page isn’t part of the standard.');
  // Knowing the report's id isn't enough to open it.
  await visitor.goto(first.replace(/.{32}$/, 'A'.repeat(32)));
  await expect(visitor.getByRole('heading', { level: 1, name: 'Not found' })).toBeVisible();
  await context.close();

  // Opened with no fix in it, it goes on waiting for an editor.
  await page.goto(`/o/${o.id}`);
  await expect(page.getByTestId('overview-asks')).toContainText('It needs an editor to propose a fix or close it');
});

// A member's report used to stay a draft until they found and pressed "Submit for review", which nothing mentioned.
test('a member’s report reaches the group at once, with a fix to review or an editor asked for one', async ({ page, browser }) => {
  const o = await ownOntology(page);
  const context = await browser.newContext();
  await returningVisitor(context);
  const member = await context.newPage();
  await signIn(member, { name: `Reports member ${uniq()}`, role: 'contributor' });
  const send = async (title: string, text: string) => {
    await member.goto(`/o/${o.id}/changes`);
    await member.getByRole('button', { name: 'Report a bug' }).click();
    const d = member.getByRole('dialog', { name: 'Report a bug' });
    await d.getByLabel('Short title').fill(title);
    await d.getByLabel('What’s the problem?').fill(text);
    await d.getByRole('button', { name: 'Submit report' }).click();
    await expect(member).toHaveURL(/\/changes\/cr_/, { timeout: 30_000 });
    await settle(member);
  };
  await send('Bulbs are missing', 'Add a class called Bulb.');
  await expect(member.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  await send('The wording is odd', 'It reads oddly to me.');
  await context.close();

  await page.goto(`/o/${o.id}`);
  const asks = page.getByTestId('overview-asks');
  await expect(asks).toContainText('Bulbs are missing');
  await expect(asks.getByRole('listitem').filter({ hasText: 'The wording is odd' })).toContainText('Someone reported this problem. It needs an editor');
});
