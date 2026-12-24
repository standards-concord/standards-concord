import type { Browser, BrowserContext, Page } from '@playwright/test';
import type { ChangeOp, ChangeRequestDetail, GovernancePolicy, Role } from '../packages/shared/src/index';
import { test, expect, returningVisitor, settle, signIn, uniq } from './fixtures';

/**
 * What stopped or misled people using Concord for the first time: a maintainer alone, a small group, and someone
 * bringing a file they already have. Each test makes its own ontology.
 */

const cc = 'https://creativecommons.org/licenses/by/4.0/';
const XSD = 'http://www.w3.org/2001/XMLSchema#';

async function ontology(page: Page, template: string, more: Record<string, unknown> = {}) {
  const u = uniq();
  const res = await page.request.post('/api/ontologies', { data: { title: `Allotment ${u}`, description: 'Sheds, tools and who borrows them.', prefix: `al${u}`, governanceTemplate: template, license: cc, ...more } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return await res.json() as { id: string; title: string; namespace: string; prefix: string; governance: GovernancePolicy };
}
async function setPolicy(page: Page, id: string, policy: GovernancePolicy) {
  const res = await page.request.put(`/api/ontologies/${id}/governance`, { data: { policy } });
  expect(res.ok(), await res.text()).toBeTruthy();
}
async function propose(page: Page, id: string, ops: ChangeOp[], title = `Change ${uniq()}`) {
  const res = await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title, kind: 'feature', ops, submit: true } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return await res.json() as ChangeRequestDetail;
}
const cls = (localName: string, label = localName): ChangeOp => ({ op: 'addClass', localName, label, definition: `A ${label.toLowerCase()} on an allotment site.` });

/** Another person, in a browser of their own, with a role in the group. */
async function person(browser: Browser, owner: Page, id: string, name: string, roles: Role[]): Promise<{ page: Page; context: BrowserContext; name: string }> {
  const context = await browser.newContext({ baseURL: new URL(owner.url()).origin });
  await returningVisitor(context);
  const page = await context.newPage();
  const { user } = await signIn(page, { name: `${name} ${uniq()}`, role: roles[0] });
  const res = await owner.request.put(`/api/ontologies/${id}/members/${user.id}`, { data: { roles } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return { page, context, name: user.name };
}

test.describe('a change that asks for nothing', () => {
  // The request came back with "Proposed changes (0)" and "Checks passing", what the person had written was gone, and it
  // could be approved, merged and released.
  test('keeps what was asked, says there is nothing to approve, and never merges', async ({ page }) => {
    await signIn(page, { name: `Solo ${uniq()}`, role: 'steward' });
    const o = await ontology(page, 'solo-maintainer');
    await page.goto(`/o/${o.id}/changes`);
    await page.getByRole('button', { name: 'New change request' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'New change request' });
    await dialog.getByLabel('Title').fill('Overdue tools');
    await dialog.getByLabel('Describe the change in plain language').fill('We keep losing track of who has the strimmer and want to know when it is late.');
    await dialog.getByRole('button', { name: 'Create and draft changes' }).click();
    await expect(page).toHaveURL(/\/changes\/cr_/);
    await expect(page.getByRole('tabpanel')).toContainText('We keep losing track of who has the strimmer');
    await expect(page.getByText('It has no edits yet. Add some, or close it with an answer.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Submit for review' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
    // Nor through the API.
    const id = page.url().split('/').at(-1)!;
    const cr = await (await page.request.get(`/api/change-requests/${id}`)).json() as ChangeRequestDetail;
    expect((await page.request.post(`/api/change-requests/${id}/submit`)).status()).toBe(409);
    expect((await page.request.post(`/api/change-requests/${id}/reviews`, { data: { decision: 'approve', round: cr.round } })).status()).toBe(409);
    expect((await (await page.request.get(`/api/change-requests/${id}`)).json()).status).toBe('draft');
  });

  // The offline assistant (used without an AI key, over the spending limit, or when the AI fails) replaced every edit
  // already there by the one it understood.
  test('is not what asking the AI to revise leaves behind: the edits already there are kept', async ({ page }) => {
    await signIn(page, { name: `Solo ${uniq()}`, role: 'steward' });
    const o = await ontology(page, 'steward-led');
    const cr = await propose(page, o.id, [cls('Shed'), cls('Tool')]);
    await page.goto(`/o/${o.id}/changes/${cr.id}`);
    const ask = async (text: string) => {
      const dialog = page.getByRole('dialog', { name: 'Ask the AI to revise the proposed changes' });
      if (!(await dialog.isVisible())) await page.getByRole('button', { name: 'Ask AI to revise' }).click();
      await dialog.getByRole('textbox').fill(text);
      await dialog.getByRole('button', { name: 'Revise', exact: true }).click();
      return dialog;
    };
    const cards = page.getByRole('list', { name: 'Proposed changes' }).getByRole('listitem');
    // An instruction nothing can be made of used to close the dialog as if it had worked.
    const dialog = await ask('Make it friendlier.');
    await expect(dialog.getByRole('alert')).toContainText('Nothing was changed');
    await expect(cards).toHaveCount(2);
    await ask('Add a class Loan.');
    await expect(dialog).toBeHidden();
    await expect(cards).toHaveCount(3);
    await expect(cards.filter({ hasText: 'Shed' })).toHaveCount(1);
  });
});

// The second person's change failed its checks for ever: the page blamed "lint errors", and saving new wording kept the
// old starting point, so the only way on was to withdraw it and begin again.
test('two people edit one definition: the second sees what the draft says now and can still put theirs forward', async ({ page, browser }) => {
  await signIn(page, { name: `Owner ${uniq()}`, role: 'steward' });
  const o = await ontology(page, 'solo-maintainer');
  const added = await propose(page, o.id, [cls('Shed')]);
  const approve = async (cr: ChangeRequestDetail) => {
    const now = await (await page.request.get(`/api/change-requests/${cr.id}`)).json() as ChangeRequestDetail;
    if (now.status !== 'merged') expect((await page.request.post(`/api/change-requests/${cr.id}/reviews`, { data: { decision: 'approve', round: now.round } })).ok()).toBeTruthy();
    await expect.poll(async () => (await (await page.request.get(`/api/change-requests/${cr.id}`)).json()).status).toBe('merged');
  };
  await approve(added);
  await page.goto(`/o/${o.id}`);
  const other = await person(browser, page, o.id, 'Contributor', ['contributor']);
  const term = o.namespace + 'Shed';
  // Meanwhile the owner's own wording is merged.
  await approve(await propose(page, o.id, [{ op: 'updateAnnotations', iri: term, set: { definition: 'A lockable building on a plot.' }, expect: { definition: 'A shed on an allotment site.' } } as ChangeOp]));
  // Proposed against the old text, as a change opened just before the merge would be.
  const mine = await (await other.page.request.post(`/api/ontologies/${o.id}/change-requests`, { data: { title: 'Say what a shed is for', kind: 'editorial', submit: true, ops: [{ op: 'updateAnnotations', iri: term, set: { definition: 'A small building for tools.' }, expect: { definition: 'A shed on an allotment site.' } }] } })).json() as ChangeRequestDetail;
  await other.page.goto(`/o/${o.id}/changes/${mine.id}`);
  await expect(other.page.getByText('Someone else’s change to the same text was merged first.')).toBeVisible();
  await expect(other.page.getByText('with no lint errors')).toHaveCount(0);
  await other.page.getByRole('list', { name: 'Proposed changes' }).getByRole('button', { name: 'Edit', exact: true }).click();
  const edit = other.page.getByRole('dialog', { name: /^Edit “/ });
  await expect(edit.getByRole('status')).toContainText('A lockable building on a plot.');
  await edit.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(edit).toBeHidden();
  await expect(other.page.getByText('Someone else’s change to the same text was merged first.')).toHaveCount(0);
  const saved = await (await other.page.request.get(`/api/change-requests/${mine.id}`)).json() as ChangeRequestDetail;
  expect(saved.validation?.passed).toBe(true);
  expect(saved.ops).toMatchObject([{ set: { definition: 'A small building for tools.' }, expect: { definition: 'A lockable building on a plot.' } }]);
  await other.context.close();
});

// An objection from someone without a veto showed only under Discussion: the change merged past it and nobody deciding,
// the objector included, was told that it stops nothing.
test('an objection that does not block is shown where the decision is made, and stays in the record', async ({ page, browser }) => {
  await signIn(page, { name: `Owner ${uniq()}`, role: 'steward' });
  const o = await ontology(page, 'steward-led');
  const policy = o.governance;
  policy.changes.minor = { ...policy.changes.minor, approverRoles: ['owner'], minApprovals: 1, selfApproval: true, reviewPeriodDays: 0, autoMerge: true, lazyConsensus: false, vote: undefined, vetoRoles: ['owner'] };
  await setPolicy(page, o.id, policy);
  const cr = await propose(page, o.id, [cls('Shed')]);
  await page.goto(`/o/${o.id}/changes/${cr.id}`);
  const reviewer = await person(browser, page, o.id, 'Reviewer', ['reviewer']);
  await reviewer.page.goto(`/o/${o.id}/changes/${cr.id}`);
  await reviewer.page.getByRole('button', { name: 'Object', exact: true }).click();
  const why = reviewer.page.getByRole('dialog');
  await why.getByRole('textbox').fill('Half our sites have lockers instead.');
  await why.getByRole('button', { name: 'Object', exact: true }).click();
  const theirs = reviewer.page.getByRole('group', { name: 'Decision', exact: true });
  await expect(theirs).toContainText('Half our sites have lockers instead.');
  await expect(theirs).toContainText('only an objection from Owner stops it');
  await expect(theirs).toContainText('To hold it until it is changed, choose Request changes.');

  await page.reload();
  const seen = page.getByRole('group', { name: 'Decision', exact: true });
  await expect(seen).toContainText(`${reviewer.name} objects`);
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByTestId('decision-outcome')).toContainText(`An objection from ${reviewer.name} still stood.`);
  await reviewer.context.close();
});

test.describe('a first release', () => {
  // The notes are published for good. They held lines such as "# add axiom (no KGCL form): al:Loan SubClassOf …", stopped
  // after six without saying so, and put a first release under "Breaking changes".
  test('has notes that people can read, naming everything in it', async ({ page }) => {
    await signIn(page, { name: `Solo ${uniq()}`, role: 'steward' });
    const o = await ontology(page, 'solo-maintainer');
    const policy = o.governance;
    policy.automation.autoDraftRelease = false;
    await setPolicy(page, o.id, policy);
    const names = ['Shed', 'Tool', 'Loan', 'Plot', 'Member', 'Site', 'Key'];
    const cr = await propose(page, o.id, [
      ...names.map((n) => cls(n)),
      { op: 'addDatatypeProperty', localName: 'dueDate', label: 'due date', definition: 'When a loan ends.', domain: [`${o.namespace}Loan`], range: [`${XSD}date`] },
      { op: 'addRestriction', classIri: `${o.namespace}Loan`, restriction: { property: `${o.namespace}dueDate`, kind: 'exactly', cardinality: 1 } },
    ], 'Lend tools');
    await page.goto(`/o/${o.id}/changes/${cr.id}`);
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByTestId('decision-outcome')).toContainText('Merged');
    await page.goto(`/o/${o.id}/releases`);
    await page.getByRole('button', { name: /^Draft/ }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: /^Draft v/ }).click();
    const main = page.getByRole('main');
    await expect(main).toContainText('Add class Shed.');
    await expect(main).toContainText('Add class Key.');
    await expect(main).toContainText(/rule.*Loan.*due date|Loan.*due date/i);
    await expect(main).not.toContainText('KGCL');
    await expect(main).not.toContainText('What can break existing data');
  });

  // "1 sign-off from Steward · 3 days open for comment" was shown for releases that any owner or steward could publish at once.
  test('is described as it is decided: by whoever publishes it, unless there is a vote', async ({ page }) => {
    await signIn(page, { name: `Owner ${uniq()}`, role: 'steward' });
    const o = await ontology(page, 'steward-led');
    const policy = o.governance;
    policy.releases.minor = { ...policy.releases.minor, minApprovals: 1, reviewPeriodDays: 3, vote: undefined };
    policy.releases.major = { ...policy.releases.major, lazyConsensus: false, minApprovals: 1, reviewPeriodDays: 3, vote: { voterRoles: ['member'], quorum: 0.5, threshold: 0.6, durationDays: 7 } };
    await setPolicy(page, o.id, policy);
    await page.goto(`/o/${o.id}/governance`);
    await settle(page);
    const rules = page.getByRole('list', { name: 'What each kind of release needs' }).getByRole('listitem');
    await expect(rules.nth(1)).toContainText('a Steward or Owner publishes it when it is ready, with no vote');
    await expect(rules.nth(1)).not.toContainText('open for comment');
    await expect(rules.nth(2)).toContainText('a vote (60% in favour');
    await expect(rules.nth(2)).not.toContainText('sign-off');
  });
});

test.describe('checking data for the first time', () => {
  // The sample was a comment about a class that does not exist, and data from another vocabulary (or none at all) got a
  // green "Conforms to the shapes" and "Every term is defined".
  test('a real example is written from the ontology, and data that shares nothing with it is not called right', async ({ page }) => {
    await signIn(page, { name: `Solo ${uniq()}`, role: 'steward' });
    const u = uniq();
    const ns = `https://example.org/allot-${u}#`;
    const turtle = `@prefix al: <${ns}> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix xsd: <${XSD}> . @prefix dcterms: <http://purl.org/dc/terms/> .
<https://example.org/allot-${u}> a owl:Ontology ; dcterms:title "Allotment ${u}"@en ; dcterms:description "Loans."@en ; dcterms:license <${cc}> .
al:Shed a owl:Class ; rdfs:label "Shed"@en ; skos:definition "A building."@en ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty al:name ; owl:minCardinality 1 ] .
al:Loan a owl:Class ; rdfs:label "Loan"@en ; skos:definition "A loan."@en ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty al:from ; owl:cardinality 1 ] , [ a owl:Restriction ; owl:onProperty al:due ; owl:cardinality 1 ] .
al:name a owl:DatatypeProperty ; rdfs:label "name"@en ; skos:definition "A name."@en ; rdfs:domain al:Shed ; rdfs:range xsd:string .
al:due a owl:DatatypeProperty ; rdfs:label "due"@en ; skos:definition "A date."@en ; rdfs:domain al:Loan ; rdfs:range xsd:date .
al:from a owl:ObjectProperty ; rdfs:label "from"@en ; skos:definition "Its shed."@en ; rdfs:domain al:Loan ; rdfs:range al:Shed .`;
    const o = await ontology(page, 'solo-maintainer', { turtle });
    await page.goto(`/o/${o.id}/validate`);
    const verdict = page.getByTestId('validation-verdict');
    await page.getByRole('button', { name: 'Write an example record' }).click();
    const editor = page.locator('.cm-content').first();
    await expect(editor).toContainText('ex:Loan-1 a');
    await expect(verdict).toContainText('Conforms to the shapes');
    await expect(page.getByTestId('validation-report')).not.toContainText('Nothing was checked');
    // Offered only while there is nothing to lose.
    await expect(page.getByRole('button', { name: 'Write an example record' })).toHaveCount(0);

    await editor.fill('@prefix o: <https://other.example/> . o:a a o:Loan ; o:due "tomorrow" .');
    await expect(verdict).toContainText('Nothing was checked');
    await expect(verdict).not.toContainText('Conforms');
    await expect(page.getByTestId('validation-report')).toContainText(ns);
  });
});

// The dialog scrolls inside itself, and the server's reason was at the end of it, out of sight: pressing Create seemed to
// do nothing.
test('a file that can’t be brought in says why, in view', async ({ page, consoleGuard }) => {
  consoleGuard.allow(/400|422/);
  await signIn(page, { name: `Importer ${uniq()}`, role: 'steward' });
  await page.goto('/');
  await page.setViewportSize({ width: 390, height: 700 });
  await page.getByRole('button', { name: 'New ontology' }).click();
  const d = page.getByRole('dialog', { name: 'New ontology' });
  const u = uniq();
  await d.getByLabel('Title').fill(`Broken file ${u}`);
  await d.getByLabel('Prefix').fill(`bf${u}`);
  await d.getByLabel('Description').fill('A file with a mistake in it.');
  await d.getByText(/Start from .*(file|ontology)/).first().click();
  await d.getByLabel(/Or paste it here/).fill('this is not Turtle');
  await d.getByLabel('Title').scrollIntoViewIfNeeded();
  await d.getByRole('button', { name: 'Create ontology' }).click();
  await expect(d.getByRole('alert')).toBeInViewport();
});

// A file whose descriptions are comments, as most are, listed the same line once for each term over nine screens, and the
// page said that errors block approval, so it looked as if nothing could be done until all were fixed.
test('an imported file’s many gaps are one line each kind, and don’t hold up a change or a release', async ({ page }) => {
  await signIn(page, { name: `Importer ${uniq()}`, role: 'steward' });
  const u = uniq();
  const terms = ['Author', 'Book', 'Branch', 'Copy', 'Loan', 'Member', 'Shelf', 'Fine'];
  const turtle = `@prefix lib: <https://example.org/lib-${u}#> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix dcterms: <http://purl.org/dc/terms/> .
<https://example.org/lib-${u}> a owl:Ontology ; dcterms:title "Library ${u}"@en ; dcterms:description "Books."@en ; dcterms:license <${cc}> .
${terms.map((t) => `lib:${t} a owl:Class ; rdfs:label "${t}"@en ; rdfs:comment "A ${t.toLowerCase()} in the library."@en .`).join('\n')}`;
  const o = await ontology(page, 'solo-maintainer', { turtle });
  await page.goto(`/o/${o.id}`);
  const health = page.getByRole('region', { name: 'Health of the working draft' });
  await expect(health.getByText('has no skos:definition')).toHaveCount(0);
  await health.getByRole('button', { name: '8 terms have no definition' }).click();
  await expect(health).toContainText('Author, Book, Branch, Copy, Fine, Loan, Member, Shelf');
  await expect(health).toContainText('Errors that are already here don’t stop other changes or a release');
  // And so it is.
  const cr = await propose(page, o.id, [{ op: 'updateAnnotations', iri: `https://example.org/lib-${u}#Book`, set: { definition: 'A written work.' } } as ChangeOp]);
  await page.goto(`/o/${o.id}/changes/${cr.id}`);
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByTestId('decision-outcome')).toContainText('Merged');
});

// Relationships offered only classes and attributes only plain types, so a property with a list of allowed values could
// not be added on any page. Nor did the list of terms say where classes and properties are added.
test('a contributor adds a property whose values come from a code list, starting from the list of terms', async ({ page }) => {
  await signIn(page, { name: `Owner ${uniq()}`, role: 'steward' });
  const o = await ontology(page, 'solo-maintainer');
  const cr = await propose(page, o.id, [
    cls('Tool'),
    { op: 'addConceptScheme', localName: 'Condition', label: 'Condition', definition: 'How worn a tool is.' },
    { op: 'addConcept', scheme: `${o.namespace}Condition`, localName: 'good', label: 'good', definition: 'Works as it should.' },
  ]);
  await page.goto(`/o/${o.id}/changes/${cr.id}`);
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByTestId('decision-outcome')).toContainText('Merged');

  await signIn(page, { name: `Contributor ${uniq()}`, role: 'contributor' });
  await page.goto(`/o/${o.id}/browse`);
  await page.getByRole('button', { name: 'New class or property' }).click();
  const panel = page.getByRole('region', { name: 'Proposed changes', exact: true });
  await panel.getByRole('button', { name: 'Add attribute', exact: true }).click();
  const f = page.getByRole('form', { name: 'Add attribute' });
  await f.getByRole('combobox', { name: 'Class', exact: true }).selectOption({ label: 'Tool' });
  await f.getByLabel('Label', { exact: true }).fill('state of repair');
  await f.getByLabel('Definition', { exact: true }).fill('How worn the tool is.');
  await f.getByRole('combobox', { name: 'Type', exact: true }).selectOption({ label: 'Condition' });
  await f.getByRole('combobox', { name: 'How many', exact: true }).selectOption({ label: 'Exactly one' });
  await f.getByRole('button', { name: 'Add to proposal', exact: true }).click();
  await expect(panel).toContainText('Add attribute “state of repair” (a code from “Condition”) to “Tool”, exactly one');
  await panel.getByRole('button', { name: 'Open change request', exact: true }).click();
  await expect(page).toHaveURL(/\/changes\/cr_/);
  await settle(page);
  await expect(page.getByRole('list', { name: 'Proposed changes' })).toContainText('Code list: Condition');
  const saved = await (await page.request.get(`/api/change-requests/${page.url().split('/').at(-1)}`)).json() as ChangeRequestDetail;
  expect(saved.validation?.passed).toBe(true);
});

// Reading the list of terms signed out offers nothing to add.
test('a signed-out reader is not offered to add a class', async ({ page }) => {
  await signIn(page, { name: `Owner ${uniq()}`, role: 'steward' });
  const o = await ontology(page, 'solo-maintainer');
  await page.context().clearCookies();
  await page.goto(`/o/${o.id}/browse`);
  await settle(page);
  await expect(page.getByRole('button', { name: 'New class or property' })).toHaveCount(0);
});
