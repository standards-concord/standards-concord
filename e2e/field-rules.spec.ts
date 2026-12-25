import type { APIResponse, Page } from '@playwright/test';
import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** Rules between the properties of one record: a comparison, how many of several are given, and conditions. */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}
const turtle = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix v: <${ns}> .
v:Loan a owl:Class ; rdfs:label "loan"@en ; skos:definition "Money lent to a person."@en .
v:CarLoan a owl:Class ; rdfs:label "car loan"@en ; skos:definition "A loan for a car."@en ; rdfs:subClassOf v:Loan .
v:Status a skos:ConceptScheme ; skos:prefLabel "status"@en ; skos:definition "How far a loan has come."@en .
v:closed a skos:Concept ; skos:prefLabel "closed"@en ; skos:definition "Paid back."@en ; skos:inScheme v:Status .
v:active a skos:Concept ; skos:prefLabel "active"@en ; skos:definition "Being paid back."@en ; skos:inScheme v:Status .
v:status a owl:ObjectProperty ; rdfs:label "status"@en ; skos:definition "How far the loan has come."@en ; rdfs:domain v:Loan ;
  rdfs:range [ a owl:Class ; owl:intersectionOf ( skos:Concept [ a owl:Restriction ; owl:onProperty skos:inScheme ; owl:hasValue v:Status ] ) ] .
${[['start', 'start date', 'date'], ['end', 'end date', 'date'], ['closedOn', 'closing date', 'date'], ['email', 'email', 'string'], ['phone', 'phone', 'string']]
  .map(([n, label, type]) => `v:${n} a owl:DatatypeProperty ; rdfs:label "${label}"@en ; skos:definition "The ${label} of a loan."@en ; rdfs:domain v:Loan ; rdfs:range xsd:${type} .`).join('\n')}`;
const notice = (page: Page) => page.getByRole('status').filter({ hasText: /Proposed as|Saved as draft/ });
const adding = (page: Page) => page.getByRole('form', { name: 'Add a rule between properties to loan' });
const changing = (page: Page) => page.getByRole('form', { name: 'Change a rule between properties of loan' });
const problems = (page: Page) => page.getByRole('list', { name: /^Problems found/ });
const ORDER = 'Start date must be before end date';
const REACH = 'At least one of email and phone must be given';

async function start(page: Page, rules: object[] = []) {
  const u = letters();
  const ns = `https://example.org/loans-${u}#`;
  await signIn(page, { name: `Between ${u}`, role: 'steward' });
  const { id, slug } = await json(await page.request.post('/api/ontologies', {
    data: { title: `Loans ${u}`, description: 'Money lent to people.', prefix: 'v', governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/', turtle: turtle(ns) },
  }));
  if (rules.length) {
    const ops = rules.map((rule) => ({ op: 'addFieldRule', classIri: `${ns}Loan`, rule }));
    const cr = await json(await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'Rules', description: 'Why.', submit: true, ops } }));
    expect((await json(await page.request.post(`/api/change-requests/${cr.id}/reviews`, { data: { decision: 'approve', round: cr.round ?? 1 } }))).status).toBe('merged');
  }
  const term = (name: string) => `/o/${id}/browse?term=${encodeURIComponent(ns + name)}`;
  return { u, id, slug, ns, loan: term('Loan'), carLoan: term('CarLoan') };
}
const order = { kind: 'compare', property: 'v:start', compare: 'lessThan', other: 'v:end' };
const reach = { kind: 'group', count: 'atLeastOne', properties: ['v:email', 'v:phone'] };

async function openForm(page: Page, loan: string, kind: string) {
  await page.goto(loan);
  await page.getByRole('button', { name: 'Add a rule between properties' }).click();
  await adding(page).getByRole('combobox', { name: 'Kind of rule' }).selectOption({ label: kind });
}
async function approveOwn(page: Page) {
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
}
async function openRules(page: Page, term: string) {
  await page.goto(term);
  await page.locator('summary').filter({ hasText: 'Logical rules' }).click();
}
async function check(page: Page, { id, ns }: { id: string; ns: string }, says: string) {
  await page.goto(`/o/${id}/validate?version=draft`);
  await expect(page.getByTestId('validate-status')).toHaveText(/^Checked in/, { timeout: 30_000 });
  await page.getByTestId('validate-editor').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(`@prefix v: <${ns}> .\n@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .\n@prefix ex: <https://example.org/data/> .\n\nex:one a v:Loan ;\n  ${says} .\n`);
}
const date = (d: string) => `"${d}"^^xsd:date`;

test('someone can say that one date comes before another, and data that breaks it is told so', async ({ page }) => {
  const at = await start(page);
  await openForm(page, at.loan, 'Compare one property with another, here or on a linked record');
  const form = adding(page);
  await form.getByRole('combobox', { name: 'Property', exact: true }).selectOption({ label: 'start date' });
  await expect(form.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  // Text and a date have no order between them, so the form doesn't offer it.
  await expect(form.getByRole('combobox', { name: 'Other property' }).getByRole('option', { name: 'email' })).toHaveAttribute('disabled');
  await form.getByRole('combobox', { name: 'Other property' }).selectOption({ label: 'end date' });
  await expect(form.getByText(ORDER)).toBeVisible();
  await form.getByRole('textbox', { name: 'Message', exact: true }).fill('A loan has to end after it starts.');
  await form.getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByText(ORDER).first()).toBeVisible();
  await expect(page.getByText('Message: “A loan has to end after it starts.”').first()).toBeVisible();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();

  await openRules(page, at.loan);
  await expect(page.getByRole('listitem').filter({ hasText: ORDER })).toBeVisible();
  // A narrower class has the rule too, and says where from.
  await openRules(page, at.carLoan);
  await expect(page.getByRole('listitem').filter({ hasText: `${ORDER} (from loan)` })).toBeVisible();
  await expect(page.getByRole('button', { name: `Remove the rule ${ORDER}` })).toHaveCount(0);

  await check(page, at, `v:start ${date('2026-03-01')} ;\n  v:end ${date('2026-02-01')}`);
  const problem = problems(page).getByRole('listitem').filter({ hasText: 'A loan has to end after it starts.' });
  await expect(problem).toHaveCount(1);
  await expect(problem).toContainText(ORDER);
  await check(page, at, `v:start ${date('2026-03-01')} ;\n  v:end ${date('2026-04-01')}`);
  await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');
  await expectNoCrash(page);
});

test('someone can ask for an email address or a phone number', async ({ page }) => {
  const at = await start(page);
  await openForm(page, at.loan, 'How many of several properties are given');
  await adding(page).getByRole('checkbox', { name: 'email' }).check();
  await expect(adding(page).getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await adding(page).getByRole('checkbox', { name: 'phone' }).check();
  await expect(adding(page).getByText(REACH)).toBeVisible();
  await adding(page).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);

  await check(page, at, `v:start ${date('2026-03-01')}`);
  await expect(problems(page).getByRole('listitem').filter({ hasText: REACH })).toHaveCount(1);
  await expect(page.getByTestId('validation-verdict')).not.toContainText('Conforms to the shapes');
  await expectNoCrash(page);
});

test('someone can turn a rule into advice, and take it off', async ({ page }) => {
  const at = await start(page, [reach]);
  await openRules(page, at.loan);
  await page.getByRole('button', { name: `Change the rule ${REACH}` }).click();
  await expect(changing(page).getByRole('checkbox', { name: 'email' })).toBeChecked();
  await expect(changing(page).getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await changing(page).getByRole('combobox', { name: 'How strict is it?' }).selectOption({ label: 'Should: advice, so data that breaks it gets a warning' });
  await expect(changing(page).getByText(`This replaces “${REACH}”`)).toBeVisible();
  await changing(page).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  const advice = REACH.replace('must', 'should');
  await check(page, at, `v:start ${date('2026-03-01')}`);
  await expect(problems(page).getByRole('listitem').filter({ hasText: advice })).toHaveCount(1);
  await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');

  await openRules(page, at.loan);
  await page.getByRole('button', { name: `Remove the rule ${advice}` }).click();
  await page.getByRole('form', { name: 'Remove a rule between properties from loan' }).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  await page.goto(at.loan);
  await expect(page.getByRole('heading', { name: 'loan', exact: true })).toBeVisible();
  await expect(page.getByText(advice)).toHaveCount(0);
  await expectNoCrash(page);
});

test('someone can ask for a closing date when the status is closed, and give the rule other words later', async ({ page }) => {
  const at = await start(page);
  const says = 'When status is closed, closing date must be given';
  await openForm(page, at.loan, 'When one property is given or has a value, ask something of another');
  const [when, then] = ['When', 'Then'].map((name) => adding(page).getByRole('group', { name, exact: true }));
  await when.getByRole('combobox', { name: 'This property' }).selectOption({ label: 'status' });
  await when.getByRole('combobox', { name: 'Condition' }).selectOption({ label: 'is one of these' });
  await when.getByRole('checkbox', { name: 'closed' }).check();
  await then.getByRole('combobox', { name: 'This other property' }).selectOption({ label: 'closing date' });
  // A date that isn't one is caught before it's sent.
  await then.getByRole('combobox', { name: 'What is asked' }).selectOption({ label: 'must be one of these' });
  await then.getByRole('textbox', { name: /^Values of closing date/ }).fill('soon');
  await expect(then.getByRole('alert')).toContainText('“soon” isn’t a date such as 2026-11-04.');
  await expect(adding(page).getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await then.getByRole('combobox', { name: 'What is asked' }).selectOption({ label: 'must be given' });
  await expect(adding(page).getByText(says)).toBeVisible();
  await adding(page).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);

  await check(page, at, 'v:status v:closed');
  await expect(problems(page).getByRole('listitem').filter({ hasText: says })).toHaveCount(1);
  await check(page, at, 'v:status v:active');
  await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');

  await openRules(page, at.loan);
  await page.getByRole('button', { name: `Change the rule ${says}` }).click();
  await changing(page).getByRole('textbox', { name: 'Message', exact: true }).fill('Say when it was closed.');
  await changing(page).getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  // Other words change nothing that data has to do.
  await expect(page.getByText('Patch', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Message: “Say when it was closed.”').first()).toBeVisible();
  await expectNoCrash(page);
});

test('a contributor’s rule waits for the owner, and a visitor reads the rules in words without a way to change them', async ({ page }) => {
  const at = await start(page, [order, { ...reach, strength: 'should', messages: [{ text: 'We need a way to reach people.', language: 'en' }] }]);
  const draft = await json(await page.request.post(`/api/ontologies/${at.id}/releases`, { data: {} }));
  const release = await json(await page.request.post(`/api/releases/${draft.id}/publish`, { data: {} }));

  await page.context().clearCookies();
  await page.goto(at.loan);
  await expect(page).toHaveURL(/\/login\?next=/);
  const refused = await page.request.post(`/api/ontologies/${at.id}/change-requests`, { data: { title: 'x', description: 'x', kind: 'feature', submit: true, ops: [{ op: 'removeFieldRule', classIri: `${at.ns}Loan`, rule: order }] } });
  expect(refused.status()).toBe(401);
  await page.goto(`/def/${at.slug}/${release.version}#Loan`);
  const row = page.getByRole('definition').filter({ hasText: ORDER });
  await expect(row).toContainText('At least one of email and phone should be given');
  await expect(row).toContainText('We need a way to reach people.');
  await row.getByRole('link', { name: 'end date' }).click();
  await expect(page).toHaveURL(/#end$/);

  await signIn(page, { name: `Contributor ${at.u}`, role: 'contributor' });
  await openForm(page, at.loan, 'Compare one property with another, here or on a linked record');
  await adding(page).getByRole('combobox', { name: 'Property', exact: true }).selectOption({ label: 'email' });
  await adding(page).getByRole('combobox', { name: 'Must' }).selectOption({ label: 'be different from' });
  await adding(page).getByRole('combobox', { name: 'Other property' }).selectOption({ label: 'phone' });
  await adding(page).getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByText('Email must be different from phone').first()).toBeVisible();
  // Their own approval doesn't count.
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText('You previously chose “approve”.')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  await expectNoCrash(page);
});

test('the form for a rule between properties works on a phone', async ({ page }) => {
  const at = await start(page, [reach]);
  await page.setViewportSize({ width: 390, height: 844 });
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  for (const kind of ['Compare one property with another, here or on a linked record', 'How many of several properties are given', 'When one property is given or has a value, ask something of another']) {
    await openForm(page, at.loan, kind);
    expect(await fits(), kind).toBe(true);
  }
  await adding(page).getByRole('button', { name: 'Cancel' }).click();
  await openRules(page, at.loan);
  await expect(page.getByRole('button', { name: `Change the rule ${REACH}` })).toBeVisible();
  expect(await fits()).toBe(true);
});
