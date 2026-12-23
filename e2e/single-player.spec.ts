import type { APIResponse, Locator, Page } from '@playwright/test';
import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** One person looking after an ontology: start from a file, define datatypes, reuse terms, approve their own changes. */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}
const turtle = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix j: <${ns}> .
j:Entry a owl:Class ; rdfs:label "entry"@en ; skos:definition "Something a person writes in a journal."@en .
j:mood a owl:DatatypeProperty ; rdfs:label "mood"@en ; skos:definition "How the writer felt."@en ; rdfs:domain j:Entry ; rdfs:range xsd:string .`;
const notice = (page: Page) => page.getByRole('status').filter({ hasText: /Proposed as|Saved as draft/ });
const row = (page: Page, term: string) => page.locator('dl > div').filter({ has: page.getByRole('term').filter({ hasText: new RegExp(`^${term}$`) }) });

async function fillNew(dialog: Locator, title: string, prefix: string) {
  await dialog.getByLabel('Title').fill(title);
  await dialog.getByLabel('Prefix').fill(prefix);
  await dialog.getByLabel('Description').fill('What people write in their journals.');
}
/** From the notice on Browse to the merged change, through the page a reviewer uses. */
async function approveOwn(page: Page) {
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
}

test('one person starts from a file they have, adds a datatype, reuses a term and approves their own changes', async ({ page, consoleGuard }) => {
  const u = letters();
  const ns = `https://example.org/journal-${u}#`;
  await signIn(page, { name: `Solo ${u}`, role: 'steward' });
  await page.goto('/');
  await page.getByRole('button', { name: 'New ontology', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New ontology', exact: true });
  await fillNew(dialog, `Journal ${u}`, `j${u}`);
  await dialog.getByLabel('Governance policy').selectOption({ label: 'Solo maintainer' });
  const create = dialog.getByRole('button', { name: 'Create ontology', exact: true });
  await dialog.getByRole('checkbox', { name: /^Start from an ontology I already have/ }).check();
  await expect(dialog.getByText('Add the ontology file to continue.')).toBeVisible();
  await expect(create).toBeDisabled();
  await dialog.getByLabel('Choose a file').setInputFiles({ name: 'journal.ttl', mimeType: 'text/turtle', buffer: Buffer.from(turtle(ns)) });
  await expect(dialog.getByLabel('Or paste it here')).toHaveValue(/j:Entry a owl:Class/);
  // A licence is asked for, never assumed; the form keeps what was typed.
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 400/);
  await create.click();
  await expect(dialog.getByText(/doesn’t say what licence it is under/)).toBeVisible();
  await dialog.getByLabel('Licence, if the file has none').fill('https://creativecommons.org/licenses/by/4.0/');
  await create.click();
  await expect(page).toHaveURL(/\/o\/ont_[^/]+$/);
  const id = page.url().split('/o/')[1];

  await page.goto(`/o/${id}/browse?term=${encodeURIComponent(`${ns}Entry`)}`);
  await expect(page.getByText('Something a person writes in a journal.')).toBeVisible();

  // A datatype with listed values, put to use as a property's range.
  await page.getByRole('button', { name: 'New datatype', exact: true }).click();
  const form = page.getByRole('form', { name: 'New datatype', exact: true });
  const propose = form.getByRole('button', { name: 'Propose change' });
  await form.getByLabel('Name', { exact: true }).fill('mood level');
  await form.getByLabel('Definition', { exact: true }).fill('How good or bad a mood was.');
  await expect(propose).toBeDisabled();
  await form.getByRole('textbox', { name: /^Values/ }).fill('low\nhigh\nlow');
  await expect(form.getByText('“low” is listed twice.')).toBeVisible();
  await expect(propose).toBeDisabled();
  await form.getByRole('textbox', { name: /^Values/ }).fill('low\nhigh');
  await form.getByLabel('Use for property').selectOption({ label: 'mood' });
  await propose.click();
  await approveOwn(page);
  const typeUrl = `/o/${id}/browse?term=${encodeURIComponent(`${ns}MoodLevel`)}`;
  await page.goto(typeUrl);
  await expect(page.getByRole('button', { name: /^Datatypes/ })).toBeVisible();
  await expect(row(page, 'Allows')).toContainText('String, one of "low", "high"');
  await page.goto(`/o/${id}/browse?term=${encodeURIComponent(`${ns}mood`)}`);
  await expect(row(page, 'Range')).toContainText('mood level');

  // Changing what it allows starts from what it allows now.
  await page.goto(typeUrl);
  await row(page, 'Allows').getByRole('button', { name: 'Change', exact: true }).click();
  const change = page.getByRole('form', { name: 'Change what mood level allows' });
  await expect(change.getByRole('textbox', { name: /^Values/ })).toHaveValue('low\nhigh');
  await expect(change.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await change.getByRole('textbox', { name: /^Values/ }).fill('low\nmiddling\nhigh');
  await change.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  await page.goto(typeUrl);
  await expect(row(page, 'Allows')).toContainText('one of "low", "middling", "high"');

  // A class schema.org already defines keeps its own address.
  await page.getByRole('button', { name: 'Reuse a term', exact: true }).click();
  const reuse = page.getByRole('form', { name: 'Reuse a term', exact: true });
  await reuse.getByLabel('Address').fill('https://schema.org/CreativeWork');
  await expect(reuse.getByLabel('Label', { exact: true })).toHaveValue('creative work');
  await reuse.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page);
  const view = await json(await page.request.get(`/api/ontologies/${id}/view`));
  expect(view.classes.map((c: { iri: string }) => c.iri).sort()).toEqual([`${ns}Entry`, 'https://schema.org/CreativeWork'].sort());
  await expectNoCrash(page);

  // Someone else can propose, but only the owner's approval counts.
  const contributor = await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  expect(contributor.user.id).toBeTruthy();
  await page.goto(`/o/${id}/browse?new=datatype`);
  await form.getByLabel('Name', { exact: true }).fill('star rating');
  await form.getByLabel('Definition', { exact: true }).fill('A score from one to five.');
  await form.getByLabel('What it allows').selectOption({ label: 'Numbers within a range' });
  await form.getByLabel('Lowest value').fill('1');
  await form.getByLabel('Highest value').fill('5');
  await form.getByRole('checkbox', { name: 'Whole numbers only' }).check();
  await propose.click();
  await notice(page).getByRole('link', { name: /change request #/ }).click();
  await expect(page.getByText(/Your approval is recorded but only/)).toBeVisible();
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText('You previously chose “approve”.')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();

  // Signed out, Browse asks for a sign-in and offers none of it.
  await page.context().clearCookies();
  await page.goto(`/o/${id}/browse?new=datatype`);
  await expect(page).toHaveURL(/\/login\?next=/);
  await expect(form).toHaveCount(0);
});

test('the Solo maintainer rules say authors approve their own', async ({ page }) => {
  const u = letters();
  await signIn(page, { name: `Solo rules ${u}`, role: 'steward' });
  const o = await json(await page.request.post('/api/ontologies', { data: { title: `Solo rules ${u}`, prefix: `r${u}`, description: 'Rules for one person.', governanceTemplate: 'solo-maintainer' } }));
  await page.goto(`/o/${o.id}/governance`);
  await expect(page.getByText(/1 sign-off from Owner · authors can approve their own/).first()).toBeVisible();
});

test('a file with SHACL shapes in it is refused, saying why, on a phone too', async ({ page, consoleGuard }) => {
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 400/);
  const u = letters();
  await page.setViewportSize({ width: 390, height: 900 });
  await signIn(page, { name: `Shapes ${u}`, role: 'steward' });
  await page.goto('/');
  await page.getByRole('button', { name: 'New ontology', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New ontology', exact: true });
  await fillNew(dialog, `Shapes ${u}`, `s${u}`);
  await dialog.getByRole('checkbox', { name: /^Start from an ontology I already have/ }).check();
  await dialog.getByLabel('Or paste it here').fill(`${turtle(`https://example.org/shapes-${u}#`)}\n<https://example.org/s> a <http://www.w3.org/ns/shacl#NodeShape> .`);
  await dialog.getByRole('button', { name: 'Create ontology', exact: true }).click();
  await expect(dialog.getByText(/Concord writes the shapes itself/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

// The dialog used to say there was nothing to release until a change had been merged.
test('an ontology started from a file is released as it is', async ({ page }) => {
  const u = letters();
  const ns = `https://example.org/asis-${u}#`;
  await signIn(page, { name: `As is ${u}`, role: 'steward' });
  const { id } = await json(await page.request.post('/api/ontologies', {
    data: { title: `As is ${u}`, description: 'Released as it is.', prefix: `a${u}`.slice(0, 12), governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/', turtle: `${turtle(ns)}\n<${ns.slice(0, -1)}> a owl:Ontology ; owl:versionInfo "2.0.0" .` },
  }));
  await page.goto(`/o/${id}/releases`);
  await expect(page.getByText('Release the ontology as it was in the file, or merge some changes first.')).toBeVisible();
  await page.getByRole('button', { name: 'Draft the first release' }).click();
  const dialog = page.getByRole('dialog', { name: 'Draft a release' });
  await expect(dialog.getByText('This releases the ontology as it was in the file you started from.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Draft v2.1.0' }).click();
  await expect(page).toHaveURL(/\/releases\/rel_/);
  await page.goto(`/o/${id}`);
  await page.getByRole('link', { name: 'Review draft release v2.1.0 (as imported)' }).click();
  await page.getByRole('button', { name: /^Publish/ }).first().click();
  await expect(page.getByText('Published', { exact: true }).first()).toBeVisible();
  await expectNoCrash(page);
  // Someone who doesn't look after it isn't offered it.
  await signIn(page, { name: `Reader ${u}`, role: 'member' });
  expect((await page.request.post(`/api/ontologies/${id}/releases`, { data: {} })).status()).toBe(403);
});
