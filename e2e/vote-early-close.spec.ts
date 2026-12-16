import { test, expect, expectNoCrash, settle, signIn, uniq } from './fixtures';
import type { APIResponse, Cookie, Page } from '@playwright/test';

/**
 * A vote closes as soon as its result is certain. Five voting members (the owner and four others), half of the
 * yes and no votes must be yes, half must vote. Three yes votes pass a change while two members still haven't
 * voted; three no votes reject one. Before that the vote stays open and people can change their minds. Once it
 * has closed, nobody can vote. A contributor, who isn't a voting member, can't vote at any point. A release ballot
 * passes the same way and then waits to be published, taking no more votes.
 *
 * Regression: a vote used to stay open until its closing date (a week here) or until every eligible member had
 * voted, even when the votes still to come could no longer change the result.
 *
 * It uses its own ontology so the demo data, shared with the other specs, isn't changed.
 */

test.describe.configure({ mode: 'serial' });

const sessions = new Map<string, Cookie>();
async function signInAs(page: Page, name: string, role: string) {
  const who = await signIn(page, { name: `${name} ${uniq()}`, role });
  const cookie = (await page.context().cookies()).find((c) => c.name === 'concord_session');
  expect(cookie, 'session cookie').toBeTruthy();
  sessions.set(who.user.id, cookie!);
  return who.user.id;
}
async function become(page: Page, userId: string) {
  await page.context().clearCookies({ name: 'concord_session' });
  await page.context().addCookies([sessions.get(userId)!]);
}
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}

let id = '';
let owner = '';
let contributor = '';
const members: string[] = [];

const actions = (page: Page) => page.getByRole('group', { name: 'Your actions' });
const status = (page: Page, name: string) => page.getByRole('button', { name: new RegExp(`^Status: ${name}`) });

/** The contributor proposes a change; the owner approves it, which opens the vote, and votes on it. */
async function openVote(page: Page, ownerVote: 'Yes' | 'No') {
  await become(page, contributor);
  const cr = await json(await page.request.post(`/api/ontologies/${id}/change-requests`, { data: {
    title: `Add a shift term ${uniq()}`, description: 'A term for a volunteer shift.', submit: true,
    ops: [{ op: 'addClass', localName: `Shift${uniq()}`, label: `shift ${uniq()}`, definition: 'A period of volunteering.' }],
  } }));
  const url = `/o/${id}/changes/${cr.id}`;
  await become(page, owner);
  await page.goto(url);
  await actions(page).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(status(page, 'Voting')).toBeVisible();
  await expect(page.getByText(/or as soon as the votes still to come can.t change the result/)).toBeVisible();
  await actions(page).getByRole('button', { name: ownerVote, exact: true }).click();
  await expect(actions(page).getByText(`You voted “${ownerVote.toLowerCase()}”. You can change your vote while it’s open.`)).toBeVisible();
  return { url, id: cr.id as string };
}

async function voteAs(page: Page, userId: string, url: string, choice: 'Yes' | 'No') {
  await become(page, userId);
  await page.goto(url);
  await actions(page).getByRole('button', { name: choice, exact: true }).click();
}

test('an owner sets up a standard where changes go to a members vote', async ({ page }) => {
  owner = await signInAs(page, 'Early-close owner', 'steward');
  const created = await json(await page.request.post('/api/ontologies', { data: { title: `Volunteer rota ${uniq()}`, prefix: `vec${uniq()}`.replace(/[^a-z0-9]/g, ''), description: 'Volunteer shifts.', governanceTemplate: 'steward-led' } }));
  id = created.id;
  const policy = structuredClone(created.governance ?? (await json(await page.request.get(`/api/ontologies/${id}`))).governance);
  for (const level of ['patch', 'minor', 'major'] as const)
    policy.changes[level] = { approverRoles: ['steward'], minApprovals: 1, reviewPeriodDays: 0, lazyConsensus: false, vetoRoles: [], autoMerge: false,
      vote: { voterRoles: ['member'], threshold: 0.5, quorum: 0.5, durationDays: 7 } };
  for (const level of ['patch', 'minor', 'major'] as const)
    policy.releases[level] = { approverRoles: ['steward'], minApprovals: 1, reviewPeriodDays: 0, lazyConsensus: false, vetoRoles: [], autoMerge: false,
      vote: { voterRoles: ['member'], threshold: 0.5, quorum: 0.5, durationDays: 7 } };
  Object.assign(policy.automation, { autoDraftRelease: false, appAutopilot: false });
  await json(await page.request.put(`/api/ontologies/${id}/governance`, { data: { policy } }));

  contributor = await signInAs(page, 'Early-close contributor', 'contributor');
  for (let n = 1; n <= 4; n++) members.push(await signInAs(page, `Early-close member ${n}`, 'member'));
  await become(page, owner);
  await json(await page.request.put(`/api/ontologies/${id}/members/${contributor}`, { data: { roles: ['contributor'] } }));
  for (const m of members) await json(await page.request.put(`/api/ontologies/${id}/members/${m}`, { data: { roles: ['member'] } }));
});

test('three yes votes of five pass a change at once, and the two left can no longer vote', async ({ page }) => {
  const { url, id: crId } = await openVote(page, 'Yes');

  // Two yes of five could still lose, so the vote stays open, and a voter can still change their mind.
  await voteAs(page, members[0], url, 'No');
  await expect(actions(page).getByText('You voted “no”. You can change your vote while it’s open.')).toBeVisible();
  await actions(page).getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(actions(page).getByText('You voted “yes”. You can change your vote while it’s open.')).toBeVisible();
  await expect(status(page, 'Voting')).toBeVisible();

  // A contributor isn't a voting member and can't vote.
  await become(page, contributor);
  await page.goto(url);
  await expect(actions(page).getByRole('button', { name: 'Yes', exact: true })).toBeDisabled();

  // The third yes settles it: even if the last two voted no, yes would still have half.
  await voteAs(page, members[1], url, 'Yes');
  await expect(status(page, 'Approved')).toBeVisible();
  await page.getByRole('tab', { name: /^Discussion/ }).click();
  await expect(page.getByText('The vote passed. It closed early: the 2 votes still to come could not change the result.').first()).toBeVisible();
  await expectNoCrash(page);

  // A member who hadn't voted finds the vote closed, in the page and the API.
  await become(page, members[2]);
  await page.goto(url);
  await settle(page);
  await expect(status(page, 'Approved')).toBeVisible();
  await expect(actions(page).getByRole('button', { name: 'Yes', exact: true })).toHaveCount(0);
  const { round } = await json(await page.request.get(`/api/change-requests/${crId}`));
  const late = await page.request.post(`/api/change-requests/${crId}/votes`, { data: { choice: 'no', round } });
  expect(late.status()).toBe(409);

  // The owner merges it, ready for a release.
  await become(page, owner);
  await page.goto(url);
  await actions(page).getByRole('button', { name: 'Merge into working draft' }).click();
  await expect(status(page, 'Merged')).toBeVisible();
});

test('three no votes of five reject a change without waiting for the others', async ({ page }) => {
  const { url } = await openVote(page, 'No');
  await voteAs(page, members[0], url, 'No');
  await expect(actions(page).getByText('You voted “no”. You can change your vote while it’s open.')).toBeVisible();
  await expect(status(page, 'Voting')).toBeVisible();
  await voteAs(page, members[1], url, 'No');
  await expect(status(page, 'Rejected')).toBeVisible();
  await page.getByRole('tab', { name: /^Discussion/ }).click();
  await expect(page.getByText(/rejected/).first()).toBeVisible();
  await expectNoCrash(page);
});

test('a release ballot passes at three yes of five, and waits to be published with no more votes taken', async ({ page }) => {
  await become(page, owner);
  await page.goto(`/o/${id}/releases`);
  await page.getByRole('button', { name: 'Draft release', exact: true }).first().click();
  await page.getByRole('dialog', { name: 'Draft a release', exact: true }).getByRole('button', { name: /^Draft v/ }).click();
  await expect(page).toHaveURL(/\/releases\/rel_/);
  const url = page.url();
  const releaseStatus = page.getByRole('group', { name: 'Release status' });
  const ballot = page.getByRole('group', { name: 'Vote', exact: true });
  await expect(releaseStatus.getByText('Voting', { exact: true })).toBeVisible();
  await actions(page).getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(ballot.getByText('Open', { exact: true })).toBeVisible();

  await voteAs(page, members[0], url, 'Yes');
  await expect(ballot.getByText('Open', { exact: true })).toBeVisible();
  await expect(ballot.getByText(/closes in/)).toBeVisible();

  // The third yes settles it while two members still haven't voted.
  await voteAs(page, members[1], url, 'Yes');
  await expect(ballot.getByText('Passed', { exact: true })).toBeVisible();
  await expect(releaseStatus.getByText('Approved', { exact: true })).toBeVisible();
  await expect(page.getByText('The vote passed. It closed early: the 2 votes still to come could not change the result.')).toBeVisible();
  await expectNoCrash(page);

  // A member who hadn't voted can't vote now, in the page or the API.
  await become(page, members[3]);
  await page.goto(url);
  await expect(ballot.getByText('Passed', { exact: true })).toBeVisible();
  await expect(actions(page).getByRole('button', { name: 'Yes', exact: true })).toHaveCount(0);
  const late = await page.request.post(`/api/releases/${url.split('/releases/')[1]}/votes`, { data: { choice: 'no' } });
  expect(late.status()).toBe(409);
});
