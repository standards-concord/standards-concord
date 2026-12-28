// AUTHORED-BY Claude Opus 5.5
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from '@playwright/test';
import { test, expect, returningVisitor, settle, signIn, uniq } from './fixtures';

/**
 * Minutes written the W3C way (an IRC log with Topic:, RESOLVED: and ACTION: lines, or scribe.perl's HTML page):
 * what the scribe marked is kept exactly and shown apart from what Concord found that nobody marked, minutes can be
 * added by a link to w3.org, w3id.org or GitHub only, and each GitHub issue the minutes point to gets a comment to
 * copy. Each test makes its own ontology. The fixtures use invented people.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(path.join(here, 'fixtures', 'minutes', name), 'utf8');
const STUB = `http://localhost:${process.env.E2E_GITHUB_STUB_PORT ?? 8799}`;

const other = async (browser: Browser) => {
  const context = await browser.newContext();
  await returningVisitor(context);
  return await context.newPage();
};
const json = async (r: Awaited<ReturnType<Page['request']['get']>>) => {
  expect(r.ok(), `${r.url()}: ${r.status()} ${await r.text()}`).toBeTruthy();
  return await r.json();
};

/** An owner's own ontology, and members of it, each with their own browser. */
async function group(page: Page, browser: Browser, members = 1) {
  const u = uniq().replace(/[^a-z0-9]/g, '');
  await signIn(page, { name: `Ada Quill ${u.toUpperCase()}` });
  const o = (await json(await page.request.post('/api/ontologies', { data: { title: `Harbour ${u}`, prefix: `w${u}`, description: 'Harbour data.', governanceTemplate: 'steward-led' } }))) as { id: string };
  const people: Page[] = [];
  for (let i = 0; i < members; i++) {
    const invite = await json(await page.request.post(`/api/ontologies/${o.id}/invites`, { data: { roles: ['member'] } }));
    const secret = /\/join\/([^"/]+)/.exec(JSON.stringify(invite))![1];
    const theirs = await other(browser);
    await signIn(theirs, { name: `Member ${i + 1} ${u.toUpperCase()}` });
    await json(await theirs.request.post(`/api/invites/${secret}/accept`, { data: {} }));
    people.push(theirs);
  }
  return { id: o.id, people };
}

async function openUpload(page: Page, id: string) {
  await page.goto(`/o/${id}/meetings`);
  await settle(page);
  const add = page.getByRole('button', { name: 'Add meeting' });
  await expect(add.or(page.getByRole('button', { name: 'Upload' }))).toBeVisible({ timeout: 30_000 });
  if (await add.isVisible()) {
    await add.click();
    await page.getByRole('menu', { name: 'Add meeting' }).getByRole('menuitem', { name: /Upload a transcript/ }).click();
  } else await page.getByRole('button', { name: 'Upload' }).click();
  return page.getByRole('dialog', { name: 'Upload a transcript or minutes' });
}

const summaryShown = async (page: Page) => {
  await page.waitForURL(/\/meetings\/[^/]+$/);
  await expect(page.getByRole('radiogroup', { name: 'Meeting views' })).toBeVisible({ timeout: 30_000 });
};

test('a member pastes an IRC log and sees what the scribe marked apart from what Concord found', async ({ page, browser }) => {
  const { id, people } = await group(page, browser);
  const member = people[0];
  const d = await openUpload(member, id);
  await d.getByRole('radio', { name: 'Paste text' }).click();
  await d.getByLabel('Transcript', { exact: true }).fill(fixture('rrsagent.txt'));
  await d.getByRole('button', { name: 'Upload and analyse' }).click();
  await summaryShown(member);

  // The minutes' own title, and who chaired, scribed and came.
  await expect(member.getByRole('heading', { name: 'Harbour Data CG call' })).toBeVisible();
  const card = member.locator('.ui-card').filter({ has: member.getByRole('heading', { name: 'From the minutes' }) });
  await expect(card).toContainText('Chair: Ada Quill');
  await expect(card).toContainText('Scribe: Ben Okoro');
  await card.getByRole('button', { name: '3 present' }).click();
  await expect(card).toContainText('Chloé Marin');
  await card.getByRole('button', { name: '1 sent regrets' }).click();
  await expect(card).toContainText('Dev Patel');

  // What the scribe marked, exactly, and the correction (s/conversion note/conversion guide/) applied.
  const marked = member.getByRole('list', { name: 'Decisions in the minutes' });
  await expect(marked.getByRole('listitem').first()).toContainText('berth length is recorded in metres');
  await expect(marked.getByRole('listitem').first()).toContainText('In the minutes');
  const actions = member.getByRole('list', { name: 'Actions in the minutes' });
  await expect(actions).toContainText('Chloé to write the conversion guide for old records');
  await expect(actions).toContainText('check the licence of the old opening hours data');
  await expect(actions).toContainText('16 December');
  // Said but never marked: found by Concord and offered as a line to paste into the minutes.
  const found = member.getByRole('list', { name: 'Decisions Concord found' });
  await expect(found).toContainText('agreed to record lengths in metres');
  await expect(found.getByRole('button', { name: 'Copy as minutes line' }).first()).toBeVisible();

  // Each issue the minutes linked, with a comment to copy.
  const issues = member.getByTestId('issue-discussed');
  await expect(issues).toHaveCount(2);
  await expect(issues.first()).toContainText('example/harbour-vocab#12');

  // The bots' own lines and the queue are not part of the meeting.
  await member.getByRole('radiogroup', { name: 'Meeting views' }).getByRole('radio', { name: /Transcript/ }).click();
  await expect(member.getByText('Berth lengths', { exact: true })).toBeVisible();
  await expect(member.locator('main')).not.toContainText(/Zakim|RRSAgent|q\+|ack chloe/);
  await expect(member.locator('main').getByText('Topic', { exact: true }).first()).toBeVisible();
});

test('a steward adds minutes with a link, and the title, date and issues come from the minutes', async ({ page, browser }) => {
  const { id } = await group(page, browser, 0);
  const d = await openUpload(page, id);
  await d.getByRole('radio', { name: 'From a link' }).click();
  await expect(d.getByRole('button', { name: 'Fetch and analyse' })).toBeDisabled();
  await d.getByLabel('Link to the minutes or IRC log').fill(`${STUB}/minutes/scribe.html`);
  await d.getByRole('button', { name: 'Fetch and analyse' }).click();
  await summaryShown(page);

  await expect(page.getByRole('heading', { name: 'Harbour Data CG call' })).toBeVisible();
  await expect(page.getByText('9 Dec 2026').first()).toBeVisible();
  await expect(page.getByRole('link', { name: 'Published minutes' })).toHaveAttribute('href', 'https://example.github.io/harbour-vocab/meetings/meeting-2026-12-09');
  await expect(page.getByRole('link', { name: 'Previous meeting' })).toBeVisible();

  const row = page.getByTestId('issue-discussed').filter({ hasText: 'example/harbour-vocab#12' });
  await expect(row).toContainText('Maximum berth length');
  await row.getByRole('button', { name: 'Show comment' }).click();
  const comment = row.getByLabel('Comment for example/harbour-vocab#12');
  await expect(comment).toContainText('https://example.github.io/harbour-vocab/meetings/meeting-2026-12-09');
  await expect(comment).toContainText('Resolved: berth length is recorded in metres');
  await expect(comment).toContainText('Action: Write the conversion guide for old records');
  await expect(row.getByRole('button', { name: 'Copy for IRC' })).toBeVisible();
});

test('a link to anywhere but w3.org, w3id.org or GitHub is refused in plain words', async ({ page, browser, consoleGuard }) => {
  // The refusals are the server's 400s, which the browser logs.
  consoleGuard.allow(/status of 400/);
  const { id } = await group(page, browser, 0);
  const before = ((await json(await page.request.get(`/api/ontologies/${id}/meetings`))) as unknown[]).length;
  const d = await openUpload(page, id);
  await d.getByRole('radio', { name: 'From a link' }).click();
  for (const url of ['https://example.org/minutes.html', 'https://169.254.169.254/latest/meta-data/']) {
    await d.getByLabel('Link to the minutes or IRC log').fill(url);
    await d.getByRole('button', { name: 'Fetch and analyse' }).click();
    await expect(d).toContainText('Concord can read minutes from w3.org, w3id.org and GitHub');
  }
  await expect(d).toBeVisible();
  expect(((await json(await page.request.get(`/api/ontologies/${id}/meetings`))) as unknown[]).length).toBe(before);
});

test('only whoever added the minutes, or the people who run the group, can change the link to the published minutes', async ({ page, browser }) => {
  const { id, people } = await group(page, browser, 2);
  const [uploader, another] = people;
  const m = (await json(await uploader.request.post(`/api/ontologies/${id}/meetings/upload`, { data: { transcript: fixture('rrsagent.txt') } }))) as { id: string; minutes?: { minutesUrl?: string } };
  expect(m.minutes?.minutesUrl).toBe('https://www.w3.org/2026/12/09-hdcg-minutes.html');

  // The uploader changes it through the page.
  await uploader.goto(`/o/${id}/meetings/${m.id}`);
  await summaryShown(uploader);
  await uploader.getByRole('button', { name: 'Change link' }).click();
  await uploader.getByLabel('Link to the published minutes').fill('https://www.w3.org/2026/12/09-hdcg-minutes-final.html');
  await uploader.getByRole('button', { name: 'Save link' }).click();
  await expect(uploader.getByRole('link', { name: 'Published minutes' })).toHaveAttribute('href', 'https://www.w3.org/2026/12/09-hdcg-minutes-final.html');

  // The owner may too.
  await page.goto(`/o/${id}/meetings/${m.id}`);
  await summaryShown(page);
  await expect(page.getByRole('button', { name: 'Change link' })).toBeVisible();
  expect((await page.request.put(`/api/meetings/${m.id}/minutes-link`, { data: { url: 'https://www.w3.org/2026/12/09-hdcg-minutes.html' } })).ok()).toBeTruthy();

  // Another member sees the link, but nothing to change it with, and the server refuses.
  await another.goto(`/o/${id}/meetings/${m.id}`);
  await summaryShown(another);
  await expect(another.getByRole('link', { name: 'Published minutes' })).toHaveAttribute('href', 'https://www.w3.org/2026/12/09-hdcg-minutes.html');
  await expect(another.getByRole('button', { name: 'Change link' })).toHaveCount(0);
  expect((await another.request.put(`/api/meetings/${m.id}/minutes-link`, { data: { url: 'https://www.w3.org/x.html' } })).status()).toBe(403);

  // Someone outside the group can't see the meeting at all, and signed out nobody can add minutes by link.
  const outsider = await other(browser);
  await signIn(outsider, { name: `Outsider ${uniq()}` });
  expect((await outsider.request.get(`/api/meetings/${m.id}`)).status()).toBe(404);
  const signedOut = await other(browser);
  expect((await signedOut.request.post(`/api/ontologies/${id}/meetings/import`, { data: { url: `${STUB}/minutes/scribe.html` } })).status()).toBe(401);
});

test('ordinary minutes are still read the old way', async ({ page, browser }) => {
  const { id } = await group(page, browser, 0);
  const d = await openUpload(page, id);
  await d.getByLabel('Title').fill(`Plain call ${uniq()}`);
  await d.getByRole('radio', { name: 'Paste text' }).click();
  await d.getByLabel('Transcript', { exact: true }).fill(fixture('plain-minutes.txt'));
  await d.getByRole('button', { name: 'Upload and analyse' }).click();
  await summaryShown(page);
  await expect(page.getByRole('heading', { name: 'From the minutes' })).toHaveCount(0);
  await expect(page.getByText('In the minutes', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Concord also found these')).toHaveCount(0);
});
