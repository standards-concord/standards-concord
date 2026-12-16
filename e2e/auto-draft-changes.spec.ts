import { test, expect, expectNoCrash, settle, signIn, uniq } from './fixtures';
import type { APIResponse, Cookie, Page } from '@playwright/test';

/**
 * Drafting change requests from new use cases without being asked. An owner turns it on in the governance policy;
 * a contributor's use case becomes public and ready; once no more arrive for a while, Concord drafts one change
 * request from it, which nobody can publish until an editor, steward or owner approves what it publishes. A member
 * who isn't an owner can read the setting but not change it.
 *
 * It uses its own ontology so the demo data, shared with the other specs, isn't changed. It moves the shared clock
 * forward by about a quarter of an hour (the quiet period before drafting).
 */

test.describe.configure({ mode: 'serial' });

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

const SWITCH = 'Draft change requests from new public use cases without being asked';
const SUMMARY = 'draft change requests from new public use cases';

let id = '';
let owner = '';
let contributor = '';
let useCaseTitle = '';

test('an owner turns on drafting from new use cases, and a new public use case gets a draft nobody can publish yet', async ({ page }) => {
  owner = (await signInAs(page, { name: `Auto-draft owner ${uniq()}`, role: 'steward' })).user.id;
  const created = await json(await page.request.post('/api/ontologies', { data: { title: `Shift swaps ${uniq()}`, prefix: `adc${uniq()}`.replace(/[^a-z0-9]/g, ''), description: 'Swapping volunteer shifts.', governanceTemplate: 'steward-led' } }));
  id = created.id;

  // Off unless an owner turns it on.
  await page.goto(`/o/${id}/governance`);
  await settle(page);
  await page.getByRole('button', { name: /Ownership, oversight and automation/ }).click();
  await expect(page.getByRole('listitem').filter({ hasText: SUMMARY })).toHaveText(`Off: ${SUMMARY}`);
  await page.getByRole('button', { name: 'Edit policy' }).click();
  const toggle = page.getByRole('switch', { name: SWITCH });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('button', { name: 'Save policy' }).first().click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await page.reload();
  await settle(page);
  await page.getByRole('button', { name: /Ownership, oversight and automation/ }).click();
  await expect(page.getByRole('listitem').filter({ hasText: SUMMARY })).toHaveText(`On: ${SUMMARY}`);

  // A contributor describes a use case and shares it publicly.
  contributor = (await signInAs(page, { name: `Auto-draft contributor ${uniq()}`, role: 'contributor' })).user.id;
  const s = await json(await page.request.post(`/api/ontologies/${id}/interviews`, { data: {} }));
  useCaseTitle = `Swap a shift ${uniq()}`;
  await json(await page.request.patch(`/api/use-cases/${s.useCaseId}`, { data: {
    sections: { name: useCaseTitle, goal: 'Volunteers swap shifts with each other.' },
    competencyQuestions: [{ question: 'Which shifts are offered for swapping?' }],
    terms: [{ label: 'Shift swap', kind: 'class', definition: 'An offer to exchange one scheduled shift for another.' }],
  } }));
  await json(await page.request.post(`/api/use-cases/${s.useCaseId}/visibility`, { data: { visibility: 'public' } }));
  await json(await page.request.post(`/api/use-cases/${s.useCaseId}/submit`));

  // Nothing is drafted straight away: Concord waits until no more use cases arrive for a while.
  await become(page, owner);
  expect((await json(await page.request.get(`/api/ontologies/${id}/change-requests`))).length).toBe(0);
  await json(await page.request.post('/api/simulation/clock', { data: { advanceDays: 0.01 } }));

  await page.goto(`/o/${id}/changes`);
  await settle(page);
  const link = page.getByRole('link', { name: /Add terms from 1 use case/ });
  await expect(link).toBeVisible();
  await link.click();
  await settle(page);
  await expect(page.getByText('Drafted automatically from new use cases', { exact: false }).first()).toBeVisible();
  // Opened by Concord itself, not by whoever happened to be signed in.
  await expect(page.getByRole('main').getByRole('img', { name: 'Concord', exact: true })).toBeVisible();
  // Like any request drafted from use cases, nothing is published until someone approves exactly what it publishes.
  await expect(page.getByTestId('publication')).toBeVisible();
  await expect(page.getByTestId('publication-approved')).toHaveCount(0);
  await expectNoCrash(page);

  // Whoever puts Concord's draft forward takes it on as a writer, as they would had they drafted it by hand: their own
  // approval isn't someone else's. (It used to count, so one editor could see a request through alone.)
  const crId = page.url().split('/').pop()!;
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByRole('button', { name: 'Submit for review' })).toHaveCount(0);
  const { round } = await json(await page.request.get(`/api/change-requests/${crId}`));
  const reviewed = await json(await page.request.post(`/api/change-requests/${crId}/reviews`, { data: { decision: 'approve', round } }));
  expect(reviewed.revisedBy).toContain(owner);
  expect(reviewed.governance.outcome).not.toBe('approved');
  expect(reviewed.status).not.toBe('approved');

  // The use case is still waiting for a person to triage it, and points at the draft.
  await page.goto(`/o/${id}/use-cases/${s.useCaseId}`);
  await settle(page);
  await expect(page.getByText('Needs triage').first()).toBeVisible();
  await expect(page.getByRole('link', { name: /Add terms from 1 use case/ })).toBeVisible();
  await expectNoCrash(page);
});

test('a member who is not an owner can see the setting but not change it', async ({ page }) => {
  await become(page, contributor);
  await page.goto(`/o/${id}/governance`);
  await settle(page);
  await page.getByRole('button', { name: /Ownership, oversight and automation/ }).click();
  await expect(page.getByRole('listitem').filter({ hasText: SUMMARY })).toHaveText(`On: ${SUMMARY}`);
  await expect(page.getByRole('button', { name: 'Edit policy' })).toHaveCount(0);
  await expect(page.getByRole('switch', { name: SWITCH })).toHaveCount(0);

  // Nor through the API.
  const policy = (await json(await page.request.get(`/api/ontologies/${id}`))).governance;
  policy.automation.autoDraftChanges = false;
  expect((await page.request.put(`/api/ontologies/${id}/governance`, { data: { policy } })).status()).toBe(403);
  await become(page, owner);
  expect((await json(await page.request.get(`/api/ontologies/${id}`))).governance.automation.autoDraftChanges).toBe(true);
  await expectNoCrash(page);
});
