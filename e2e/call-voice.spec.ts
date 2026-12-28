import { expect, demoOntology, returningVisitor, settle, signIn, test, uniq } from './fixtures';

/**
 * Concord speaking in a call (docs/call-voice.md). A facilitator turns on “Speak in the call”; the board Concord
 * shares then answers when someone says its name and stops the moment someone talks over it. A simulated call has
 * no sound, so its board uses the stand-in voice, which shows what Concord would say for as long as saying it would
 * take: the same rules decide when it starts and stops. Someone who doesn't run calls can't turn it on. The real
 * voice's sessions, its spending limits and “Concord, be quiet” are checked in apps/server/test/callVoice.test.ts.
 */

// Four lines of talk first, so the board is open and listening before anyone speaks to Concord; then a question to
// it, someone talking over the answer, and a few more lines.
const LINES = [
  { speaker: 'Priya Sharma', text: 'Let’s pick up where we left off with sessions.' },
  { speaker: 'Mei Lin', text: 'I have the notes from last week here.' },
  { speaker: 'Gareth Hughes', text: 'Great, go ahead whenever you are ready.' },
  { speaker: 'Mei Lin', text: 'We agreed sessions need an end time as well.' },
  { speaker: 'Tom Okafor', text: 'Concord, what does the ontology say about that?' },
  { speaker: 'Priya Sharma', text: 'Hang on, let me finish that thought first.' },
  // The call goes on (it ends with its last line).
  { speaker: 'Priya Sharma', text: 'So the end time matters for rotas.' },
  { speaker: 'Tom Okafor', text: 'Agreed, that makes sense to me.' },
  { speaker: 'Mei Lin', text: 'I will write that up after the call.' },
  { speaker: 'Gareth Hughes', text: 'Thanks everyone, see you next week.' },
];
/** Lines four seconds apart: the stand-in's answer lasts longer than that, so the next line talks over it. */
const DELAY_MS = 4000;

test.describe('Concord speaking in a call', () => {
  test('a facilitator turns its voice on; the shared board answers when Concord is addressed and stops when someone talks over it', async ({ page, browser, baseURL }) => {
    const demo = await demoOntology(page.request);
    await signIn(page, { name: 'E2E voice facilitator', role: 'steward' });
    const r = await page.request.post(`/api/ontologies/${demo.id}/meetings/simulate`, { data: { title: `E2E voice call ${uniq()}`, delayMs: DELAY_MS, shareBoard: true, lines: LINES } });
    expect(r.ok(), `simulate: ${r.status()}`).toBeTruthy();
    const m = (await r.json()) as { id: string };

    await page.goto(`/o/${demo.id}/meetings/${m.id}`);
    await settle(page);
    const speak = page.getByRole('switch', { name: 'Speak in the call' });
    await expect(speak).not.toBeChecked();
    await speak.click();
    await expect(speak).toBeChecked();
    await expect(page.getByTestId('voice-state')).toContainText('the board shows what it would say');

    // The board as the bot opens it: its own copy says it may speak (voice=1), which the facilitator's link doesn't.
    const link = (await (await page.request.get(`/api/meetings/${m.id}/board-link`)).json()) as { url: string };
    expect(link.url).not.toContain('voice=1');
    const bot = await browser.newContext({ baseURL, viewport: { width: 1280, height: 720 } });
    await returningVisitor(bot);
    const screen = await bot.newPage();
    const shared = new URL(link.url);
    await screen.goto(`${shared.pathname}${shared.hash}&voice=1`);
    const state = screen.getByTestId('board-voice-state');
    await expect(state).toHaveAttribute('data-phase', 'listening', { timeout: 15_000 });
    await expect(state).toHaveText('Listening. Start with “Concord,” to ask me something.');
    await expect(screen.getByText('Say “Concord, be quiet” to stop it speaking.', { exact: false })).toBeVisible();

    // Tom asks it something: it answers him (on the board, in a simulated call).
    await expect(state).toHaveAttribute('data-phase', 'speaking', { timeout: 30_000 });
    await expect(state).toContainText('Tom Okafor');
    await expect(screen.getByRole('heading', { name: 'Concord is speaking' })).toBeVisible();
    // The board still fits the bot's screen with the voice's panel on it.
    const outside = await screen.evaluate(() =>
      [...document.querySelectorAll('main section, main section p')].filter((el) => {
        const b = el.getBoundingClientRect();
        return b.bottom > window.innerHeight + 1 || b.right > window.innerWidth + 1;
      }).length,
    );
    expect(outside).toBe(0);

    // Priya talks over it: it stops at once, and says who it gave way to.
    await expect(state).toHaveAttribute('data-phase', 'stopped', { timeout: 15_000 });
    await expect(state).toHaveText('Stopped: Priya Sharma was speaking.');
    await expect(state).toHaveAttribute('data-phase', 'listening', { timeout: 10_000 });

    // Turned off on the call's page, the board stops speaking.
    await speak.click();
    await expect(speak).not.toBeChecked();
    await expect(screen.getByTestId('board-voice')).toHaveCount(0, { timeout: 10_000 });
    // And the facilitator's own copy of the shared board never had a voice.
    const preview = await bot.newPage();
    await preview.goto(`${shared.pathname}${shared.hash}`);
    await expect(preview.getByRole('heading', { name: 'Just said' })).toBeVisible();
    await expect(preview.getByTestId('board-voice')).toHaveCount(0);
    await bot.close();
    await page.request.post(`/api/meetings/${m.id}/end`);
  });

  test('someone who doesn’t run calls can’t turn Concord’s voice on', async ({ page }) => {
    const demo = await demoOntology(page.request);
    await signIn(page, { name: 'E2E voice host', role: 'steward' });
    const r = await page.request.post(`/api/ontologies/${demo.id}/meetings/simulate`, { data: { title: `E2E quiet call ${uniq()}`, delayMs: 3_600_000, shareBoard: true } });
    const m = (await r.json()) as { id: string };

    // A reviewer follows the call, but has no switch, and the server refuses them.
    await signIn(page, { name: 'E2E voice reviewer', role: 'reviewer' });
    await page.goto(`/o/${demo.id}/meetings/${m.id}`);
    await settle(page);
    await expect(page.getByRole('heading', { name: 'Co-lead bot prompts' })).toBeVisible();
    await expect(page.getByRole('switch', { name: 'Share the call board in the call' })).toHaveCount(0);
    await expect(page.getByRole('switch', { name: 'Speak in the call' })).toHaveCount(0);
    expect((await page.request.patch(`/api/meetings/${m.id}`, { data: { voice: true } })).status()).toBe(403);
    // A contributor can't see the call at all, let alone change it.
    await signIn(page, { name: 'E2E voice contributor', role: 'contributor' });
    expect((await page.request.get(`/api/meetings/${m.id}`)).status()).toBe(404);
    expect((await page.request.patch(`/api/meetings/${m.id}`, { data: { voice: true } })).status()).toBe(403);

    await signIn(page, { name: 'E2E voice host', role: 'steward' });
    expect((await page.request.post(`/api/meetings/${m.id}/end`)).ok()).toBeTruthy();
  });
});
