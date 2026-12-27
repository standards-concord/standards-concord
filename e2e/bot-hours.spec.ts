import type { Page } from '@playwright/test';
import { test, expect, settle, signIn, demoOntology } from './fixtures';

/**
 * Concord's limit on Recall.ai bot hours (docs/meet-bot.md, "What a bot costs"). The suite has no Recall.ai key, so
 * the server says the bot is simulated and never shows the hours; these tests let the page see the server's answer as
 * it would with a key, and the server tests (botHours.test.ts, meetBot.test.ts) check the limit itself.
 */

async function withRecall(page: Page, hours: { usedHours: number; limitHours: number; maxCallHours: number }) {
  await page.route('**/api/meet-bot', async (route) => {
    const real = await route.fetch();
    await route.fulfill({ response: real, json: { ...(await real.json()), provider: 'recall', hours } });
  });
}

async function openBotDialog(page: Page, ontologyId: string) {
  await page.goto(`/o/${ontologyId}/meetings`);
  await settle(page);
  const add = page.getByRole('button', { name: 'Add meeting' });
  await expect(add.or(page.getByRole('button', { name: 'Invite to a Meet' }))).toBeVisible({ timeout: 30_000 });
  if (await add.isVisible()) {
    await add.click();
    await page.getByRole('menuitem', { name: /Invite the co-lead bot/ }).click();
  } else await page.getByRole('button', { name: 'Invite to a Meet' }).click();
  const dialog = page.getByRole('dialog', { name: 'Bring the co-lead bot to a Google Meet' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test.describe('Recall.ai bot hours', () => {
  test('a facilitator sees this month’s bot hours, and is told when they are used up', async ({ page, request }) => {
    const demo = await demoOntology(request);
    await signIn(page, { name: 'E2E hours steward', role: 'steward' });
    await withRecall(page, { usedHours: 1.33, limitHours: 4, maxCallHours: 2 });
    let dialog = await openBotDialog(page, demo.id);
    await expect(dialog.getByTestId('bot-hours')).toHaveText(
      'Recall.ai bot hours this month: 1.3 hours of 4 hours used, counting bots booked for calls still to come. Each bot leaves half an hour after its call’s end time, and after 2 hours at most.',
    );
    await dialog.getByRole('button', { name: 'Done' }).or(dialog.getByRole('button', { name: 'Cancel' })).click();

    await page.unroute('**/api/meet-bot');
    await withRecall(page, { usedHours: 3.8, limitHours: 4, maxCallHours: 2 });
    dialog = await openBotDialog(page, demo.id);
    await expect(dialog.getByTestId('bot-hours')).toContainText('The limit is used up: no more bots are booked until calls already booked finish or are cancelled, or the month ends.');
  });

  test('with the simulated bot, no hours are shown; and a contributor can’t bring a bot in at all', async ({ page, request }) => {
    const demo = await demoOntology(request);
    await signIn(page, { name: 'E2E hours steward 2', role: 'steward' });
    const dialog = await openBotDialog(page, demo.id);
    await expect(dialog.getByRole('heading', { name: 'Bring the co-lead bot to a Google Meet' })).toBeVisible();
    await expect(page.getByTestId('bot-hours')).toHaveCount(0);

    await signIn(page, { name: 'E2E hours contributor', role: 'contributor' });
    await withRecall(page, { usedHours: 1, limitHours: 4, maxCallHours: 2 });
    await page.goto(`/o/${demo.id}/meetings`);
    await settle(page);
    await expect(page.getByRole('heading', { name: 'Meetings', level: 2 })).toBeVisible();
    // Only facilitators bring the bot in (an empty list shows its card, switched off), so the hours aren't shown.
    await expect(page.getByRole('button', { name: 'Add meeting' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Invite to a Meet' })).toBeDisabled();
    await expect(page.getByTestId('bot-hours')).toHaveCount(0);
  });
});
