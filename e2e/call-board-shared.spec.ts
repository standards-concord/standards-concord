import AxeBuilder from '@axe-core/playwright';
import { test, expect, expectNoCrash, returningVisitor, signIn, signInAsPersona, demoOntology, uniq } from './fixtures';

/**
 * Concord sharing the call board as its screen in the call (docs/call-board.md). There is no Recall.ai bot here: in a
 * simulated call the bot "shares" at once, and the page Concord would share is opened with the call's board key,
 * signed out, as the bot's browser opens it. The server's side of sharing (the booking, starting and stopping the
 * bot's screen, the key) is covered in apps/server/test/meetBot.test.ts.
 */
test.describe('Call board shared by Concord', () => {
  test('a facilitator switches sharing on, and the board Concord shares follows the call signed out, until the call is over', async ({ page, browser, baseURL, request, consoleGuard }) => {
    // Once the call is over the key opens nothing, which is the last thing this test checks. The call takes about a
    // minute (14 lines, 4 s apart), so it is still on when sharing is switched off below (review r1).
    consoleGuard.allow(/status of 404/);
    const demo = await demoOntology(request);
    const host = await browser.newContext({ baseURL });
    await returningVisitor(host);
    const facilitator = await host.newPage();
    await signIn(facilitator, { name: 'E2E share facilitator', role: 'steward' });
    const title = `E2E shared board ${uniq()}`;
    const r = await facilitator.request.post(`/api/ontologies/${demo.id}/meetings/simulate`, { data: { title, delayMs: 4000 } });
    expect(r.ok(), `simulate: ${r.status()}`).toBeTruthy();
    const id = ((await r.json()) as { id: string }).id;
    try {
      await facilitator.goto(`/o/${demo.id}/meetings/${id}`);
      const share = facilitator.getByRole('switch', { name: 'Share the call board in the call' });
      await expect(share).toHaveAttribute('aria-checked', 'false');
      await expect(facilitator.getByTestId('share-state')).toContainText('The board isn’t shared in the call.');
      await expect(facilitator.getByRole('link', { name: /See what Concord shares/ })).toHaveCount(0);

      await share.click();
      await expect(share).toHaveAttribute('aria-checked', 'true');
      await expect(facilitator.getByTestId('share-state')).toContainText('Concord is sharing the board in the call, as its screen.');
      const link = facilitator.getByRole('link', { name: 'See what Concord shares (opens in a new tab)' });
      await expect(link).toBeVisible();
      const href = (await link.getAttribute('href'))!;
      const shared = new URL(href);
      expect(shared.pathname).toBe('/call-board');
      // The key is in the #fragment, which the browser never sends to a server.
      expect(shared.search).toBe('');
      expect(new URLSearchParams(shared.hash.slice(1)).get('meeting')).toBe(id);

      // The board as Concord's browser opens it: signed out, sized as the bot's screen.
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(`${shared.pathname}${shared.hash}`);
      await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
      await expect(page.getByRole('contentinfo')).toContainText('Shared by Concord, the call’s co-lead.');
      await expect(page.getByTestId('board-mode')).toHaveText('Concord shows its points here only, not in the call’s chat.');
      // Nothing that needs a sign-in: no way back to the meeting, no app header.
      await expect(page.getByRole('link', { name: 'Back to the meeting' })).toHaveCount(0);
      await expect(page.getByRole('link', { name: 'Concord: home' })).toHaveCount(0);
      await expect(page.getByRole('main')).toHaveCount(1);
      // It follows the call: lines come in as people speak.
      await expect(page.getByRole('list', { name: 'Last lines heard' }).getByRole('listitem')).toHaveCount(3, { timeout: 20_000 });
      expect(await page.evaluate(() => document.scrollingElement!.scrollHeight <= window.innerHeight)).toBe(true);
      const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);

      // Switched off, the call's page says so and stops offering the shared page.
      await share.click();
      await expect(share).toHaveAttribute('aria-checked', 'false');
      await expect(facilitator.getByTestId('share-state')).toContainText('The board isn’t shared in the call.');
      await expect(facilitator.getByRole('link', { name: /See what Concord shares/ })).toHaveCount(0);

      // Once the call is over and its bot has gone, the key opens nothing and the board says it has finished.
      expect((await facilitator.request.post(`/api/meetings/${id}/end`)).ok()).toBeTruthy();
      await expect(page.getByText('This call board has finished.')).toBeVisible({ timeout: 40_000 });
      await expect(page.getByRole('region', { name: 'Just said' })).toHaveCount(0);
      await page.reload();
      await expect(page.getByText('This call board has finished.')).toBeVisible();
      await expectNoCrash(page);
    } finally {
      await facilitator.request.post(`/api/meetings/${id}/end`);
      await host.close();
    }
  });

  test('a group member who doesn’t run calls gets no sharing switch; a wrong or missing key opens nothing', async ({ page, request, consoleGuard }) => {
    consoleGuard.allow(/status of 404/);
    const demo = await demoOntology(request);
    // The host runs the call from their own session, with sharing on.
    expect((await request.post('/api/auth/demo', { data: { name: 'E2E share host', role: 'steward' } })).ok()).toBeTruthy();
    const r = await request.post(`/api/ontologies/${demo.id}/meetings/simulate`, { data: { title: `E2E shared board members ${uniq()}`, delayMs: 60_000, shareBoard: true } });
    expect(r.ok(), `simulate: ${r.status()}`).toBeTruthy();
    const id = ((await r.json()) as { id: string }).id;
    try {
      // Gareth reviews in the demo's working group: he follows the call but doesn't run it.
      await signInAsPersona(page, 'Gareth Lewis');
      await page.goto(`/o/${demo.id}/meetings/${id}`);
      await expect(page.getByText('Live', { exact: true })).toBeVisible();
      await expect(page.getByRole('link', { name: /Open the call board/ })).toBeVisible();
      await expect(page.getByRole('switch', { name: 'Share the call board in the call' })).toHaveCount(0);
      await expect(page.getByRole('link', { name: /See what Concord shares/ })).toHaveCount(0);
      // Nor can he get the address from the API.
      expect((await page.request.get(`/api/meetings/${id}/board-link`)).status()).toBe(403);

      await page.context().clearCookies({ name: 'concord_session' });
      await page.goto(`/call-board#meeting=${id}&key=cnc_not-the-key`);
      await expect(page.getByText('This call board has finished.')).toBeVisible();
      await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);
      await page.goto('/call-board');
      await expect(page.getByText('This call board has finished.')).toBeVisible();
      await expect(page.getByRole('main')).toHaveCount(1);
      await expectNoCrash(page);
    } finally {
      await request.post(`/api/meetings/${id}/end`);
    }
  });

  // Review r1: nobody can press Retry on the bot's screen, and a first load that failed used to stay failed.
  test('the shared board keeps trying when it can’t reach Concord at first', async ({ page, request, consoleGuard }) => {
    consoleGuard.allow(/Failed to load resource|ERR_FAILED/);
    const demo = await demoOntology(request);
    expect((await request.post('/api/auth/demo', { data: { name: 'E2E share retry host', role: 'steward' } })).ok()).toBeTruthy();
    const title = `E2E shared board retry ${uniq()}`;
    const r = await request.post(`/api/ontologies/${demo.id}/meetings/simulate`, { data: { title, delayMs: 60_000, shareBoard: true } });
    expect(r.ok(), `simulate: ${r.status()}`).toBeTruthy();
    const id = ((await r.json()) as { id: string }).id;
    try {
      const link = await request.get(`/api/meetings/${id}/board-link`);
      expect(link.ok(), `board-link: ${link.status()}`).toBeTruthy();
      const shared = new URL(((await link.json()) as { url: string }).url);
      await page.route(`**/api/call-board/${id}`, (route) => route.abort());
      await page.goto(`${shared.pathname}${shared.hash}`);
      await expect(page.getByText('Connecting to the call…')).toBeVisible();
      await page.unroute(`**/api/call-board/${id}`);
      await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('main')).toHaveCount(1);
      await expectNoCrash(page);
    } finally {
      await request.post(`/api/meetings/${id}/end`);
    }
  });
});
