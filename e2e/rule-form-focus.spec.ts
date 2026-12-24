import type { Page } from '@playwright/test';
import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** The forms for rules between properties, kinds of value and code order, used with a keyboard only, and what they call things. */

async function start(page: Page) {
  const u = uniq().replace(/[^a-z]/g, 'x');
  const ns = `https://example.org/focus-${u}#`;
  await signIn(page, { name: `Focus ${u}`, role: 'steward' });
  const made = await page.request.post('/api/ontologies', { data: {
    title: `Focus ${u}`, description: 'Visits to places.', prefix: 'v', governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/',
    turtle: `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix v: <${ns}> .
v:Visit a owl:Class ; rdfs:label "visit"@en ; skos:definition "An occasion when a person went somewhere."@en .
v:note a owl:DatatypeProperty ; rdfs:label "note"@en ; skos:definition "What was written down."@en ; rdfs:domain v:Visit ; rdfs:range xsd:string .
v:where a owl:AnnotationProperty ; rdfs:label "where"@en ; skos:definition "Where it was."@en ; rdfs:domain v:Visit ; <http://purl.org/dc/dcam/rangeIncludes> owl:Thing , xsd:string .
v:Status a skos:ConceptScheme ; skos:prefLabel "status"@en ; skos:definition "How far it has come."@en .
${['done', 'late', 'open'].map((n) => `v:${n} a skos:Concept ; skos:prefLabel "${n}"@en ; skos:definition "It is ${n}."@en ; skos:inScheme v:Status .`).join('\n')}`,
  } });
  expect(made.ok(), await made.text()).toBeTruthy();
  const { id } = await made.json();
  return (name: string) => page.goto(`/o/${id}/browse?term=${encodeURIComponent(ns + name)}`);
}

// Each of these used to leave the focus nowhere, so that a person with a keyboard had to start again from the top of the page.
test('the focus stays with a code moved by its number, and goes back to the button when a form is cancelled', async ({ page }) => {
  const open = await start(page);
  await open('Status');
  const change = page.getByRole('button', { name: 'Change the order', exact: true });
  await change.press('Enter');
  const place = page.getByLabel('Place of done', { exact: true });
  await place.press('ControlOrMeta+a');
  await page.keyboard.type('3');
  await page.keyboard.press('Enter');
  await expect(page.getByText('done is now 3 of 3.')).toBeVisible();
  await expect(place).toHaveValue('3');
  await expect(place).toBeFocused();
  await page.getByRole('button', { name: 'Cancel' }).press('Enter');
  await expect(change).toBeFocused();

  await open('Visit');
  const add = page.getByRole('button', { name: 'Add a rule between properties' });
  await add.press('Enter');
  await page.getByRole('button', { name: 'Cancel' }).press('Enter');
  await expect(add).toBeFocused();

  await open('where');
  const values = page.getByRole('button', { name: 'Change what its values can be' });
  await values.press('Enter');
  await page.getByRole('button', { name: 'Add another kind' }).press('Enter');
  await page.getByRole('button', { name: 'Remove Date' }).press('Enter');
  await expect(page.getByLabel('Kind of value 2')).toBeFocused();
  await page.getByRole('button', { name: 'Cancel' }).press('Enter');
  await expect(values).toBeFocused();
  await expectNoCrash(page);
});

// The label of a thing was "rdfs:label" in this one place, and the shapes made from the rule said "label".
test('a rule about a label calls it that, and a change of kind says what comes first', async ({ page }) => {
  const open = await start(page);
  await open('Visit');
  await page.getByRole('button', { name: 'Add a rule between properties' }).click();
  const form = page.getByRole('form', { name: 'Add a rule between properties to visit' });
  await form.getByLabel('Kind of rule').selectOption('group');
  await form.getByRole('checkbox', { name: 'Label (rdfs:label)' }).check();
  await form.getByRole('checkbox', { name: 'note' }).check();
  await expect(form.getByText('At least one of label and note must be given')).toBeVisible();

  await open('where');
  await page.getByRole('button', { name: 'Change what its values can be' }).click();
  await page.getByLabel('A value is').selectOption({ label: 'Always a link' });
  await expect(page.getByText('If a class has a rule that needs text, change or remove that rule first. Data with text here will no longer be valid, so the next release will have a new major version.')).toBeVisible();
  await expectNoCrash(page);
});
