import type { APIResponse, Page } from '@playwright/test';
import { expect, signIn, test, uniq } from './fixtures';

/**
 * Vocabularies written in RDFS and SKOS, such as the W3C Data Privacy Vocabulary (DPV): each term is an rdfs:Class (or
 * rdf:Property) and a skos:Concept, named by skos:prefLabel and placed by skos:broader. Started from DPV 2.3, Concord
 * listed 973 classes in one flat list, showed no properties at all (DPV's are rdf:Property, and showed as "codes"),
 * and reported 1,098 errors; asking for the strict checks threw. These drive the same file shape through the app.
 */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBeTruthy();
  return response.json();
}
const vocabulary = (ns: string, iri: string) => `@prefix dcam: <http://purl.org/dc/dcam/> . @prefix dct: <http://purl.org/dc/terms/> .
@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> .
@prefix sw: <http://www.w3.org/2003/06/sw-vocab-status/ns#> . @prefix p: <${ns}> .
<${iri}> a owl:Ontology ; dct:title "Privacy terms"@en ; dct:description "Terms about processing data."@en ; owl:versionInfo "2.3" ;
  dct:license <https://www.w3.org/copyright/document-license-2023/> .
p:measures-classes a skos:ConceptScheme ; skos:prefLabel "Measures"@en .
p:organisational-measures-classes a skos:ConceptScheme ; skos:prefLabel "Organisational measures"@en .
p:entities-properties a skos:ConceptScheme ; skos:prefLabel "Entity properties"@en .
p:Measure a rdfs:Class, skos:Concept ; skos:prefLabel "Measure"@en ; skos:inScheme p:measures-classes ; skos:definition "A safeguard used in connection with data"@en ; sw:term_status "accepted"@en .
p:OrganisationalMeasure a rdfs:Class, skos:Concept ; skos:prefLabel "Organisational Measure"@en ; skos:inScheme p:measures-classes ; skos:broader p:Measure ; skos:definition "A measure that an organisation takes"@en .
p:GovernanceProcedures a rdfs:Class, skos:Concept, p:OrganisationalMeasure ; skos:prefLabel "Governance Procedures"@en ; skos:inScheme p:organisational-measures-classes ; skos:broader p:OrganisationalMeasure ; skos:definition "An organisational measure for governance"@en .
p:AIGovernance a rdfs:Class, skos:Concept, p:OrganisationalMeasure ; skos:prefLabel "AI Governance"@en ; skos:inScheme p:organisational-measures-classes ; skos:broader p:GovernanceProcedures ; skos:definition "Governance procedures for AI"@en .
p:Entity a rdfs:Class, skos:Concept ; skos:prefLabel "Entity"@en ; skos:inScheme p:measures-classes ; skos:definition "A person or organisation"@en .
p:hasEntity a rdf:Property, skos:Concept ; skos:prefLabel "has entity"@en ; skos:inScheme p:entities-properties ; dcam:domainIncludes p:Measure ; dcam:rangeIncludes p:Entity ; skos:definition "Indicates an entity"@en .
p:hasName a rdf:Property, skos:Concept ; skos:prefLabel "has name"@en ; skos:inScheme p:entities-properties ; skos:broader p:hasEntity ; dcam:domainIncludes p:Entity ; dcam:rangeIncludes rdfs:Literal ; skos:definition "Indicates a name"@en .
`;
const tree = (page: Page) => page.getByRole('tree', { name: /Classes/ });
const item = (page: Page, name: string) => tree(page).getByRole('treeitem', { name: new RegExp(`^${name}\\b`) });

test('a vocabulary written in RDFS and SKOS keeps its hierarchy, its properties and its labels', async ({ page }) => {
  const u = letters();
  const ns = `https://example.org/privacy-${u}#`;
  await signIn(page, { name: `Chair ${u}`, role: 'steward' });
  await page.goto('/');
  await page.getByRole('button', { name: 'New ontology', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New ontology', exact: true });
  await dialog.getByLabel('Title').fill(`Privacy ${u}`);
  await dialog.getByLabel('Prefix').fill(`p${u}`);
  await dialog.getByLabel('Description').fill('Terms about processing data.');
  await dialog.getByRole('checkbox', { name: /^Start from an ontology I already have/ }).check();
  await dialog.getByLabel('Or paste it here').fill(vocabulary(ns, `https://example.org/privacy-${u}`));
  await dialog.getByRole('button', { name: 'Create ontology', exact: true }).click();
  await expect(page).toHaveURL(/\/o\/ont_[^/]+$/);
  const id = page.url().split('/o/')[1];

  // Every term has a skos:prefLabel, is placed by skos:broader and has dcam:domainIncludes: nothing for the checks to fault.
  // (They used to report each term as having no label, and the cross-list broader terms as errors.)
  const health = page.getByRole('region', { name: 'Health of the working draft' });
  await expect(health.getByText('Passed', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/\d+ errors?/)).toHaveCount(0);

  await page.goto(`/o/${id}/browse`);
  // The hierarchy comes from skos:broader: only the top terms are at the top.
  await expect(item(page, 'Measure')).toHaveAttribute('aria-level', '1');
  await expect(item(page, 'Organisational Measure')).toHaveCount(0);
  await page.getByRole('button', { name: 'Expand all classes' }).click();
  await expect(item(page, 'Organisational Measure')).toHaveAttribute('aria-level', '2');
  await expect(item(page, 'AI Governance')).toHaveAttribute('aria-level', '4');
  // rdf:Property terms are properties, of the kind their range suggests, not codes.
  await expect(page.getByRole('button', { name: /^Object properties \(1\)/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Datatype properties \(1\)/ })).toBeVisible();

  await item(page, 'AI Governance').click();
  const details = page.getByRole('region', { name: 'AI Governance' });
  await expect(details.getByRole('term').filter({ hasText: 'Broader (SKOS)' })).toBeVisible();
  await expect(details.getByText('None (placed by its broader terms)')).toBeVisible();
  // The path down to it runs through its broader terms.
  await expect(details.getByRole('navigation', { name: 'Hierarchy path' }).getByRole('button', { name: 'Organisational Measure', exact: true })).toBeVisible();
  await details.getByRole('definition').getByRole('button', { name: 'Governance Procedures', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`term=${encodeURIComponent(`${ns}GovernanceProcedures`)}`));
  // Its broader term lists it as narrower, not as a subclass: it inherits nothing from it.
  const procedures = page.getByRole('region', { name: 'Governance Procedures' });
  await expect(procedures.getByRole('term').filter({ hasText: 'Narrower (SKOS)' })).toBeVisible();
  // Listed once, as narrower: not also under Subclasses.
  await expect(procedures.getByRole('button', { name: 'AI Governance', exact: true })).toHaveCount(1);

  // A property's domainIncludes and rangeIncludes show, as hints. What used to go wrong: they showed nowhere, so the page
  // said "Any (unconstrained)" for a property the vocabulary says is for measures and takes entities.
  await page.goto(`/o/${id}/browse?term=${encodeURIComponent(`${ns}hasEntity`)}`);
  const hasEntity = page.getByRole('region', { name: 'has entity' });
  await expect(hasEntity.getByRole('term').filter({ hasText: 'Meant for' })).toBeVisible();
  await expect(hasEntity.getByRole('definition').getByRole('button', { name: 'Measure', exact: true })).toBeVisible();
  await expect(hasEntity.getByRole('term').filter({ hasText: 'Values are usually' })).toBeVisible();
  await expect(hasEntity.getByRole('definition').getByRole('button', { name: 'Entity', exact: true })).toBeVisible();
});

test('signed out, the public page shows the same hierarchy and properties, and nobody signed out can start one', async ({ page, browser }) => {
  const u = letters();
  const ns = `https://example.org/privacy-${u}#`;
  await signIn(page, { name: `Chair ${u}`, role: 'steward' });
  const { slug } = await json(await page.request.post('/api/ontologies', {
    data: { title: `Privacy ${u}`, description: 'Terms about processing data.', prefix: `p${u}`, turtle: vocabulary(ns, `https://example.org/privacy-${u}`) },
  }));

  const context = await browser.newContext();
  const visitor = await context.newPage();
  expect((await visitor.request.post('/api/ontologies', { data: { title: `Sneak ${u}`, description: 'x', prefix: `s${u}`, turtle: vocabulary(`https://example.org/sneak-${u}#`, `https://example.org/sneak-${u}`) } })).status()).toBe(401);
  await visitor.goto(`/def/${slug}`);
  await expect(visitor.getByRole('link', { name: '1 object properties' })).toBeVisible();
  await expect(visitor.getByRole('link', { name: '1 datatype properties' })).toBeVisible();
  // The contents tree nests by skos:broader: AI Governance sits inside Governance Procedures, not at the top.
  // (Two levels are open; the third is folded, so the link is there but hidden until it is opened.)
  const contents = visitor.getByRole('complementary', { name: 'Terms' });
  const procedures = contents.getByRole('group').filter({ has: visitor.getByRole('link', { name: 'Governance Procedures', exact: true }) }).last();
  await expect(procedures.getByRole('link', { name: 'AI Governance', includeHidden: true })).toBeAttached();
  await expect(contents.getByRole('group').filter({ has: visitor.getByRole('link', { name: 'Measure', exact: true }) }).first().getByRole('link', { name: 'Organisational Measure' })).toBeVisible();
  // A term's card shows when it is linked to.
  await visitor.goto(`/def/${slug}#AIGovernance`);
  const term = visitor.getByRole('article').filter({ has: visitor.getByRole('heading', { name: 'AI Governance', level: 3 }) });
  await expect(term.getByText('Broader (SKOS)')).toBeVisible();
  await expect(term.getByText('None (placed by its broader terms)')).toBeVisible();
  await expect(term.getByRole('link', { name: 'Governance Procedures' })).toBeVisible();
  await context.close();
});

test('an rdf:Property with no range opens like any other property', async ({ page }) => {
  // Review of #54, round 2: such a property was listed, but its page, its edits and its public report form all said
  // it didn't exist, because nothing settled whether it was an object or a datatype property.
  const u = letters();
  const ns = `https://example.org/notes-${u}#`;
  await signIn(page, { name: `Editor ${u}`, role: 'steward' });
  const { id } = await json(await page.request.post('/api/ontologies', {
    data: {
      title: `Notes ${u}`, description: 'A property with no range.', prefix: `n${u}`,
      turtle: `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix dct: <http://purl.org/dc/terms/> .
<https://example.org/notes-${u}> a owl:Ontology ; dct:license <https://creativecommons.org/licenses/by/4.0/> .
<${ns}Note> a owl:Class ; rdfs:label "Note"@en . <${ns}remark> a rdf:Property ; rdfs:label "remark"@en ; rdfs:comment "A remark on something"@en .`,
    },
  }));
  expect((await page.request.get(`/api/ontologies/${id}/terms/${encodeURIComponent(`${ns}remark`)}`)).status()).toBe(200);
  await page.goto(`/o/${id}/browse?term=${encodeURIComponent(`${ns}remark`)}`);
  const details = page.getByRole('region', { name: 'remark' });
  await expect(details).toBeVisible();
  await expect(details.getByText('A remark on something')).toBeVisible();
});

test('a term proposed in such a vocabulary is written in its style, as skos:Concept with skos:broader', async ({ page }) => {
  // What used to go wrong: a new term came out as OWL (owl:Class, rdfs:label, rdfs:subClassOf alone), unlike every
  // other term in the vocabulary, so a group such as DPV's would have had to rewrite each change before accepting it.
  const u = letters();
  const ns = `https://example.org/privacy-${u}#`;
  await signIn(page, { name: `Editor ${u}`, role: 'steward' });
  const { id } = await json(await page.request.post('/api/ontologies', {
    data: { title: `Privacy ${u}`, description: 'Terms about processing data.', prefix: `p${u}`, turtle: vocabulary(ns, `https://example.org/privacy-${u}`) },
  }));
  await page.goto(`/o/${id}/browse?view=diagram&hops=0`);
  await page.getByRole('button', { name: 'Propose changes', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Proposed changes', exact: true });
  await panel.getByRole('button', { name: 'Add class', exact: true }).click();
  const f = page.getByRole('form', { name: 'Add class', exact: true });
  await f.getByLabel('Label', { exact: true }).fill('Breach Notification');
  await f.getByLabel('Definition', { exact: true }).fill('A measure for telling people about a data breach');
  await f.getByRole('combobox', { name: 'Subclass of', exact: true }).selectOption(`${ns}OrganisationalMeasure`);
  await f.getByRole('button', { name: 'Add to proposal', exact: true }).click();
  await panel.getByRole('button', { name: 'Open change request', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${id}/changes/[^/]+$`));
  await page.getByRole('tab', { name: /^Diff/ }).click();
  const added = page.getByRole('table', { name: 'Turtle diff' }).locator('[data-diff="add"]');
  await expect(added.filter({ hasText: /rdfs:Class\s*,\s*skos:Concept|skos:Concept\s*,\s*rdfs:Class/ })).toHaveCount(1);
  await expect(added.filter({ hasText: /skos:broader p\w*:OrganisationalMeasure/ })).toHaveCount(1);
  await expect(added.filter({ hasText: 'skos:prefLabel "Breach Notification"' })).toHaveCount(1);
  await expect(added.filter({ hasText: /owl:Class|rdfs:label/ })).toHaveCount(0);
});

test('a property with an OWL type under one of the vocabulary’s plain properties still gets a reasoner verdict', async ({ page }) => {
  // Review round 2: Concord writes a new property in such a vocabulary with its OWL type, and DPV adds most properties
  // under one of its own plain rdf:Property terms. The reasoner refused a sub-property link between the two kinds, so it
  // gave no verdict and the change request failed its checks. A file in that shape shows the same on the health chip.
  const u = letters();
  const ns = `https://example.org/privacy-${u}#`;
  await signIn(page, { name: `Editor ${u}`, role: 'steward' });
  const { id } = await json(await page.request.post('/api/ontologies', {
    data: {
      title: `Privacy ${u}`, description: 'Terms about processing data.', prefix: `p${u}`,
      turtle: `${vocabulary(ns, `https://example.org/privacy-${u}`)}
p:hasMeasure a rdf:Property, owl:ObjectProperty, skos:Concept ; skos:prefLabel "has measure"@en ; skos:inScheme p:entities-properties ;
  rdfs:subPropertyOf p:hasEntity ; skos:broader p:hasEntity ; dcam:domainIncludes p:Entity ; dcam:rangeIncludes p:Measure ; skos:definition "Indicates a measure"@en .`,
    },
  }));
  await page.goto(`/o/${id}`);
  const chip = page.getByRole('button', { name: /^Health: / });
  await expect(chip).not.toContainText(/Checks incomplete|Needs fixing/);
  await chip.click();
  const panel = page.getByRole('dialog', { name: /^Health: / });
  await expect(panel.getByRole('listitem').filter({ hasText: 'Reasoner' })).not.toContainText('No verdict');
  await expect(panel.getByRole('listitem').filter({ hasText: 'Overall validation' })).toContainText(/Passed$/);
});
