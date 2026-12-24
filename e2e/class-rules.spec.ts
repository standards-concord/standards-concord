import type { APIResponse, Page } from '@playwright/test';
import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** Rules on a class: how many values a property has and what they are, rdfs:label and rdfs:comment included. */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}
const turtle = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix r: <${ns}> .
r:Room a owl:Class ; rdfs:label "room"@en ; skos:definition "A part of a building."@en .
r:door a owl:DatatypeProperty ; rdfs:label "door"@en ; skos:definition "The code of a door of the room."@en ; rdfs:domain r:Room ; rdfs:range xsd:string .`;
const notice = (page: Page) => page.getByRole('status').filter({ hasText: /Proposed as|Saved as draft/ });
const form = (page: Page) => page.getByRole('form', { name: 'Add a rule to room' });

async function start(page: Page) {
  const u = letters();
  const ns = `https://example.org/rooms-${u}#`;
  await signIn(page, { name: `Rules ${u}`, role: 'steward' });
  const { id } = await json(await page.request.post('/api/ontologies', {
    data: { title: `Rooms ${u}`, description: 'Rooms of a building.', prefix: `r${u}`, governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/', turtle: turtle(ns) },
  }));
  return { u, id, ns, room: `/o/${id}/browse?term=${encodeURIComponent(`${ns}Room`)}` };
}
async function addRule(page: Page, room: string, rule: { property: string; howMany?: string; number?: string; values?: string }) {
  await page.goto(room);
  await page.getByRole('button', { name: 'Add a rule', exact: true }).click();
  const propose = form(page).getByRole('button', { name: 'Propose change' });
  await expect(propose).toBeDisabled();
  await form(page).getByRole('combobox', { name: /^Property/ }).selectOption({ label: rule.property });
  await expect(propose).toBeDisabled();
  if (rule.howMany) await form(page).getByLabel('How many').selectOption({ label: rule.howMany });
  if (rule.number) await form(page).getByRole('textbox', { name: 'Number' }).fill(rule.number);
  if (rule.values) await form(page).getByLabel('Its values are').selectOption({ label: rule.values });
  await propose.click();
}
async function approveOwn(page: Page) {
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
}

test('a class can need exactly one rdfs:label, a string, and the rule can be taken off again', async ({ page }) => {
  const { u, id, ns, room } = await start(page);
  await addRule(page, room, { property: 'Label (rdfs:label)', howMany: 'Exactly', number: '1', values: 'String' });
  await approveOwn(page);

  await page.goto(room);
  const row = page.getByRole('table', { name: 'Properties of room' }).getByRole('row', { name: /^rdfs:label/ });
  await expect(row).toContainText('String');
  await expect(row).toContainText('Exactly one');
  const shapes = await (await page.request.get(`/api/ontologies/${id}/source?format=shacl`)).text();
  expect(shapes).toMatch(/sh:datatype xsd:string ;\s+sh:maxCount 1 ;\s+sh:minCount 1 ;\s+sh:path rdfs:label/);
  // The class keeps its own label, and nothing declares rdfs:label.
  const view = await json(await page.request.get(`/api/ontologies/${id}/view`));
  expect(view.classes.find((c: { iri: string }) => c.iri === `${ns}Room`).label).toBe('room');
  expect(view.datatypeProperties.map((p: { iri: string }) => p.iri)).toEqual([`${ns}door`]);

  // The form takes the keyboard, and gives it back when cancelled.
  await page.getByRole('button', { name: 'Add a rule', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Property' })).toBeFocused();
  await page.getByRole('form', { name: 'Add a rule to room' }).getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('button', { name: 'Add a rule', exact: true })).toBeFocused();

  await page.locator('summary').filter({ hasText: 'Logical rules' }).click();
  await page.getByRole('button', { name: 'Remove the rule rdfs:label exactly 1' }).click();
  await page.getByRole('form', { name: 'Remove a rule from room' }).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  await page.goto(room);
  await expect(row).toContainText('Any number');
  await expectNoCrash(page);

  // A contributor can propose a rule, but it waits for the owner.
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await addRule(page, room, { property: 'Comment (rdfs:comment)', howMany: 'At most', number: '1' });
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText('You previously chose “approve”.')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();

  // Signed out there is nothing to propose with.
  await page.context().clearCookies();
  await page.goto(room);
  await expect(page).toHaveURL(/\/login\?next=/);
  await expect(page.getByRole('button', { name: 'Add a rule' })).toHaveCount(0);
  const refused = await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'x', description: 'x', kind: 'feature', submit: true, ops: [{ op: 'addRestriction', classIri: `${ns}Room`, restriction: { property: 'rdfs:label', kind: 'max', cardinality: 1 } }] } });
  expect(refused.status()).toBe(401);
});

// "At least 0" used to leave no compact SHACL file, and a maximum above 64 failed the change request's checks.
test('rules with 0 or a large number pass the checks and are in every shapes file', async ({ page }) => {
  const { id, room } = await start(page);
  await addRule(page, room, { property: 'Comment (rdfs:comment)', howMany: 'At least', number: '0' });
  await approveOwn(page);
  await addRule(page, room, { property: 'door', howMany: 'At most', number: '100' });
  await approveOwn(page);
  const get = async (format: string) => {
    const res = await page.request.get(`/api/ontologies/${id}/source?format=${format}`);
    expect(res.ok(), `${format}: ${res.status()}`).toBe(true);
    return res.text();
  };
  expect(await get('shacl')).toMatch(/sh:maxCount 100/);
  expect(await get('shacl')).toMatch(/sh:minCount 0/);
  expect(await get('shaclc')).toMatch(/\[0\.\.100\]/);
  await expectNoCrash(page);
});
