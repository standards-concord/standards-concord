import { test, expect, expectNoCrash, settle, signIn, uniq } from './fixtures';
import type { APIResponse, Cookie, Page } from '@playwright/test';

/**
 * Making problems in imported ontologies fail validation, as an ontology's process chooses. Every change is checked
 * together with what it imports; by default only the ontology's own problems fail it, while an import that can't be
 * loaded and a class an imported ontology makes impossible are only reported. An owner can turn either into a failure
 * in the governance policy, which then blocks approval at once, for changes already checked. A member who isn't an
 * owner can read the settings but not change them.
 *
 * It uses its own ontology so the demo's policy, shared with the other specs, isn't changed. It imports the demo
 * ontology (read only).
 */

test.describe.configure({ mode: 'serial' });

const VOL = 'https://w3id.org/odi/volunteering';
const UNRESOLVED = 'An import that can’t be loaded fails validation';
const IMPORTED_UNSAT = 'An unsatisfiable class in an imported ontology fails validation';

const sessions = new Map<string, Cookie>();
async function signInAs(page: Page, as: { name: string; role: string }) {
  const who = await signIn(page, as);
  const cookie = (await page.context().cookies()).find((c) => c.name === 'concord_session');
  expect(cookie, 'session cookie').toBeTruthy();
  sessions.set(who.user.id, cookie!);
  return who;
}
async function become(page: Page, userId: string) {
  await page.context().clearCookies({ name: 'concord_session' });
  await page.context().addCookies([sessions.get(userId)!]);
}
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}

/** Opens the policy card that holds the import settings, unless it is open already. */
async function openPolicyCard(page: Page) {
  const card = page.getByRole('button', { name: /Ownership, oversight and automation/ });
  await expect(card).toBeVisible();
  if ((await card.getAttribute('aria-expanded')) !== 'true') await card.click();
  await expect(card).toHaveAttribute('aria-expanded', 'true');
}

/** Turns one of the import switches on or off in the governance policy, through the page. */
async function setSwitch(page: Page, id: string, name: string, on: boolean) {
  if (new URL(page.url()).pathname === `/o/${id}/governance`) await page.reload();
  else await page.goto(`/o/${id}/governance`);
  await settle(page);
  await page.getByRole('button', { name: 'Edit policy' }).click();
  await openPolicyCard(page);
  const toggle = page.getByRole('switch', { name });
  await expect(toggle).toHaveAttribute('aria-checked', String(!on));
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', String(on));
  await page.getByRole('button', { name: 'Save policy' }).first().click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
}

async function readOnlySummary(page: Page, id: string) {
  // A goto to the page already open doesn't reload it.
  if (new URL(page.url()).pathname === `/o/${id}/governance`) await page.reload();
  else await page.goto(`/o/${id}/governance`);
  await settle(page);
  await openPolicyCard(page);
  return page.getByRole('list', { name: 'Import checks' });
}

let id = '';
let owner = '';
let steward = '';
let unresolvedCr = '';
let impossibleCr = '';
const nowhere = `https://example.org/not-hosted-${uniq()}`;

test('an owner makes an import that can’t be loaded fail validation, and a change already checked stops passing', async ({ page }) => {
  owner = (await signInAs(page, { name: `Import rules owner ${uniq()}`, role: 'steward' })).user.id;
  const created = await json(await page.request.post('/api/ontologies', { data: { title: `Shared shifts ${uniq()}`, prefix: `irc${uniq()}`.replace(/[^a-z0-9]/g, ''), description: 'Shifts shared between groups.', governanceTemplate: 'steward-led' } }));
  id = created.id;

  // Off unless an owner turns it on.
  const summary = await readOnlySummary(page, id);
  await expect(summary.getByRole('listitem').filter({ hasText: 'can’t be loaded' })).toHaveText('Off: an import that can’t be loaded fails validation');
  await expect(summary.getByRole('listitem').filter({ hasText: 'unsatisfiable' })).toHaveText('Off: an unsatisfiable class in an imported ontology fails validation');

  // A change importing something Concord doesn't host: reported, but it passes.
  const cr = await json(await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'Import a shift standard', description: 'Reuse their shifts.', kind: 'feature', ops: [{ op: 'addImport', iri: nowhere }] } }));
  unresolvedCr = cr.id;
  expect(cr.validation.passed).toBe(true);
  expect(cr.validation.imports.unresolved).toEqual([{ iri: nowhere, via: expect.any(String), reason: 'not-hosted' }]);
  expect((await json(await page.request.post(`/api/change-requests/${unresolvedCr}/submit`))).governance.validationOk).toBe(true);
  await page.goto(`/o/${id}/changes/${unresolvedCr}?view=checks`);
  await expect(page.getByRole('button', { name: /Imported ontologies/ })).toContainText('1 not checked', { timeout: 30_000 });
  await expect(page.getByRole('group', { name: 'Health summary' })).toContainText('Passed');

  await setSwitch(page, id, UNRESOLVED, true);
  await expect((await readOnlySummary(page, id)).getByRole('listitem').filter({ hasText: 'can’t be loaded' })).toHaveText('On: an import that can’t be loaded fails validation');

  // The same change, not checked again, now fails, and says which rule.
  await page.goto(`/o/${id}/changes/${unresolvedCr}?view=checks`);
  const imported = page.getByRole('button', { name: /Imported ontologies/ });
  await expect(imported).toContainText('fails this ontology’s import rules', { timeout: 30_000 });
  await expect(page.getByRole('group', { name: 'Health summary' })).toContainText('Failing');
  await expect(page.getByRole('list', { name: 'Fails this ontology’s import rules' })).toContainText(`imports that can't be loaded as failures: ${nowhere} (not hosted on Concord)`);
  const after = await json(await page.request.get(`/api/change-requests/${unresolvedCr}`));
  expect(after.validation.passed).toBe(false);
  expect(after.governance.validationOk).toBe(false);
  expect(after.governance.unmet.join(' ')).toContain(nowhere);

  // Choosing another template while editing keeps the import rules: templates are about who decides, not what the checks require.
  await page.goto(`/o/${id}/governance`);
  await settle(page);
  await page.getByRole('button', { name: 'Edit policy' }).click();
  await page.getByRole('button', { name: /^Lazy consensus \(Apache \/ IETF style\)/ }).click();
  await openPolicyCard(page);
  await expect(page.getByRole('switch', { name: UNRESOLVED })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('button', { name: 'Discard' }).first().click();
  await expect(page.getByRole('button', { name: 'Edit policy' })).toBeVisible();
  // Approval waits on it, and says why.
  await page.goto(`/o/${id}/changes/${unresolvedCr}`);
  await expect(page.getByText('Validation must pass before approval')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('listitem').filter({ hasText: `imports that can't be loaded as failures: ${nowhere}` }).first()).toBeVisible();
  await expectNoCrash(page);
});

test('an owner makes a class an imported ontology makes impossible fail validation', async ({ page }) => {
  await become(page, owner);
  // Imports the demo ontology and keeps two of its classes apart, so its online locations can never exist. That class
  // is the demo ontology's, so by default this is only reported.
  const cr = await json(await page.request.post(`/api/ontologies/${id}/change-requests`, {
    data: {
      title: 'Keep online and other locations apart',
      description: 'Import volunteering, and say online locations are never locations.',
      kind: 'feature',
      ops: [
        { op: 'addImport', iri: VOL },
        { op: 'addDisjointness', classes: [`${VOL}#OnlineLocation`, `${VOL}#Location`] },
      ],
    },
  }));
  impossibleCr = cr.id;
  expect(cr.validation.imports.inheritedUnsatisfiable).toEqual([`${VOL}#OnlineLocation`]);
  expect(cr.validation.passed).toBe(true);

  await setSwitch(page, id, IMPORTED_UNSAT, true);
  const summary = await readOnlySummary(page, id);
  await expect(summary.getByRole('listitem').filter({ hasText: 'unsatisfiable' })).toHaveText('On: an unsatisfiable class in an imported ontology fails validation');

  await page.goto(`/o/${id}/changes/${impossibleCr}?view=checks`);
  await expect(page.getByRole('button', { name: /Imported ontologies/ })).toContainText('fails this ontology’s import rules', { timeout: 30_000 });
  await expect(page.getByRole('list', { name: 'Fails this ontology’s import rules' })).toContainText('unsatisfiable classes in imported ontologies as failures: OnlineLocation can never have members');
  expect((await json(await page.request.get(`/api/change-requests/${impossibleCr}`))).governance.validationOk).toBe(false);

  // Turning the rule off again passes it at once.
  await setSwitch(page, id, IMPORTED_UNSAT, false);
  const back = await json(await page.request.get(`/api/change-requests/${impossibleCr}`));
  expect(back.validation.passed).toBe(true);
  expect(back.validation.processFailures).toBeUndefined();
  await expectNoCrash(page);
});

test('a member who is not an owner can see the import settings but not change them', async ({ page }) => {
  const member = (steward = (await signInAs(page, { name: `Import rules steward ${uniq()}`, role: 'contributor' })).user.id);
  // A steward and editor of this ontology (sign-in roles apply to the demo ontology only).
  await become(page, owner);
  await json(await page.request.put(`/api/ontologies/${id}/members/${member}`, { data: { roles: ['steward', 'editor'] } }));
  await become(page, member);
  const summary = await readOnlySummary(page, id);
  await expect(summary.getByRole('listitem').filter({ hasText: 'can’t be loaded' })).toHaveText('On: an import that can’t be loaded fails validation');
  await expect(page.getByRole('button', { name: 'Edit policy' })).toHaveCount(0);
  await expect(page.getByRole('switch', { name: UNRESOLVED })).toHaveCount(0);

  // Nor through the API.
  const policy = (await json(await page.request.get(`/api/ontologies/${id}`))).governance;
  policy.importChecks = {};
  expect((await page.request.put(`/api/ontologies/${id}/governance`, { data: { policy } })).status()).toBe(403);
  await become(page, owner);
  expect((await json(await page.request.get(`/api/ontologies/${id}`))).governance.importChecks).toEqual({ failOnUnresolved: true, failOnImportedUnsatisfiable: false });
  await expectNoCrash(page);
});

// Used to go wrong: a working draft failing an import rule showed a tick and "Healthy, with notes" in its header, while
// every change on the ontology was blocked.
test('a working draft that fails an import rule says it needs fixing, and which rule', async ({ page }) => {
  await become(page, owner);
  // Take the import that can't be loaded into the working draft while the rule is off: one approval, no waiting.
  await setSwitch(page, id, UNRESOLVED, false);
  const policy = (await json(await page.request.get(`/api/ontologies/${id}`))).governance;
  for (const level of ['patch', 'minor', 'major']) Object.assign(policy.changes[level], { approverRoles: ['steward'], minApprovals: 1, reviewPeriodDays: 0, lazyConsensus: false, vote: undefined });
  await json(await page.request.put(`/api/ontologies/${id}/governance`, { data: { policy } }));
  await become(page, steward);
  const { round } = await json(await page.request.get(`/api/change-requests/${unresolvedCr}`));
  const reviewed = await json(await page.request.post(`/api/change-requests/${unresolvedCr}/reviews`, { data: { decision: 'approve', round } }));
  await become(page, owner);
  if (reviewed.status !== 'merged') expect((await json(await page.request.post(`/api/change-requests/${unresolvedCr}/merge`))).status).toBe('merged');

  await page.goto(`/o/${id}`);
  await settle(page);
  await expect(page.getByRole('button', { name: /^Health: / })).not.toHaveAccessibleName(/Needs fixing/);

  await setSwitch(page, id, UNRESOLVED, true);
  await page.goto(`/o/${id}`);
  await settle(page);
  const chip = page.getByRole('button', { name: 'Health: Needs fixing. Show details' });
  await expect(chip).toBeVisible();
  await chip.click();
  const panel = page.getByRole('dialog', { name: /^Health: / });
  await expect(panel.getByRole('listitem').filter({ hasText: 'Import rules' })).toContainText(`imports that can't be loaded as failures: ${nowhere}`);
  await expect(panel.getByRole('listitem').filter({ hasText: 'Overall validation' })).toContainText('Failing');
  // A merged change keeps the verdict it was decided on.
  expect((await json(await page.request.get(`/api/change-requests/${unresolvedCr}`))).validation.passed).toBe(true);
  await expectNoCrash(page);
});
