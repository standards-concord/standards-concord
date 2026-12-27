import { test, expect, settle, signIn, signInAsPersona, demoOntology, returningVisitor, uniq } from './fixtures';

/**
 * Proposing changes from inside a call (docs/call-drafts.md): someone asks Concord to draft a change (here typed on
 * the call's page; in a real call, “Concord, propose that…”), the draft shows on the page and the call board, is
 * revised when asked, and a facilitator opens it as a change request. Spoken asks are checked in the server tests
 * (apps/server/test/callDrafts.test.ts), since a browser test can't speak into a call.
 */

test.describe('Changes drafted in a call', () => {
  test('a facilitator asks for a draft, sees it on the board, has it revised, and opens it as a change request', async ({ page, request, browser, baseURL }) => {
    const demo = await demoOntology(request);
    await signIn(page, { name: 'E2E draft facilitator', role: 'steward' });
    const title = `E2E drafting call ${uniq()}`;
    // A live call whose scripted lines are an hour apart, so only our asks happen in it.
    const r = await page.request.post(`/api/ontologies/${demo.id}/meetings/simulate`, { data: { title, delayMs: 3_600_000 } });
    expect(r.ok(), `simulate: ${r.status()}`).toBeTruthy();
    const m = (await r.json()) as { id: string };
    const term = `Rota${uniq()}`;

    await page.goto(`/o/${demo.id}/meetings/${m.id}`);
    await settle(page);
    const card = page.getByRole('region', { name: 'Changes drafted in the call' });
    await expect(card.getByText('No changes drafted yet.')).toBeVisible();
    // A long ask with several edits, so the board has a full draft panel to fit.
    await card.getByLabel('Ask Concord to draft a change').fill(`Add a class called ${term} as a subclass of Session, with a property called ${term} start time, a property called ${term} end time and a property called ${term} volunteer count`);
    await card.getByRole('button', { name: 'Draft it' }).click();
    const draft = card.getByRole('listitem', { name: /^Draft: / });
    await expect(draft.getByText('Waiting for a facilitator to open it')).toBeVisible({ timeout: 30_000 });
    await expect(draft.getByText('Asked by E2E draft facilitator')).toBeVisible();
    await expect(draft.getByRole('list', { name: 'Edits' })).toContainText(term);

    // Three more edits asked for (the offline assistant adds one each time), so the board has a full draft panel to fit.
    const meeting = (await (await page.request.get(`/api/meetings/${m.id}`)).json()) as { callDrafts: { id: string }[] };
    for (const what of ['start time', 'end time', 'volunteer count']) {
      const res = await page.request.post(`/api/meetings/${m.id}/call-drafts/${meeting.callDrafts[0].id}/revise`, { data: { instruction: `Also add a property called ${term} ${what}` } });
      expect(res.ok(), `revise: ${res.status()}`).toBeTruthy();
      await expect.poll(async () => ((await (await page.request.get(`/api/meetings/${m.id}`)).json()) as { callDrafts: { status: string }[] }).callDrafts[0].status).toBe('ready');
    }

    // The call board shows it, waiting for a facilitator.
    await page.goto(`/o/${demo.id}/meetings/${m.id}/board`);
    await expect(page.getByTestId('board-draft')).toContainText(term);
    await expect(page.getByTestId('board-draft-state')).toHaveText('Waiting for a facilitator to confirm');

    // And so does the board Concord shares in the call, signed out, at the bot's screen size, without scrolling.
    await page.goto(`/o/${demo.id}/meetings/${m.id}`);
    await page.getByRole('switch', { name: 'Share the call board in the call' }).click();
    const href = (await page.getByRole('link', { name: 'See what Concord shares (opens in a new tab)' }).getAttribute('href'))!;
    const bot = await browser.newContext({ baseURL, viewport: { width: 1280, height: 720 } });
    await returningVisitor(bot);
    const screen = await bot.newPage();
    const shared = new URL(href);
    await screen.goto(`${shared.pathname}${shared.hash}`);
    await expect(screen.getByTestId('board-draft')).toContainText(term);
    await expect(screen.getByTestId('board-draft-state')).toHaveText('Waiting for a facilitator to confirm');
    await expect(screen.getByTestId('board-draft').getByText(/^And \d+ more$/)).toBeVisible();
    // The page never scrolls (this call has no co-lead point under the draft, so that case isn't measured here), so check that what it shows fits: every panel, and every line in it, is inside the window.
    const outside = await screen.evaluate(() =>
      [...document.querySelectorAll('main section, main section li, main section p')]
        .filter((e) => e.getBoundingClientRect().height > 0)
        .filter((e) => { const r = e.getBoundingClientRect(); const box = e.closest('section')!.getBoundingClientRect(); return r.bottom > window.innerHeight + 0.5 || r.bottom > box.bottom + 0.5; })
        .map((e) => (e.textContent ?? '').slice(0, 60)),
    );
    expect(outside).toEqual([]);
    await bot.close();

    // Asked to change it, it is drafted again with the ask.
    await page.goto(`/o/${demo.id}/meetings/${m.id}`);
    await settle(page);
    await draft.getByRole('textbox', { name: /^Ask for a change to/ }).fill('Also add a property called shift length');
    await draft.getByRole('button', { name: 'Revise' }).click();
    await expect(draft.getByRole('list', { name: 'Changes asked for' })).toContainText('E2E draft facilitator asked: “Also add a property called shift length”');
    await expect(draft.getByText('Waiting for a facilitator to open it')).toBeVisible({ timeout: 30_000 });

    // Opened: the draft links its change request, which says where it came from.
    await draft.getByRole('button', { name: 'Open change request' }).click();
    const link = draft.getByRole('link', { name: /^Change request #\d+$/ });
    await expect(link).toBeVisible({ timeout: 30_000 });
    await expect(draft.getByRole('button', { name: 'Open change request' })).toHaveCount(0);
    await expect(draft.getByRole('textbox', { name: /^Ask for a change to/ })).toHaveCount(0);
    await link.click();
    await expect(page.getByText(`Drafted by Concord in the call “${title}”`)).toBeVisible({ timeout: 30_000 });

    expect((await page.request.post(`/api/meetings/${m.id}/end`)).ok()).toBeTruthy();
  });

  test('a reviewer can ask for a draft but not open it, and someone outside the call can do neither', async ({ page, request }) => {
    const demo = await demoOntology(request);
    await signIn(page, { name: 'E2E draft host', role: 'steward' });
    const r = await page.request.post(`/api/ontologies/${demo.id}/meetings/simulate`, { data: { title: `E2E reviewer call ${uniq()}`, delayMs: 3_600_000 } });
    const m = (await r.json()) as { id: string };

    // Gareth reviews in the demo's working group: he follows the call, but doesn't run it.
    await signInAsPersona(page, 'Gareth Lewis');
    await page.goto(`/o/${demo.id}/meetings/${m.id}`);
    await settle(page);
    const card = page.getByRole('region', { name: 'Changes drafted in the call' });
    await card.getByLabel('Ask Concord to draft a change').fill(`Add a class called Slot${uniq()} as a subclass of Session`);
    await card.getByRole('button', { name: 'Draft it' }).click();
    const draft = card.getByRole('listitem', { name: /^Draft: / });
    await expect(draft.getByText('Waiting for a facilitator to open it')).toBeVisible({ timeout: 30_000 });
    await expect(draft.getByText('Asked by Gareth Lewis')).toBeVisible();
    await expect(draft.getByRole('button', { name: 'Open change request' })).toHaveCount(0);
    const meeting = (await (await page.request.get(`/api/meetings/${m.id}`)).json()) as { callDrafts: { id: string }[] };
    expect((await page.request.post(`/api/meetings/${m.id}/call-drafts/${meeting.callDrafts[0].id}/open`)).status()).toBe(403);

    await signIn(page, { name: 'E2E draft outsider', role: 'contributor' });
    expect((await page.request.post(`/api/meetings/${m.id}/call-drafts`, { data: { request: 'Add a class called Leak' } })).status()).toBe(404);

    await signIn(page, { name: 'E2E draft host', role: 'steward' });
    expect((await page.request.post(`/api/meetings/${m.id}/end`)).ok()).toBeTruthy();
  });
});
