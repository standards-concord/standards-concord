import { test, expect, settle, signIn, uniq } from './fixtures';

test('an owner archives a finished ontology, which stays readable but takes nothing new, and restores it', async ({ page, consoleGuard }) => {
  consoleGuard.allow(/409/); // archiving while a change is open, on purpose
  const json = async (method: 'post' | 'put', url: string, data: object) => {
    const r = await page.request[method](url, { data });
    expect(r.ok(), await r.text()).toBeTruthy();
    return r.json();
  };
  const as = async (name: string) => {
    const { user } = await signIn(page, { name: `${name} ${uniq()}`, role: 'contributor' });
    return { ...user, cookies: (await page.context().cookies()).filter((c) => c.name === 'concord_session') };
  };
  const steward = await as('Steward');
  const owner = await as('Owner');
  const title = `Finished ${uniq()}`;
  const o = await json('post', '/api/ontologies', { title, prefix: 'fin', description: 'A pilot that has ended.', governanceTemplate: 'solo-maintainer' });
  await json('put', `/api/ontologies/${o.id}/members/${steward.id}`, { roles: ['steward'] });
  const cr = await json('post', `/api/ontologies/${o.id}/change-requests`, { title: 'Add Shift', description: 'Why.', submit: true, ops: [{ op: 'addClass', localName: 'Shift', label: 'shift', definition: 'A period of work.' }] });
  const open = async (path: string) => {
    await page.goto(path);
    await settle(page);
  };
  page.on('dialog', (d) => void d.accept());

  // Not while something is still being decided: the change would be stuck.
  await open(`/o/${o.id}/governance`);
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(page.getByText('A change request is still being decided. Finish or withdraw it first.')).toBeVisible();
  await json('post', `/api/change-requests/${cr.id}/withdraw`, {});
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(page.getByRole('note').filter({ hasText: 'Archived on' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit policy' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Lifecycle stage: Archived. Show the full process' })).toBeVisible();

  // An owner can still hand it over or take someone out, and nothing else offers what it would refuse.
  await page.getByRole('button', { name: /^Members and roles/ }).click();
  await page.getByRole('button', { name: 'Transfer ownership' }).click();
  await expect(page.getByRole('combobox', { name: 'New owner' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Remove member' })).toBeVisible();
  await open(`/o/${o.id}/changes`);
  await expect(page.getByRole('heading', { name: 'Change requests', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New change request' })).toHaveCount(0);

  // It leaves the list of ontologies people work on, and can still be found.
  await open('/');
  const card = page.getByRole('heading', { name: title });
  await expect(page.getByText(/^Archived \(\d+\)$/)).toBeVisible();
  await expect(card).toBeHidden();
  await page.getByText(/^Archived \(\d+\)$/).click();
  await expect(card).toBeVisible();

  // The public page says so too.
  await open(`/def/${o.slug}/draft`);
  await expect(page.getByText('This standard is archived')).toBeVisible();

  // A steward reads it, but only an owner restores it.
  await page.context().addCookies(steward.cookies);
  await open(`/o/${o.id}/governance`);
  await expect(page.getByRole('note').filter({ hasText: 'Archived on' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Restore', exact: true })).toHaveCount(0);

  await page.context().addCookies(owner.cookies);
  await open(`/o/${o.id}/governance`);
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.getByRole('note').filter({ hasText: 'Archived on' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Edit policy' })).toBeVisible();
});
