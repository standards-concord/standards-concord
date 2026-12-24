import type { APIResponse, Page } from '@playwright/test';
import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** Properties whose value is a link in one place and text in another (docs/either-properties.md). */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}
const PREFIXES = `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .`;
const turtle = (ns: string, kinds = 'owl:ObjectProperty') => `${PREFIXES} @prefix v: <${ns}> .
v:Visit a owl:Class ; rdfs:label "visit"@en ; skos:definition "An occasion when a person went somewhere."@en .
v:Poster a owl:Class ; rdfs:label "poster"@en ; skos:definition "A printed notice about something."@en .
v:Place a owl:Class ; rdfs:label "place"@en ; skos:definition "Somewhere a person can go."@en .
v:host a ${kinds} ; rdfs:label "host"@en ; skos:definition "The place that received a visit."@en ; rdfs:domain v:Visit ; rdfs:range v:Place .`;
const meetingPoint = `v:meetingPoint a owl:AnnotationProperty ; rdfs:label "meeting point"@en ; skos:definition "Where people meet."@en ; <http://purl.org/dc/dcam/rangeIncludes> v:Place , xsd:string .`;
const notice = (page: Page) => page.getByRole('status').filter({ hasText: /Proposed as|Saved as draft/ });
const licence = 'https://creativecommons.org/licenses/by/4.0/';

async function start(page: Page, more = '') {
  const u = letters();
  const ns = `https://example.org/visits-${u}#`;
  await signIn(page, { name: `Links ${u}`, role: 'steward' });
  const { id } = await json(await page.request.post('/api/ontologies', {
    data: { title: `Visits ${u}`, description: 'Places people visited.', prefix: `v${u}`, governanceTemplate: 'solo-maintainer', license: licence, turtle: `${turtle(ns)}\n${more}` },
  }));
  return { u, id, ns, term: (name: string) => `/o/${id}/browse?term=${encodeURIComponent(ns + name)}` };
}
async function approveOwn(page: Page) {
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
}
const row = (page: Page, cls: string, property: string) => page.getByRole('table', { name: `Properties of ${cls}` }).getByRole('row', { name: new RegExp(`^${property}`) });

test('a new property can take links or text', async ({ page }) => {
  const { id, term } = await start(page);
  await page.goto(`/o/${id}/browse`);
  await page.getByRole('button', { name: 'New link or text property' }).click();
  const form = page.getByRole('form', { name: 'New property that takes a link or text' });
  const propose = form.getByRole('button', { name: 'Propose change' });
  await expect(form.getByLabel('Name')).toBeFocused();
  await expect(propose).toBeDisabled();
  await form.getByLabel('Name').fill('meeting point');
  await form.getByLabel('Definition').fill('Where people meet.');
  await expect(form.getByText('meetingPoint')).toBeVisible();
  await form.getByLabel('Kind of value 1').selectOption({ label: 'String' });
  await expect(form.getByRole('alert')).toHaveText('The same kind is there twice. Choose another, or remove one.');
  await form.getByLabel('Kind of value 1').selectOption({ label: 'Date' });
  await expect(form.getByRole('alert')).toContainText('Choose something to link to as well.');
  await expect(propose).toBeDisabled();
  await form.getByLabel('Kind of value 1').selectOption({ label: 'place' });
  await propose.click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByText('Its values: place or String').first()).toBeVisible();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();

  await page.goto(term('meetingPoint'));
  await expect(page.getByText('Link or text', { exact: true }).first()).toBeVisible();
  await expectNoCrash(page);
});

test('a class can ask for a link and another for text, and data is checked so', async ({ page }) => {
  const { id, ns, term } = await start(page, meetingPoint);
  // On a visit it has to be a place, once.
  await page.goto(term('Visit'));
  await page.getByRole('button', { name: 'Add a rule', exact: true }).click();
  let rule = page.getByRole('form', { name: 'Add a rule to visit' });
  await rule.getByRole('combobox', { name: /^Property/ }).selectOption({ label: 'meeting point' });
  await rule.getByLabel('How many').selectOption({ label: 'Exactly' });
  await rule.getByLabel('Its values are').selectOption({ label: 'place' });
  await expect(rule.getByLabel('Each link must have a web address')).not.toBeChecked();
  await rule.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  await page.goto(term('Visit'));
  await expect(row(page, 'visit', 'meeting point')).toContainText('place');
  await expect(row(page, 'visit', 'meeting point')).toContainText('Exactly one');

  // On a poster it is text or a date.
  await page.goto(term('Poster'));
  await page.getByRole('button', { name: 'Add a rule', exact: true }).click();
  rule = page.getByRole('form', { name: 'Add a rule to poster' });
  await rule.getByRole('combobox', { name: /^Property/ }).selectOption({ label: 'meeting point' });
  await rule.getByLabel('Its values are').selectOption({ label: 'Any one of several kinds' });
  const kinds = rule.getByRole('group', { name: 'Its values can be' });
  await expect(kinds.getByRole('combobox')).toHaveCount(2);
  await kinds.getByLabel('Kind of value 1').selectOption({ label: 'String' });
  await kinds.getByLabel('Kind of value 2').selectOption({ label: 'Date' });
  await rule.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  await page.goto(term('Poster'));
  await expect(row(page, 'poster', 'meeting point')).toContainText(/(String or Date|Date or String)/);

  // The shapes that data is checked with.
  const check = async (data: string) => {
    await page.goto(`/o/${id}/validate?version=draft`);
    await expect(page.getByTestId('validate-status')).toHaveText(/^Checked in/, { timeout: 30_000 });
    await page.getByTestId('validate-editor').click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(`@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .\n@prefix v: <${ns}> .\n@prefix ex: <https://example.org/data/> .\n\nex:park a v:Place .\n${data}\n`);
  };
  const problems = page.getByRole('list', { name: /^Problems found/ });
  await check('ex:walk a v:Visit ; v:meetingPoint ex:park .\nex:notice a v:Poster ; v:meetingPoint "By the gate" .');
  await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');
  await check('ex:walk a v:Visit ; v:meetingPoint "By the gate" .\nex:notice a v:Poster ; v:meetingPoint ex:park .');
  await expect(problems.getByRole('listitem').filter({ hasText: 'ex:walk' })).toHaveCount(1);
  await expect(problems.getByRole('listitem').filter({ hasText: 'ex:notice' })).toHaveCount(1);
  await expectNoCrash(page);
});

test('a link property can be changed to take text as well and back, and someone without the role can’t merge or propose it', async ({ page }) => {
  const { u, id, ns, term } = await start(page);
  const change = async (to: string) => {
    await page.goto(term('host'));
    await page.getByRole('button', { name: 'Change what its values can be' }).click();
    const form = page.getByRole('form', { name: 'Change what the values of host can be' });
    await expect(form.getByRole('button', { name: 'Propose change' })).toBeDisabled();
    await form.getByLabel('A value is').selectOption({ label: to });
    await expect(form.getByRole('status')).toContainText('the next release will have a new major version');
    await form.getByRole('button', { name: 'Propose change' }).click();
  };
  await change('A link or text');
  await approveOwn(page);
  await page.goto(term('host'));
  await expect(page.getByText(/^(place\s*or\s*String|String\s*or\s*place)$/).first()).toBeVisible();
  const view = async () => json(await page.request.get(`/api/ontologies/${id}/view`));
  expect((await view()).eitherProperties.map((p: { iri: string }) => p.iri)).toEqual([`${ns}host`]);
  await change('Always a link');
  await approveOwn(page);
  expect((await view()).eitherProperties).toBeUndefined();

  // A contributor can propose it, and it waits for the owner.
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await change('A link or text');
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();

  await page.context().clearCookies();
  const refused = await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'x', description: 'x', kind: 'feature', submit: true, ops: [{ op: 'setPropertyKind', iri: `${ns}host`, kind: 'eitherProperty' }] } });
  expect(refused.status()).toBe(401);
});

test('a file that says a property is both a link and text opens here with an explanation', async ({ page }) => {
  const u = letters();
  await signIn(page, { name: `Files ${u}`, role: 'steward' });
  await page.goto('/');
  await page.getByRole('button', { name: 'New ontology' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New ontology' });
  await dialog.getByLabel('Title').fill(`Both kinds ${u}`);
  await dialog.getByLabel('Prefix').fill(`b${u}`);
  await dialog.getByLabel('Description').fill('Visits from a file.');
  await dialog.getByLabel('Start from an ontology I already have').check();
  await dialog.getByLabel('Or paste it here').fill(turtle(`https://example.org/both-${u}#`, 'owl:ObjectProperty , owl:DatatypeProperty'));
  await dialog.getByLabel('Licence, if the file has none').fill(licence);
  await dialog.getByRole('button', { name: 'Create ontology' }).click();
  const ready = page.getByRole('dialog', { name: 'Your ontology is ready' });
  await expect(ready.getByRole('listitem')).toContainText('Concord made it a property that takes links or text');
  await ready.getByRole('button', { name: 'Open the ontology' }).click();
  await expect(page).toHaveURL(/\/o\/[^/]+$/);
  await page.goto(`${page.url()}/browse`);
  await page.getByRole('button', { name: 'Link or text (1)' }).click();
  await page.getByRole('button', { name: 'host', exact: true }).click();
  await expect(page.getByText('A value is', { exact: true })).toBeVisible();
});
