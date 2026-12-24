import { test, expect, settle, signIn, uniq } from './fixtures';

// Nothing in the app could set a publisher or creators, so public pages never said whose standard it was.
test('an owner proposes whose standard it is, and the public page says so once the group agrees', async ({ page }) => {
  test.slow();
  await signIn(page, { name: `Whose owner ${uniq()}`, role: 'steward' });
  await page.goto('/');
  await page.getByRole('button', { name: 'New ontology' }).first().click();
  const create = page.getByRole('dialog', { name: 'New ontology' });
  await expect(create).toContainText('Licence: Creative Commons Attribution 4.0');
  await create.getByLabel('Title').fill(`Whose standard ${uniq()}`);
  await create.getByLabel('Description').fill('A standard with somebody behind it.');
  await create.getByRole('button', { name: 'Create ontology' }).click();
  await expect(page).toHaveURL(/\/o\/ont_[^/]+$/);
  const id = page.url().split('/o/')[1];
  const o = await (await page.request.get(`/api/ontologies/${id}`)).json();
  const policy = o.governance;
  Object.assign(policy.changes.patch, { minApprovals: 1, reviewPeriodDays: 0, autoMerge: true, selfApproval: true });
  expect((await page.request.put(`/api/ontologies/${id}/governance`, { data: { policy } })).ok()).toBeTruthy();
  await page.reload();

  const about = page.getByRole('region', { name: 'About this ontology' });
  await about.getByRole('button', { name: 'Ontology details' }).click();
  await expect(about).toContainText('the public page doesn’t say whose standard this is');
  await about.getByRole('button', { name: 'Change publisher, credits or licence' }).click();
  const dialog = page.getByRole('dialog', { name: 'Whose standard is this?' });
  await expect(dialog.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await dialog.getByLabel('Publisher').fill('Allotment Data Group');
  await dialog.getByLabel('Creators').fill('Leeds Allotments\nYork Allotments');
  await dialog.getByLabel('Licence').selectOption({ label: 'Creative Commons Zero: anyone may use it, no credit needed' });
  await dialog.getByRole('button', { name: 'Propose change' }).click();
  await expect(page).toHaveURL(/\/changes\/cr_/, { timeout: 30_000 });
  await settle(page);
  const proposed = page.getByRole('list', { name: 'Proposed changes' });
  await expect(proposed).toContainText('Change the ontology’s details');
  await expect(proposed).toContainText('Publisher: Allotment Data Group');
  await expect(proposed).toContainText('Creators: Leeds Allotments, York Allotments');

  // It is an ordinary change request: nothing is public until it is approved.
  await page.goto(`/def/${o.slug}/draft`);
  await expect(page.locator('body')).not.toContainText('Allotment Data Group');
  const [cr] = await (await page.request.get(`/api/ontologies/${id}/change-requests`)).json();
  const approved = await page.request.post(`/api/change-requests/${cr.id}/reviews`, { data: { decision: 'approve', round: cr.round } });
  expect((await approved.json()).status).toBe('merged');
  await page.reload();
  const facts = page.locator('dl.meta');
  await expect(facts).toContainText('Allotment Data Group');
  await expect(facts).toContainText('Leeds Allotments, York Allotments');
  await expect(facts).toContainText('publicdomain/zero');

  // Someone who only contributes sees it but isn't offered the form.
  await signIn(page, { name: `Whose contributor ${uniq()}`, role: 'contributor' });
  await page.goto(`/o/${id}`);
  await about.getByRole('button', { name: 'Ontology details' }).click();
  await expect(about).toContainText('Allotment Data Group');
  await expect(about).toContainText('Creative Commons Zero');
  await expect(about.getByRole('button', { name: 'Change publisher, credits or licence' })).toHaveCount(0);
});
