import { test, expect, expectNoCrash, signIn, demoOntology, uniq } from './fixtures';

/**
 * The call board: a page that follows a live call, sized to be shared as a screen in the call
 * (docs/call-board.md). Here it follows a simulated call; there is no Recall.ai bot in these tests.
 */
test.describe('Call board', () => {
  test('a facilitator opens the board from a live call and it follows the call to its summary', async ({ page, request }) => {
    await signIn(page, { name: 'E2E board facilitator', role: 'steward' });
    const demo = await demoOntology(request);
    const title = `E2E board call ${uniq()}`;
    const r = await page.request.post(`/api/ontologies/${demo.id}/meetings/simulate`, { data: { title, delayMs: 1500 } });
    expect(r.ok()).toBeTruthy();
    const m = (await r.json()) as { id: string };
    await page.goto(`/o/${demo.id}/meetings/${m.id}`);
    await expect(page.getByText('Live', { exact: true })).toBeVisible();

    // It opens in its own tab, so it can be shared while the meeting page stays open.
    const [board] = await Promise.all([page.waitForEvent('popup'), page.getByRole('link', { name: 'Open the call board' }).click()]);
    await expect(board).toHaveURL(new RegExp(`/o/${demo.id}/meetings/${m.id}/board$`));
    await expect(board.getByRole('heading', { level: 1, name: title })).toBeVisible();
    // Nothing of the app's own header or footer, which would only take room in a shared screen.
    await expect(board.getByRole('link', { name: 'Concord: home' })).toHaveCount(0);
    await expect(board.getByRole('link', { name: 'Privacy policy' })).toHaveCount(0);

    // Lines appear as people speak, and the term just mentioned is shown with its definition: "shift" is
    // the demo ontology's other name for a session.
    const heard = board.getByRole('list', { name: 'Last lines heard' });
    await expect(heard.getByRole('listitem').first()).toContainText(/Priya Shah|Aisha Rahman|Tom Okafor/, { timeout: 15_000 });
    const discussing = board.getByRole('region', { name: 'Now discussing' });
    await expect(discussing.getByTestId('board-term')).toContainText(/session/i, { timeout: 15_000 });
    await expect(discussing).toContainText('A scheduled occurrence of a volunteering opportunity');
    await expect(board.getByRole('list', { name: 'Points the co-lead bot raised' }).getByRole('listitem').first()).toBeVisible({ timeout: 30_000 });
    await expect(board.getByTestId('board-mode')).toHaveText('Listening: Concord’s points go to the facilitator.');

    // Ending the call turns the board to what the call agreed.
    expect((await page.request.post(`/api/meetings/${m.id}/end`)).ok()).toBeTruthy();
    await expect(board.getByRole('region', { name: 'What the call agreed' })).toBeVisible({ timeout: 30_000 });
    await expect(board.getByTestId('board-mode')).toHaveText('Concord has left the call.');
    await expectNoCrash(board);
    await expectNoCrash(page);
  });

  test('the board says when points go to the call’s chat', async ({ page, request }) => {
    await signIn(page, { name: 'E2E board chat facilitator', role: 'steward' });
    const demo = await demoOntology(request);
    const r = await page.request.post(`/api/ontologies/${demo.id}/meetings/simulate`, { data: { title: `E2E board chat ${uniq()}`, delayMs: 60_000, postPromptsToChat: true } });
    const m = (await r.json()) as { id: string };
    await page.goto(`/o/${demo.id}/meetings/${m.id}/board`);
    await expect(page.getByTestId('board-mode')).toHaveText('Chat: Concord posts its points in the call’s chat.');
    await expect(page.getByRole('region', { name: 'Now discussing' })).toContainText('Nothing from the ontology mentioned yet.');
    await expectNoCrash(page);
    await page.request.post(`/api/meetings/${m.id}/end`);
  });

  test('a contributor, who can’t follow live calls, sees no board; signed out, it asks you to sign in', async ({ page, request, consoleGuard }) => {
    // The meeting's 404 is the point of this test.
    consoleGuard.allow(/status of 404/);
    await signIn(page, { name: 'E2E board host', role: 'steward' });
    const demo = await demoOntology(request);
    const r = await page.request.post(`/api/ontologies/${demo.id}/meetings/simulate`, { data: { title: `E2E board private ${uniq()}`, delayMs: 60_000 } });
    const m = (await r.json()) as { id: string };
    const url = `/o/${demo.id}/meetings/${m.id}/board`;

    await signIn(page, { name: 'E2E board onlooker', role: 'contributor' });
    await page.goto(url);
    await expect(page.getByRole('alert')).toContainText('This isn’t here, or isn’t shared with you.');
    await expect(page.getByRole('region', { name: 'Now discussing' })).toHaveCount(0);

    await page.context().clearCookies({ name: 'concord_session' });
    await page.goto(url);
    await expect(page).toHaveURL(/\/login\?next=/);

    await signIn(page, { name: 'E2E board host', role: 'steward' });
    await page.request.post(`/api/meetings/${m.id}/end`);
  });
});
