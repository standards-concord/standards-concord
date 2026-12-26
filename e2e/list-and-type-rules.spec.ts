import type { APIResponse, Page } from '@playwright/test';
import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** Rules about values that go together in one list, and about the types a record states. */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}
const code = (name: string, label: string) => `v:${name} a skos:Concept ; skos:prefLabel "${label}"@en ; skos:definition "${label}."@en ; skos:inScheme v:Facet .`;
const turtle = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix v: <${ns}> .
v:Application a owl:Class ; rdfs:label "application"@en ; skos:definition "A request for a loan."@en .
v:Credential a owl:Class ; rdfs:label "credential"@en ; skos:definition "A claim that someone signed."@en .
v:IncomeCredential a owl:Class ; rdfs:label "income credential"@en ; skos:definition "A credential about income."@en ; rdfs:subClassOf v:Credential .
v:Facet a skos:ConceptScheme ; skos:prefLabel "facet"@en ; skos:definition "What an application is for."@en .
${code('refinance', 'refinance')} ${code('purchase', 'purchase')} ${code('cashOut', 'cash-out')} ${code('noCashOut', 'no cash-out')}
v:about a owl:ObjectProperty ; rdfs:label "about"@en ; skos:definition "Each facet."@en ; rdfs:domain v:Application ;
  rdfs:range [ a owl:Class ; owl:intersectionOf ( skos:Concept [ a owl:Restriction ; owl:onProperty skos:inScheme ; owl:hasValue v:Facet ] ) ] .
v:note a owl:DatatypeProperty ; rdfs:label "note"@en ; skos:definition "A note."@en ; rdfs:domain v:Application ; rdfs:range xsd:string .`;
const notice = (page: Page) => page.getByRole('status').filter({ hasText: /Proposed as|Saved as draft/ });
const problems = (page: Page) => page.getByRole('list', { name: /^Problems found/ });
const CASH_OUT = 'When about includes refinance, it must also include cash-out or no cash-out';
const STATES = 'A record must also state the type credential';

async function start(page: Page, role: 'steward' | 'contributor' = 'steward') {
  const u = letters();
  const ns = `https://example.org/together-${u}#`;
  await signIn(page, { name: `Together ${u}`, role: 'steward' });
  const { id, slug } = await json(await page.request.post('/api/ontologies', {
    data: { title: `Together ${u}`, description: 'Loans.', prefix: 'v', governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/', turtle: turtle(ns) },
  }));
  if (role !== 'steward') await signIn(page, { name: `Helper ${u}`, role });
  return { id, slug, ns, term: (name: string) => `/o/${id}/browse?term=${encodeURIComponent(ns + name)}` };
}
async function openForm(page: Page, term: string, name: string, kind: string) {
  await page.goto(term);
  await page.getByRole('button', { name: 'Add a rule between properties' }).click();
  const form = page.getByRole('form', { name: `Add a rule between properties to ${name}` });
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
  await page.keyboard.insertText(`@prefix v: <${ns}> .\n@prefix ex: <https://example.org/data/> .\n\nex:one a ${says} .\n`);
}
const CONDITION = 'When one property is given or has a value, ask something of another';

test('someone can say that a list with one value has to include another', async ({ page }) => {
  const at = await start(page);
  await page.goto(at.term('Application'));
  await page.getByRole('button', { name: 'Add a rule between properties' }).click();
  // The kinds speak of one property and another, so nothing led to this one for two values of the same property.
  await expect(page.getByText('To say which values of one property go together, or never do, choose the kind that starts with “When”.')).toBeVisible();
  const form = await openForm(page, at.term('Application'), 'application', CONDITION);
  const [when, then] = ['When', 'Then'].map((name) => form.getByRole('group', { name, exact: true }));
  await when.getByRole('combobox', { name: 'This property' }).selectOption({ label: 'about' });
  // Whether it is given at all says nothing about which of its values go together, so it can't be both halves yet.
  await expect(then.getByRole('combobox', { name: 'This other property' }).getByRole('option', { name: 'about' })).toHaveAttribute('disabled');
  await when.getByRole('combobox', { name: 'Condition' }).selectOption({ label: 'is one of these' });
  await when.getByRole('checkbox', { name: 'refinance' }).check();
  await then.getByRole('combobox', { name: 'This other property' }).selectOption({ label: 'about' });
  await expect(then.getByRole('combobox', { name: 'What is asked' })).toHaveValue('includes');
  await expect(then.getByRole('combobox', { name: 'What is asked' }).getByRole('option', { name: 'must be given' })).toHaveAttribute('disabled');
  await then.getByRole('checkbox', { name: 'refinance' }).check();
  await expect(form.getByText('Choose different values in each part: refinance is in both.')).toBeVisible();
  await expect(form.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await then.getByRole('checkbox', { name: 'refinance' }).uncheck();
  await then.getByRole('checkbox', { name: 'cash-out', exact: true }).check();
  await then.getByRole('checkbox', { name: 'no cash-out' }).check();
  await expect(form.getByText(CASH_OUT)).toBeVisible();
  await form.getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByText(CASH_OUT).first()).toBeVisible();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();

  await check(page, at, 'v:Application ; v:about v:refinance');
  await expect(problems(page).getByRole('listitem').filter({ hasText: CASH_OUT })).toHaveCount(1);
  await check(page, at, 'v:Application ; v:about v:refinance, v:cashOut');
  await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');

  // Changed to say which values can't be together.
  await page.goto(at.term('Application'));
  await page.locator('summary').filter({ hasText: 'Logical rules' }).click();
  await page.getByRole('button', { name: `Change the rule ${CASH_OUT}` }).click();
  const changing = page.getByRole('form', { name: 'Change a rule between properties of application' });
  await changing.getByRole('combobox', { name: 'What is asked' }).selectOption({ label: 'must not include any of these' });
  await expect(changing.getByText('When about includes refinance, it must not include cash-out or no cash-out')).toBeVisible();
  await changing.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  await check(page, at, 'v:Application ; v:about v:refinance, v:cashOut');
  await expect(problems(page).getByRole('listitem')).toHaveCount(1);
  await expectNoCrash(page);
});

test('someone can ask a record to state a second type, and a type that only follows from it does not count', async ({ page }) => {
  const at = await start(page);
  const form = await openForm(page, at.term('IncomeCredential'), 'income credential', 'Which types a record states');
  await expect(form.getByRole('checkbox', { name: 'income credential' })).toHaveCount(0);
  await expect(form.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await form.getByRole('checkbox', { name: 'credential', exact: true }).check();
  await expect(form.getByText(STATES)).toBeVisible();
  await form.getByRole('textbox', { name: 'Message', exact: true }).fill('Name both types.');
  await form.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);

  await check(page, at, 'v:IncomeCredential');
  await expect(problems(page).getByRole('listitem').filter({ hasText: 'Name both types.' })).toHaveCount(1);
  await check(page, at, 'v:IncomeCredential, v:Credential');
  await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');

  const draft = await json(await page.request.post(`/api/ontologies/${at.id}/releases`, { data: {} }));
  const release = await json(await page.request.post(`/api/releases/${draft.id}/publish`, { data: {} }));
  await page.context().clearCookies();
  await page.goto(`/def/${at.slug}/${release.version}#IncomeCredential`);
  await expect(page.getByRole('definition').filter({ hasText: STATES }).getByRole('link', { name: 'credential', exact: true })).toBeVisible();
  // Signed out, nobody can change it.
  const refused = await page.request.post(`/api/ontologies/${at.id}/change-requests`, { data: { title: 'x', description: 'x', kind: 'feature', submit: true, ops: [{ op: 'removeFieldRule', classIri: `${at.ns}IncomeCredential`, rule: { kind: 'types', is: 'includes', types: [`${at.ns}Credential`] } }] } });
  expect(refused.status()).toBe(401);
  await expectNoCrash(page);
});

test('a contributor’s rule about types waits for the owner, and the form fits a phone', async ({ page }) => {
  const at = await start(page, 'contributor');
  await page.setViewportSize({ width: 390, height: 844 });
  const form = await openForm(page, at.term('Application'), 'application', 'Which types a record states');
  await form.getByRole('combobox', { name: 'What is asked' }).selectOption({ label: 'It must not state these types' });
  await form.getByRole('checkbox', { name: 'credential', exact: true }).check();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await form.getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByText('A record must not state the type credential').first()).toBeVisible();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText('You previously chose “approve”.')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  await expectNoCrash(page);
});

test('the form says how a rule will be listed, and that two rules about types leave no record', async ({ page }) => {
  const at = await start(page);
  const form = await openForm(page, at.term('Application'), 'application', CONDITION);
  const [when, then] = ['When', 'Then'].map((name) => form.getByRole('group', { name, exact: true }));
  await when.getByRole('combobox', { name: 'This property' }).selectOption({ label: 'note' });
  await then.getByRole('combobox', { name: 'This other property' }).selectOption({ label: 'about' });
  await then.getByRole('combobox', { name: 'What is asked' }).selectOption({ label: 'must not include any of these' });
  await then.getByRole('checkbox', { name: 'purchase' }).check();
  await expect(form.getByText('When note is given, about must not include purchase')).toBeVisible();
  // The rule used to come back with its parts swapped, with nothing to say that it was the same one.
  await expect(form.getByText('It will be listed as “When about is purchase, note must not be given”, which means the same.')).toBeVisible();
  await form.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  await page.goto(at.term('Application'));
  await page.locator('summary').filter({ hasText: 'Logical rules' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: 'When about is purchase, note must not be given' })).toBeVisible();

  const propose = async (kind: string) => {
    const types = await openForm(page, at.term('Application'), 'application', 'Which types a record states');
    await types.getByRole('combobox', { name: 'What is asked' }).selectOption({ label: kind });
    await types.getByRole('checkbox', { name: 'credential', exact: true }).check();
    return types;
  };
  await (await propose('It must also state these types')).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  // Both could be added, and then every application was refused.
  const opposite = await propose('It must not state these types');
  await expect(opposite.getByText('Another rule here asks for credential, so no record could follow both.')).toBeVisible();
  await expect(opposite.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await opposite.getByRole('combobox', { name: 'How strict is it?' }).selectOption('may');
  await expect(opposite.getByRole('button', { name: 'Propose change' })).toBeEnabled();
  await expectNoCrash(page);
});
