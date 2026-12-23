import type { Cookie, Page } from '@playwright/test';
import { test, expect, settle, signIn, signInAsPersona, uniq } from './fixtures';

test.describe.configure({ mode: 'serial' });

let ontologyId: string;
let chairCookies: Cookie[];
const chair = { name: `Casey Chair ${uniq()}`, role: 'steward' };

// Signing in by name creates a new person each time. Keep the ontology creator's session.
async function asChair(page: Page) {
  if (!chairCookies) {
    await signIn(page, chair);
    chairCookies = await page.context().cookies();
  } else {
    await page.context().clearCookies();
    await page.context().addCookies(chairCookies);
  }
}

const memberRow = (page: Page, name: string) => page.getByRole('group', { name, exact: true });
const actions = (page: Page) => page.getByRole('group', { name: 'Your actions' });

async function draftAndSubmit(page: Page, term: string) {
  await page.goto(`/o/${ontologyId}/changes`);
  await page.getByRole('button', { name: 'New change request' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New change request' });
  await dialog.getByLabel('Title').fill(`Add ${term}`);
  await dialog.getByLabel('Describe the change in plain language').fill(`Add a class ${term}.`);
  await dialog.getByRole('button', { name: 'Create and draft changes' }).click();
  await expect(page).toHaveURL(/\/changes\/cr_/, { timeout: 30_000 });
  await actions(page).getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Level: minor/ })).toBeVisible();
  return page.url();
}

async function expectSourcesAndRoles(page: Page) {
  const roles = page.getByLabel('Role names in this policy');
  await expect(roles).toContainText('Chair (Steward)');
  // Releases are decided within the Working Group, so there is no Advisory Committee role.
  await expect(roles).not.toContainText('AC representative');
  await expect(roles).not.toContainText('Editor (Editor)');
  await expect(page.getByRole('link', { name: 'W3C Process Document, 18 August 2025' })).toHaveAttribute('href', 'https://www.w3.org/policies/process/20250818/');
  await expect(page.getByRole('link', { name: 'Worked example: Dataset Exchange Working Group charter' })).toHaveAttribute('href', 'https://www.w3.org/2026/04/dx-wg-charter.html');
}

test('a W3C Working Group policy can be chosen when creating an ontology, with W3C role names and sources', async ({ page }) => {
  await asChair(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'New ontology' }).click();
  const dialog = page.getByRole('dialog', { name: 'New ontology' });
  // Both pickers now name W3C explicitly as one example among several.
  await expect(dialog.getByText('W3C Working Group is one of several example templates. You can change any rule on the Governance page.')).toBeVisible();
  const id = uniq();
  await dialog.getByLabel('Title').fill(`Dataset exchange ${id}`);
  await dialog.getByLabel('Prefix').fill(`dx${id}`);
  await dialog.getByLabel('Description').fill('Sharing dataset descriptions between catalogues.');
  await dialog.getByLabel('Governance policy').selectOption({ label: 'W3C Working Group' });
  await dialog.getByRole('button', { name: 'Create ontology' }).click();
  await expect(page).toHaveURL(/\/o\/[^/]+$/);
  ontologyId = page.url().split('/o/')[1];

  await page.goto(`/o/${ontologyId}/governance`);
  await expect(page.getByText('In short', { exact: true })).toBeVisible();
  await expect(page.getByText('W3C Working Group.', { exact: true })).toBeVisible();
  await expectSourcesAndRoles(page);
  const changes = page.getByRole('list', { name: 'What each kind of change needs' }).getByRole('listitem');
  await expect(changes.nth(1)).toContainText('accepted if nobody objects');
  await expect(changes.nth(1)).toContainText('Chair');
  const releases = page.getByRole('list', { name: 'What each kind of release needs' }).getByRole('listitem');
  await expect(releases.nth(1)).toContainText('accepted if nobody objects');
  await expect(releases.nth(1)).toContainText('a vote only if someone objects');
  await expect(releases.nth(1)).toContainText('published automatically');
  await expect(releases.nth(1)).not.toContainText('Team Contact');
  await expect(releases.nth(2)).toContainText('a vote (51% in favour)');
  await expect(releases.nth(2)).toContainText('published automatically');

  await page.getByRole('button', { name: 'Edit policy' }).click();
  await expect(page.getByText('W3C Working Group is one of several example templates. Pick one and change any rule below.')).toBeVisible();
  await expect(page.getByRole('button', { name: /^W3C Working Group/, pressed: true })).toBeVisible();
  await page.getByRole('button', { name: /^Working group \(formal vote\)/ }).click();
  await expect(page.getByLabel('Role names in this policy')).toHaveCount(0);
  await expect(page.getByRole('link', { name: /W3C Process Document/ })).toHaveCount(0);
  await page.getByRole('button', { name: /^W3C Working Group/ }).click();

  await page.getByRole('button', { name: 'Change request rules' }).click();
  await page.getByRole('button', { name: 'Edit major' }).click();
  const conditional = page.getByRole('switch', { name: 'Vote only if someone objects (major)' });
  await expect(conditional).toBeChecked();
  await conditional.click();
  await expect(changes.nth(2)).toContainText('a vote (51% in favour)');
  await conditional.click();
  await expect(changes.nth(2)).toContainText('a vote only if someone objects');
  await page.getByRole('button', { name: 'Ownership, oversight and automation' }).click();
  const autoDraft = page.getByRole('switch', { name: 'Draft a release automatically when approved changes accumulate' });
  await expect(autoDraft).toBeChecked();
  await page.getByRole('switch', { name: 'Remind people in their private feed before a review or vote closes' }).click();
  await page.getByRole('button', { name: 'Save policy' }).first().click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText('W3C Working Group (customised).', { exact: true })).toBeVisible();
  await expectSourcesAndRoles(page);
});

test('members get W3C role names, and only the Chair or Team Contact can change them', async ({ page }) => {
  await asChair(page);
  await page.goto(`/o/${ontologyId}/governance#roles`);
  await settle(page);
  await expect(memberRow(page, chair.name)).toContainText('Chair');
  await page.getByRole('button', { name: /^Invite people/ }).click();
  await page.getByRole('button', { name: 'Add a simulated member' }).click();
  for (const name of ['Tom Okafor', 'Gareth Lewis', 'Mei Chen', 'Aisha Rahman']) {
    const pick = page.getByRole('combobox', { name: 'Person to add' });
    const option = pick.getByRole('option', { name });
    await pick.selectOption({ label: (await option.innerText()).trim() });
    await page.getByRole('button', { name: 'Add as contributor' }).click();
    await expect(memberRow(page, name).getByText('Commenter', { exact: true })).toBeVisible();
  }
  for (const [name, role] of [['Tom Okafor', 'Editor'], ['Gareth Lewis', 'Participant'], ['Mei Chen', 'Participant']]) {
    const row = memberRow(page, name);
    await row.getByRole('button', { name: 'Edit roles' }).click();
    const chip = row.getByRole('button', { name: role, exact: true });
    await chip.click();
    await expect(chip).toHaveAttribute('aria-pressed', 'true');
    await row.getByRole('button', { name: 'Done' }).click();
    await expect(row.getByText(role, { exact: true })).toBeVisible();
  }

  await signInAsPersona(page, 'Tom Okafor');
  await page.reload();
  await settle(page);
  await expect(memberRow(page, 'Aisha Rahman')).toContainText('Commenter');
  await expect(page.getByRole('button', { name: 'Edit policy' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Edit roles' })).toHaveCount(0);
});

// The template's Call for Consensus (CfC) and Formal Objection paths.
test('a change with no objection is accepted when the Call for Consensus ends, and an objection leads to a Chair-called vote', async ({ page }) => {
  await signInAsPersona(page, 'Tom Okafor');
  const a = await draftAndSubmit(page, `Dataset${uniq()}`);
  const b = await draftAndSubmit(page, `Catalogue${uniq()}`);
  await signInAsPersona(page, 'Aisha Rahman');
  await page.reload();
  await actions(page).getByRole('textbox').fill('This overlaps the existing catalogue definition.');
  await actions(page).getByRole('button', { name: 'Object' }).click();
  await expect(actions(page)).toContainText('You previously chose “object”.');
  // Aisha's later approval withdraws her own objection. Gareth's still needs a Chair.
  await signInAsPersona(page, 'Gareth Lewis');
  await page.reload();
  await actions(page).getByRole('button', { name: 'Object' }).click();
  await expect(actions(page)).toContainText('You previously chose “object”.');
  await tick(page, 8);

  await signInAsPersona(page, 'Aisha Rahman');
  await page.goto(a);
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
  await page.goto(b);
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  await expect(actions(page)).toContainText('only Chair approvals count');
  await actions(page).getByRole('button', { name: 'Approve' }).click();
  await expect(actions(page)).toContainText('You previously chose “approve”.');
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  await expect(page.getByText(/Approvals: 0\/1 from Chair/)).toBeVisible();

  await asChair(page);
  await page.reload();
  await actions(page).getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByRole('button', { name: /^Status: Voting/ })).toBeVisible();
  await signInAsPersona(page, 'Aisha Rahman');
  await page.reload();
  await expect(actions(page).getByRole('button', { name: 'Yes' })).toBeDisabled();
  await expect(actions(page)).toContainText('Only Participant, Editor, Chair can vote on this.');
  await expect(page.getByText('Voters: Participant, Editor, Chair')).toBeVisible();
  const denied = await page.request.post(`/api/change-requests/${b.split('/changes/')[1]}/votes`, { data: { choice: 'yes', round: 1 } });
  expect(denied.status()).toBe(403);
  expect((await denied.json()).error).toContain('Only Participant / Editor / Chair');

  const passed = page.getByRole('button', { name: /^Status: (Approved|Merged)/ });
  for (const voter of [chair.name, 'Gareth Lewis', 'Tom Okafor', 'Mei Chen']) {
    if (voter === chair.name) await asChair(page);
    else await signInAsPersona(page, voter);
    await page.reload();
    await actions(page).getByRole('button', { name: 'Yes' }).click();
    await expect(actions(page).getByText(/You voted “yes”/).or(passed)).toBeVisible();
    if (await passed.isVisible()) break;
  }
  await expect(passed).toBeVisible();
});

// Run the governance tick now (the server's own runs once a minute) by moving this group's clock forward, which only
// those running it may do.
async function tick(page: Page, advanceDays = 0.01) {
  const cookies = await page.context().cookies();
  await asChair(page);
  const res = await page.request.post('/api/simulation/clock', { data: { advanceDays, ontologyId } });
  expect(res.ok(), await res.text()).toBeTruthy();
  await page.context().clearCookies();
  await page.context().addCookies(cookies);
}

type ReleaseRow = { id: string; version: string; status: string; createdBy: string; governance?: { outcome: string } };
const openRelease = async (page: Page): Promise<ReleaseRow> => {
  const list = (await (await page.request.get(`/api/ontologies/${ontologyId}/releases`)).json()) as ReleaseRow[];
  const open = list.find((r) => r.status === 'voting');
  expect(open, JSON.stringify(list)).toBeTruthy();
  return open!;
};
const currentVersion = async (page: Page) => (await (await page.request.get(`/api/ontologies/${ontologyId}`)).json()).currentVersion as string;

// Until 0.61.0 a Chair or Team Contact drafted each release, minor and major ones waited for a 28-day Advisory
// Committee ballot, and then someone still had to press Publish. Now nobody has to do anything.
test('a release is drafted automatically and published a week later when nobody objects, without anyone pressing Publish', async ({ page }) => {
  await asChair(page);
  const previous = await currentVersion(page);
  await tick(page);
  const release = await openRelease(page);
  expect(release).toMatchObject({ createdBy: 'system', governance: { outcome: 'review' } });

  await page.goto(`/o/${ontologyId}/releases`);
  const entry = page.getByRole('region', { name: 'In progress' }).getByRole('link', { name: `v${release.version}` });
  await expect(entry.getByText('Open for objections', { exact: true })).toBeVisible();
  await entry.click();
  await expect(page).toHaveURL(new RegExp(`/releases/${release.id}$`));
  await expect(page.getByText(/^Drafted automatically/)).toBeVisible();
  await expect(page.getByText(/Accepted if nobody objects by/)).toBeVisible();
  await expect(actions(page)).toContainText('Silence counts as agreement. A No is an objection and turns this into a vote.');
  await expect(actions(page)).toContainText('Published automatically as soon as the decision passes.');
  await expect(actions(page).getByRole('button', { name: `Publish v${release.version}` })).toBeDisabled();

  // A Commenter can't object to a release.
  await signInAsPersona(page, 'Aisha Rahman');
  await page.reload();
  await expect(actions(page).getByRole('button', { name: 'No' })).toBeDisabled();
  await expect(actions(page)).toContainText('Only Participant, Editor, Chair can vote on releases at this level.');
  const denied = await page.request.post(`/api/releases/${release.id}/votes`, { data: { choice: 'no' } });
  expect(denied.status()).toBe(403);
  expect((await denied.json()).error).toContain('Only Participant / Editor / Chair can vote on releases');

  expect(await currentVersion(page)).toBe(previous);
  await tick(page, 8);
  await expect.poll(() => currentVersion(page), { timeout: 30_000 }).toBe(release.version);
  await page.reload();
  await expect(page.getByRole('group', { name: 'Release status' }).getByText('Published', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^How this was approved/ })).toBeVisible();
});

test('a No turns a release Call for Consensus into a Working Group vote, and the release is published as soon as the vote passes', async ({ page }) => {
  await asChair(page);
  // The change approved while the last release's call was open merges now, and the next release is drafted.
  await tick(page);
  const release = await openRelease(page);
  expect(release.governance).toEqual({ outcome: 'review' });
  const status = page.getByRole('group', { name: 'Release status' });

  await signInAsPersona(page, 'Gareth Lewis');
  await page.goto(`/o/${ontologyId}/releases/${release.id}`);
  await expect(status.getByText('Open for objections', { exact: true })).toBeVisible();
  const voted = () => page.waitForResponse((r) => r.url().endsWith(`/api/releases/${release.id}/votes`) && r.request().method() === 'POST');
  let response = voted();
  await actions(page).getByRole('button', { name: 'No' }).click();
  expect((await response).status()).toBe(200);
  await expect(status.getByText('Voting', { exact: true })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Vote', exact: true })).toContainText('Voters: Participant, Editor, Chair');
  await expect(actions(page)).not.toContainText('Silence counts as agreement');

  for (const voter of ['Tom Okafor', 'Mei Chen', chair.name]) {
    if (voter === chair.name) await asChair(page);
    else await signInAsPersona(page, voter);
    await page.reload();
    await expect(status.getByText('Voting', { exact: true })).toBeVisible();
    response = voted();
    await actions(page).getByRole('button', { name: 'Yes' }).click();
    expect((await response).status()).toBe(200);
  }
  // Three of four voted yes: the vote passed and published the release, with nobody pressing Publish.
  await expect(status.getByText('Published', { exact: true })).toBeVisible({ timeout: 30_000 });
  expect(await currentVersion(page)).toBe(release.version);
});

// Regression: a passed ballot on a release that waits for someone to publish it used to keep showing Voting, a
// countdown and vote buttons. The W3C template now publishes on its own, so this uses a customised copy that doesn't.
test('a release ballot that passed shows Approved in the list and on its page until a Chair publishes it, when the policy does not publish automatically', async ({ page, consoleGuard }) => {
  await asChair(page);
  const ontology = await (await page.request.get(`/api/ontologies/${ontologyId}`)).json();
  const policy = structuredClone(ontology.governance);
  policy.templateId = 'custom';
  policy.name = 'W3C Working Group (customised)';
  policy.releases.minor = { ...policy.releases.minor, lazyConsensus: false, autoMerge: false, vote: { voterRoles: ['member', 'editor', 'steward'], threshold: 0.51, quorum: 0, durationDays: 7 } };
  policy.automation.autoDraftRelease = false;
  const saved = await page.request.put(`/api/ontologies/${ontologyId}/governance`, { data: { policy } });
  expect(saved.ok(), await saved.text()).toBeTruthy();

  await signInAsPersona(page, 'Tom Okafor');
  await draftAndSubmit(page, `Distribution${uniq()}`);
  await tick(page, 8);

  await asChair(page);
  const previous = await currentVersion(page);
  await page.goto(`/o/${ontologyId}/releases`);
  await page.getByRole('button', { name: 'Draft release' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Draft a release' });
  await expect(dialog.getByText('Includes 1 merged change')).toBeVisible();
  const draft = dialog.getByRole('button', { name: /^Draft v\d+\.\d+\.\d+$/ });
  const version = (await draft.innerText()).replace('Draft v', '').trim();
  await draft.click();
  await expect(page).toHaveURL(/\/releases\/rel_[^/]+$/);
  const url = page.url();
  const releasePath = `/api/releases/${url.split('/releases/')[1]}`;
  const publishPath = `${releasePath}/publish`;
  const status = page.getByRole('group', { name: 'Release status' });
  const ballot = page.getByRole('group', { name: 'Vote', exact: true });
  await expect(status.getByText('Voting', { exact: true })).toBeVisible();
  await expect(ballot.getByText('Open', { exact: true })).toBeVisible();

  consoleGuard.allow(/Failed to load resource: the server responded with a status of 409/);
  const publish = actions(page).getByRole('button', { name: `Publish v${version}` });
  const refused = page.waitForResponse((r) => r.url().endsWith(publishPath) && r.request().method() === 'POST');
  await publish.click();
  expect((await refused).status()).toBe(409);
  await expect(actions(page).getByText(/Not ready to publish/)).toBeVisible();

  const yes = actions(page).getByRole('button', { name: 'Yes' });
  for (const voter of [chair.name, 'Tom Okafor', 'Gareth Lewis', 'Mei Chen']) {
    if (voter === chair.name) await asChair(page);
    else await signInAsPersona(page, voter);
    await page.reload();
    await expect(status.getByText(/^(Voting|Approved)$/)).toBeVisible();
    // The vote closes as soon as its result is certain (0.60.0): three yes of four already settle it.
    if (await status.getByText('Approved', { exact: true }).isVisible()) break;
    const voted = page.waitForResponse((r) => r.url().endsWith(`${releasePath}/votes`) && r.request().method() === 'POST');
    await yes.click();
    expect((await voted).status()).toBe(200);
  }
  await page.reload();
  await expect(page.getByText('The vote passed.', { exact: false })).toBeVisible();
  await expect(status.getByText('Approved', { exact: true })).toBeVisible();
  await expect(ballot.getByText('Passed', { exact: true })).toBeVisible();
  await expect(ballot.getByText(/closes in/)).toHaveCount(0);
  await expect(ballot.getByText('Open', { exact: true })).toHaveCount(0);
  await expect(yes).toHaveCount(0);
  await expect(publish).toBeDisabled();
  await expect(actions(page)).toContainText('A Chair or Team Contact publishes releases');

  // The list used to say Voting even when the release page showed Approved.
  await page.getByRole('navigation', { name: 'Changes pages' }).getByRole('link', { name: 'Releases' }).click();
  const entry = page.getByRole('region', { name: 'In progress' }).getByRole('link', { name: `v${version}` });
  await expect(entry.getByText('Approved', { exact: true })).toBeVisible();
  await entry.click();
  await expect(page).toHaveURL(url);

  await signInAsPersona(page, 'Tom Okafor');
  expect((await page.request.post(publishPath)).status()).toBe(403);
  await asChair(page);
  await page.reload();
  await expect(publish).toBeEnabled();
  expect(await currentVersion(page)).toBe(previous);
  await publish.click();
  await expect(status.getByText('Published', { exact: true })).toBeVisible({ timeout: 30_000 });
  expect(await currentVersion(page)).toBe(version);
});
