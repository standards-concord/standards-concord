import type { Page } from '@playwright/test';
import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** A rule whose allowed values are datatypes themselves, such as what a spreadsheet's column holds. */

const notice = (page: Page) => page.getByRole('status').filter({ hasText: /Proposed as|Saved as draft/ });
const picker = (page: Page) => page.getByRole('group', { name: 'Allowed datatypes' });
const approve = (page: Page) => page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
const level = (page: Page, is: string) => expect(page.getByRole('button', { name: new RegExp(`^Level: ${is}`) })).toBeVisible();

test('a rule can allow some datatypes as values, and data is checked against them', async ({ page }) => {
  test.setTimeout(120_000);
  const u = uniq().replace(/[^a-z]/g, 'x');
  const ns = `https://example.org/sheets-${u}#`;
  await signIn(page, { name: `Sheets ${u}`, role: 'steward' });
  const made = await page.request.post('/api/ontologies', { data: {
    title: `Sheets ${u}`, description: 'What spreadsheets hold.', prefix: `s${u}`, governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/',
    turtle: `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix s: <${ns}> .
s:Column a owl:Class ; rdfs:label "column"@en ; skos:definition "A column of a sheet."@en .
s:holds a owl:ObjectProperty ; rdfs:label "holds"@en ; skos:definition "The type of a column's values."@en .`,
  } });
  expect(made.ok(), await made.text()).toBeTruthy();
  const { id } = await made.json();
  const at = `/o/${id}/browse?term=${encodeURIComponent(`${ns}Column`)}`;
  const source = async (format: string) => (await page.request.get(`/api/ontologies/${id}/source?format=${format}`)).text();

  await page.goto(at);
  await page.getByRole('button', { name: 'Add a rule', exact: true }).click();
  const add = page.getByRole('form', { name: 'Add a rule to column' });
  await add.getByRole('combobox', { name: /^Property/ }).selectOption({ label: 'holds' });
  await add.getByLabel('Its values are').selectOption({ label: 'Some datatypes, such as Date or String' });
  await expect(add.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await picker(page).getByRole('checkbox', { name: 'Date', exact: true }).check();
  await picker(page).getByRole('checkbox', { name: 'String', exact: true }).check();
  await add.getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByText('holds only one of Date, String').first()).toBeVisible();
  await level(page, 'major');
  await approve(page);
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
  expect(await source('shacl')).toMatch(/sh:in \(\s*xsd:date\s+xsd:string\s*\)/);
  expect(await source('turtle')).not.toMatch(/owl:oneOf/);

  await page.goto(`/o/${id}/validate`);
  await page.getByLabel('Version to validate against').selectOption('draft');
  const editor = page.getByRole('textbox', { name: 'Data to validate' });
  const data = (type: string) => `@prefix s: <${ns}> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .\n<https://example.org/c> a s:Column ; s:holds xsd:${type} .`;
  await editor.fill(data('boolean'));
  await expect(page.getByRole('list', { name: /^Problems found/ })).toContainText('holds');
  await editor.fill(data('date'));
  await expect(page.getByText('Conforms to the shapes', { exact: false })).toBeVisible();

  // A contributor proposes one more, starting from what the rule allows. It waits for the owner.
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await page.goto(at);
  await page.locator('summary').filter({ hasText: 'Logical rules' }).click();
  await page.getByRole('button', { name: 'Change the rule holds only one of Date, String' }).click();
  await expect(picker(page).getByRole('checkbox', { name: 'Date', exact: true })).toBeChecked();
  await picker(page).getByRole('checkbox', { name: 'Double', exact: true }).check();
  await page.getByRole('form', { name: 'Change a rule of column' }).getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await level(page, 'minor');
  await approve(page);
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  expect(await source('shacl')).not.toContain('xsd:double');
  await expectNoCrash(page);

  // Signed out, the API refuses.
  await page.context().clearCookies();
  const refused = await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'x', description: 'x', kind: 'feature', submit: true, ops: [{ op: 'addRestriction', classIri: `${ns}Column`, restriction: { property: `${ns}holds`, kind: 'only', oneOf: ['xsd:date'] } }] } });
  expect(refused.status()).toBe(401);
});
