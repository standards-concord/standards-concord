import type { APIResponse, Page } from '@playwright/test';
import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** Properties whose values are kept in order, in one list (docs/ordered-lists.md). */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}
const turtle = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix v: <${ns}> .
v:Recipe a owl:Class ; rdfs:label "recipe"@en ; skos:definition "A text that says how to cook something."@en ;
  rdfs:subClassOf [ a owl:Restriction ; owl:onProperty v:steps ; owl:minCardinality "2"^^xsd:nonNegativeInteger ] .
v:Step a owl:Class ; rdfs:label "step"@en ; skos:definition "One thing to do."@en .
v:Tool a owl:Class ; rdfs:label "tool"@en ; skos:definition "Something to cook with."@en .
v:steps a owl:ObjectProperty ; rdfs:label "steps"@en ; skos:definition "What to do."@en ; rdfs:domain v:Recipe ; rdfs:range v:Step .
v:oven a owl:ObjectProperty , owl:FunctionalProperty ; rdfs:label "oven"@en ; skos:definition "The oven to use."@en ; rdfs:domain v:Recipe ; rdfs:range v:Tool .`;
const notice = (page: Page) => page.getByRole('status').filter({ hasText: /Proposed as|Saved as draft/ });

async function start(page: Page) {
  const u = letters();
  const ns = `https://example.org/recipes-${u}#`;
  await signIn(page, { name: `Cook ${u}`, role: 'steward' });
  const { id, slug } = await json(await page.request.post('/api/ontologies', {
    data: { title: `Recipes ${u}`, description: 'How to cook.', prefix: `r${u}`, governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/', turtle: turtle(ns) },
  }));
  return { u, id, slug, ns, term: (name: string) => `/o/${id}/browse?term=${encodeURIComponent(ns + name)}` };
}
async function approveOwn(page: Page) {
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
}
const change = (page: Page) => page.getByRole('button', { name: 'Change whether the order matters' });
const box = (page: Page) => page.getByRole('checkbox', { name: /^The order of its values matters/ });

test('the owner says that the order of a property’s values matters, and data has to give them in one list', async ({ page }) => {
  const { id, slug, ns, term } = await start(page);
  await page.goto(term('steps'));
  await expect(page.getByText('The order of its values doesn’t matter')).toBeVisible();
  // Leaving the form goes back to the button that opened it.
  await change(page).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(change(page)).toBeFocused();
  await change(page).click();
  const form = page.getByRole('form', { name: 'Change whether the order of the values of steps matters' });
  await expect(form.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await box(page).check();
  await expect(form.getByRole('status')).toContainText('It has to give them in one list');
  await expect(form.getByRole('status')).toContainText('The next release will have a new major version');
  await form.getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByText('The order of its values matters. Data gives them in one list.').first()).toBeVisible();
  await approveOwn(page);

  await page.goto(term('steps'));
  await expect(page.getByText('The order of its values matters. Data gives them in one list.')).toBeVisible();
  await page.goto(term('Recipe'));
  const row = page.getByRole('table', { name: 'Properties of recipe' }).getByRole('row', { name: /^steps/ });
  await expect(row).toContainText('in one list, in order');
  await expect(row).toContainText('At least 2');

  await page.goto(`/o/${id}/validate?version=draft`);
  await expect(page.getByTestId('validate-status')).toHaveText(/^Checked in/, { timeout: 30_000 });
  const check = async (data: string) => {
    await page.getByTestId('validate-editor').click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(`@prefix v: <${ns}> .\n@prefix ex: <https://example.org/data/> .\n\nex:stir a v:Step .\nex:bake a v:Step .\nex:whisk a v:Tool .\n${data}\n`);
  };
  const problems = page.getByRole('list', { name: /^Problems found/ }).getByRole('listitem');
  await check('ex:cake a v:Recipe ; v:steps ( ex:stir ex:bake ex:stir ) .\nex:soup a v:Recipe ; v:steps ( ex:stir ex:stir ) .');
  await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');
  await check('ex:cake a v:Recipe ; v:steps ex:stir , ex:bake .');
  await expect(problems.filter({ hasText: 'The order of these values matters, so give them in one complete list, not one by one.' }).first()).toBeVisible();
  await check('ex:cake a v:Recipe ; v:steps ( ex:stir ) .');
  await expect(problems).toHaveCount(1);
  await expect(problems).toContainText('The list needs at least 2 values');
  await check('ex:cake a v:Recipe ; v:steps ( ex:stir ex:whisk ) .');
  await expect(problems).toHaveCount(1);
  await expect(problems).toContainText('Value ex:whisk is of type v:Tool but must be of type v:Step');
  await expect(problems).toContainText('Line 7');

  // Anyone can read it, signed out too, but not change it.
  await page.context().clearCookies();
  await page.goto(`/def/${slug}/draft#steps`);
  await expect(page.getByText('The order of its values matters. Data gives them in one list.')).toBeVisible();
  const refused = await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'x', description: 'x', kind: 'feature', submit: true, ops: [{ op: 'setOrdered', iri: `${ns}steps`, ordered: false }] } });
  expect(refused.status()).toBe(401);
});

test('a property that can’t have a list says why, and a contributor’s change waits for the owner', async ({ page }) => {
  const { u, term } = await start(page);
  await page.goto(term('oven'));
  await change(page).click();
  await box(page).check();
  await expect(page.getByRole('alert')).toHaveText('The values of this property can’t be kept in order, because the ontology says that it can have only one value. Take that away first, if the order matters.');
  await expect(page.getByRole('button', { name: 'Propose change' })).toBeDisabled();

  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await page.goto(term('steps'));
  await change(page).click();
  await box(page).check();
  await page.getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  await page.goto(term('steps'));
  await expect(page.getByText('The order of its values doesn’t matter')).toBeVisible();
  await expectNoCrash(page);
});

test('a new property can have its values in order from the start, in Browse and on the class diagram', async ({ page }) => {
  const { id, ns } = await start(page);
  await page.goto(`/o/${id}/browse`);
  await page.getByRole('button', { name: 'New link or text property' }).click();
  const form = page.getByRole('form', { name: 'New property that takes a link or text' });
  await form.getByLabel('Name').fill('authors');
  await form.getByLabel('Definition').fill('Who wrote the recipe.');
  await form.getByLabel('Kind of value 1').selectOption({ label: 'tool' });
  await box(page).check();
  await form.getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByText('The order of its values matters').first()).toBeVisible();
  await approveOwn(page);

  await page.goto(`/o/${id}/browse`);
  await page.getByRole('button', { name: 'New class or property' }).click();
  await page.getByRole('button', { name: 'Add attribute', exact: true }).click();
  const add = page.getByRole('form', { name: 'Add attribute' });
  await add.getByRole('combobox', { name: 'Class', exact: true }).selectOption({ label: 'recipe' });
  await add.getByLabel('Label', { exact: true }).fill('tested on');
  await add.getByLabel('Definition').fill('A day the recipe was tested.');
  await add.getByLabel('Type').selectOption({ label: 'date' });
  await box(page).check();
  await add.getByRole('button', { name: 'Add to proposal' }).click();
  await expect(page.getByRole('list', { name: 'Your proposed changes' })).toContainText('Add attribute “tested on” (date) to “recipe”, in order');
  await page.getByRole('button', { name: 'Open change request', exact: true }).click();
  await expect(page).toHaveURL(/\/changes\//);
  await approveOwn(page);
  const view = await json(await page.request.get(`/api/ontologies/${id}/view`));
  expect([...view.eitherProperties, ...view.datatypeProperties].filter((p: { ordered?: boolean }) => p.ordered).map((p: { iri: string }) => p.iri).sort()).toEqual([`${ns}authors`, `${ns}testedOn`]);
});
