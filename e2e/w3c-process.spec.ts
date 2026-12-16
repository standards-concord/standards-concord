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
  await expect(roles).toContainText('AC representative (Reviewer)');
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
  const release = page.getByRole('list', { name: 'What each kind of release needs' }).getByRole('listitem').nth(1);
  await expect(release).toContainText('Team Contact');
  await expect(release).toContainText('a vote (51% in favour)');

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
  await expect(autoDraft).not.toBeChecked();
  await page.getByRole('switch', { name: 'Nudge reviewers and voters when actions are pending' }).click();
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
  for (const [name, role] of [['Tom Okafor', 'Editor'], ['Gareth Lewis', 'Participant'], ['Mei Chen', 'AC representative']]) {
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
  const clock = await page.request.post('/api/simulation/clock', { data: { advanceDays: 8 } });
  expect(clock.ok(), await clock.text()).toBeTruthy();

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
  for (const voter of [chair.name, 'Gareth Lewis', 'Tom Okafor']) {
    if (voter === chair.name) await asChair(page);
    else await signInAsPersona(page, voter);
    await page.reload();
    await actions(page).getByRole('button', { name: 'Yes' }).click();
    await expect(actions(page).getByText(/You voted “yes”/).or(passed)).toBeVisible();
    if (await passed.isVisible()) break;
  }
  await expect(passed).toBeVisible();
});

test('a minor release shows Approved in the list and on its page after the Advisory Committee ballot, until the Chair publishes it', async ({ page, consoleGuard }) => {
  await asChair(page);
  const currentVersion = async () => (await (await page.request.get(`/api/ontologies/${ontologyId}`)).json()).currentVersion;
  const previous = await currentVersion();
  await page.goto(`/o/${ontologyId}/releases`);
  await page.getByRole('button', { name: 'Draft release' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Draft a release' });
  await expect(dialog.getByText('Includes 2 merged changes')).toBeVisible();
  const draft = dialog.getByRole('button', { name: /^Draft v\d+\.\d+\.\d+$/ });
  const version = (await draft.innerText()).replace('Draft v', '').trim();
  await draft.click();
  await expect(page).toHaveURL(/\/releases\/rel_[^/]+$/);
  const url = page.url();
  const releasePath = `/api/releases/${url.split('/releases/')[1]}`;
  const publishPath = `${releasePath}/publish`;
  const status = page.getByRole('group', { name: 'Release status' });
  const ballot = page.getByRole('group', { name: 'Vote', exact: true });
  await expect(page.getByRole('heading', { name: 'Included changes (2)' })).toBeVisible();
  await expect(status.getByText('Voting', { exact: true })).toBeVisible();
  await expect(ballot.getByText('Open', { exact: true })).toBeVisible();
  await expect(ballot).toContainText('Voters: AC representative');

  consoleGuard.allow(/Failed to load resource: the server responded with a status of 409/);
  const publish = actions(page).getByRole('button', { name: `Publish v${version}` });
  const refused = page.waitForResponse((r) => r.url().endsWith(publishPath) && r.request().method() === 'POST');
  await publish.click();
  expect((await refused).status()).toBe(409);
  await expect(actions(page).getByText(/Not ready to publish/)).toBeVisible();
  expect(await currentVersion()).toBe(previous);

  await signInAsPersona(page, 'Gareth Lewis');
  await page.reload();
  const yes = actions(page).getByRole('button', { name: 'Yes' });
  await expect(yes).toBeDisabled();
  await expect(actions(page)).toContainText('Only AC representative can vote on releases at this level.');
  const denied = await page.request.post(`${releasePath}/votes`, { data: { choice: 'yes' } });
  expect(denied.status()).toBe(403);
  expect((await denied.json()).error).toContain('Only AC representative can vote on releases');
  await signInAsPersona(page, 'Mei Chen');
  await page.reload();
  await yes.click();
  // A passed ballot awaiting publication used to keep showing Voting and an open vote.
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
  expect(await currentVersion()).toBe(previous);
  await publish.click();
  await expect(status.getByText('Published', { exact: true })).toBeVisible({ timeout: 30_000 });
  expect(await currentVersion()).toBe(version);
});
