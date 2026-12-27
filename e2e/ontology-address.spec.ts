import { test, expect, settle, signIn, uniq } from './fixtures';

// Only a file could bring its own address: an ontology started empty always got one under w3id.org, for good.
test('someone chooses the web address of a new ontology’s terms', async ({ page, consoleGuard }) => {
  consoleGuard.allow(/40[09]/); // addresses that can't be used, on purpose
  await signIn(page, { name: `Namer ${uniq()}`, role: 'steward' });
  await page.goto('/');
  const id = uniq();
  const start = async (title: string) => {
    await page.getByRole('button', { name: 'New ontology', exact: true }).click();
    const d = page.getByRole('dialog', { name: 'New ontology' });
    await d.getByLabel('Title').fill(title);
    await d.getByLabel('Description').fill('Swapping shifts between organisations.');
    await expect(d.getByRole('radio', { name: /A Concord address/ })).toBeChecked();
    await d.getByRole('radio', { name: /An address you control/ }).check();
    return { d, address: d.getByLabel('Web address for its terms'), create: d.getByRole('button', { name: 'Create ontology' }) };
  };
  const first = await start(`Own address ${id}`);
  await expect(first.d.getByText('The address can’t be changed later.')).toBeVisible();
  await first.address.fill('shifts');
  await first.create.click();
  await expect(first.d.getByText('The namespace must be a full address, such as https://example.org/vol#')).toBeVisible();
  await first.address.fill('https://schema.org/');
  await first.create.click();
  await expect(first.d.getByText('https://schema.org/ belongs to a published vocabulary.')).toBeVisible();
  // Without a # or / at the end, names would have run on from the address.
  await first.address.fill(`https://example.org/shifts-${id}`);
  await expect(first.d.getByText(`A term will be https://example.org/shifts-${id}#Shift.`)).toBeVisible();
  await first.create.click();
  await expect(page).toHaveURL(/\/o\/ont_[^/]+$/);
  await settle(page);
  const o = await (await page.request.get(`/api/ontologies/${page.url().split('/o/')[1]}`)).json();
  expect([o.namespace, o.ontologyIRI]).toEqual([`https://example.org/shifts-${id}#`, `https://example.org/shifts-${id}`]);

  // Two ontologies can't answer for one address.
  await page.goto('/');
  const second = await start(`Same address ${id}`);
  await second.address.fill(`https://example.org/shifts-${id}#`);
  await second.create.click();
  await expect(second.d.getByText(`Own address ${id} already uses this ontology’s address`)).toBeVisible();
});
