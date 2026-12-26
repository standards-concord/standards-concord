import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { test, expect, expectNoCrash, signIn, signInAsPersona, demoOntology, uniq } from './fixtures';

/**
 * The call board: a page that follows a live call, sized to be shared as a screen in the call
 * (docs/call-board.md). Here it follows a simulated call; there is no Recall.ai bot in these tests.
 */

/** Starts a simulated call in the demo ontology, as whoever is signed in on `page`. */
async function simulate(page: Page, demoId: string, data: { title: string; delayMs: number; postPromptsToChat?: boolean }) {
  const r = await page.request.post(`/api/ontologies/${demoId}/meetings/simulate`, { data });
  expect(r.ok(), `simulate: ${r.status()}`).toBeTruthy();
  return ((await r.json()) as { id: string }).id;
}

test.describe('Call board', () => {
  test('a facilitator opens the board from a live call and it follows the call, on one screen, to its summary', async ({ page, request }) => {
    await signIn(page, { name: 'E2E board facilitator', role: 'steward' });
    const demo = await demoOntology(request);
    const title = `E2E board call ${uniq()}`;
    const id = await simulate(page, demo.id, { title, delayMs: 1500 });
    try {
      await page.goto(`/o/${demo.id}/meetings/${id}`);
      await expect(page.getByText('Live', { exact: true })).toBeVisible();

      // It opens in its own tab, so it can be shared while the meeting page stays open.
      const [board] = await Promise.all([page.waitForEvent('popup'), page.getByRole('link', { name: 'Open the call board (opens in a new tab)' }).click()]);
      await board.setViewportSize({ width: 1280, height: 720 });
      await expect(board).toHaveURL(new RegExp(`/o/${demo.id}/meetings/${id}/board$`));
      await expect(board.getByRole('heading', { level: 1, name: title })).toBeVisible();
      await expect(board.getByTestId('board-mode')).toHaveText('Concord shows its points here only, not in the call’s chat.');
      // Its own header, main and footer, and nothing of the app's, which would only take room in a shared screen.
      await expect(board.getByRole('main')).toHaveCount(1);
      await expect(board.getByRole('banner')).toHaveCount(1);
      await expect(board.getByRole('link', { name: 'Concord: home' })).toHaveCount(0);
      await expect(board.getByRole('link', { name: 'Privacy policy' })).toHaveCount(0);

      // The term just mentioned is shown with its definition: "shift", said early in the call, is the demo
      // ontology's other name for a session. One assertion, as the board moves on as the call goes.
      await expect(board.getByTestId('board-term')).toContainText(/^session.*A scheduled occurrence of a volunteering opportunity/is, { timeout: 20_000 });
      // The last three lines, never more, and the bot's points.
      const heard = board.getByRole('list', { name: 'Last lines heard' });
      await expect(heard.getByRole('listitem')).toHaveCount(3, { timeout: 15_000 });
      await expect(board.getByRole('list', { name: 'Points the co-lead bot raised' }).getByRole('listitem').first()).toBeVisible({ timeout: 30_000 });
      // Everything fits a 1280 × 720 tile: nothing scrolls, and the footer is on screen.
      await expect(board.getByTestId('board-mode')).toBeInViewport();
      expect(await board.evaluate(() => document.scrollingElement!.scrollHeight <= window.innerHeight)).toBe(true);
      const axe = await new AxeBuilder({ page: board }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);

      // Ending the call turns the board to what the call agreed, and the meeting page no longer offers the board.
      expect((await page.request.post(`/api/meetings/${id}/end`)).ok()).toBeTruthy();
      await expect(board.getByRole('region', { name: 'What the call agreed' })).toBeVisible({ timeout: 30_000 });
      await expect(board.getByTestId('board-mode')).toHaveText('Concord has left the call.');
      await expect(board.getByRole('region', { name: 'Now discussing' })).toHaveCount(0);
      await page.reload();
      await expect(page.getByRole('heading', { name: title })).toBeVisible();
      await expect(page.getByRole('link', { name: /Open the call board/ })).toHaveCount(0);
      await expectNoCrash(board);
      await expectNoCrash(page);
    } finally {
      await page.request.post(`/api/meetings/${id}/end`);
    }
  });

  test('the board says when points also go to the call’s chat', async ({ page, request }) => {
    await signIn(page, { name: 'E2E board chat facilitator', role: 'steward' });
    const demo = await demoOntology(request);
    const id = await simulate(page, demo.id, { title: `E2E board chat ${uniq()}`, delayMs: 60_000, postPromptsToChat: true });
    try {
      await page.goto(`/o/${demo.id}/meetings/${id}/board`);
      await expect(page.getByTestId('board-mode')).toHaveText('Concord shows its points here and posts them in the call’s chat.');
      await expect(page.getByRole('region', { name: 'Now discussing' })).toContainText('Nothing from the ontology mentioned yet.');
      await expectNoCrash(page);
    } finally {
      await page.request.post(`/api/meetings/${id}/end`);
    }
  });

  test('a group member can follow the board; a contributor outside the group sees none; signed out, it asks you to sign in', async ({ page, request, consoleGuard }) => {
    // The meeting's 404 is the point of this test.
    consoleGuard.allow(/status of 404/);
    await signIn(page, { name: 'E2E board host', role: 'steward' });
    const demo = await demoOntology(request);
    const title = `E2E board members ${uniq()}`;
    const id = await simulate(page, demo.id, { title, delayMs: 60_000 });
    const url = `/o/${demo.id}/meetings/${id}/board`;
    try {
      // Gareth reviews in the demo's working group, so he can follow its calls without running them.
      await signInAsPersona(page, 'Gareth Lewis');
      await page.goto(url);
      await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
      await expect(page.getByRole('region', { name: 'Now discussing' })).toBeVisible();

      await signIn(page, { name: 'E2E board onlooker', role: 'contributor' });
      await page.goto(url);
      await expect(page.getByRole('alert')).toContainText('This isn’t here, or isn’t shared with you.');
      await expect(page.getByRole('region', { name: 'Now discussing' })).toHaveCount(0);

      await page.context().clearCookies({ name: 'concord_session' });
      await page.goto(url);
      await expect(page).toHaveURL(/\/login\?next=/);
    } finally {
      await signIn(page, { name: 'E2E board host', role: 'steward' });
      await page.request.post(`/api/meetings/${id}/end`);
    }
  });

  // Review r1: the board showed a call under whichever ontology its address named, with that ontology's name and terms.
  test('a call opened under another ontology’s address isn’t shown there', async ({ page, request }) => {
    await signIn(page, { name: 'E2E board two groups', role: 'steward' });
    const demo = await demoOntology(request);
    const id = await simulate(page, demo.id, { title: `E2E board elsewhere ${uniq()}`, delayMs: 60_000 });
    try {
      const made = await page.request.post('/api/ontologies', { data: { title: `Board elsewhere ${uniq()}`, description: 'Another group, for the call board test.', prefix: `be${uniq()}` } });
      expect(made.ok(), `create ontology: ${made.status()}`).toBeTruthy();
      const other = (await made.json()) as { id: string };
      await page.goto(`/o/${other.id}/meetings/${id}/board`);
      await expect(page.getByRole('alert')).toContainText('This isn’t here, or isn’t shared with you.');
      await expect(page.getByRole('region', { name: 'Now discussing' })).toHaveCount(0);
    } finally {
      await page.request.post(`/api/meetings/${id}/end`);
    }
  });
});
