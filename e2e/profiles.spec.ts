import type { APIResponse, Page } from '@playwright/test';
import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** Profiles (rules about other vocabularies' classes that hold only for data following the ontology) and advice. */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
const S = 'https://schema.org/';
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}
const file = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix schema: <${S}> . @prefix v: <${ns}> .
v:Visit a owl:Class ; rdfs:label "visit"@en ; skos:definition "An occasion when a person went somewhere."@en .
schema:Place a owl:Class ; rdfs:label "Place"@en ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty schema:name ; owl:cardinality 1 ] .
schema:name a owl:DatatypeProperty ; rdfs:label "name"@en . schema:telephone a owl:DatatypeProperty ; rdfs:label "telephone"@en .`;
const notice = (page: Page) => page.getByRole('status').filter({ hasText: /Proposed as/ });
const form = (page: Page) => page.getByRole('form', { name: 'Add a rule to Place' });
const place = (id: string) => `/o/${id}/browse?term=${encodeURIComponent(`${S}Place`)}`;
const status = (page: Page, name: RegExp) => page.getByRole('button', { name });
const approve = (page: Page) => page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
const source = async (page: Page, id: string, format: string) => (await page.request.get(`/api/ontologies/${id}/source?format=${format}`)).text();
/** The statements about schema:Place itself: what the file claims of every Place. */
const aboutPlace = async (page: Page, id: string) => (await source(page, id, 'turtle')).split(/\n(?=\S)/).filter((x) => x.startsWith('schema:Place ')).join('\n');

async function start(page: Page) {
  const u = letters();
  await signIn(page, { name: `Profiles ${u}`, role: 'steward' });
  const { id } = await json(await page.request.post('/api/ontologies', {
    data: { title: `Visits ${u}`, description: 'Places people visited.', prefix: `v${u}`, governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/', turtle: file(`https://example.org/visits-${u}#`) },
  }));
  return { u, id: id as string };
}
async function addRule(page: Page, id: string, rule: { property: string; strict: RegExp }) {
  await page.goto(place(id));
  await page.getByRole('button', { name: 'Add a rule', exact: true }).click();
  await form(page).getByRole('combobox', { name: /^Property/ }).selectOption({ label: rule.property });
  await form(page).getByLabel('How many').selectOption({ label: 'At least' });
  const strict = form(page).getByLabel('How strict is it?');
  await strict.selectOption({ label: (await strict.getByRole('option').allTextContents()).find((t) => rule.strict.test(t))! });
}
async function proposeAndOpen(page: Page) {
  await form(page).getByRole('button', { name: 'Propose change' }).click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
}

test('an ontology started as a profile keeps its rules about borrowed classes to its own data', async ({ page }) => {
  const u = letters();
  await signIn(page, { name: `Profiles ${u}`, role: 'steward' });
  await page.goto('/');
  await page.getByRole('button', { name: 'New ontology', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New ontology', exact: true });
  await dialog.getByLabel('Title').fill(`Visits ${u}`);
  await dialog.getByLabel('Description').fill('Places people visited.');
  await dialog.getByRole('checkbox', { name: 'Start from an ontology I already have' }).check();
  await dialog.getByLabel('Or paste it here').fill(file(`https://example.org/visits-${u}#`));
  await dialog.getByLabel('Licence, if the file has none').fill('https://creativecommons.org/licenses/by/4.0/');
  await dialog.getByRole('checkbox', { name: 'This is a profile of other vocabularies' }).check();
  await dialog.getByRole('button', { name: 'Create ontology', exact: true }).click();
  await expect(page).toHaveURL(/\/o\/ont_[^/]+$/);
  const id = page.url().split('/o/')[1];
  await page.getByRole('button', { name: 'Ontology details', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop being a profile' })).toBeVisible();

  // The rule is shown on the class it is about, and is in the shapes, but the file doesn't claim it of every Place.
  await page.goto(place(id));
  await expect(page.getByRole('table', { name: 'Properties of Place' }).getByRole('row', { name: /^name/ })).toContainText('Exactly one');
  expect(await aboutPlace(page, id)).not.toContain('owl:Restriction');
  expect(await source(page, id, 'shacl')).toMatch(/sh:targetClass schema:Place/);
  await page.getByRole('button', { name: 'Add a rule', exact: true }).click();
  await expect(form(page).getByText('This ontology is a profile, so the rule holds only for data that follows it.')).toBeVisible();
  await expectNoCrash(page);
});

test('making an ontology a profile is a breaking change that anyone can propose and the owner decides', async ({ page }) => {
  const { u, id } = await start(page);
  const ownerCookies = await page.context().cookies();
  const shapes = await source(page, id, 'shacl');
  expect(await aboutPlace(page, id)).toContain('owl:Restriction');

  // Signed out there is no page to propose it from, and the API refuses.
  await page.context().clearCookies();
  await page.goto(`/o/${id}`);
  await expect(page.getByRole('button', { name: 'Make it a profile' })).toHaveCount(0);
  const refused = await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'x', description: 'x', kind: 'feature', submit: true, ops: [{ op: 'setProfile', profile: true }] } });
  expect(refused.status()).toBe(401);

  // A contributor can propose it, but their approval isn't enough.
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await page.goto(`/o/${id}`);
  await page.getByRole('button', { name: 'Ontology details', exact: true }).click();
  await page.getByRole('button', { name: 'Make it a profile' }).click();
  const dialog = page.getByRole('dialog', { name: 'Make this ontology a profile' });
  await expect(dialog.getByText('This affects the rules about Place.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Propose change' }).click();
  await expect(page.getByRole('heading', { level: 2, name: /Make this ontology a profile/ })).toBeVisible();
  await page.getByRole('button', { name: /^Level: major/ }).click();
  await expect(page.getByText(/its rules about schema:Place hold only for data that follows it/)).toBeVisible();
  await page.keyboard.press('Escape');
  const request = page.url();
  await approve(page);
  await expect(page.getByText('You previously chose “approve”.')).toBeVisible();
  await expect(status(page, /^Status: In review/)).toBeVisible();

  await page.context().clearCookies();
  await page.context().addCookies(ownerCookies);
  await page.goto(request);
  await approve(page);
  await expect(status(page, /^Status: Merged/)).toBeVisible();
  expect(await aboutPlace(page, id)).not.toContain('owl:Restriction');
  // Downstream code is pinned to the shapes, so they stay exactly as they were.
  expect(await source(page, id, 'shacl')).toBe(shapes);
  await expectNoCrash(page);
});

test('a rule can be advice: data that breaks it gets a warning and is still valid', async ({ page }) => {
  const { u, id } = await start(page);
  await addRule(page, id, { property: 'telephone', strict: /^Should/ });
  await proposeAndOpen(page);
  await expect(page.getByText(/advice: should/).first()).toBeVisible();
  await approve(page);
  await expect(status(page, /^Status: Merged/)).toBeVisible();

  await page.goto(place(id));
  const row = page.getByRole('table', { name: 'Properties of Place' }).getByRole('row', { name: /^telephone/ });
  await expect(row).toContainText('Should: at least 1');
  await expect(row).toContainText('Any number');
  expect(await source(page, id, 'shacl')).toMatch(/sh:severity sh:Warning/);

  await page.goto(`/o/${id}/validate`);
  const data = async (triples: string) => {
    await page.getByTestId('validate-editor').click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(`@prefix schema: <${S}> .\n<https://example.org/1> a schema:Place${triples} .\n`);
  };
  const verdict = page.getByTestId('validation-verdict');
  await data(' ; schema:name "Cafe"');
  await expect(verdict).toContainText('Conforms to the shapes');
  await expect(verdict).toContainText('1 warning');
  await expect(page.getByText('They don’t make the data invalid.')).toBeVisible();
  await data('');
  await expect(verdict).toContainText('1 violation');
  await expect(verdict).toContainText('1 warning');

  // A contributor can propose making it a must, which breaks people's data, but the owner decides.
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await addRule(page, id, { property: 'telephone', strict: /^Must/ });
  await expect(form(page).getByText('This replaces “telephone min 1 (advice: should)”.')).toBeVisible();
  await expect(form(page).getByText(/will be published as a claim about everything in that class, anywhere/)).toBeVisible();
  await proposeAndOpen(page);
  await page.getByRole('button', { name: /^Level: major/ }).click();
  await expect(page.getByText(/advice about schema:Place "Place" is now a must/)).toBeVisible();
  await page.keyboard.press('Escape');
  await approve(page);
  await expect(status(page, /^Status: In review/)).toBeVisible();
  expect(await source(page, id, 'shacl')).toMatch(/sh:severity sh:Warning/);
  await expectNoCrash(page);
});
