// AUTHORED-BY Claude Opus 5.6
import type { Page } from '@playwright/test';
import type { GovernancePolicy, Role, WaitingItem } from '@concord/shared';
import { asOwnVisitor, decideAgainst, test, expect, expectNoCrash, settle, signIn, signInAsPersona, uniq } from './fixtures';

/**
 * What is waiting for someone, wherever they are in Concord. It used to be shown only on each ontology's own
 * Overview, without release votes, so a member of several groups had to open each one to find out; an author was
 * never told that anyone had answered; and the governance setting for reminders did nothing.
 */

type Who = { id: string; name: string };
const post = async (page: Page, url: string, data: object = {}) => {
  const r = await page.request.post(url, { data });
  expect(r.ok(), `POST ${url}: ${r.status()} ${await r.text()}`).toBeTruthy();
  return r.json();
};
const as = async (page: Page, role: string): Promise<Who> => (await signIn(page, { name: `${role} ${uniq()}`, role })).user;
const back = (page: Page, who: Who) => page.context().addCookies(cookies.get(who.id)!);
const cookies = new Map<string, Awaited<ReturnType<ReturnType<Page['context']>['cookies']>>>();
const remember = async (page: Page, who: Who) => void cookies.set(who.id, (await page.context().cookies()).filter((c) => c.name === 'concord_session'));

/** Everyone here has a role in the demo too. Once other specs have used it, its votes can push the newest items out of the first six. */
async function showAll(page: Page) {
  await settle(page);
  const more = page.getByTestId('waiting').getByRole('button', { name: /^Show all/ });
  if (await more.count()) await more.click();
}

/** A group of its own: an author and a member, a change in review, and optionally the first release put to a vote. */
async function group(page: Page, { releaseVote = false } = {}) {
  const author = await as(page, 'contributor');
  await remember(page, author);
  const member = await as(page, 'contributor');
  await remember(page, member);
  const owner = await as(page, 'steward');
  await remember(page, owner);
  const title = `Waiting ${uniq()}`;
  const o = await post(page, '/api/ontologies', { title, description: 'A group with things to decide.', prefix: `w${uniq()}`, governanceTemplate: 'solo-maintainer' });
  const policy = o.governance as GovernancePolicy;
  policy.changes.minor = { ...policy.changes.minor, autoMerge: true, reviewPeriodDays: 0 };
  policy.automation.autoDraftRelease = false;
  if (releaseVote) policy.releases.minor = { ...policy.releases.minor, vote: { voterRoles: ['member'], quorum: 0.5, threshold: 0.5, durationDays: 7 } };
  expect((await page.request.put(`/api/ontologies/${o.id}/governance`, { data: { policy } })).ok()).toBeTruthy();
  for (const [who, roles] of [[author, ['contributor']], [member, ['member']]] as [Who, Role[]][])
    expect((await page.request.put(`/api/ontologies/${o.id}/members/${who.id}`, { data: { roles } })).ok()).toBeTruthy();
  const propose = async () => {
    const word = `Thing${uniq()}`;
    return post(page, `/api/ontologies/${o.id}/change-requests`, { title: `Add ${word}`, description: 'Why.', submit: true, ops: [{ op: 'addClass', localName: word, label: word.toLowerCase(), definition: 'Something this group keeps track of.' }] });
  };
  return { id: o.id as string, title, author, member, owner, propose };
}

test('a member sees what needs them on the home page and in the masthead, and it goes once they have answered', async ({ page }) => {
  const g = await group(page);
  await back(page, g.author);
  const c = await g.propose();
  await back(page, g.member);
  await page.goto('/connect');
  // The count is on every page, and leads to the list.
  await page.getByRole('link', { name: /waiting for you$/ }).click();
  await expect(page).toHaveURL(/\/#waiting$/);
  const section = page.getByRole('region', { name: /^Waiting for you/ });
  await expect(section).toBeFocused();
  const showAll = section.getByRole('button', { name: /^Show all/ });
  if (await showAll.count()) await showAll.click();
  const row = section.getByRole('listitem').filter({ hasText: g.title });
  await expect(row).toContainText('It is open for review.');
  await row.getByRole('link', { name: `Review #${c.number}: ${c.title}` }).click();
  await expect(page).toHaveURL(new RegExp(`/changes/${c.id}$`));
  await decideAgainst(page, 'Object', 'We already have this.');
  await settle(page);
  await page.getByRole('link', { name: 'Concord: home' }).click();
  await expect(page.getByRole('heading', { name: 'Your ontologies' })).toBeVisible();
  await expect(section.getByRole('listitem').filter({ hasText: g.title })).toHaveCount(0);
});

test('an author hears about a comment on their change until they open it', async ({ page }) => {
  const g = await group(page);
  await back(page, g.author);
  const c = await g.propose();
  await page.goto('/');
  await settle(page);
  await expect(page.getByTestId('waiting').getByText(g.title)).toHaveCount(0);
  await back(page, g.member);
  await post(page, `/api/change-requests/${c.id}/reviews`, { decision: 'comment', comment: 'Could this be shorter?' });
  await back(page, g.author);
  await page.goto('/');
  await showAll(page);
  const row = page.getByTestId('waiting').getByRole('listitem').filter({ hasText: g.title });
  await expect(row).toContainText(`${g.member.name} commented`);
  await row.getByRole('link', { name: `Look at #${c.number}: ${c.title}` }).click();
  await expect(page.getByRole('heading', { name: c.title }).first()).toBeVisible();
  await settle(page);
  await page.getByRole('link', { name: 'Concord: home' }).click();
  await showAll(page);
  await expect(page.getByTestId('waiting').getByText(g.title)).toHaveCount(0);
  await page.reload();
  await showAll(page);
  await expect(page.getByTestId('waiting').getByText(g.title)).toHaveCount(0);
});

test('the Overview asks members to vote on an open release, and stops once they have', async ({ page }) => {
  // An open release vote was on the Releases page only, so members missed it.
  const g = await group(page, { releaseVote: true });
  await back(page, g.owner);
  const c = await g.propose();
  await post(page, `/api/change-requests/${c.id}/reviews`, { decision: 'approve', round: 1 });
  const r = await post(page, `/api/ontologies/${g.id}/releases`);
  expect(r.status).toBe('voting');
  await back(page, g.author);
  await page.goto(`/o/${g.id}`);
  await settle(page);
  await expect(page.getByTestId('overview-asks')).toHaveCount(0);
  await back(page, g.member);
  await page.goto(`/o/${g.id}`);
  const asks = page.getByTestId('overview-asks');
  await expect(asks.getByRole('heading', { name: 'One item is waiting for you' })).toBeVisible();
  await expect(asks).toContainText(/The vote is open\. +Closes \d/);
  await asks.getByRole('link', { name: `Vote on release v${r.version}` }).click();
  await expect(page).toHaveURL(new RegExp(`/releases/${r.id}$`));
  await page.getByRole('button', { name: 'Yes', exact: true }).click();
  await settle(page);
  await page.goto(`/o/${g.id}`);
  await settle(page);
  await expect(asks).toHaveCount(0);
});

test('an author hears that their change merged and was published, each until they open it; a reviewer hears of a later comment', async ({ page }) => {
  // Neither was told: an author only ever heard of replies and rejections, and a reviewer of nothing.
  const g = await group(page);
  await back(page, g.author);
  const c = await g.propose();
  await back(page, g.member);
  await post(page, `/api/change-requests/${c.id}/reviews`, { decision: 'comment', comment: 'What is it for?' });
  await back(page, g.author);
  await post(page, `/api/change-requests/${c.id}/reviews`, { decision: 'comment', comment: 'For the rota.' });

  const row = page.getByTestId('waiting').getByRole('listitem').filter({ hasText: g.title });
  /** Reads the one item about this group on the home page, opens it, and finds it gone on the way back. */
  const readOnce = async (who: Who, link: string, why: string) => {
    await back(page, who);
    await page.goto('/');
    await showAll(page);
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(why);
    const seen = page.waitForResponse((r) => r.url().endsWith('/seen'));
    await row.getByRole('link', { name: link }).click();
    await seen;
    await settle(page);
    await page.getByRole('link', { name: 'Concord: home' }).click();
    await expect(page.getByRole('heading', { name: 'Your ontologies' })).toBeVisible();
    await showAll(page);
    await expect(row).toHaveCount(0);
  };
  await readOnce(g.member, `Look at #${c.number}: ${c.title}`, `${g.author.name} commented`);
  await back(page, g.owner);
  await post(page, `/api/change-requests/${c.id}/reviews`, { decision: 'approve', round: 1 });
  await readOnce(g.author, `Look at #${c.number}: ${c.title}`, 'It was merged.');
  await back(page, g.owner);
  const r = await post(page, `/api/ontologies/${g.id}/releases`);
  await post(page, `/api/releases/${r.id}/publish`);
  await readOnce(g.author, `Look at release v${r.version}`, `It was published, with your change #${c.number} in it.`);
});

test('use cases to decide on and reports from the public page wait for those who can act, and authors hear the outcome', async ({ page }) => {
  // Both only showed on their own pages, so experts' use cases and the public's reports went unanswered.
  const g = await group(page);
  await back(page, g.author);
  const s = await post(page, `/api/ontologies/${g.id}/interviews`);
  const name = `Plan a rota ${uniq()}`;
  expect((await page.request.patch(`/api/use-cases/${s.useCaseId}`, { data: { sections: { name, goal: 'Know who works when.' } } })).ok()).toBeTruthy();
  await post(page, `/api/use-cases/${s.useCaseId}/visibility`, { visibility: 'group' });
  await post(page, `/api/use-cases/${s.useCaseId}/submit`);
  await back(page, g.owner);
  const c = await g.propose();
  await post(page, `/api/change-requests/${c.id}/reviews`, { decision: 'approve', round: 1 });
  const { slug, namespace } = await (await page.request.get(`/api/ontologies/${g.id}`)).json();
  await asOwnVisitor(page.context());
  await page.goto(`/def/${slug}/-/report?version=draft&term=${encodeURIComponent(namespace + c.ops[0].localName)}`);
  await page.getByLabel('What’s the problem?').fill('The page does not say who looks after this.');
  await page.waitForTimeout(3_100); // A form sent faster than a person could is taken for a robot.
  await page.getByRole('button', { name: 'Send report' }).click();
  await expect(page.getByRole('heading', { name: 'Thanks for your report' })).toBeVisible();

  await page.goto(`/o/${g.id}`);
  const asks = page.getByTestId('overview-asks');
  await expect(asks.getByRole('heading', { name: '2 items are waiting for you' })).toBeVisible();
  await expect(asks).not.toContainText('who looks after this');
  await asks.getByRole('link', { name: 'Check a problem reported from the public page' }).click();
  await expect(page.locator('[data-public-report]')).toContainText('who looks after this');
  // Reading a report doesn't answer it.
  await page.getByRole('link', { name: 'Overview', exact: true }).click();
  await asks.getByRole('link', { name: /^Decide on use case WG-\d+/ }).click();
  await expect(page).toHaveURL(new RegExp(`/use-cases/${s.useCaseId}$`));
  await post(page, `/api/use-cases/${s.useCaseId}/triage`, { status: 'accepted' });
  await page.goto(`/o/${g.id}`);
  await expect(asks.getByRole('listitem')).toHaveCount(1);

  await back(page, g.author);
  await page.goto('/');
  await showAll(page);
  const row = page.getByTestId('waiting').getByRole('listitem').filter({ hasText: g.title });
  await expect(row).toContainText('It was accepted.');
  await row.getByRole('link', { name: /^Look at use case WG-\d+/ }).click();
  await settle(page);
  await page.getByRole('link', { name: 'Concord: home' }).click();
  await expect(page.getByRole('heading', { name: 'Your ontologies' })).toBeVisible();
  await expect(row).toHaveCount(0);
});

test('what was waiting last time is not asked for again while the current list loads', async ({ page }) => {
  // After merging, both pages still said "Approve #1" until the server had answered.
  const g = await group(page);
  await back(page, g.author);
  const c = await g.propose();
  await back(page, g.member);
  await page.goto(`/o/${g.id}`);
  const ask = page.getByRole('link', { name: `Review #${c.number}: ${c.title}` });
  await expect(ask).toBeVisible();
  await page.getByRole('link', { name: 'Concord: home' }).click();
  await expect(page.getByTestId('waiting')).toBeVisible();
  await ask.or(page.getByRole('button', { name: /^Show all/ })).first().waitFor();
  await page.goto(`/o/${g.id}/changes/${c.id}`);
  await settle(page);
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route('**/api/me/waiting*', async (route) => {
    await held;
    await route.continue();
  });
  await decideAgainst(page, 'Object', 'Not needed.');
  await expect(page.getByText('You previously chose “object”.')).toBeVisible();
  await page.getByRole('link', { name: 'Overview', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Changes in progress' })).toBeVisible();
  await expect(page.getByTestId('overview-asks')).toHaveCount(0);
  await page.getByRole('link', { name: 'Concord: home' }).click();
  await expect(page.getByText('Checking what is waiting for you…')).toBeVisible();
  await expect(ask).toHaveCount(0);
  release();
  await expect(page.getByText('Checking what is waiting for you…')).toHaveCount(0);
  await expect(ask).toHaveCount(0);
});

test('arriving on the home page shows what is waiting once, and keeps it there', async ({ page }) => {
  // Counting the visit was taken for something the person had saved: the list went back to "Checking…" just after it appeared.
  const g = await group(page);
  await back(page, g.author);
  await g.propose();
  await back(page, g.member);
  let asked = 0;
  await page.route('**/api/me/waiting', (route) => (asked++ ? undefined : route.continue())); // Any later answer never comes.
  const visit = page.waitForResponse((r) => r.url().endsWith('/api/alpha/visit'));
  await page.goto('/');
  await visit;
  await expect(page.getByTestId('waiting')).toBeVisible();
  await page.waitForTimeout(1_000); // Longer than the pause before the list is asked for again.
  await expect(page.getByTestId('waiting')).toBeVisible();
  expect(asked).toBe(1);
});

test('the home page says when it could not check what is waiting, and tries again', async ({ page }) => {
  // A failed request used to look the same as nothing waiting.
  const { member, propose } = await group(page);
  await propose();
  await back(page, member);
  let fail = true;
  await page.route('**/api/me/waiting', (route) => (fail ? route.fulfill({ status: 200, contentType: 'application/json', body: 'not json' }) : route.fallback()));
  await page.goto('/');
  await expect(page.getByText('Concord couldn’t check what is waiting for you.')).toBeVisible();
  fail = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByTestId('waiting')).toContainText('Review #');
});

test('someone who can decide on a new owner is told, and the link goes to the proposal', async ({ page }) => {
  // A vote on a new owner used to be only on the Governance page, so it could close before anyone saw it.
  const { id, title, author, member, owner } = await group(page);
  await back(page, owner);
  const { governance } = await (await page.request.get(`/api/ontologies/${id}`)).json();
  expect((await page.request.put(`/api/ontologies/${id}/governance`, { data: { policy: { ...governance, ownership: { model: 'group', transfer: 'member-vote' } } } })).ok()).toBeTruthy();
  await post(page, `/api/ontologies/${id}/ownership-transfer`, { toUserId: author.id });
  await back(page, member);
  await page.goto('/');
  await showAll(page);
  const item = page.getByTestId('waiting').getByRole('listitem').filter({ hasText: title });
  await expect(item).toContainText('Closes');
  await item.getByRole('link', { name: `Vote on making ${author.name} an owner` }).click();
  await expect(page.getByRole('region', { name: 'Proposed new owner' })).toBeVisible();
  await expectNoCrash(page);
});

test('Overview names the owner a member is asked about when nothing else is waiting', async ({ page }) => {
  // It said "0 changes are waiting for you" above an empty list: only changes and releases were shown.
  const { id, author, member, owner } = await group(page);
  await back(page, owner);
  const { governance } = await (await page.request.get(`/api/ontologies/${id}`)).json();
  expect((await page.request.put(`/api/ontologies/${id}/governance`, { data: { policy: { ...governance, ownership: { model: 'group', transfer: 'member-vote' } } } })).ok()).toBeTruthy();
  await post(page, `/api/ontologies/${id}/ownership-transfer`, { toUserId: author.id });
  await back(page, member);
  await page.goto(`/o/${id}`);
  const asks = page.getByRole('region', { name: 'One item is waiting for you' });
  await asks.getByRole('link', { name: `Vote on making ${author.name} an owner` }).click();
  await expect(page.getByRole('region', { name: 'Proposed new owner' })).toBeVisible();
});

test('a steward is told of a version held from the public, on the home page and Overview, until it is approved', async ({ page }) => {
  // Only Governance used to say so. This server's API can't make a held version (see privacy-review.spec.ts), so its
  // replies are stubbed here; who is asked, and when, is tested through HTTP in apps/server/test/waiting.test.ts.
  const { id, title, owner } = await group(page);
  await back(page, owner);
  let approved = false;
  const item: WaitingItem = { id: `${id}:held:1`, ontologyId: id, ontologyTitle: title, kind: 'publication', action: 'Approve', subject: 'what v1.0.0 publishes', why: 'It is not public until an owner or steward approves exactly what it publishes', link: `/o/${id}/governance`, since: '2026-12-01T00:00:00.000Z' };
  await page.route('**/api/me/waiting*', (route) => route.fulfill({ json: approved ? [] : [item] }));
  await page.route(`**/api/ontologies/${id}/public-holds`, (route) => route.fulfill({ json: approved ? [] : [{ version: '1.0.0', fingerprint: 'fp', statements: 3, hints: [], turtle: '', notes: '', snapshot: '' }] }));
  await page.route(`**/api/ontologies/${id}/public-holds/1.0.0/approve`, (route) => {
    approved = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  await expect(page.getByTestId('waiting').getByRole('listitem')).toContainText(`${title}. It is not public until`);
  await page.goto(`/o/${id}`);
  await page.getByRole('region', { name: 'One item is waiting for you' }).getByRole('link', { name: 'Approve what v1.0.0 publishes' }).click();
  await page.getByRole('region', { name: /^Waiting for approval before they are public/ }).getByRole('button', { name: 'Approve exactly this for publishing' }).click();
  await expect(page.getByTestId('waiting-count')).toHaveCount(0);
});

test('switching role in the guide leaves nothing of the last person on the page', async ({ page }) => {
  // Pages stayed up with the last person's data until they had loaded again: their controls, what was waiting for
  // them, and even the private feed address they had just made.
  await signInAsPersona(page, 'Tom Okafor');
  await page.request.delete('/api/me/feed');
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Create feed address' }).click();
  await expect(page.getByTestId('new-feed')).toBeVisible();
  // Nothing the next person's page asks for is answered yet.
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  await page.route('**/api/me/waiting*', async (route) => { await held; await route.fallback(); });
  await page.getByRole('button', { name: /^Walkthrough, step/ }).click();
  await page.getByRole('button', { name: 'All walkthrough steps' }).click();
  await page.getByRole('button', { name: /Pick your role/ }).click();
  // Tom's own role is open to start with, and Aisha has the same one.
  await page.getByRole('button', { name: /^Aisha Rahman/ }).click();
  await expect(page.getByTestId('demo-persona')).toContainText('Aisha Rahman');
  await expect(page.getByTestId('new-feed')).toHaveCount(0);
  await expect(page.getByTestId('waiting-count')).toHaveCount(0);
  answer();
  await expect(page.getByTestId('waiting-feed')).toBeVisible();
  await expect(page.getByTestId('new-feed')).toHaveCount(0);
  // The server keeps one feed a person, so this leaves the shared persona as it was.
  await signInAsPersona(page, 'Tom Okafor');
  await page.request.delete('/api/me/feed');
});

test('the home page lists your ontologies before everyone else’s', async ({ page }) => {
  // Every ontology was in one list, with nothing to say which were yours.
  const mine = await group(page);
  const theirs = await group(page);
  await back(page, mine.member);
  await page.goto('/');
  const yours = page.getByRole('region', { name: 'Your ontologies' });
  await expect(yours.getByRole('heading', { name: mine.title })).toBeVisible();
  await expect(yours.getByRole('heading', { name: theirs.title })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Others', exact: true }).getByRole('heading', { name: theirs.title })).toBeVisible();
});

test('a private feed is created, replaced and turned off in the profile, and carries what is waiting', async ({ page, request }) => {
  const g = await group(page);
  await back(page, g.author);
  const c = await g.propose();
  await back(page, g.member);
  await page.goto('/settings');
  const card = page.getByTestId('waiting-feed');
  await card.getByRole('button', { name: 'Create feed address' }).click();
  const address = card.getByTestId('new-feed').locator('code');
  const first = (await address.innerText()).trim();
  // Through the web app's own address, with no session: as a feed reader would.
  const feed = await request.get(first);
  expect(feed.status()).toBe(200);
  expect(feed.headers()['content-type']).toContain('application/atom+xml');
  expect(feed.headers()['cache-control']).toContain('no-store');
  expect(await feed.text()).toContain(`Review #${c.number}: ${c.title}`);
  // Shown once.
  await page.reload();
  await expect(card.getByText(/^Your feed is on, since/)).toBeVisible();
  await expect(card.getByTestId('new-feed')).toHaveCount(0);
  page.on('dialog', (d) => void d.accept());
  await card.getByRole('button', { name: 'Replace address' }).click();
  await expect(address).toBeVisible();
  const second = (await address.innerText()).trim();
  expect(second).not.toBe(first);
  expect((await request.get(first)).status()).toBe(404);
  expect((await request.get(second)).status()).toBe(200);
  await card.getByRole('button', { name: 'Turn off feed' }).click();
  await expect(card.getByRole('button', { name: 'Create feed address' })).toBeVisible();
  expect((await request.get(second)).status()).toBe(404);
});

test('the list, the count and the feed settings fit a phone', async ({ page }) => {
  const g = await group(page);
  await back(page, g.author);
  await g.propose();
  await back(page, g.member);
  await page.setViewportSize({ width: 390, height: 844 });
  for (const path of ['/#waiting', '/settings']) {
    await page.goto(path);
    await settle(page);
    await expect(page.getByTestId('waiting-count')).toBeVisible();
    // The count mustn't squeeze the name out of the masthead.
    expect(await page.locator('.app-brand-name').evaluate((el) => el.scrollWidth - el.clientWidth), 'Concord is not cut off').toBeLessThanOrEqual(0);
    await expectNoCrash(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), path).toBeLessThanOrEqual(0);
  }
});

// Switching saves something (the sign-in) and changes account at once, which used to leave the new person's list hidden for good.
test('someone who switches to another demo person from the guided tour sees that person’s list', async ({ page }) => {
  await signInAsPersona(page, 'Tom Okafor');
  await page.goto('/alpha');
  await page.getByRole('button', { name: 'Let’s start' }).click();
  const role = page.getByRole('region', { name: 'Oversight' });
  if ((await role.getByRole('button').first().getAttribute('aria-expanded')) === 'false') await role.getByRole('button').first().click();
  await role.getByRole('button', { name: /^Priya Shah/ }).click();
  await expect(page.getByText('Viewing as Priya Shah')).toBeVisible();
  await page.getByRole('link', { name: 'Concord: home' }).click();
  await expect(page.getByTestId('waiting').or(page.getByText('Checking what is waiting for you…')).first()).toBeVisible();
  await expect(page.getByText('Checking what is waiting for you…')).toHaveCount(0);
});
