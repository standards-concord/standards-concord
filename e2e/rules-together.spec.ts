import type { APIResponse, Page } from '@playwright/test';
import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** Rules between properties about a property that takes a link or text, with an ordered code list and a term from another vocabulary, in one ontology. */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}
const turtle = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix schema: <https://schema.org/> . @prefix v: <${ns}> .
v:Visit a owl:Class ; rdfs:label "visit"@en ; skos:definition "An occasion when a person went somewhere."@en .
v:Plot a owl:Class ; rdfs:label "plot"@en ; skos:definition "A piece of ground that people visit."@en .
v:plotNumber a owl:DatatypeProperty ; rdfs:label "plot number"@en ; skos:definition "The number on a plot."@en ; rdfs:domain v:Plot ; rdfs:range xsd:string .
v:phone a owl:DatatypeProperty ; rdfs:label "phone"@en ; skos:definition "A phone number."@en ; rdfs:domain v:Visit ; rdfs:range xsd:string .
v:Stages a skos:ConceptScheme ; skos:prefLabel "stages"@en ; skos:definition "How far a visit has come."@en .
${['done', 'planned'].map((c) => `v:${c} a skos:Concept ; skos:prefLabel "${c}"@en ; skos:definition "The visit is ${c}."@en ; skos:inScheme v:Stages .`).join('\n')}
schema:location a owl:AnnotationProperty ; rdfs:label "location"@en ; <http://purl.org/dc/dcam/rangeIncludes> v:Plot , xsd:string .`;
const REACH = 'At least one of phone and location must be given';
const ONLINE = 'When location is “by phone” or “online”, phone must be given';
const LOCATION = 'https://schema.org/location';

async function start(page: Page, ops: object[] = []) {
  const u = letters();
  const ns = `https://example.org/together-${u}#`;
  await signIn(page, { name: `Together ${u}`, role: 'steward' });
  const { id, slug } = await json(await page.request.post('/api/ontologies', {
    data: { title: `Visits ${u}`, description: 'Places people visited.', prefix: 'v', governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/', turtle: turtle(ns) },
  }));
  if (ops.length) {
    const cr = await json(await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'Rules', description: 'Why.', submit: true, ops } }));
    expect((await json(await page.request.post(`/api/change-requests/${cr.id}/reviews`, { data: { decision: 'approve', round: cr.round ?? 1 } }))).status).toBe('merged');
  }
  return { u, id, slug, ns, visit: `/o/${id}/browse?term=${encodeURIComponent(`${ns}Visit`)}`, location: `/o/${id}/browse?term=${encodeURIComponent(LOCATION)}` };
}
const adding = (page: Page) => page.getByRole('form', { name: 'Add a rule between properties to visit' });
const propose = (page: Page) => adding(page).getByRole('button', { name: 'Propose change' });
const problems = (page: Page) => page.getByRole('list', { name: /^Problems found/ });
async function openForm(page: Page, visit: string, kind: string) {
  await page.goto(visit);
  await page.getByRole('button', { name: 'Add a rule between properties' }).click();
  await adding(page).getByRole('combobox', { name: 'Kind of rule' }).selectOption({ label: kind });
}
const openRequest = (page: Page) => page.getByRole('status').filter({ hasText: 'Proposed as' }).getByRole('link', { name: /change request #/ }).click();
const approve = (page: Page) => page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
async function approveOwn(page: Page) {
  await openRequest(page);
  await approve(page);
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
}
async function check(page: Page, { id, ns }: { id: string; ns: string }, data: string) {
  await page.goto(`/o/${id}/validate?version=draft`);
  await expect(page.getByTestId('validate-status')).toHaveText(/^Checked in/, { timeout: 30_000 });
  await page.getByTestId('validate-editor').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(`@prefix v: <${ns}> .\n@prefix schema: <https://schema.org/> .\n@prefix ex: <https://example.org/data/> .\n\n${data}\n`);
}
const reach = { op: 'addFieldRule', classIri: 'v:Visit', rule: { kind: 'group', count: 'atLeastOne', properties: ['schema:location', 'v:phone'] } };

test('a rule between properties can be about one that takes a link or text, and the data check follows it', async ({ page }) => {
  test.setTimeout(150_000);
  const at = await start(page);
  await openForm(page, at.visit, 'How many of several properties are given');
  await adding(page).getByRole('checkbox', { name: 'location' }).check();
  await adding(page).getByRole('checkbox', { name: 'phone' }).check();
  await expect(adding(page).getByText(/^At least one of (location and phone|phone and location) must be given$/)).toBeVisible();
  await propose(page).click();
  await approveOwn(page);

  await openForm(page, at.visit, 'When one property is given or has a value, ask something of another');
  const [when, then] = ['When', 'Then'].map((name) => adding(page).getByRole('group', { name, exact: true }));
  await when.getByRole('combobox', { name: 'This property' }).selectOption({ label: 'location' });
  await when.getByRole('combobox', { name: 'Condition' }).selectOption({ label: 'is one of these' });
  // Its values can be codes or text, so the form asks which this rule is about.
  await expect(when.getByRole('checkbox', { name: 'planned' })).toBeVisible();
  await when.getByRole('combobox', { name: 'Kind of value of location' }).selectOption({ label: 'String' });
  await when.getByRole('textbox', { name: /^Values of location/ }).fill('by phone\nonline');
  await then.getByRole('combobox', { name: 'This other property' }).selectOption({ label: 'phone' });
  await expect(adding(page).getByText(ONLINE)).toBeVisible();
  await propose(page).click();
  await approveOwn(page);

  // A link and text both count as given.
  await check(page, at, 'ex:one a v:Visit .');
  await expect(problems(page).getByRole('listitem').filter({ hasText: REACH })).toHaveCount(1);
  await check(page, at, 'ex:one a v:Visit ; schema:location "online" .');
  await expect(problems(page).getByRole('listitem').filter({ hasText: ONLINE })).toHaveCount(1);
  await expect(problems(page).getByRole('listitem').filter({ hasText: REACH })).toHaveCount(0);
  await check(page, at, 'ex:one a v:Visit ; schema:location ex:plot .\nex:two a v:Visit ; schema:location "the park" .\nex:plot a v:Plot .');
  await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');
  await expectNoCrash(page);
});

test('a term from another vocabulary is kept while a rule between properties names it', async ({ page }) => {
  const at = await start(page, [reach]);
  await page.goto(at.location);
  await page.getByRole('button', { name: 'Stop reusing', exact: true }).click();
  const form = page.getByRole('form', { name: 'Stop reusing location' });
  await expect(form.getByRole('list', { name: 'What uses it' }).getByRole('listitem')).toHaveText(['visit (a rule)']);
  await expect(form.getByRole('button', { name: 'Propose change' })).toBeDisabled();

  await page.goto(at.visit);
  await page.locator('summary').filter({ hasText: 'Logical rules' }).click();
  await page.getByRole('button', { name: `Remove the rule ${REACH}` }).click();
  await page.getByRole('form', { name: 'Remove a rule between properties from visit' }).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  await page.goto(at.location);
  await page.getByRole('button', { name: 'Stop reusing', exact: true }).click();
  await form.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  expect((await page.request.get(`/api/ontologies/${at.id}/terms/${encodeURIComponent(LOCATION)}`)).status()).toBe(404);
  await expectNoCrash(page);
});

test('a condition offers codes in the order of their list, and a contributor’s rule waits for the owner', async ({ page }) => {
  const at = await start(page, [
    { op: 'setCodeOrder', scheme: 'v:Stages', order: ['v:planned', 'v:done'] },
    { op: 'addObjectProperty', localName: 'stage', label: 'stage', definition: 'How far a visit has come.', domain: ['v:Visit'], codeList: 'v:Stages' },
  ]);
  await signIn(page, { name: `Visitor ${at.u}`, role: 'contributor' });
  await openForm(page, at.visit, 'When one property is given or has a value, ask something of another');
  const [when, then] = ['When', 'Then'].map((name) => adding(page).getByRole('group', { name, exact: true }));
  await when.getByRole('combobox', { name: 'This property' }).selectOption({ label: 'stage' });
  await when.getByRole('combobox', { name: 'Condition' }).selectOption({ label: 'is one of these' });
  await expect(when.getByRole('checkbox')).toHaveCount(2);
  await expect(when.getByRole('checkbox').first()).toHaveAccessibleName(/^planned/);
  await when.getByRole('checkbox', { name: 'done' }).check();
  await when.getByRole('checkbox', { name: 'planned' }).check();
  await then.getByRole('combobox', { name: 'This other property' }).selectOption({ label: 'location' });
  await expect(adding(page).getByText('When stage is planned or done, location must be given')).toBeVisible();
  await propose(page).click();
  await openRequest(page);
  await expect(page.getByText('When stage is planned or done, location must be given').first()).toBeVisible();
  await approve(page);
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  await expectNoCrash(page);

  await page.context().clearCookies();
  const refused = await page.request.post(`/api/ontologies/${at.id}/change-requests`, { data: { title: 'x', description: 'x', kind: 'feature', submit: true, ops: [reach] } });
  expect(refused.status()).toBe(401);
});

// Used to go wrong: a class spelt wrong was met with the names of properties, as "Plott" with "Did you mean v:plotNumber?".
test('a class spelt wrong in data is met with the class it was meant to be', async ({ page }) => {
  const at = await start(page);
  await check(page, at, 'ex:one a v:Plott ; v:plotNumbr "4" .');
  const terms = page.getByTestId('validation-terms');
  await expect(terms.getByRole('button', { name: /v:Plott is used as a class but is not defined in the ontology\. Did you mean v:Plot\?/ })).toBeVisible();
  await expect(terms.getByRole('button', { name: /v:plotNumbr is used as a property but is not defined in the ontology\. Did you mean v:plotNumber\?/ })).toBeVisible();
  await expectNoCrash(page);
});
