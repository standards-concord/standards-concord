import type { Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { GovernancePolicy, Role } from '@concord/shared';
import { test, expect, decideAgainst, settle, signIn, uniq } from './fixtures';

/*
 * The Decision panel on a change: what each button does, who and what it waits for, and what can be done once it is
 * decided. Rules a browser can't reach (what an API caller is told) are in apps/server/test/changeDecisions.test.ts.
 */

type Who = { id: string; name: string; cookies: Awaited<ReturnType<ReturnType<Page['context']>['cookies']>> };
const actions = (page: Page) => page.getByRole('group', { name: 'Your actions' });
const decision = (page: Page) => page.getByRole('group', { name: 'Decision', exact: true });
const status = (page: Page) => page.getByRole('button', { name: /^Status: / });
const next = (page: Page) => decision(page).locator('p').filter({ hasText: /^Next: / });

async function send(page: Page, method: 'post' | 'put' | 'patch', url: string, data: object = {}) {
  const r = await page.request[method](url, { data });
  expect(r.ok(), await r.text()).toBeTruthy();
  return r.json();
}
const as = async (page: Page, who: Who) => {
  await page.context().clearCookies();
  await page.context().addCookies(who.cookies);
};

/** A group with these people and this rule for minor changes. The first is its owner, and stays signed in. */
async function group<N extends string>(page: Page, people: Record<N, Role[]>, rule: Partial<GovernancePolicy['changes']['minor']>) {
  const who = {} as Record<N, Who>;
  const names = Object.keys(people) as N[];
  for (const name of names) {
    await page.context().clearCookies();
    const { user } = await signIn(page, { name: `${name} ${uniq()}`, role: 'contributor' });
    who[name] = { ...user, cookies: (await page.context().cookies()).filter((c) => c.name === 'concord_session') };
  }
  await as(page, who[names[0]]);
  const o = await send(page, 'post', '/api/ontologies', { title: `Decisions ${uniq()}`, prefix: 'dc', description: 'How a group decides.', governanceTemplate: 'steward-led' });
  const policy = o.governance as GovernancePolicy;
  policy.automation.autoDraftRelease = false;
  for (const r of Object.values(policy.changes)) Object.assign(r, { approverRoles: ['reviewer'], minApprovals: 1, reviewPeriodDays: 0, autoMerge: false, lazyConsensus: false, selfApproval: false, vetoRoles: [], vote: undefined }, rule);
  await send(page, 'put', `/api/ontologies/${o.id}/governance`, { policy });
  for (const name of names.slice(1)) await send(page, 'put', `/api/ontologies/${o.id}/members/${who[name].id}`, { roles: people[name] });
  return { id: o.id as string, who };
}
const shift = { op: 'addClass', localName: 'Shift', label: 'shift', definition: 'A period of work.' };
const propose = (page: Page, id: string, more: object = {}) =>
  send(page, 'post', `/api/ontologies/${id}/change-requests`, { title: `Add Shift ${uniq()}`, description: 'Why.', submit: true, ops: [shift], ...more }) as Promise<{ id: string; number: number; title: string }>;
const open = async (page: Page, id: string, cr: { id: string }, view = '') => {
  await page.goto(`/o/${id}/changes/${cr.id}${view}`);
  await settle(page);
};

// A change approved and then held read "Needs work" with a Resubmit button, though nobody had asked for any work.
test('a change held for publication reads as approved, with the button that releases it in the Decision panel', async ({ page }) => {
  const { id, who } = await group(page, { Olive: ['owner'], Cat: ['contributor'], Rob: ['reviewer'] }, {});
  await as(page, who.Cat);
  const { useCaseId } = await send(page, 'post', `/api/ontologies/${id}/interviews`);
  await send(page, 'patch', `/api/use-cases/${useCaseId}`, { sections: { name: 'Finding venues' }, terms: [{ label: 'venue', kind: 'class', definition: 'Where events take place.' }] });
  await send(page, 'post', `/api/use-cases/${useCaseId}/visibility`, { visibility: 'public' });
  await send(page, 'post', `/api/use-cases/${useCaseId}/submit`);
  const cr = await send(page, 'post', `/api/ontologies/${id}/synthesise`, { useCaseIds: [useCaseId] });
  await send(page, 'post', `/api/change-requests/${cr.id}/submit`);
  // The step is mentioned while it is still in review.
  await open(page, id, cr);
  await expect(decision(page).getByRole('listitem').filter({ hasText: 'an editor approves exactly what it publishes before it merges' })).toBeVisible();
  await as(page, who.Rob);
  await open(page, id, cr);
  await actions(page).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(status(page)).toContainText('Approved');
  await as(page, who.Olive);
  await send(page, 'post', `/api/change-requests/${cr.id}/merge`);

  // The author isn't told to resubmit, and can't approve it for publishing.
  await as(page, who.Cat);
  await open(page, id, cr);
  await expect(status(page)).toContainText('Approved');
  await expect(next(page)).toHaveText(`Next: Approved. Waiting for ${who.Olive.name} to approve exactly what it publishes.`);
  await expect(page.getByRole('button', { name: 'Resubmit' })).toHaveCount(0);
  await expect(page.getByText(/Sent back for more work/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Approve exactly this for publishing' })).toHaveCount(0);
  await page.goto(`/o/${id}/changes?status=approved`);
  await expect(page.getByRole('main').getByRole('link', { name: new RegExp(cr.title) })).toContainText('Approved');

  await as(page, who.Olive);
  await open(page, id, cr);
  const button = page.getByRole('button', { name: 'Approve exactly this for publishing' });
  await expect(button).toHaveCount(1);
  await expect(actions(page).getByRole('button', { name: 'Resubmit' })).toHaveCount(0);
  await actions(page).getByRole('button', { name: 'Approve exactly this for publishing' }).click();
  await expect(status(page)).toContainText('Merged');
});

// The button said "Object", and one press by someone with a veto rejected the change for good without asking why.
test('someone with a veto is offered Veto, which needs a reason, and others are offered Object', async ({ page }) => {
  const { id, who } = await group(page, { Olive: ['owner'], Vera: ['steward'], Rob: ['reviewer'], Mo: ['member'] }, { vetoRoles: ['steward'] });
  const cr = await propose(page, id);
  await as(page, who.Rob);
  await open(page, id, cr);
  await expect(actions(page).getByRole('button', { name: 'Veto' })).toHaveCount(0);
  await expect(actions(page).getByRole('button', { name: 'Object' })).toHaveAccessibleDescription('Recorded for everyone to see. It doesn’t stop the change.');
  await expect(actions(page).getByRole('button', { name: 'Approve' })).toHaveAccessibleDescription('Counts as a sign-off (0 of 1 so far).');
  await expect(actions(page).getByRole('button', { name: 'Request changes' })).toHaveAccessibleDescription('Stops it and sends it back to the author. Any member can do this.');
  await decideAgainst(page, 'Object', 'We already have Session.');
  await expect(decision(page).getByRole('list', { name: 'Objections and requests for changes' })).toContainText(`${who.Rob.name} objects:We already have Session.`);

  await as(page, who.Vera);
  await open(page, id, cr);
  await expect(actions(page).getByRole('button', { name: 'Object' })).toHaveCount(0);
  await actions(page).getByRole('button', { name: 'Veto' }).click();
  const dialog = page.getByRole('dialog', { name: 'Veto this change?' });
  await expect(dialog.getByRole('button', { name: 'Veto the change' })).toBeDisabled();
  expect((await new AxeBuilder({ page }).include('[role=dialog]').analyze()).violations).toEqual([]);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(actions(page).getByRole('button', { name: 'Veto' })).toBeFocused();
  await decideAgainst(page, 'Veto', 'Out of scope for this standard.');
  await expect(status(page)).toContainText('Rejected');
  // The buttons have gone, so the keyboard stays with the decision they made.
  await expect(decision(page)).toBeFocused();
  await expect(page.getByTestId('decision-outcome')).toContainText('Out of scope for this standard.');

  // Someone who neither wrote it nor edits here can't propose it again.
  await as(page, who.Mo);
  await open(page, id, cr);
  await expect(page.getByTestId('decision-outcome')).toContainText('Rejected by');
  await expect(page.getByRole('button', { name: 'Propose again' })).toHaveCount(0);

  // A rejected change was a dead end: its author had to write every edit again.
  await as(page, who.Olive);
  await open(page, id, cr);
  await decision(page).getByRole('button', { name: 'Propose again' }).click();
  await expect(page).not.toHaveURL(new RegExp(cr.id));
  await expect(status(page)).toContainText('Draft');
  await expect(page.getByText('Proposed changes (1)')).toBeVisible();
  await page.getByRole('link', { name: `#${cr.number}`, exact: true }).click();
  await expect(decision(page).getByText(/Proposed again as #\d+\./)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Propose again' })).toHaveCount(0);
});

// Comments stopped when the vote opened and when the change was decided, and nobody voting saw who had objected.
test('people comment during a vote and after it, and voters see who objects and what decides it', async ({ page }) => {
  const vote = { voterRoles: ['reviewer', 'member'] as Role[], quorum: 0.5, threshold: 0.6, durationDays: 7 };
  const { id, who } = await group(page, { Olive: ['owner'], Rob: ['reviewer'], Mo: ['member'], Cat: ['contributor'] }, { reviewPeriodDays: 3, minApprovals: 0, vote });
  const cr = await propose(page, id);
  await as(page, who.Cat);
  await open(page, id, cr);
  await expect(actions(page).getByRole('button', { name: 'Object' })).toHaveAccessibleDescription('Shown to everyone who votes. It doesn’t stop the vote.');
  await decideAgainst(page, 'Object', 'Nobody asked for this.');
  await as(page, who.Olive);
  await send(page, 'post', '/api/simulation/clock', { advanceDays: 4, ontologyId: id });

  await as(page, who.Rob);
  await open(page, id, cr);
  await expect(status(page)).toContainText('Voting');
  await expect(decision(page)).toContainText(`${who.Cat.name} objects:Nobody asked for this.`);
  await expect(actions(page)).toContainText('It passes if at least 60% of the Yes and No votes are Yes and 50% of voters take part. Abstaining only counts as taking part.');
  await expect(next(page)).toContainText(`Still to vote: ${who.Olive.name}, ${who.Rob.name} and ${who.Mo.name}.`);
  await actions(page).getByRole('button', { name: 'Yes' }).click();
  await expect(actions(page).getByText('You voted “yes”.')).toBeVisible();
  await expect(actions(page).getByRole('button', { name: 'Yes' })).toBeFocused();

  // Cat can't vote, but can still say something.
  await as(page, who.Cat);
  await open(page, id, cr);
  await expect(actions(page).getByRole('button', { name: 'Yes' })).toBeDisabled();
  await actions(page).getByRole('textbox', { name: 'Comment' }).fill('Please think of night workers.');
  await actions(page).getByRole('button', { name: 'Comment' }).click();
  await page.getByRole('tab', { name: /^Discussion/ }).click();
  await expect(page.getByText('Please think of night workers.')).toBeVisible();
  await expect(status(page)).toContainText('Voting');

  await as(page, who.Mo);
  await open(page, id, cr);
  await actions(page).getByRole('button', { name: 'Yes' }).click();
  await expect(status(page)).toContainText('Approved');
  await as(page, who.Olive);
  await open(page, id, cr);
  await actions(page).getByRole('button', { name: 'Merge into working draft' }).click();
  await expect(status(page)).toContainText('Merged');
  await as(page, who.Cat);
  await open(page, id, cr, '?view=discussion');
  await page.getByLabel('Add a comment').fill('This broke our importer.');
  await page.getByRole('button', { name: 'Post comment' }).click();
  await expect(page.getByRole('listitem').getByText('This broke our importer.')).toBeVisible();
  await expect(page.getByLabel('Add a comment')).toHaveValue('');
  await expect(page.getByLabel('Add a comment')).toBeFocused();
  await expect(status(page)).toContainText('Merged');
});

// "Next" named no one, and still said a change was open for comment once its comment period was over.
test('Next names who is awaited, and stays right once the comment period has ended', async ({ page }) => {
  const { id, who } = await group(page, { Olive: ['owner'], Rob: ['reviewer'] }, { lazyConsensus: true, reviewPeriodDays: 3 });
  const cr = await propose(page, id);
  await as(page, who.Rob);
  await open(page, id, cr);
  await expect(actions(page).getByRole('button', { name: 'Object' })).toHaveAccessibleDescription('Then it needs 1 sign-off, instead of passing if nobody objects.');
  await decideAgainst(page, 'Object', 'Not yet.');
  await as(page, who.Olive);
  await send(page, 'post', '/api/simulation/clock', { advanceDays: 4, ontologyId: id });
  await open(page, id, cr);
  await expect(status(page)).toContainText('In review');
  await expect(next(page)).toContainText(`Waiting for ${who.Rob.name}`);
  await expect(next(page)).not.toContainText(/open for comment|unless someone objects/);
});

// Pressing Approve used to drop the keyboard back at the top of the page.
test('the keyboard stays where it was after approving, and after asking for changes', async ({ page }) => {
  const { id, who } = await group(page, { Olive: ['owner'], Rob: ['reviewer'] }, { minApprovals: 2 });
  const cr = await propose(page, id);
  await as(page, who.Rob);
  await open(page, id, cr);
  await actions(page).getByRole('button', { name: 'Approve', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(actions(page).getByText('You previously chose “approve”.')).toBeVisible();
  await expect(actions(page).getByRole('button', { name: 'Approve', exact: true })).toBeFocused();
  await decideAgainst(page, 'Request changes', 'Say who works it.');
  await expect(status(page)).toContainText('Needs work');
  await expect(actions(page).getByRole('button', { name: 'Request changes' })).toBeFocused();
  // The author sees who asked and why, beside Resubmit.
  await as(page, who.Olive);
  await open(page, id, cr);
  await expect(decision(page)).toContainText(`${who.Rob.name} asked for changes:Say who works it.`);
  await actions(page).getByRole('button', { name: 'Resubmit' }).click();
  await expect(status(page)).toContainText('In review');
  await expect(decision(page)).toBeFocused();
});

// Going back to re-read the edits lost a long reason, and one already sent was offered again for the next decision.
test('a reason being written survives a second look at the edits, and isn’t offered again once sent', async ({ page }) => {
  const { id, who } = await group(page, { Olive: ['owner'], Rob: ['reviewer'] }, { minApprovals: 2 });
  const cr = await propose(page, id);
  await as(page, who.Rob);
  await open(page, id, cr);
  await actions(page).getByLabel('Comment', { exact: true }).fill('A note.');
  const why = page.getByRole('dialog').getByLabel('Why?');
  await actions(page).getByRole('button', { name: 'Request changes' }).click();
  await expect(why).toHaveValue('A note.');
  await why.fill('Say who works the shift, and what happens when nobody turns up.');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await actions(page).getByRole('button', { name: 'Request changes' }).click();
  await expect(why).toHaveValue(/what happens when nobody turns up/);
  await page.getByRole('dialog').getByRole('button', { name: 'Request changes' }).click();
  await expect(status(page)).toContainText('Needs work');
  await actions(page).getByRole('button', { name: 'Object' }).click();
  await expect(why).not.toHaveValue(/what happens when nobody turns up/);
});

// A request with no edits could be approved and merged, changing nothing; a report could only be withdrawn.
test('a request with no edits can’t be approved, and is closed with an answer', async ({ page }) => {
  const { id, who } = await group(page, { Olive: ['owner'], Cat: ['contributor'], Rob: ['reviewer'] }, {});
  await as(page, who.Cat);
  const cr = await propose(page, id, { title: 'Is a shift a session?', ops: [] });
  await as(page, who.Rob);
  await open(page, id, cr);
  await expect(actions(page).getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await expect(actions(page).getByRole('button', { name: 'Close with an answer' })).toHaveCount(0);
  await as(page, who.Olive);
  await open(page, id, cr);
  await expect(page.getByRole('button', { name: /Submit for review|Merge/ })).toHaveCount(0);
  await actions(page).getByRole('button', { name: 'Close with an answer' }).click();
  const dialog = page.getByRole('dialog', { name: 'Close with an answer' });
  await dialog.getByLabel('Answer').fill('Yes. Use Session for both.');
  await dialog.getByRole('button', { name: 'Close the request' }).click();
  await expect(status(page)).toContainText('Closed');
  await expect(page.getByTestId('decision-outcome')).toContainText(`Closed with an answer by ${who.Olive.name} on`);
  await expect(decision(page)).toContainText('Yes. Use Session for both.');
});

// A change whose edits stopped applying gave the raw error, not the change that got there first.
test('when an earlier merge is why a change fails, it is named with what to do', async ({ page }) => {
  const { id, who } = await group(page, { Olive: ['owner'], Rob: ['reviewer'] }, {});
  const [first, second] = [await propose(page, id), await propose(page, id)];
  await as(page, who.Rob);
  await send(page, 'post', `/api/change-requests/${first.id}/reviews`, { decision: 'approve', round: 1 });
  await as(page, who.Olive);
  await send(page, 'post', `/api/change-requests/${first.id}/merge`);
  await open(page, id, second);
  await expect(decision(page).getByRole('listitem').filter({ hasText: `#${first.number} merged first and already changes “shift”, so these edits no longer apply.` })).toBeVisible();
  await expect(next(page)).toContainText(/edit/i);
});
