import type { Page } from '@playwright/test';
import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** Rules about the values themselves: how a web address looks, one exact value, how many come from one code list, and properties as values. */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
const code = (name: string, list: string) => `r:${name} a owl:NamedIndividual , skos:Concept ; skos:prefLabel "${name}"@en ; skos:definition "The loan is to ${name}."@en ; skos:inScheme r:${list} ; skos:topConceptOf r:${list} .`;
const turtle = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix r: <${ns}> .
r:Loan a owl:Class ; rdfs:label "loan"@en ; skos:definition "Money lent."@en .
r:type a owl:ObjectProperty ; rdfs:label "type"@en ; skos:definition "What the loan is for, and how the home is used."@en .
r:proof a owl:ObjectProperty ; rdfs:label "proof"@en ; skos:definition "A page that shows it."@en .
r:checked a owl:ObjectProperty ; rdfs:label "checked detail"@en ; skos:definition "Which detail was checked."@en .
r:demo a owl:DatatypeProperty ; rdfs:label "is made up"@en ; skos:definition "Whether the loan is made up."@en ; rdfs:range xsd:boolean .
r:start a owl:DatatypeProperty ; rdfs:label "starts on"@en ; skos:definition "When the loan starts."@en ; rdfs:range xsd:date .
r:Purposes a skos:ConceptScheme , owl:NamedIndividual ; skos:prefLabel "purposes"@en ; skos:definition "Why money is lent."@en .
r:Uses a skos:ConceptScheme , owl:NamedIndividual ; skos:prefLabel "uses"@en ; skos:definition "How a home is used."@en .
${[['buy', 'Purposes'], ['build', 'Purposes'], ['live', 'Uses'], ['let', 'Uses'], ['holiday', 'Uses']].map(([a, b]) => code(a, b)).join('\n')}`;
const notice = (page: Page) => page.getByRole('status').filter({ hasText: /Proposed as|Saved as draft/ });
const form = (page: Page) => page.getByRole('form', { name: 'Add a rule to loan' });
const propose = (page: Page) => form(page).getByRole('button', { name: 'Propose change' });

async function start(page: Page) {
  const u = letters();
  const ns = `https://example.org/loans-${u}#`;
  await signIn(page, { name: `Values ${u}`, role: 'steward' });
  const res = await page.request.post('/api/ontologies', {
    data: { title: `Loans ${u}`, description: 'Loans and what they are for.', prefix: `v${u}`, governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/', turtle: turtle(ns) },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  const { id } = await res.json();
  const at = (term: string) => `/o/${id}/browse?term=${encodeURIComponent(ns + term)}`;
  const shapes = async () => (await (await page.request.get(`/api/ontologies/${id}/source?format=shacl`)).text()).replace(/\s+/g, ' ');
  return { u, id, ns, at, shapes };
}
async function openForm(page: Page, at: string, property: string) {
  await page.goto(at);
  await page.getByRole('button', { name: 'Add a rule', exact: true }).click();
  await form(page).getByRole('combobox', { name: /^Property/ }).selectOption({ label: property });
}
async function approveOwn(page: Page) {
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByRole('button', { name: /^Level: major/ })).toBeVisible();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
}
async function rules(page: Page, at: string) {
  await page.goto(at);
  await page.locator('summary').filter({ hasText: 'Logical rules' }).click();
}
async function checks(page: Page, id: string) {
  await page.goto(`/o/${id}/validate`);
  await page.getByLabel('Version to validate against').selectOption('draft');
  const editor = page.getByRole('textbox', { name: 'Data to validate' });
  return {
    passes: async (data: string) => { await editor.fill(data); await expect(page.getByText('Conforms to the shapes', { exact: false })).toBeVisible(); },
    fails: async (data: string, why: RegExp) => { await editor.fill(data); await expect(page.getByRole('list', { name: /^Problems found/ })).toContainText(why); },
  };
}

test('a rule can say how web addresses start, someone else can propose another start, and data is held to it', async ({ page }) => {
  test.setTimeout(150_000);
  const { u, id, ns, at, shapes } = await start(page);
  await openForm(page, at('Loan'), 'proof');
  await form(page).getByRole('checkbox', { name: /Each value must have a web address/ }).check();
  await form(page).getByLabel('How each address looks').selectOption({ label: 'It starts with certain text, such as https://' });
  await expect(propose(page)).toBeDisabled();
  const text = form(page).getByLabel('Each address starts with');
  await text.fill('a page');
  await expect(form(page).getByRole('alert')).toContainText('spaces');
  await expect(propose(page)).toBeDisabled();
  // Without its https://, no address starts this way: the rule was once taken, and then refused all data.
  await text.fill('example.org');
  await expect(form(page).getByRole('alert')).toContainText('the very beginning of the address');
  await expect(propose(page)).toBeDisabled();
  await text.fill('http://\nhttps://');
  await propose(page).click();
  await expect(notice(page)).toBeVisible();
  expect(await shapes()).not.toContain('sh:pattern');
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByText('Each web address must start with “http://” or “https://”').first()).toBeVisible();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
  expect(await shapes()).toContain('sh:pattern "^(http://|https://)"');

  const { passes, fails } = await checks(page, id);
  const data = (value: string) => `@prefix r: <${ns}> .\n<https://example.org/it> a r:Loan ; r:proof ${value} .`;
  await fails(data('<urn:example:1>'), /has to start with “http:\/\/” or “https:\/\/”/);
  await passes(data('<https://example.org/proof>'));
  await expectNoCrash(page);

  // A contributor can propose a narrower start, which waits for the owner.
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await rules(page, at('Loan'));
  await page.getByRole('button', { name: /^Change the message of the rule proof/ }).click();
  const change = page.getByRole('form', { name: 'Change the message of a rule on loan' });
  await expect(change.getByLabel('Each address starts with')).toHaveValue('http://\nhttps://');
  await expect(change.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await change.getByLabel('Each address starts with').fill('https://');
  await change.getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByRole('button', { name: /^Level: major/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  expect(await shapes()).toContain('sh:pattern "^(http://|https://)"');

  // Signed out, there is nothing to change it with.
  await page.context().clearCookies();
  const refused = await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'x', description: 'x', kind: 'feature', submit: true, ops: [{ op: 'updateRestriction', classIri: `${ns}Loan`, restriction: { property: `${ns}proof`, kind: 'only', filler: 'http://www.w3.org/2002/07/owl#Thing' }, set: { addressPattern: null } }] } });
  expect(refused.status()).toBe(401);
});

test('a number can count only the values from one code list, and leave room for others', async ({ page }) => {
  test.setTimeout(150_000);
  const { id, ns, at, shapes } = await start(page);
  const add = async (many: 'Exactly' | 'At most', values: string, codes: string[] = []) => {
    await openForm(page, at('Loan'), 'type');
    await form(page).getByLabel('How many').selectOption({ label: many });
    await form(page).getByLabel('Its values are').selectOption({ label: values });
    await form(page).getByLabel('What the number counts').selectOption({ label: 'Only the values that are one of these' });
    await expect(form(page).getByText('Data can use other values as well.', { exact: false })).toBeVisible();
    const picker = form(page).getByRole('group', { name: 'Codes to count from “uses”' });
    for (const name of codes) await picker.getByRole('checkbox', { name }).check();
    await propose(page).click();
    await approveOwn(page);
  };
  await add('Exactly', 'purposes');
  await add('At most', 'Some of uses', ['live', 'let']);
  expect(await shapes()).toMatch(/sh:qualifiedMaxCount 1 ; sh:qualifiedMinCount 1 ; sh:qualifiedValueShape \[ sh:in \( \S+:build \S+:buy \) \]/);
  await rules(page, at('Loan'));
  await expect(page.getByText('type exactly 1 purposes').first()).toBeVisible();
  await expect(page.getByRole('table', { name: 'Properties of loan' }).getByRole('row', { name: /^type/ })).toContainText('at most 1 of let, live');

  const { passes, fails } = await checks(page, id);
  const data = (values: string) => `@prefix r: <${ns}> .\n<https://example.org/it> a r:Loan ; r:type ${values} .`;
  await fails(data('r:live'), /needs at least 1|too few/);
  await passes(data('r:buy, r:live, r:holiday'));
  await fails(data('r:buy, r:live, r:let'), /allows at most 1|too many/);

  // The codes a rule counts can be changed.
  await rules(page, at('Loan'));
  await page.getByRole('button', { name: 'Change the rule type max 1 of let, live' }).click();
  const change = page.getByRole('form', { name: 'Change a rule of loan' });
  await change.getByRole('group', { name: 'Codes to count from “uses”' }).getByRole('checkbox', { name: 'holiday' }).check();
  await expect(change.getByText('This replaces “type max 1 of let, live”.')).toBeVisible();
  await change.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  expect(await shapes()).toMatch(/sh:qualifiedValueShape \[ sh:in \( \S+:holiday \S+:let \S+:live \) \]/);
  await expectNoCrash(page);
});

test('a yes or no property can be made to be yes, and properties can be the values a rule allows', async ({ page }) => {
  test.setTimeout(150_000);
  const { id, ns, at, shapes } = await start(page);
  await openForm(page, at('Loan'), 'is made up');
  await form(page).getByLabel('Its values are').selectOption({ label: 'Always yes, or always no' });
  await expect(propose(page)).toBeDisabled();
  await expect(form(page).getByText('could give others beside it', { exact: false })).toBeVisible();
  await form(page).getByLabel('How many').selectOption({ label: 'Exactly' });
  await expect(form(page).getByText('could give others beside it', { exact: false })).toHaveCount(0);
  await form(page).getByLabel('The value it must have').selectOption({ label: 'Yes (true)' });
  await propose(page).click();
  await approveOwn(page);
  // The value was once written as text, which no yes or no equals.
  expect(await (await page.request.get(`/api/ontologies/${id}/source?format=turtle`)).text()).toMatch(/owl:hasValue true\b/);

  await openForm(page, at('Loan'), 'checked detail');
  await form(page).getByLabel('Its values are').selectOption({ label: 'Some properties of this ontology' });
  const picker = form(page).getByRole('group', { name: 'Allowed properties' });
  await picker.getByRole('checkbox', { name: 'type' }).check();
  await picker.getByRole('checkbox', { name: 'is made up' }).check();
  await propose(page).click();
  await approveOwn(page);
  expect(await shapes()).toMatch(/sh:in \( \S+:demo \S+:type \)/);
  await rules(page, at('Loan'));
  await expect(page.getByText('checked detail only one of is made up, type').first()).toBeVisible();
  const { passes, fails } = await checks(page, id);
  const data = (value: string, demo = 'true') => `@prefix r: <${ns}> .\n<https://example.org/it> r:checked ${value} ; r:demo ${demo} ; a r:Loan .`;
  await fails(data('r:proof'), /isn’t one of the allowed values for/);
  await passes(data('r:type'));
  await fails(data('r:type', 'false'), /must have the value true for/);
  await expectNoCrash(page);
});

// "soon" was once taken as a date, and the change request then said only that it needs work.
test('a value that the property can’t hold is refused in the form, in words', async ({ page }) => {
  const { at } = await start(page);
  await openForm(page, at('Loan'), 'starts on');
  await form(page).getByLabel('Its values are').selectOption({ label: 'One exact value' });
  const value = form(page).getByLabel('The value it must have');
  await value.fill('soon');
  await expect(form(page).getByRole('alert')).toHaveText('The value must be a date such as 2026-01-31.');
  await expect(propose(page)).toBeDisabled();
  await value.fill('2026-01-31');
  await expect(form(page).getByRole('alert')).toHaveCount(0);
  await propose(page).click();
  await expect(notice(page)).toBeVisible();
});
