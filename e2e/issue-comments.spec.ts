// AUTHORED-BY Claude Opus 5.5
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { test, expect, returningVisitor, settle, signIn, uniq } from './fixtures';

/**
 * Posting a meeting's comments on the GitHub issues it discussed, through the "Concord minutes" App (the stand-in in
 * e2e/github-stub.mjs): an owner connects the repository, someone who runs calls prepares the comments, checks and
 * edits each one, and posts it. Nothing is posted until they press Post. A post Concord didn't hear back about is
 * never posted again by itself. Others in the group see only the comments posted, and the server refuses them.
 * Each test makes its own ontology; the minutes fixture uses invented people.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const minutes = readFileSync(path.join(here, 'fixtures', 'minutes', 'scribe.html'), 'utf8');
const STUB = `http://localhost:${process.env.E2E_GITHUB_STUB_PORT ?? 8799}`;

type StubComment = { id: number; repo: string; number: number; body: string };
const stubComments = async (request: APIRequestContext) => ((await (await request.get(`${STUB}/__app`)).json()) as { comments: StubComment[] }).comments;
const json = async (r: Awaited<ReturnType<Page['request']['get']>>) => {
  expect(r.ok(), `${r.url()}: ${r.status()} ${await r.text()}`).toBeTruthy();
  return await r.json();
};

/**
 * An owner's own ontology with a meeting from W3C-style minutes, and a member with the given roles, in their own
 * browser. The minutes point to a repository of the test's own, so tests and reruns don't share one.
 */
async function group(page: Page, browser: Browser, roles: string[]) {
  const u = uniq().replace(/[^a-z0-9]/g, '');
  const REPO = `example/harbour-${u}`;
  await signIn(page, { name: `Ada Quill ${u.toUpperCase()}` });
  const o = (await json(await page.request.post('/api/ontologies', { data: { title: `Harbour ${u}`, prefix: `ic${u}`, description: 'Harbour data.', governanceTemplate: 'steward-led' } }))) as { id: string };
  const invite = await json(await page.request.post(`/api/ontologies/${o.id}/invites`, { data: { roles } }));
  const secret = /\/join\/([^"/]+)/.exec(JSON.stringify(invite))![1];
  const context = await browser.newContext();
  await returningVisitor(context);
  const member = await context.newPage();
  await signIn(member, { name: `Ben Okoro ${u.toUpperCase()}` });
  await json(await member.request.post(`/api/invites/${secret}/accept`, { data: {} }));
  const m = (await json(await page.request.post(`/api/ontologies/${o.id}/meetings/upload`, { data: { transcript: minutes.replaceAll('example/harbour-vocab', REPO) } }))) as { id: string };
  return { id: o.id, mid: m.id, member, u, REPO };
}

/** One issue's row, by its exact name (another row's text can mention it). */
const rowFor = (page: Page, repo: string, n: number) => page.getByTestId('issue-comment').filter({ has: page.getByText(`${repo}#${n}`, { exact: true }) });

async function openMeeting(page: Page, id: string, mid: string) {
  await page.goto(`/o/${id}/meetings/${mid}`);
  await settle(page);
  await expect(page.getByRole('radiogroup', { name: 'Meeting views' })).toBeVisible({ timeout: 30_000 });
}

/** Connect the repository from the meeting page: the stand-in's install page sends the browser straight back. */
async function connectRepo(page: Page, id: string, mid: string, REPO: string) {
  await page.request.post(`${STUB}/__app/next-install`, { data: { repos: [REPO] } });
  await expect(page.getByRole('heading', { name: 'Post comments on GitHub' })).toBeVisible();
  await page.getByLabel('Repository (owner/name)').fill(REPO);
  await page.getByRole('button', { name: 'Connect on GitHub' }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${id}/meetings/${mid}\\?github_minutes=`));
  await expect(page.getByRole('status').filter({ hasText: `Connected ${REPO}.` })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Repositories Concord may post on' })).toContainText(REPO);
}

test('an owner connects the repository, checks and edits each comment, and posts it on its issue', async ({ page, browser }) => {
  const { id, mid, REPO } = await group(page, browser, ['member']);
  await openMeeting(page, id, mid);
  await connectRepo(page, id, mid, REPO);

  await page.getByRole('button', { name: 'Prepare comments' }).click();
  const rows = page.getByRole('list', { name: 'Comments to post' }).getByTestId('issue-comment');
  await expect(rows).toHaveCount(3);
  const first = rowFor(page, REPO, 12);
  await expect(first.getByText('Not posted')).toBeVisible();
  await expect(first.getByText('Includes a summary drafted by AI')).toBeVisible();
  const box = first.getByLabel(`Comment for ${REPO}#12`);
  await expect(box).toHaveValue(/Resolved: berth length is recorded in metres/);

  // An edit must be saved before it can be posted.
  await box.fill('Agreed in the call: berth length is recorded in metres.');
  await expect(first.getByRole('button', { name: 'Post on GitHub' })).toBeDisabled();
  await first.getByRole('button', { name: 'Save' }).click();
  await expect(first.getByRole('button', { name: 'Post on GitHub' })).toBeEnabled();
  await first.getByRole('button', { name: 'Post on GitHub' }).click();
  const confirm = page.getByRole('dialog', { name: `Post this comment on ${REPO}#12?` });
  await expect(confirm).toContainText('Agreed in the call');
  // It says what Concord adds: that AI drafted part of it, and who approved it.
  await expect(confirm).toContainText('Part of this comment was drafted by AI and checked by Ada Quill');
  await expect(confirm).toContainText('approved by Ada Quill');
  // Cancelling posts nothing.
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  expect((await stubComments(page.request)).filter((c) => c.body.includes(mid))).toHaveLength(0);

  await first.getByRole('button', { name: 'Post on GitHub' }).click();
  await confirm.getByRole('button', { name: 'Post it' }).click();
  await expect(first.getByText('Posted', { exact: true })).toBeVisible();
  await expect(first.getByRole('link', { name: 'See it on GitHub' })).toHaveAttribute('href', /issues\/12#issuecomment-/);
  const posted = (await stubComments(page.request)).filter((c) => c.body.includes(mid));
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({ repo: REPO, number: 12 });
  expect(posted[0].body).toMatch(/^Agreed in the call: berth length is recorded in metres\./);
  expect(posted[0].body).toMatch(/approved by Ada Quill/);

  // Taking the AI summary out of another leaves what the minutes marked.
  const second = rowFor(page, REPO, 15);
  await second.getByRole('button', { name: 'Take out the AI summary' }).click();
  await expect(second.getByRole('button', { name: 'Take out the AI summary' })).toHaveCount(0);
  await expect(second.getByLabel(`Comment for ${REPO}#15`)).not.toHaveValue(/Summary of the discussion/);

  // Everyone in the issues list sees the comment that was posted.
  await expect(page.getByRole('link', { name: /Comment posted, approved by Ada Quill/ })).toBeVisible();
});

test('a post GitHub didn’t answer is shown as maybe posted, and is found on the issue rather than posted twice', async ({ page, browser, consoleGuard }) => {
  // The failed post answers 502 on purpose.
  consoleGuard.allow(/status of 502/);
  const { id, mid, REPO } = await group(page, browser, ['member']);
  await openMeeting(page, id, mid);
  await connectRepo(page, id, mid, REPO);
  await page.getByRole('button', { name: 'Prepare comments' }).click();
  const row = rowFor(page, REPO, 16);

  // GitHub makes the comment but its answer is lost.
  await page.request.post(`${STUB}/__app/next-comment`, { data: { fail: 502, create: true } });
  await row.getByRole('button', { name: 'Post on GitHub' }).click();
  await page.getByRole('dialog', { name: `Post this comment on ${REPO}#16?` }).getByRole('button', { name: 'Post it' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await expect(row.getByText('May be posted')).toBeVisible();
  await expect(row.getByRole('button', { name: 'Post on GitHub' })).toHaveCount(0);

  await row.getByRole('button', { name: 'Look for it on GitHub' }).click();
  const found = row.getByRole('list', { name: 'Comments Concord found' });
  await expect(found.getByRole('listitem')).toHaveCount(1);
  await found.getByRole('button', { name: 'This is it' }).click();
  await expect(row.getByText('Posted', { exact: true })).toBeVisible();
  expect((await stubComments(page.request)).filter((c) => c.body.includes(mid))).toHaveLength(1);
});

test('an editor prepares and posts but can’t connect a repository; others in the group see only what was posted', async ({ page, browser }) => {
  const { id, mid, member: editor, REPO } = await group(page, browser, ['editor']);
  await openMeeting(page, id, mid);
  await connectRepo(page, id, mid, REPO);

  await openMeeting(editor, id, mid);
  await expect(editor.getByRole('heading', { name: 'Post comments on GitHub' })).toBeVisible();
  await expect(editor.getByLabel('Repository (owner/name)')).toHaveCount(0);
  await expect(editor.getByRole('button', { name: `Disconnect ${REPO}` })).toHaveCount(0);
  expect((await editor.request.post(`/api/ontologies/${id}/issue-repos`, { data: { repo: REPO } })).status()).toBe(403);
  await editor.getByRole('button', { name: 'Prepare comments' }).click();
  const row = rowFor(editor, REPO, 12);
  await row.getByRole('button', { name: 'Post on GitHub' }).click();
  await editor.getByRole('dialog', { name: `Post this comment on ${REPO}#12?` }).getByRole('button', { name: 'Post it' }).click();
  await expect(row.getByText('Posted', { exact: true })).toBeVisible();

  // A participant sees the posted comment's link, no drafts, and nothing to post with.
  const context = await browser.newContext();
  await returningVisitor(context);
  const participant = await context.newPage();
  const invite = await json(await page.request.post(`/api/ontologies/${id}/invites`, { data: { roles: ['member'] } }));
  await signIn(participant, { name: `Chloé Martin ${uniq()}` });
  await json(await participant.request.post(`/api/invites/${/\/join\/([^"/]+)/.exec(JSON.stringify(invite))![1]}/accept`, { data: {} }));
  await openMeeting(participant, id, mid);
  await expect(participant.getByRole('link', { name: /Comment posted, approved by Ben Okoro/ })).toBeVisible();
  await expect(participant.getByRole('heading', { name: 'Post comments on GitHub' })).toHaveCount(0);
  const seen = (await json(await participant.request.get(`/api/meetings/${mid}`))) as { issueComments?: { body: string; status: string }[] };
  expect(seen.issueComments).toEqual([expect.objectContaining({ status: 'posted', body: '' })]);
  expect((await participant.request.post(`/api/meetings/${mid}/issue-comments/prepare`)).status()).toBe(403);
  expect((await participant.request.post(`/api/meetings/${mid}/issue-comments/${REPO}/15/post`, { data: { rev: 1 } })).status()).toBe(403);
});

test('before connecting a comment can only be copied; once connected, Post all posts each; the minutes changing offers an update', async ({ page, browser }) => {
  const { id, mid, REPO } = await group(page, browser, ['member']);
  await openMeeting(page, id, mid);
  await page.getByRole('button', { name: 'Prepare comments' }).click();
  const first = rowFor(page, REPO, 12);
  await expect(first.getByText(`Concord isn’t connected to ${REPO}, so this can only be copied.`)).toBeVisible();
  await expect(first.getByRole('button', { name: 'Post on GitHub' })).toBeDisabled();
  await expect(page.getByRole('button', { name: /^Post all/ })).toHaveCount(0);

  await connectRepo(page, id, mid, REPO);
  await page.getByRole('button', { name: 'Post all (3)' }).click();
  const all = page.getByRole('dialog', { name: 'Post 3 comments on GitHub?' });
  await expect(all.getByRole('list', { name: 'Comments to post now' }).getByRole('listitem')).toHaveCount(3);
  await all.getByRole('button', { name: 'Post all 3' }).click();
  await expect(all).toHaveCount(0);
  for (const n of [12, 15, 16]) await expect(rowFor(page, REPO, n).getByText('Posted', { exact: true })).toBeVisible();
  expect((await stubComments(page.request)).filter((c) => c.body.includes(mid)).map((c) => c.number).sort()).toEqual([12, 15, 16]);

  // The published minutes move: each comment's link is out of date, and Update puts it right on GitHub.
  await json(await page.request.put(`/api/meetings/${mid}/minutes-link`, { data: { url: 'https://www.w3.org/2026/12/09-hdcg-minutes-final.html' } }));
  await openMeeting(page, id, mid);
  await expect(first.getByText('The minutes changed since this was posted.')).toBeVisible();
  await first.getByRole('button', { name: 'Update the comment' }).click();
  const upd = page.getByRole('dialog', { name: `Update the comment on ${REPO}#12?` });
  await expect(upd).toContainText('09-hdcg-minutes-final.html');
  await upd.getByRole('button', { name: 'Update it' }).click();
  await expect(upd).toHaveCount(0);
  await expect(first.getByText('The minutes changed since this was posted.')).toHaveCount(0);
  const c = (await stubComments(page.request)).find((x) => x.body.includes(mid) && x.number === 12)!;
  expect(c.body).toContain('09-hdcg-minutes-final.html');
});

// "Stop after this one" used to be a plain Cancel that closed the dialog while every comment still went out.
test('Post all stops after the comment it is posting when asked, and pressing it again posts only the rest', async ({ page, browser }) => {
  const { id, mid, REPO } = await group(page, browser, ['member']);
  await openMeeting(page, id, mid);
  await connectRepo(page, id, mid, REPO);
  await page.getByRole('button', { name: 'Prepare comments' }).click();
  await expect(rowFor(page, REPO, 16)).toBeVisible();

  await page.request.post(`${STUB}/__app/hold-comments`, { data: { hold: true } });
  try {
    await page.getByRole('button', { name: 'Post all (3)' }).click();
    const all = page.getByRole('dialog', { name: 'Post 3 comments on GitHub?' });
    await all.getByRole('button', { name: 'Post all 3' }).click();
    // The first is with GitHub: stop, then let GitHub answer it.
    await expect.poll(async () => ((await (await page.request.get(`${STUB}/__app/held-comments`)).json()) as { held: number }).held).toBe(1);
    await all.getByRole('button', { name: 'Stop after this one' }).click();
    await expect(all).toHaveCount(0);
  } finally {
    await page.request.post(`${STUB}/__app/hold-comments`, { data: { hold: false } });
    await page.request.post(`${STUB}/__app/release-comments`);
  }
  await expect(rowFor(page, REPO, 12).getByText('Posted', { exact: true })).toBeVisible();
  await openMeeting(page, id, mid);
  for (const n of [15, 16]) await expect(rowFor(page, REPO, n).getByRole('button', { name: 'Post on GitHub' })).toBeVisible();
  expect((await stubComments(page.request)).filter((c) => c.body.includes(mid)).map((c) => c.number)).toEqual([12]);

  await page.getByRole('button', { name: 'Post all (2)' }).click();
  const rest = page.getByRole('dialog', { name: 'Post 2 comments on GitHub?' });
  await rest.getByRole('button', { name: 'Post all 2' }).click();
  await expect(rest).toHaveCount(0);
  for (const n of [15, 16]) await expect(rowFor(page, REPO, n).getByText('Posted', { exact: true })).toBeVisible();
  expect((await stubComments(page.request)).filter((c) => c.body.includes(mid)).map((c) => c.number).sort()).toEqual([12, 15, 16]);
});

// "Use the new text and update it" used to rewrite the public comment on one click, and a draft row didn't say why
// it was a draft again after the comment was deleted on GitHub.
test('a hand-edited comment is replaced with the minutes’ new text only after confirming; one deleted on GitHub says so', async ({ page, browser }) => {
  const { id, mid, REPO } = await group(page, browser, ['member']);
  await openMeeting(page, id, mid);
  await connectRepo(page, id, mid, REPO);
  await page.getByRole('button', { name: 'Prepare comments' }).click();
  const row = rowFor(page, REPO, 12);
  await row.getByLabel(`Comment for ${REPO}#12`).fill('Agreed in the call: berth length is recorded in metres.');
  await row.getByRole('button', { name: 'Save' }).click();
  await row.getByRole('button', { name: 'Post on GitHub' }).click();
  await page.getByRole('dialog', { name: `Post this comment on ${REPO}#12?` }).getByRole('button', { name: 'Post it' }).click();
  await expect(row.getByText('Posted', { exact: true })).toBeVisible();

  await json(await page.request.put(`/api/meetings/${mid}/minutes-link`, { data: { url: 'https://www.w3.org/2026/12/09-hdcg-minutes-v2.html' } }));
  await openMeeting(page, id, mid);
  await row.getByRole('button', { name: 'Use the new text and update it' }).click();
  const replace = page.getByRole('dialog', { name: `Replace your edited comment on ${REPO}#12?` });
  await expect(replace).toContainText('09-hdcg-minutes-v2.html');
  // Cancelling changes nothing on GitHub.
  await replace.getByRole('button', { name: 'Cancel' }).click();
  const mine = async () => (await stubComments(page.request)).find((c) => c.body.includes(mid) && c.number === 12)!;
  expect((await mine()).body).toMatch(/^Agreed in the call/);
  await row.getByRole('button', { name: 'Use the new text and update it' }).click();
  await replace.getByRole('button', { name: 'Replace it' }).click();
  await expect(replace).toHaveCount(0);
  await expect(row.getByText('The minutes changed since this was posted.')).toHaveCount(0);
  const c = await mine();
  expect(c.body).toContain('09-hdcg-minutes-v2.html');
  expect(c.body).not.toContain('Agreed in the call');

  // Someone deletes it on GitHub; updating it then makes it a draft again, and the row says why.
  await page.request.post(`${STUB}/__app/delete-comment`, { data: { id: c.id } });
  await json(await page.request.put(`/api/meetings/${mid}/minutes-link`, { data: { url: 'https://www.w3.org/2026/12/09-hdcg-minutes-v3.html' } }));
  await openMeeting(page, id, mid);
  await row.getByRole('button', { name: 'Update the comment' }).click();
  await page.getByRole('dialog', { name: `Update the comment on ${REPO}#12?` }).getByRole('button', { name: 'Update it' }).click();
  await expect(row.getByText('The comment was deleted on GitHub, so this is a draft again.')).toBeVisible();
  await expect(row.getByRole('button', { name: 'Post on GitHub' })).toBeEnabled();
});
