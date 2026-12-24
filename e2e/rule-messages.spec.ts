import type { APIResponse, Page } from '@playwright/test';
import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** A rule's own words for the person whose data breaks it, and rules that ask a link for a web address. */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}
const turtle = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix v: <${ns}> .
v:Visit a owl:Class ; rdfs:label "visit"@en ; skos:definition "Going to a place."@en .
v:Place a owl:Class ; rdfs:label "place"@en ; skos:definition "Somewhere to go."@en .
v:to a owl:ObjectProperty ; rdfs:label "to"@en ; skos:definition "Where the visit was."@en ; rdfs:domain v:Visit ; rdfs:range v:Place .
v:note a owl:DatatypeProperty ; rdfs:label "note"@en ; skos:definition "What the visitor wrote."@en ; rdfs:domain v:Visit ; rdfs:range xsd:string .`;
const notice = (page: Page) => page.getByRole('status').filter({ hasText: /Proposed as|Saved as draft/ });
const adding = (page: Page) => page.getByRole('form', { name: 'Add a rule to visit' });
const rewording = (page: Page) => page.getByRole('form', { name: 'Change the message of a rule on visit' });
const problems = (page: Page) => page.getByRole('list', { name: /^Problems found/ });

async function start(page: Page) {
  const u = letters();
  const ns = `https://example.org/visits-${u}#`;
  await signIn(page, { name: `Messages ${u}`, role: 'steward' });
  const { id } = await json(await page.request.post('/api/ontologies', {
    data: { title: `Visits ${u}`, description: 'Visits to places.', prefix: 'v', governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/', turtle: turtle(ns) },
  }));
  return { u, id, ns, visit: `/o/${id}/browse?term=${encodeURIComponent(`${ns}Visit`)}` };
}
async function openForm(page: Page, visit: string, property: string) {
  await page.goto(visit);
  await page.getByRole('button', { name: 'Add a rule', exact: true }).click();
  await adding(page).getByRole('combobox', { name: /^Property/ }).selectOption({ label: property });
}
async function approveOwn(page: Page) {
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
}
async function openRules(page: Page, visit: string) {
  await page.goto(visit);
  await page.locator('summary').filter({ hasText: 'Logical rules' }).click();
}
async function check(page: Page, id: string, data: string) {
  await page.goto(`/o/${id}/validate?version=draft`);
  await expect(page.getByTestId('validate-status')).toHaveText(/^Checked in/, { timeout: 30_000 });
  await page.getByTestId('validate-editor').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(data);
}
const shapes = async (page: Page, id: string) => (await page.request.get(`/api/ontologies/${id}/source?format=shacl`)).text();

test('a link rule can ask for a web address and say why in the group’s own words', async ({ page }) => {
  const { id, ns, visit } = await start(page);
  // Markup in a message is only ever text: the image would raise a console error, which fails the test.
  const words = 'Link to the place <img src=x onerror=alert(1)> & give its address.';
  await openForm(page, visit, 'to');
  await adding(page).getByRole('checkbox', { name: /^Each value must have a web address/ }).check();
  await adding(page).getByRole('textbox', { name: 'Message', exact: true }).fill(words);
  await adding(page).getByRole('button', { name: 'Add another language' }).click();
  await adding(page).getByRole('textbox', { name: 'Message 2' }).fill('Rhowch gyfeiriad y lle.');
  // One message for each language.
  await adding(page).getByRole('combobox', { name: 'Language of message 2' }).selectOption('English');
  await expect(adding(page).getByRole('alert')).toContainText('Two messages are in English');
  await expect(adding(page).getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await adding(page).getByRole('combobox', { name: 'Language of message 2' }).selectOption('Welsh');
  await adding(page).getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByText(`Message: “${words}”`).first()).toBeVisible();
  await expect(page.getByText('Each value must have a web address').first()).toBeVisible();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();

  await openRules(page, visit);
  await expect(page.getByText(`Message: “${words}”`)).toBeVisible();
  await expect(page.getByText('Message in Welsh: “Rhowch gyfeiriad y lle.”')).toBeVisible();
  const before = await shapes(page, id);
  expect(before).toContain('sh:nodeKind sh:IRI');
  expect(before).toContain('"Rhowch gyfeiriad y lle."@cy');

  // The place is written in place, with no address: this used to pass.
  await check(page, id, `@prefix v: <${ns}> .\n@prefix ex: <https://example.org/data/> .\n\nex:walk a v:Visit ;\n  v:to [ a v:Place ] .\n`);
  const problem = problems(page).getByRole('listitem').filter({ hasText: words });
  await expect(problem).toHaveCount(1);
  await expect(problem).toContainText('ex:walk links to a blank node, but each v:to must have a web address of its own');
  await expect(problems(page).locator('img')).toHaveCount(0);

  // With an address of its own it passes.
  await check(page, id, `@prefix v: <${ns}> .\n@prefix ex: <https://example.org/data/> .\n\nex:walk a v:Visit ;\n  v:to ex:park .\n\nex:park a v:Place .\n`);
  await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');
  await expectNoCrash(page);
});

test('a message can be reworded and taken off, and goes when its rule does', async ({ page }) => {
  const { u, id, visit } = await start(page);
  await openForm(page, visit, 'note');
  // Text has no address to ask for.
  await expect(adding(page).getByRole('checkbox', { name: /web address/ })).toHaveCount(0);
  await adding(page).getByLabel('How many').selectOption({ label: 'At least' });
  await adding(page).getByRole('textbox', { name: 'Number' }).fill('1');
  await adding(page).getByRole('textbox', { name: 'Message', exact: true }).fill('Write a note.');
  await adding(page).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  expect(await shapes(page, id)).toContain('"Write a note."@en');

  await openRules(page, visit);
  await page.getByRole('button', { name: /^Change the message of the rule/ }).click();
  const box = rewording(page).getByRole('textbox', { name: 'Message', exact: true });
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('Write a note.');
  await expect(rewording(page).getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await box.fill('Say what you saw.');
  await rewording(page).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  await openRules(page, visit);
  await expect(page.getByText('Message: “Say what you saw.”')).toBeVisible();
  await expect(page.getByText('Write a note.')).toHaveCount(0);

  await page.getByRole('button', { name: /^Remove the rule/ }).click();
  await page.getByRole('form', { name: 'Remove a rule from visit' }).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  const source = await (await page.request.get(`/api/ontologies/${id}/source?format=turtle`)).text();
  expect(source).not.toContain('Say what you saw.');
  expect(source).not.toContain('owl:Axiom');
  await expectNoCrash(page);

  // A contributor can propose a message, but it waits for the owner.
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await openForm(page, visit, 'to');
  await adding(page).getByRole('checkbox', { name: /^Each value must have a web address/ }).check();
  await adding(page).getByRole('textbox', { name: 'Message', exact: true }).fill('Link to the place.');
  await adding(page).getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText('You previously chose “approve”.')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  expect(await shapes(page, id)).not.toContain('Link to the place.');
});

test('signed out, a rule’s message can’t be changed', async ({ page }) => {
  const { id, ns, visit } = await start(page);
  await page.context().clearCookies();
  await page.goto(visit);
  await expect(page).toHaveURL(/\/login\?next=/);
  await expect(page.getByRole('button', { name: /Add a rule|Change the message/ })).toHaveCount(0);
  const refused = await page.request.post(`/api/ontologies/${id}/change-requests`, {
    data: { title: 'x', description: 'x', kind: 'feature', submit: true, ops: [{ op: 'updateRestriction', classIri: `${ns}Visit`, restriction: { property: `${ns}to`, kind: 'min', cardinality: 1 }, set: { messages: [{ text: 'x' }] } }] },
  });
  expect(refused.status()).toBe(401);
});

test('the message and address fields work on a phone', async ({ page }) => {
  const { id, ns, visit } = await start(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await openForm(page, visit, 'to');
  await adding(page).getByRole('checkbox', { name: /^Each value must have a web address/ }).check();
  await adding(page).getByRole('textbox', { name: 'Message', exact: true }).fill('Link to the place.');
  await adding(page).getByRole('button', { name: 'Add another language' }).click();
  await expect(adding(page).getByRole('button', { name: 'Remove message 2' })).toBeVisible();
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  expect(await fits()).toBe(true);
  await adding(page).getByRole('button', { name: 'Remove message 2' }).click();
  await adding(page).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  await openRules(page, visit);
  await expect(page.getByText('Message: “Link to the place.”')).toBeVisible();
  expect(await fits()).toBe(true);

  await check(page, id, `@prefix v: <${ns}> .\n@prefix ex: <https://example.org/data/> .\n\nex:walk a v:Visit ;\n  v:to [ a v:Place ] .\n`);
  await expect(problems(page).getByRole('listitem').filter({ hasText: 'Link to the place.' })).toBeVisible();
  expect(await fits()).toBe(true);
});
