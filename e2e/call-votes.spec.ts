import type { APIResponse, Cookie, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { expect, returningVisitor, settle, signIn, test, uniq } from './fixtures';

/**
 * Voting in a call (docs/call-votes.md): a facilitator puts a change request to a live call; the call's page and the
 * call board show how many have voted (counts only); people vote on the change request's page, signed in, and the
 * call sees it. A member follows the vote but can't put one to the call. The test makes its own ontology and people,
 * under a policy whose changes go straight to a members' vote.
 */

const json = async (r: APIResponse) => {
  expect(r.ok(), `${r.url()}: ${r.status()} ${await r.text()}`).toBeTruthy();
  return r.json();
};
interface Person {
  id: string;
  name: string;
  cookie: Cookie;
}
async function person(page: Page, first: string): Promise<Person> {
  const { user } = await signIn(page, { name: `${first} ${uniq()}`, role: 'contributor' });
  return { id: user.id, name: user.name, cookie: (await page.context().cookies()).find((c) => c.name === 'concord_session')! };
}
async function become(page: Page, who: Person) {
  await page.context().clearCookies({ name: 'concord_session' });
  await page.context().addCookies([who.cookie]);
}

test('a facilitator puts a change request to the call, the call sees how many have voted, and a member votes on its page', async ({ page, browser, baseURL }) => {
  const ada = await person(page, 'Ada');
  const ben = await person(page, 'Ben');
  const owner = await person(page, 'Olive');
  const u = uniq();
  const o = await json(await page.request.post('/api/ontologies', { data: { title: `Orchards ${u}`, prefix: `or${u}`.replace(/[^a-z0-9]/g, ''), description: 'Fruit trees and who tends them.', governanceTemplate: 'membership-vote' } }));
  const { governance: policy } = await json(await page.request.get(`/api/ontologies/${o.id}`));
  for (const l of ['patch', 'minor', 'major']) Object.assign(policy.changes[l], { minApprovals: 0, reviewPeriodDays: 0, lazyConsensus: false, autoMerge: false, vote: { voterRoles: ['member'], quorum: 0.5, threshold: 0.5, durationDays: 7 } });
  policy.automation.autoDraftRelease = false;
  await json(await page.request.put(`/api/ontologies/${o.id}/governance`, { data: { policy } }));
  for (const p of [ada, ben]) await json(await page.request.put(`/api/ontologies/${o.id}/members/${p.id}`, { data: { roles: ['member'] } }));
  const cr = await json(await page.request.post(`/api/ontologies/${o.id}/change-requests`, { data: { title: `Add Blossom ${u}`, description: 'We need it.', submit: true, ops: [{ op: 'addClass', localName: `Blossom${u.replace(/[^a-z0-9]/gi, '')}`, label: `blossom ${u}`, definition: 'A flower on a fruit tree.' }] } }));
  await expect.poll(async () => (await json(await page.request.get(`/api/change-requests/${cr.id}`))).status).toBe('voting');
  const m = await json(await page.request.post(`/api/ontologies/${o.id}/meetings/simulate`, { data: { title: `Orchard call ${u}`, delayMs: 3_600_000 } }));

  // The owner runs the call: puts the change request to it.
  await page.goto(`/o/${o.id}/meetings/${m.id}`);
  await settle(page);
  const card = page.getByRole('region', { name: 'Vote in the call' });
  await expect(card.getByText('No change request is put to the call.')).toBeVisible();
  await card.getByLabel('Change request to vote on').selectOption({ label: `#${cr.number} Add Blossom ${u} (voting)` });
  await card.getByRole('button', { name: 'Put to the call' }).click();
  await expect(card.getByRole('link', { name: `Change request #${cr.number}: Add Blossom ${u}` })).toBeVisible();
  await expect(card.getByTestId('call-vote-state')).toContainText('0 of 3 who may vote have voted. It closes');

  // The board Concord shares in the call shows it, signed out, and fits the bot's screen.
  await page.getByRole('switch', { name: 'Share the call board in the call' }).click();
  const href = (await page.getByRole('link', { name: 'See what Concord shares (opens in a new tab)' }).getAttribute('href'))!;
  const bot = await browser.newContext({ baseURL, viewport: { width: 1280, height: 720 } });
  await returningVisitor(bot);
  const screen = await bot.newPage();
  const shared = new URL(href);
  await screen.goto(`${shared.pathname}${shared.hash}`);
  await expect(screen.getByTestId('board-vote')).toContainText(`Change request #${cr.number}: Add Blossom ${u}`);
  await expect(screen.getByTestId('board-vote-state')).toHaveText('0 of 3 who may vote have voted');
  await expect(screen.getByTestId('board-vote')).toContainText(`/o/${o.id}/changes/${cr.id}`);
  // The page never scrolls, so check that what it shows fits: every panel, and every line in it, is inside the window.
  const outside = await screen.evaluate(() =>
    [...document.querySelectorAll('main section, main section li, main section p')]
      .filter((e) => e.getBoundingClientRect().height > 0)
      .filter((e) => { const r = e.getBoundingClientRect(); const box = e.closest('section')!.getBoundingClientRect(); return r.bottom > window.innerHeight + 0.5 || r.bottom > box.bottom + 0.5; })
      .map((e) => (e.textContent ?? '').slice(0, 60)),
  );
  expect(outside).toEqual([]);
  const axe = await new AxeBuilder({ page: screen }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);

  // A member votes on the change request's page, signed in, and the call sees one more vote, not which way.
  await become(page, ada);
  await page.goto(`/o/${o.id}/meetings/${m.id}`);
  await settle(page);
  const followed = page.getByRole('region', { name: 'Vote in the call' });
  await expect(followed.getByTestId('call-vote-state')).toContainText('0 of 3 who may vote have voted');
  // Members follow it, but only the people who run the call put one to it.
  await expect(followed.getByRole('button', { name: 'Put to the call' })).toHaveCount(0);
  await expect(followed.getByRole('button', { name: 'Take it off the call board' })).toHaveCount(0);
  expect((await page.request.put(`/api/meetings/${m.id}/call-vote`, { data: { changeRequestId: cr.id } })).status()).toBe(403);
  await followed.getByRole('link', { name: `Change request #${cr.number}: Add Blossom ${u}` }).click();
  await settle(page);
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Yes' }).click();
  await expect(page.getByRole('group', { name: 'Your actions' }).getByText('You voted “yes”.')).toBeVisible();
  await expect(screen.getByTestId('board-vote-state')).toHaveText('1 of 3 who may vote has voted', { timeout: 20_000 });
  // Counts only: never which way (the names here are lower case, so a capital Yes would be a tally).
  await expect(screen.getByTestId('board-vote')).not.toContainText(/Yes|No\b|in favour|against/);

  // The owner puts another change request to the call, then takes it off: the board goes back to the call's points.
  await become(page, owner);
  const other = await json(await page.request.post(`/api/ontologies/${o.id}/change-requests`, { data: { title: `Add Graft ${u}`, description: 'We need it.', submit: true, ops: [{ op: 'addClass', localName: `Graft${u.replace(/[^a-z0-9]/gi, '')}`, label: `graft ${u}`, definition: 'A shoot joined to a rootstock.' }] } }));
  await expect.poll(async () => (await json(await page.request.get(`/api/change-requests/${other.id}`))).status).toBe('voting');
  await page.goto(`/o/${o.id}/meetings/${m.id}`);
  await settle(page);
  await card.getByLabel('Put another change request to the call').selectOption({ label: `#${other.number} Add Graft ${u} (voting)` });
  await card.getByRole('button', { name: 'Put to the call' }).click();
  await expect(card.getByRole('link', { name: `Change request #${other.number}: Add Graft ${u}` })).toBeVisible();
  await expect(screen.getByTestId('board-vote')).toContainText(`Change request #${other.number}: Add Graft ${u}`, { timeout: 20_000 });
  await card.getByRole('button', { name: 'Take it off the call board' }).click();
  await expect(card.getByText('No change request is put to the call.')).toBeVisible();
  await expect(screen.getByTestId('board-vote')).toHaveCount(0, { timeout: 20_000 });

  await bot.close();
  expect((await page.request.post(`/api/meetings/${m.id}/end`)).ok()).toBeTruthy();
});
