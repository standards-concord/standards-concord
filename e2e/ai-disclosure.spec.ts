import { test, expect, settle, signIn, uniq } from './fixtures';
import type { APIResponse, Cookie, Page } from '@playwright/test';

/**
 * Saying where AI drafted a standard's edits: a contributor drafts a change from plain language, a steward
 * approves and merges it with one a person wrote, and the published version says how AI was used, in Concord
 * and on the public page, for anyone to read.
 *
 * It uses its own ontology so the demo data, shared with the other specs, isn't changed.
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

let id = '';
let slug = '';
let steward = '';
let contributor = '';
let drafted = '';
let version = '';

test('a contributor sees which edits were drafted for them, and that no one has approved them yet', async ({ page }) => {
  steward = (await signInAs(page, { name: `Disclosure steward ${uniq()}`, role: 'steward' })).user.id;
  const created = await json(await page.request.post('/api/ontologies', { data: { title: `Shift swaps ${uniq()}`, prefix: `ad${uniq()}`.replace(/[^a-z0-9]/g, ''), description: 'Swapping volunteer shifts.', governanceTemplate: 'steward-led' } }));
  id = created.id;
  slug = created.slug;
  const policy = structuredClone(created.governance);
  for (const level of ['patch', 'minor', 'major']) {
    Object.assign(policy.changes[level], { approverRoles: ['steward', 'owner'], minApprovals: 1, reviewPeriodDays: 0, autoMerge: false });
    delete policy.changes[level].vote;
  }
  Object.assign(policy.automation, { autoDraftRelease: false, appAutopilot: false });
  await json(await page.request.put(`/api/ontologies/${id}/governance`, { data: { policy } }));

  contributor = (await signInAs(page, { name: `Disclosure contributor ${uniq()}`, role: 'contributor' })).user.id;
  await page.goto(`/o/${id}/changes`);
  await page.getByRole('button', { name: 'New change request' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New change request' });
  await dialog.getByLabel(/^Title/).fill('Model shifts');
  await dialog.getByLabel('Describe the change in plain language').fill('Add a class Shift, a scheduled period when a volunteer performs a role.');
  await dialog.getByRole('button', { name: 'Create and draft changes' }).click();
  await expect(page).toHaveURL(/\/changes\/[^/]+$/);
  drafted = page.url().split('/').pop()!;
  await settle(page);
  const note = page.getByRole('note').filter({ hasText: 'Edits drafted by' });
  await expect(note).toHaveText('Edits drafted by the offline stand-in (no AI model).');

  // Edits the contributor writes themselves carry no such note.
  const byHand = await json(await page.request.post(`/api/ontologies/${id}/change-requests`, { data: {
    title: 'Add venues', description: 'Where shifts happen.', submit: true,
    ops: [{ op: 'addClass', localName: 'Venue', label: 'venue', definition: 'A place where volunteers work.' }],
  } }));
  await page.goto(`/o/${id}/changes/${byHand.id}`);
  await expect(page.getByRole('heading', { name: /Add venues/ })).toBeVisible();
  await expect(page.getByRole('note').filter({ hasText: 'Edits drafted by' })).toHaveCount(0);
  await json(await page.request.post(`/api/change-requests/${drafted}/submit`));

  // The steward approves and merges both, then publishes them as a version.
  await become(page, steward);
  for (const cr of [drafted, byHand.id]) {
    const current = await json(await page.request.get(`/api/change-requests/${cr}`));
    expect((await json(await page.request.post(`/api/change-requests/${cr}/reviews`, { data: { decision: 'approve', round: current.round ?? 1 } }))).status).toBe('approved');
    expect((await json(await page.request.post(`/api/change-requests/${cr}/merge`))).status).toBe('merged');
  }
  const release = await json(await page.request.post(`/api/ontologies/${id}/releases`, { data: { notes: 'Shifts and venues.' } }));
  const published = await json(await page.request.post(`/api/releases/${release.id}/publish`));
  version = published.version;

  await become(page, contributor);
  await page.goto(`/o/${id}/changes/${drafted}`);
  await expect(page.getByRole('note').filter({ hasText: 'Edits drafted by' })).toContainText(/Approved by Disclosure steward/);
  await page.goto(`/o/${id}/releases/${release.id}`);
  const card = page.getByTestId('release-ai-use');
  await expect(card).toHaveText('1 of 2 changes had edits drafted by the offline stand-in (no AI model). Someone other than the author approved it. People wrote the edits of 1 change.');
});

test('someone signed out cannot draft a change, but reads how AI was used on the public page', async ({ page }) => {
  await page.goto(`/o/${id}/changes`);
  await expect(page).toHaveURL(/\/login/);
  expect((await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'Sneak', description: '', naturalLanguage: 'Add a class' } })).status()).toBe(401);
  await page.goto(`/def/${slug}/${version}`);
  await page.getByRole('tab', { name: /Changes/ }).click();
  await expect(page.getByRole('heading', { name: 'How AI was used in this version' })).toBeVisible();
  await expect(page.getByText('1 of 2 changes had edits drafted by the offline stand-in (no AI model).')).toBeVisible();
});
