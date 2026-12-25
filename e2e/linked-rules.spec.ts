import type { APIResponse, Page } from '@playwright/test';
import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** Rules that follow a link from a record to another: a value compared with one of this record, and which values it may have. */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}
const turtle = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix v: <${ns}> .
v:Purchase a owl:Class ; rdfs:label "purchase"@en ; skos:definition "Buying a home."@en .
v:Appraisal a owl:Class ; rdfs:label "appraisal report"@en ; skos:definition "What a home is worth."@en .
v:Application a owl:Class ; rdfs:label "loan application"@en ; skos:definition "A request for a loan."@en .
v:appraisal a owl:ObjectProperty ; rdfs:label "appraisal"@en ; skos:definition "Its appraisal."@en ; rdfs:domain v:Purchase ; rdfs:range v:Appraisal .
v:application a owl:ObjectProperty ; rdfs:label "application"@en ; skos:definition "Its application."@en ; rdfs:domain v:Purchase ; rdfs:range v:Application .
v:completedOn a owl:DatatypeProperty ; rdfs:label "completion date"@en ; skos:definition "When it was done."@en ; rdfs:domain v:Appraisal ; rdfs:range xsd:date .
v:closingOn a owl:DatatypeProperty ; rdfs:label "closing date"@en ; skos:definition "When it closes."@en ; rdfs:domain v:Purchase ; rdfs:range xsd:date .
v:price a owl:DatatypeProperty ; rdfs:label "price"@en ; skos:definition "What it costs."@en ; rdfs:domain v:Purchase ; rdfs:range xsd:decimal .
v:Status a skos:ConceptScheme ; skos:prefLabel "status"@en ; skos:definition "How far it has come."@en .
v:approved a skos:Concept ; skos:prefLabel "approved"@en ; skos:definition "Approved."@en ; skos:inScheme v:Status .
v:refused a skos:Concept ; skos:prefLabel "refused"@en ; skos:definition "Refused."@en ; skos:inScheme v:Status .
v:state a owl:ObjectProperty ; rdfs:label "state"@en ; skos:definition "How far it has come."@en ; rdfs:domain v:Application ;
  rdfs:range [ a owl:Class ; owl:intersectionOf ( skos:Concept [ a owl:Restriction ; owl:onProperty skos:inScheme ; owl:hasValue v:Status ] ) ] .`;
const notice = (page: Page) => page.getByRole('status').filter({ hasText: /Proposed as|Saved as draft/ });
const problems = (page: Page) => page.getByRole('list', { name: /^Problems found/ });
const IN_TIME = 'The appraisal’s completion date must be before closing date';
const NOT_AFTER = 'The appraisal’s completion date must not be after closing date';
const APPROVED = 'The application’s state must be approved';

async function start(page: Page, role: 'steward' | 'contributor' = 'steward') {
  const u = letters();
  const ns = `https://example.org/linked-${u}#`;
  await signIn(page, { name: `Linked ${u}`, role: 'steward' });
  const { id, slug } = await json(await page.request.post('/api/ontologies', {
    data: { title: `Linked ${u}`, description: 'Homes.', prefix: 'v', governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/', turtle: turtle(ns) },
  }));
  if (role !== 'steward') await signIn(page, { name: `Helper ${u}`, role });
  return { id, slug, ns, purchase: `/o/${id}/browse?term=${encodeURIComponent(`${ns}Purchase`)}` };
}
async function openForm(page: Page, term: string, kind: string) {
  await page.goto(term);
  await page.getByRole('button', { name: 'Add a rule between properties' }).click();
  const form = page.getByRole('form', { name: 'Add a rule between properties to purchase' });
  await form.getByRole('combobox', { name: 'Kind of rule' }).selectOption({ label: kind });
  return form;
}
async function approveOwn(page: Page) {
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
}
async function check(page: Page, { id, ns }: { id: string; ns: string }, says: string) {
  await page.goto(`/o/${id}/validate?version=draft`);
  await expect(page.getByTestId('validate-status')).toHaveText(/^Checked in/, { timeout: 30_000 });
  await page.getByTestId('validate-editor').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(`@prefix v: <${ns}> .\n@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .\n@prefix ex: <https://example.org/data/> .\n\nex:one a v:Purchase ; v:closingOn "2026-03-01"^^xsd:date ; v:appraisal ex:two ; v:application ex:three .\n${says}\n`);
}
const COMPARE = 'Compare one property with another, here or on a linked record';
const LINKED = 'Which values a linked record can have';

test('someone can compare a date of a linked record with one of this record', async ({ page }) => {
  const at = await start(page);
  const form = await openForm(page, at.purchase, COMPARE);
  await form.getByRole('combobox', { name: 'First value comes from' }).selectOption({ label: 'The record that “appraisal” links to' });
  await expect(form.getByText('One that isn’t in the data, or doesn’t give the value, breaks nothing.')).toBeVisible();
  // The properties of the record at the other end come first.
  const theirs = form.getByRole('combobox', { name: 'Property of the linked record' });
  await expect(theirs.locator('optgroup').first().getByRole('option')).toHaveText(['completion date']);
  await theirs.selectOption({ label: 'completion date' });
  const own = form.getByRole('combobox', { name: 'Property of this purchase' });
  await expect(own.getByRole('option', { name: 'price' })).toHaveAttribute('disabled');
  await own.selectOption({ label: 'closing date' });
  await expect(form.getByText(IN_TIME)).toBeVisible();
  await form.getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByText(IN_TIME).first()).toBeVisible();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();

  await check(page, at, 'ex:two a v:Appraisal ; v:completedOn "2026-03-01"^^xsd:date .\nex:three a v:Application .');
  await expect(problems(page).getByRole('listitem').filter({ hasText: IN_TIME })).toHaveCount(1);
  await check(page, at, 'ex:two a v:Appraisal .\nex:three a v:Application .');
  await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');

  // Changing it starts from what it says.
  await page.goto(at.purchase);
  await page.locator('summary').filter({ hasText: 'Logical rules' }).click();
  await page.getByRole('button', { name: `Change the rule ${IN_TIME}` }).click();
  const changing = page.getByRole('form', { name: 'Change a rule between properties of purchase' });
  await expect(changing.getByRole('combobox', { name: 'First value comes from' })).toHaveValue(`${at.ns}appraisal`);
  await changing.getByRole('combobox', { name: 'Must', exact: true }).selectOption({ label: 'not be after, or more than' });
  await expect(changing.getByText(NOT_AFTER)).toBeVisible();
  await changing.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  await check(page, at, 'ex:two a v:Appraisal ; v:completedOn "2026-03-01"^^xsd:date .\nex:three a v:Application .');
  await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');
  await expectNoCrash(page);
});

test('someone can say which status a linked record has to have, and the public page says it', async ({ page }) => {
  const at = await start(page);
  const form = await openForm(page, at.purchase, LINKED);
  const link = form.getByRole('combobox', { name: 'Link to the other record' });
  // A property that leads to codes leads to no record.
  await expect(link.getByRole('option', { name: 'state' })).toHaveCount(0);
  await link.selectOption({ label: 'application' });
  await form.getByRole('combobox', { name: 'Property of the linked record' }).selectOption({ label: 'state' });
  await expect(form.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await form.getByRole('checkbox', { name: 'approved' }).check();
  await expect(form.getByText(APPROVED)).toBeVisible();
  await form.getByRole('textbox', { name: 'Message', exact: true }).fill('Get the loan approved first.');
  await form.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);

  await check(page, at, 'ex:two a v:Appraisal .\nex:three a v:Application ; v:state v:refused .');
  await expect(problems(page).getByRole('listitem').filter({ hasText: 'Get the loan approved first.' })).toHaveCount(1);
  await check(page, at, 'ex:two a v:Appraisal .\nex:three a v:Application ; v:state v:approved .');
  await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');

  const draft = await json(await page.request.post(`/api/ontologies/${at.id}/releases`, { data: {} }));
  const release = await json(await page.request.post(`/api/releases/${draft.id}/publish`, { data: {} }));
  await page.context().clearCookies();
  await page.goto(`/def/${at.slug}/${release.version}#Purchase`);
  await expect(page.getByRole('definition').filter({ hasText: APPROVED }).getByRole('link', { name: 'state', exact: true })).toBeVisible();
  // Signed out, nobody can change it.
  const refused = await page.request.post(`/api/ontologies/${at.id}/change-requests`, { data: { title: 'x', description: 'x', kind: 'feature', submit: true, ops: [{ op: 'removeFieldRule', classIri: `${at.ns}Purchase`, rule: { kind: 'linked', link: `${at.ns}application`, property: `${at.ns}state`, values: [`${at.ns}approved`] } }] } });
  expect(refused.status()).toBe(401);
  await expectNoCrash(page);
});

test('a contributor’s rule about a linked record waits for the owner, and the form fits a phone', async ({ page }) => {
  const at = await start(page, 'contributor');
  await page.setViewportSize({ width: 390, height: 844 });
  const form = await openForm(page, at.purchase, COMPARE);
  await form.getByRole('combobox', { name: 'First value comes from' }).selectOption({ label: 'The record that “appraisal” links to' });
  await form.getByRole('combobox', { name: 'Property of the linked record' }).selectOption({ label: 'completion date' });
  await form.getByRole('combobox', { name: 'Property of this purchase' }).selectOption({ label: 'closing date' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await form.getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByText(IN_TIME).first()).toBeVisible();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText('You previously chose “approve”.')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  await expectNoCrash(page);
});
