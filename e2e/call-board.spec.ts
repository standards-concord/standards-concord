import AxeBuilder from '@axe-core/playwright';
import type { APIRequestContext, Route } from '@playwright/test';
import { test, expect, expectNoCrash, signIn, signInAsPersona, demoOntology, uniq } from './fixtures';

/**
 * The call board: a page that follows a live call, sized to be shared as a screen in the call
 * (docs/call-board.md). Here it follows a simulated call; there is no Recall.ai bot in these tests.
 */

/** Starts a simulated call in the demo ontology, as whoever is signed in on `as` (a page's request, or another). */
async function simulate(as: APIRequestContext, demoId: string, data: { title: string; delayMs: number; postPromptsToChat?: boolean }) {
  const r = await as.post(`/api/ontologies/${demoId}/meetings/simulate`, { data });
  expect(r.ok(), `simulate: ${r.status()}`).toBeTruthy();
  return ((await r.json()) as { id: string }).id;
}

test.describe('Call board', () => {
  test('a facilitator opens the board from a live call and it follows the call, on one screen, to its summary', async ({ page, request }) => {
    await signIn(page, { name: 'E2E board facilitator', role: 'steward' });
    const demo = await demoOntology(request);
    const title = `E2E board call ${uniq()}`;
    const id = await simulate(page.request, demo.id, { title, delayMs: 2500 });
    // The board is held at the call's first five lines, so what it shows can be checked without racing the call
    // (it used to be caught mid-call, and a slow first load missed the moment). The call itself runs on.
    const HELD = 5;
    const fromBoard = (r: Route) => /\/board$/.test(r.request().frame().url());
    const holdMeeting = async (r: Route) => {
      if (!fromBoard(r)) return r.continue();
      const res = await r.fetch();
      const m = (await res.json()) as { transcript: unknown[] };
      await r.fulfill({ status: res.status(), json: { ...m, transcript: m.transcript.slice(0, HELD) } });
    };
    const holdUpdates = async (r: Route) => {
      if (!fromBoard(r)) return r.continue();
      const res = await r.fetch();
      const u = (await res.json()) as { from: number; lines: unknown[] };
      await r.fulfill({ status: res.status(), json: { ...u, lines: u.lines.slice(0, Math.max(0, HELD - u.from)) } });
    };
    await page.context().route(`**/api/meetings/${id}`, holdMeeting);
    await page.context().route(`**/api/meetings/${id}/updates*`, holdUpdates);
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

      // The last three lines, never more, and the term just mentioned with its definition: the fifth line ends on
      // "recurring sessions".
      const heard = board.getByRole('list', { name: 'Last lines heard' });
      await expect(heard.getByRole('listitem')).toHaveCount(3, { timeout: 20_000 });
      await expect(heard.getByRole('listitem').last()).toContainText('In our CRM we store shifts as recurring sessions', { timeout: 20_000 });
      await expect(board.getByTestId('board-term')).toContainText(/^session.*A scheduled occurrence of a volunteering opportunity/is);
      // Let the board follow the call again, and it moves on from the fifth line.
      await page.context().unroute(`**/api/meetings/${id}/updates*`, holdUpdates);
      await page.context().unroute(`**/api/meetings/${id}`, holdMeeting);
      await expect(heard.getByRole('listitem').last()).not.toContainText('In our CRM', { timeout: 20_000 });
      await expect(heard.getByRole('listitem')).toHaveCount(3);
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

  test('the board says when points also go to the call’s chat, and sends you to sign in once signed out', async ({ page, request, consoleGuard }) => {
    consoleGuard.allow(/status of 401/);
    await signIn(page, { name: 'E2E board chat facilitator', role: 'steward' });
    const demo = await demoOntology(request);
    // The call is run from another session, so it can be ended after the page signs out.
    expect((await request.post('/api/auth/demo', { data: { name: 'E2E board chat host', role: 'steward' } })).ok()).toBeTruthy();
    const id = await simulate(request, demo.id, { title: `E2E board chat ${uniq()}`, delayMs: 60_000, postPromptsToChat: true });
    const url = `/o/${demo.id}/meetings/${id}/board`;
    try {
      await page.goto(url);
      await expect(page.getByTestId('board-mode')).toHaveText('Concord shows its points here and posts them in the call’s chat.');
      await expect(page.getByRole('region', { name: 'Now discussing' })).toContainText('Nothing from the ontology mentioned yet.');
      await expectNoCrash(page);
      // Review r3: signed out elsewhere, the next ask is refused; the board checks the session and goes to sign in.
      await page.context().clearCookies({ name: 'concord_session' });
      await expect(page).toHaveURL(/\/login\?next=/, { timeout: 15_000 });
      expect(decodeURIComponent(new URL(page.url()).searchParams.get('next') ?? '')).toBe(url);
    } finally {
      await request.post(`/api/meetings/${id}/end`);
    }
  });

  test('a group member can follow the board; a contributor outside the group sees none; signed out, it asks you to sign in', async ({ page, request, consoleGuard }) => {
    // The meeting's 404 is the point of this test.
    consoleGuard.allow(/status of 404/);
    const demo = await demoOntology(request);
    // The host runs the call from their own session, so it can be ended whoever the page is signed in as.
    const hosted = await request.post('/api/auth/demo', { data: { name: 'E2E board host', role: 'steward' } });
    expect(hosted.ok()).toBeTruthy();
    const title = `E2E board members ${uniq()}`;
    const id = await simulate(request, demo.id, { title, delayMs: 60_000 });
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
      await request.post(`/api/meetings/${id}/end`);
    }
  });

  // Review r1: the board showed a call under whichever ontology its address named, with that ontology's name and terms.
  test('a call opened under another ontology’s address isn’t shown there', async ({ page, request }) => {
    await signIn(page, { name: 'E2E board two groups', role: 'steward' });
    const demo = await demoOntology(request);
    const id = await simulate(page.request, demo.id, { title: `E2E board elsewhere ${uniq()}`, delayMs: 60_000 });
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

  // Review r2: these states had no test. A dropped connection used to leave the last lines up with no sign they were old.
  test('the board says when it is reconnecting, and when it can no longer follow the call', async ({ page, request, consoleGuard }) => {
    consoleGuard.allow(/status of 404|Failed to load resource|ERR_FAILED/);
    await signIn(page, { name: 'E2E board flaky line', role: 'steward' });
    const demo = await demoOntology(request);
    const id = await simulate(page.request, demo.id, { title: `E2E board flaky ${uniq()}`, delayMs: 60_000 });
    try {
      await page.goto(`/o/${demo.id}/meetings/${id}/board`);
      await expect(page.getByRole('region', { name: 'Now discussing' })).toBeVisible();
      const updates = `**/api/meetings/${id}/updates*`;
      // Three asks in a row fail: the board says it is reconnecting, then stops saying so once one gets through.
      await page.route(updates, (r) => r.abort());
      await expect(page.getByRole('status').filter({ hasText: 'Reconnecting…' })).toBeVisible({ timeout: 15_000 });
      await page.unroute(updates);
      await expect(page.getByText('Reconnecting…')).toHaveCount(0, { timeout: 10_000 });
      // The call is gone (or shared no more): the board says so instead of showing the last lines.
      await page.route(updates, (r) => r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Not found' }) }));
      await expect(page.getByRole('alert')).toContainText('This isn’t here, or isn’t shared with you.', { timeout: 10_000 });
      await expect(page.getByRole('region', { name: 'Now discussing' })).toHaveCount(0);
      await expect(page.getByRole('main')).toHaveCount(1);
    } finally {
      await page.unrouteAll();
      await page.request.post(`/api/meetings/${id}/end`);
    }
  });

  // Review r3: a call found gone when the board reloads it (not only on the live ask) used to leave the board as it was.
  test('a call that hasn’t started yet says Concord joins when it starts, and the board says when it is gone', async ({ page, consoleGuard }) => {
    consoleGuard.allow(/status of 404/);
    await signIn(page, { name: 'E2E board early', role: 'steward' });
    // Its own ontology, so the booked call stays out of the demo's calls and its Meet link.
    const made = await page.request.post('/api/ontologies', { data: { title: `Board early ${uniq()}`, description: 'A group with a call booked, for the call board test.', prefix: `bt${uniq()}` } });
    expect(made.ok(), `create ontology: ${made.status()}`).toBeTruthy();
    const group = (await made.json()) as { id: string };
    const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const start = new Date(Date.now() + 26 * 3_600_000);
    const title = `E2E board tomorrow ${uniq()}`;
    const uid = `e2e-board-${uniq()}`;
    const invite = (status: string) =>
      [
        'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Concord e2e//EN', 'BEGIN:VEVENT',
        `DTSTART:${stamp(start)}`, `DTEND:${stamp(new Date(start.getTime() + 3_600_000))}`, 'DTSTAMP:20261101T120000Z',
        'ORGANIZER;CN=Organiser:mailto:priya@example.org', `UID:${uid}`,
        'X-GOOGLE-CONFERENCE:https://meet.google.com/bbb-bord-xyz', 'DESCRIPTION:Join with Google Meet: https://meet.google.com/bbb-bord-xyz',
        `SUMMARY:${title}`, `STATUS:${status}`, 'END:VEVENT', 'END:VCALENDAR', '',
      ].join('\r\n');
    const r = await page.request.post(`/api/ontologies/${group.id}/meetings/calendar`, { data: { ics: invite('CONFIRMED') } });
    expect(r.ok(), `calendar: ${r.status()} ${await r.text()}`).toBeTruthy();
    const id = ((await r.json()) as { meetings: { id: string }[] }).meetings[0]!.id;
    try {
      await page.goto(`/o/${group.id}/meetings/${id}/board`);
      await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
      await expect(page.getByTestId('board-mode')).toHaveText('Concord joins when the call starts.');
      await expect(page.getByRole('region', { name: 'Just said' })).toContainText('The call hasn’t started.');
      await expectNoCrash(page);
      // The board checks a booked call now and then; when that finds it gone, it says so.
      await page.route(`**/api/meetings/${id}`, (route) => route.fulfill({ status: 404, json: { error: 'Not found' } }));
      await expect(page.getByRole('alert')).toContainText('This isn’t here, or isn’t shared with you.', { timeout: 25_000 });
      await expect(page.getByRole('heading', { level: 1, name: title })).toHaveCount(0);
    } finally {
      await page.unrouteAll();
      const cancelled = await page.request.post(`/api/ontologies/${group.id}/meetings/calendar`, { data: { ics: invite('CANCELLED') } });
      expect(cancelled.ok(), `cancel: ${cancelled.status()}`).toBeTruthy();
    }
  });
});
