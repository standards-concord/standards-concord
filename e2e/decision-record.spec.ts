import type { APIResponse, Cookie, Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { expect, settle, signIn, test, uniq } from './fixtures';

/**
 * What a group decided stays decided: by the rules a vote opened with, with its reasons and names, whatever happens to
 * the policy or the members afterwards; and who changed the members or the policy is on the record. Each test makes its
 * own ontology and people.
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

/** An owner, and voting members, under a Membership vote whose changes go straight to the vote and close after a week. */
async function group(page: Page, names: string[], quorum = 0.5) {
  const people: Person[] = [];
  for (const n of names) people.push(await person(page, n));
  const owner = await person(page, 'Olive');
  const u = uniq();
  const o = await json(await page.request.post('/api/ontologies', { data: { title: `Orchards ${u}`, prefix: `or${u}`.replace(/[^a-z0-9]/g, ''), description: 'Fruit trees and who tends them.', governanceTemplate: 'membership-vote' } }));
  const { governance: policy } = await json(await page.request.get(`/api/ontologies/${o.id}`));
  for (const l of ['patch', 'minor', 'major'])
    Object.assign(policy.changes[l], { minApprovals: 0, reviewPeriodDays: 0, lazyConsensus: false, autoMerge: true, vote: { voterRoles: ['member'], quorum, threshold: 0.5, durationDays: 7 } });
  policy.automation.autoDraftRelease = false;
  await json(await page.request.put(`/api/ontologies/${o.id}/governance`, { data: { policy } }));
  for (const p of people) await json(await page.request.put(`/api/ontologies/${o.id}/members/${p.id}`, { data: { roles: ['member'] } }));
  const propose = async (what: string) => {
    const cr = await json(await page.request.post(`/api/ontologies/${o.id}/change-requests`, { data: { title: `Add ${what}`, description: 'We need it.', submit: true, ops: [{ op: 'addClass', localName: `${what}${uniq().replace(/[^a-z0-9]/gi, '')}`, label: `${what} ${uniq()}`.toLowerCase(), definition: `A ${what.toLowerCase()} in an orchard.` }] } }));
    return { id: cr.id as string, number: cr.number as number, title: cr.title as string, url: `/o/${o.id}/changes/${cr.id}` };
  };
  const vote = async (who: Person, id: string, choice: 'yes' | 'no') => {
    await become(page, who);
    await json(await page.request.post(`/api/change-requests/${id}/votes`, { data: { choice, round: 1 } }));
  };
  return { id: o.id as string, owner, people, propose, vote };
}
const status = (page: Page, name: string) => page.getByRole('button', { name: new RegExp(`^Status: ${name}`) });
const outcome = (page: Page) => page.getByTestId('decision-outcome');
async function open(page: Page, url: string) {
  await page.goto('about:blank');
  await page.goto(url);
  await settle(page);
}
async function decisions(page: Page, id: string): Promise<string> {
  const [download] = await Promise.all([page.waitForEvent('download'), open(page, `/o/${id}/source`).then(() => page.getByRole('link', { name: 'Download everything' }).click())]);
  return execFileSync('python3', ['-I', '-c', 'import sys,zipfile\nprint(zipfile.ZipFile(sys.argv[1]).read("decisions.md").decode("utf-8"))', await download.path()]).toString();
}

// A change stood at 2 No, 0 Yes. The owner switched the group to Steward-led, and it merged. Nothing said it would.
test('a vote keeps the rules it opened with when an owner changes the policy, and the owner is told so first', async ({ page }) => {
  const g = await group(page, ['Ada', 'Ben', 'Cy', 'Di']);
  const voted = await g.propose('Blossom');
  await g.vote(g.people[0], voted.id, 'no');
  await g.vote(g.people[1], voted.id, 'no');

  await become(page, g.owner);
  await open(page, `/o/${g.id}/governance`);
  await page.getByRole('button', { name: 'Edit policy' }).click();
  await page.getByRole('button', { name: /^Solo maintainer/ }).click();
  await page.getByRole('button', { name: 'Save policy' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Decisions still open' });
  await expect(dialog).toContainText(/Keeps the rules its vote opened with:/);
  await expect(dialog).toContainText(`#${voted.number} ${voted.title}`);
  // Nothing is saved until they say so.
  await dialog.getByRole('button', { name: 'Keep editing' }).click();
  expect((await json(await page.request.get(`/api/ontologies/${g.id}`))).governance.templateId).not.toBe('solo-maintainer');
  await page.getByRole('button', { name: 'Save policy' }).first().click();
  await dialog.getByRole('button', { name: 'Save the policy' }).click();
  await expect(page.getByRole('button', { name: 'Edit policy' })).toBeVisible();
  await expect(dialog).toHaveCount(0);

  await open(page, voted.url);
  await expect(status(page, 'Voting')).toBeVisible();
  await expect(page.getByRole('group', { name: 'Vote', exact: true })).toContainText(/0\s*Yes\s*2\s*No/);
  await expect(page.getByText('This change keeps the rules it opened with.')).toBeVisible();
  await page.getByRole('tab', { name: /^Discussion/ }).click();
  await expect(page.getByText(/policy changed to “Solo maintainer”: this change keeps the rules its vote opened with/)).toBeVisible();
  // Another member can still vote, and the members' No decides it.
  await g.vote(g.people[2], voted.id, 'no');
  await open(page, voted.url);
  await expect(status(page, 'Rejected')).toBeVisible();
  await expect(outcome(page)).toContainText('0 in favour, 3 against');
  // One proposed now goes by the new policy: no vote.
  await become(page, g.owner);
  const after = await g.propose('Graft');
  await open(page, after.url);
  await expect(status(page, 'In review')).toBeVisible();
});

// "Merged after a vote: 3 in favour" became "1 in favour" once two voters were removed, then "after sign-off from ..."
// once the policy changed. The voters became "Someone".
test('a decided change keeps its result, its voters’ names and its rules after people leave and the policy changes', async ({ page }) => {
  const g = await group(page, ['Eve', 'Fay', 'Gil']);
  const cr = await g.propose('Windfall');
  for (const p of g.people) if ((await json(await page.request.get(`/api/change-requests/${cr.id}`))).status === 'voting') await g.vote(p, cr.id, 'yes');
  await become(page, g.owner);
  await open(page, cr.url);
  await expect(status(page, 'Merged')).toBeVisible();
  const said = await outcome(page).innerText();
  expect(said).toMatch(/after a vote: [23] in favour, 0 against/);

  for (const p of g.people.slice(0, 2)) await page.request.delete(`/api/ontologies/${g.id}/members/${p.id}`);
  const solo = (await json(await page.request.get('/api/governance/templates'))).find((t: { templateId: string }) => t.templateId === 'solo-maintainer');
  await json(await page.request.put(`/api/ontologies/${g.id}/governance`, { data: { policy: solo } }));

  await open(page, cr.url);
  await expect(outcome(page)).toHaveText(said);
  await page.getByRole('button', { name: 'Approval details', exact: true }).click();
  await expect(page.getByTestId('approval-source')).toContainText(/Recorded when this change was approved, under the policy “.*”/);
  await expect(page.getByRole('list', { name: 'Who voted' })).toContainText(`${g.people[0].name} voted yes`);
  await page.getByRole('tab', { name: /^Discussion/ }).click();
  await expect(page.getByRole('listitem').filter({ hasText: `${g.people[1].name} voted` }).first()).toBeVisible();
  await expect(page.getByText('Someone', { exact: true })).toHaveCount(0);
  expect(await decisions(page, g.id)).toMatch(/- Votes: [23] in favour, 0 against/);
});

// A vote that too few people took part in read "Rejected by vote: 1 in favour, 0 against", with no reason anywhere.
test('a change rejected because too few people voted says so on its page, in its history and in the download', async ({ page }) => {
  const g = await group(page, ['Hal', 'Ivy', 'Jo'], 0.75);
  const cr = await g.propose('Scion');
  await g.vote(g.people[0], cr.id, 'yes');
  await become(page, g.owner);
  await json(await page.request.post('/api/simulation/clock', { data: { advanceDays: 8, ontologyId: g.id } }));
  await open(page, cr.url);
  await expect(status(page, 'Rejected')).toBeVisible();
  const why = 'Too few people voted: 1 of the 4 who could, and at least 75% had to.';
  await expect(outcome(page)).toContainText(`1 in favour, 0 against. ${why}`);
  await page.getByRole('tab', { name: /^Discussion/ }).click();
  await expect(page.getByRole('listitem').filter({ hasText: 'rejected: 1 in favour, 0 against. Too few people voted' })).toBeVisible();
  expect(await decisions(page, g.id)).toContain(`- Why: ${why}`);
});

// Removing a member and changing roles left no trace, and a policy change logged only the policy's name.
test('role changes, removals and policy changes are in the activity, for people who can see the members', async ({ page, browser }) => {
  const g = await group(page, ['Kit', 'Lou']);
  await become(page, g.owner);
  await open(page, `/o/${g.id}/governance#roles`);
  const row = (p: Person) => page.locator('#roles').getByRole('group', { name: p.name, exact: true });
  await row(g.people[0]).getByRole('button', { name: 'Edit roles' }).click();
  await row(g.people[0]).getByRole('button', { name: 'Reviewer', exact: true }).click();
  await expect(row(g.people[0]).getByRole('button', { name: 'Reviewer', exact: true })).toHaveAttribute('aria-pressed', 'true');
  page.once('dialog', (d) => {
    expect(d.message()).toContain(`Remove ${g.people[1].name}?`);
    expect(d.message()).toContain('votes stop counting on anything still open');
    void d.accept();
  });
  await row(g.people[1]).getByTitle('Remove member').click();
  await expect(row(g.people[1])).toHaveCount(0);

  const activity = `/api/activity?ontologyId=${g.id}`;
  const said = async (request = page.request) => ((await json(await request.get(activity))) as { message: string; actorName?: string }[]).map((a) => `${a.actorName} ${a.message}`);
  const log = await said();
  expect(log).toContain(`${g.owner.name} changed ${g.people[0].name}’s roles from Voting member to Voting member and Reviewer`);
  expect(log).toContain(`${g.owner.name} removed ${g.people[1].name} from the group (roles: Voting member)`);
  // The policy the group was set up with: not only its name, but what changed, from what to what.
  expect(log.find((m) => m.includes('changed the governance policy'))).toMatch(/changed the governance policy “Membership vote.*”: .*need 0 sign-offs \(before, 1\)/);
  await open(page, `/o/${g.id}`);
  await expect(page.getByText(`removed ${g.people[1].name} from the group`).first()).toBeVisible();

  const visitor = await browser.newContext();
  const seen = await visitor.request.get(new URL(activity, page.url()).toString());
  // Signed out, nobody is shown who is in the group.
  if (seen.ok()) expect(await seen.text()).not.toContain(g.people[1].name);
  else expect(seen.status()).toBe(401);
  await visitor.close();
});

// A steward could give themselves the oversight role from the member list, though invitations refuse it.
test('a steward cannot give themselves oversight; an owner names the first, and then only oversight can', async ({ page, consoleGuard }) => {
  consoleGuard.allow(/status of 403/);
  const g = await group(page, ['Meg', 'Ned']);
  const [steward, overseer] = g.people;
  await become(page, g.owner);
  await json(await page.request.put(`/api/ontologies/${g.id}/members/${steward.id}`, { data: { roles: ['steward'] } }));
  const roles = (p: Person) => page.locator('#roles').getByRole('group', { name: p.name, exact: true });
  const tryAs = async (who: Person, target: Person) => {
    await become(page, who);
    await open(page, `/o/${g.id}/governance#roles`);
    await roles(target).getByRole('button', { name: 'Edit roles' }).click();
    return roles(target).getByRole('button', { name: 'Oversight', exact: true });
  };
  await expect(await tryAs(steward, steward)).toBeDisabled();
  await expect(roles(steward).getByText('Only an owner can give someone the Oversight role.')).toBeVisible();
  expect((await page.request.put(`/api/ontologies/${g.id}/members/${steward.id}`, { data: { roles: ['steward', 'odi'] } })).status()).toBe(403);
  const chip = await tryAs(g.owner, overseer);
  await chip.click();
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
  // Now somebody has it, the owner can't add another.
  await expect(await tryAs(g.owner, steward)).toBeDisabled();
  await expect(roles(steward).getByText('Only someone with the Oversight role can give someone the Oversight role.')).toBeVisible();
  expect((await page.request.put(`/api/ontologies/${g.id}/members/${steward.id}`, { data: { roles: ['steward', 'odi'] } })).status()).toBe(403);
});

// Someone who had left became "Someone", and nothing said why their vote was missing from the tally.
test('the vote of someone who has left an open change keeps their name and says it no longer counts', async ({ page }) => {
  const g = await group(page, ['Oda', 'Pip', 'Quin', 'Ros']);
  const cr = await g.propose('Rootstock');
  await g.vote(g.people[0], cr.id, 'yes');
  await become(page, g.people[0]);
  await open(page, `/o/${g.id}/governance#roles`);
  page.once('dialog', (d) => {
    expect(d.message()).toContain('Your approvals, requests for changes and votes stop counting');
    void d.accept();
  });
  await page.getByRole('button', { name: 'Leave this group' }).click();
  await expect(page.getByText('You have left this group.')).toBeVisible();
  await become(page, g.owner);
  await open(page, cr.url);
  await expect(page.getByRole('group', { name: 'Vote', exact: true })).toContainText(/0\s*Yes\s*0\s*No/);
  await page.getByRole('tab', { name: /^Discussion/ }).click();
  const vote = page.getByRole('listitem').filter({ hasText: `${g.people[0].name} voted` });
  await expect(vote).toContainText('has left, no longer counts');
});
