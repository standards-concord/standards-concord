import type { APIResponse, Page } from '@playwright/test';
import { expect, expectNoCrash, networkQuiet, signIn, test, uniq } from './fixtures';

/** Rules that allow only some codes of a list, and codes that are in several lists. */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}
const code = (name: string, notation: string) => `r:${name} a owl:NamedIndividual , skos:Concept ; skos:prefLabel "${name}"@en ; skos:definition "The invoice is ${name}."@en ; skos:notation "${notation}" ; skos:inScheme r:Statuses ; skos:topConceptOf r:Statuses .`;
const turtle = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix r: <${ns}> .
r:Invoice a owl:Class ; rdfs:label "invoice"@en ; skos:definition "A request for payment."@en .
r:Parcel a owl:Class ; rdfs:label "parcel"@en ; skos:definition "Something posted to someone."@en .
r:status a owl:ObjectProperty ; rdfs:label "status"@en ; skos:definition "How far along it is."@en .
r:Statuses a skos:ConceptScheme , owl:NamedIndividual ; skos:prefLabel "statuses"@en ; skos:definition "How far along something is."@en .
r:Endings a skos:ConceptScheme , owl:NamedIndividual ; skos:prefLabel "endings"@en ; skos:definition "Ways for something to end."@en .
r:refused a owl:NamedIndividual , skos:Concept ; skos:prefLabel "refused"@en ; skos:definition "It was turned down."@en ; skos:notation "X" ; skos:inScheme r:Endings ; skos:topConceptOf r:Endings .
${[['draft', 'D'], ['sent', 'S'], ['paid', 'P'], ['lost', 'L']].map(([a, b]) => code(a, b)).join('\n')}`;
const notice = (page: Page) => page.getByRole('status').filter({ hasText: /Proposed as|Saved as draft/ });
const addForm = (page: Page) => page.getByRole('form', { name: 'Add a rule to invoice' });

async function start(page: Page) {
  const u = letters();
  const ns = `https://example.org/bills-${u}#`;
  await signIn(page, { name: `Codes ${u}`, role: 'steward' });
  const { id } = await json(await page.request.post('/api/ontologies', {
    data: { title: `Bills ${u}`, description: 'Invoices and what becomes of them.', prefix: `b${u}`, governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/', turtle: turtle(ns) },
  }));
  const at = (term: string) => `/o/${id}/browse?term=${encodeURIComponent(ns + term)}`;
  const shapes = async () => (await page.request.get(`/api/ontologies/${id}/source?format=shacl`)).text();
  return { u, id, ns, at, shapes };
}
async function openRequest(page: Page) {
  await notice(page).getByRole('link', { name: /change request #/ }).click();
}
async function approve(page: Page) {
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
}
async function approveOwn(page: Page, level: 'major' | 'minor') {
  await openRequest(page);
  await expect(page.getByRole('button', { name: new RegExp(`^Level: ${level}`) })).toBeVisible();
  await approve(page);
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
}
/** Opens the form and picks "Some of statuses" for the status property. */
async function chooseSome(page: Page) {
  await page.getByRole('button', { name: 'Add a rule', exact: true }).click();
  await addForm(page).getByRole('combobox', { name: /^Property/ }).selectOption({ label: 'status' });
  await addForm(page).getByLabel('Its values are').selectOption({ label: 'Some of statuses' });
}
const picker = (page: Page) => page.getByRole('group', { name: 'Allowed codes from “statuses”' });
const ruleText = 'status only one of paid, sent';

test('a class can allow some codes of a list, and data with the others is refused', async ({ page }) => {
  test.setTimeout(150_000);
  const { u, id, ns, at, shapes } = await start(page);
  await page.goto(at('Invoice'));
  await chooseSome(page);
  const propose = addForm(page).getByRole('button', { name: 'Propose change' });
  await expect(propose).toBeDisabled();
  await expect(picker(page).getByRole('checkbox')).toHaveCount(4);
  await picker(page).getByRole('checkbox', { name: 'paid (P)' }).check();
  await picker(page).getByRole('checkbox', { name: 'sent (S)' }).check();
  await expect(picker(page).getByRole('status')).toHaveText('2 of 4 chosen');
  await propose.click();
  await expect(notice(page)).toBeVisible();
  // Nothing changes until the request is merged.
  expect(await shapes()).not.toMatch(/sh:in/);
  await openRequest(page);
  await expect(page.getByText(ruleText).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Level: major/ })).toBeVisible();
  await approve(page);
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();

  await page.goto(at('Invoice'));
  await expect(page.getByRole('table', { name: 'Properties of invoice' }).getByRole('row', { name: /^status/ })).toContainText('one of paid, sent');
  // Only this class's shape has the codes, and only those two; the OWL lists them.
  expect((await shapes()).match(/sh:in \(([^)]*)\)/g)?.map((x) => x.replace(/\s+/g, ' '))).toEqual([expect.stringMatching(/^sh:in \( ?\S+:paid \S+:sent ?\)$/)]);
  expect(await (await page.request.get(`/api/ontologies/${id}/source?format=turtle`)).text()).toMatch(/owl:oneOf \(/);

  await page.goto(`/o/${id}/validate`);
  await page.getByLabel('Version to validate against').selectOption('draft');
  const data = (type: string, value: string) => `@prefix r: <${ns}> .\n<https://example.org/it> a r:${type} ; r:status r:${value} .`;
  const editor = page.getByRole('textbox', { name: 'Data to validate' });
  await editor.fill(data('Invoice', 'lost'));
  await expect(page.getByRole('list', { name: /^Problems found/ })).toContainText('status');
  await editor.fill(data('Invoice', 'paid'));
  await expect(page.getByText('Conforms to the shapes', { exact: false })).toBeVisible();

  // The list says that a rule uses some of its codes.
  await page.goto(at('Statuses'));
  await expect(page.getByRole('definition').filter({ hasText: 'some codes' })).toContainText('status on invoice (some codes)');

  // One more code is compatible; the form starts from the codes the rule allows.
  await page.goto(at('Invoice'));
  await page.locator('summary').filter({ hasText: 'Logical rules' }).click();
  await page.getByRole('button', { name: `Change the rule ${ruleText}` }).click();
  const change = page.getByRole('form', { name: 'Change a rule of invoice' });
  await expect(picker(page).getByRole('checkbox', { name: 'paid (P)' })).toBeChecked();
  await expect(picker(page).getByRole('checkbox', { name: 'lost (L)' })).not.toBeChecked();
  await expect(change.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await picker(page).getByRole('checkbox', { name: 'lost (L)' }).check();
  await expect(change.getByText(`This replaces “${ruleText}”.`)).toBeVisible();
  await change.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page, 'minor');
  expect(await shapes()).toMatch(/sh:in \(\s*\S+:lost\s+\S+:paid\s+\S+:sent\s*\)/);
  await expectNoCrash(page);

  // A contributor can propose allowing fewer codes, which is major and waits for the owner.
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await page.goto(at('Invoice'));
  await page.locator('summary').filter({ hasText: 'Logical rules' }).click();
  await page.getByRole('button', { name: /^Change the rule status/ }).click();
  await picker(page).getByRole('checkbox', { name: 'sent (S)' }).uncheck();
  await change.getByRole('button', { name: 'Propose change' }).click();
  await openRequest(page);
  await expect(page.getByRole('button', { name: /^Level: major/ })).toBeVisible();
  await approve(page);
  await expect(page.getByText('You previously chose “approve”.')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  expect(await shapes()).toMatch(/:sent/);

  // Signed out there is nothing to change it with.
  await page.context().clearCookies();
  await page.goto(at('Invoice'));
  await expect(page).toHaveURL(/\/login\?next=/);
  await expect(page.getByRole('button', { name: /^Change the rule/ })).toHaveCount(0);
  const refused = await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'x', description: 'x', kind: 'feature', submit: true, ops: [{ op: 'addRestriction', classIri: `${ns}Invoice`, restriction: { property: `${ns}status`, kind: 'only', oneOf: [`${ns}paid`] } }] } });
  expect(refused.status()).toBe(401);
});

test('a rule on codes keeps its message when its codes change, and the message can change alone', async ({ page }) => {
  test.setTimeout(150_000);
  const { ns, at, id, shapes } = await start(page);
  const words = 'An invoice is sent or paid.';
  await page.goto(at('Invoice'));
  await chooseSome(page);
  await picker(page).getByRole('checkbox', { name: 'paid (P)' }).check();
  await picker(page).getByRole('checkbox', { name: 'sent (S)' }).check();
  await addForm(page).getByRole('textbox', { name: 'Message', exact: true }).fill(words);
  await addForm(page).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page, 'major');

  const rules = async () => {
    await page.goto(at('Invoice'));
    await page.locator('summary').filter({ hasText: 'Logical rules' }).click();
  };
  const change = page.getByRole('form', { name: 'Change a rule of invoice' });
  await rules();
  await expect(page.getByText(`Message: “${words}”`)).toBeVisible();
  await page.getByRole('button', { name: /^Change the rule status/ }).click();
  await expect(change.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue(words);
  await expect(change.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await picker(page).getByRole('checkbox', { name: 'lost (L)' }).check();
  await change.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page, 'minor');
  expect(await shapes()).toMatch(/sh:in \(\s*\S+:lost\s+\S+:paid\s+\S+:sent\s*\)/);

  // Whoever uses another code is told in the group's words.
  await page.goto(`/o/${id}/validate`);
  await page.getByLabel('Version to validate against').selectOption('draft');
  await page.getByRole('textbox', { name: 'Data to validate' }).fill(`@prefix r: <${ns}> .\n<https://example.org/it> a r:Invoice ; r:status r:draft .`);
  await expect(page.getByRole('list', { name: /^Problems found/ })).toContainText(words);

  await rules();
  await page.getByRole('button', { name: /^Change the message of the rule status/ }).click();
  const reword = page.getByRole('form', { name: 'Change the message of a rule on invoice' });
  await reword.getByRole('textbox', { name: 'Message', exact: true }).fill('An invoice is lost, sent or paid.');
  await reword.getByRole('button', { name: 'Propose change' }).click();
  await openRequest(page);
  await expect(page.getByRole('button', { name: /^Level: patch/ })).toBeVisible();
  await approve(page);
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
  expect(await shapes()).toContain('An invoice is lost, sent or paid.');
  expect(await shapes()).toMatch(/:lost\s+\S+:paid\s+\S+:sent/);

  // The page reads its rules again when its window gets focus. The open form then took its own rule for another one,
  // and proposed removing the rule before changing its message, which could never be merged.
  await rules();
  await page.getByRole('button', { name: /^Change the rule status/ }).click();
  // The page's own first reads are over, so that the next one is the focus's.
  await networkQuiet(page);
  const read = page.waitForResponse((r) => r.request().method() === 'GET' && /\/api\/ontologies\/[^/]+\/view/.test(r.url()));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await (await read).finished();
  await change.getByRole('textbox', { name: 'Message', exact: true }).fill('Lost, sent or paid.');
  await expect(change.getByText(/^This replaces/)).toHaveCount(0);
  const proposed = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/change-requests'));
  await change.getByRole('button', { name: 'Propose change' }).click();
  expect((await proposed).postDataJSON().ops.map((o: { op: string }) => o.op)).toEqual(['updateRestriction']);

  // If someone changed the message while the form was open, the request says which one it was written against.
  await rules();
  await page.getByRole('button', { name: /^Change the rule status/ }).click();
  await networkQuiet(page);
  const open = await json(await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'Other words', description: 'Clearer.', kind: 'feature', submit: true, ops: [
    { op: 'updateRestriction', classIri: `${ns}Invoice`, restriction: { property: `${ns}status`, kind: 'only', oneOf: ['lost', 'paid', 'sent'].map((c) => ns + c) }, set: { messages: [{ text: 'Someone else’s words.', language: 'en' }] } },
  ] } }));
  expect((await json(await page.request.post(`/api/change-requests/${open.id}/reviews`, { data: { decision: 'approve', round: open.round ?? 1 } }))).status).toBe('merged');
  const again = page.waitForResponse((r) => r.request().method() === 'GET' && /\/api\/ontologies\/[^/]+\/view/.test(r.url()));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await (await again).finished();
  await networkQuiet(page);
  await change.getByRole('textbox', { name: 'Message', exact: true }).fill('Lost, sent or paid.');
  const late = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/change-requests'));
  await change.getByRole('button', { name: 'Propose change' }).click();
  expect((await late).postDataJSON().ops).toMatchObject([{ op: 'updateRestriction', expect: { messages: [{ text: 'An invoice is lost, sent or paid.' }] } }]);
  await openRequest(page);
  await expect(page.getByRole('button', { name: /^Status: Needs work/ })).toBeVisible();
  expect(await shapes()).toContain('Someone else’s words.');
  await expectNoCrash(page);
});

test('allowed codes can be chosen as advice, and the rule removed, on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const { at, shapes } = await start(page);
  await page.goto(at('Invoice'));
  await chooseSome(page);
  await picker(page).getByText('paid (P)').click();
  await addForm(page).getByLabel('How strict is it?').selectOption({ label: 'Should: advice, so data that breaks it gets a warning' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await addForm(page).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page, 'minor');
  expect(await shapes()).toMatch(/sh:severity sh:Warning/);
  await page.goto(at('Invoice'));
  await page.locator('summary').filter({ hasText: 'Logical rules' }).click();
  await page.getByRole('button', { name: 'Remove the rule status only one of paid (advice: should)' }).click();
  await page.getByRole('form', { name: 'Remove a rule from invoice' }).getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page, 'minor');
  expect(await shapes()).not.toMatch(/sh:in/);
  await expectNoCrash(page);
});

test('a code can be in several lists', async ({ page }) => {
  test.setTimeout(150_000);
  const { u, id, ns, at } = await start(page);
  const inLists = async (name: string) => (await json(await page.request.get(`/api/ontologies/${id}/view`))).concepts.find((c: { iri: string }) => c.iri === ns + name).inScheme.map((s: string) => s.replace(ns, '')).sort();
  await page.goto(at('Endings'));
  await page.getByRole('button', { name: 'Add codes from another list' }).click();
  const share = page.getByRole('form', { name: 'Add codes from another list' });
  await expect(share.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await share.getByLabel('From the list').selectOption({ label: 'statuses' });
  await share.getByRole('checkbox', { name: 'paid (P)' }).check();
  await share.getByRole('checkbox', { name: 'lost (L)' }).check();
  await share.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page, 'minor');
  expect(await inLists('paid')).toEqual(['Endings', 'Statuses']);
  await page.goto(at('Endings'));
  await expect(page.getByRole('list', { name: 'Codes in endings' }).getByRole('listitem')).toHaveCount(3);
  await page.goto(at('Statuses'));
  await expect(page.getByRole('list', { name: 'Codes in statuses' }).getByRole('listitem')).toHaveCount(4);

  // Its editor shows both lists. One has to stay, and leaving one is major.
  await page.goto(at('lost'));
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const edit = page.getByRole('form', { name: 'Edit lost' });
  const lists = edit.getByRole('group', { name: /^Code lists/ });
  await expect(lists.getByRole('checkbox', { name: 'endings' })).toBeChecked();
  await lists.getByRole('checkbox', { name: 'endings' }).uncheck();
  await lists.getByRole('checkbox', { name: 'statuses' }).uncheck();
  await expect(edit.getByText('A code needs to be in at least one list.')).toBeVisible();
  await expect(edit.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await lists.getByRole('checkbox', { name: 'endings' }).check();
  await edit.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page, 'major');
  expect(await inLists('lost')).toEqual(['Endings']);

  // A parent in one of its lists stays when the new one is only in the other, and the form says so.
  await page.goto(at('paid'));
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const paid = page.getByRole('form', { name: 'Edit paid' });
  await paid.getByLabel(/^Parent/).selectOption({ label: 'sent' });
  await paid.getByRole('button', { name: 'Propose change' }).click();
  await approveOwn(page, 'major');
  await page.goto(at('paid'));
  // Not the copy from before the merge, which the page shows until it has the new one.
  await networkQuiet(page);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(paid.getByLabel(/^Parent/)).toHaveValue(`${ns}sent`);
  await paid.getByLabel(/^Parent/).selectOption({ label: 'draft' });
  await expect(paid.getByText('stays its parent in')).toHaveCount(0);
  await paid.getByLabel(/^Parent/).selectOption({ label: 'refused' });
  await expect(paid.getByText('“sent” stays its parent in “statuses”, which “refused” isn\'t in.')).toBeVisible();
  await expectNoCrash(page);

  // A contributor's change waits for the owner.
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await page.goto(at('sent'));
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('form', { name: 'Edit sent' }).getByRole('checkbox', { name: 'endings' }).check();
  // Its parent can now be a code of the other list too.
  await page.getByRole('form', { name: 'Edit sent' }).getByLabel(/^Parent/).selectOption({ label: 'refused' });
  await expect(page.getByText('stays its parent in')).toHaveCount(0);
  await page.getByRole('form', { name: 'Edit sent' }).getByRole('button', { name: 'Propose change' }).click();
  await openRequest(page);
  await expect(page.getByText('Also in “endings”')).toBeVisible();
  await approve(page);
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  expect(await inLists('sent')).toEqual(['Statuses']);

  await page.context().clearCookies();
  await page.goto(at('Endings'));
  await expect(page).toHaveURL(/\/login\?next=/);
  await expect(page.getByRole('button', { name: 'Add codes from another list' })).toHaveCount(0);
  const refused = await page.request.post(`/api/ontologies/${id}/code-list-edits`, { data: { ops: [{ op: 'addConceptToScheme', iri: `${ns}sent`, scheme: `${ns}Endings` }], submit: true } });
  expect(refused.status()).toBe(401);
});
