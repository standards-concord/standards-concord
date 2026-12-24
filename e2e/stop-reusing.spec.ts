import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** Taking back the reuse of another vocabulary's term: possible when nothing here uses it, and otherwise the page says what does. */

test('a reused term can be let go once nothing uses it', async ({ page }) => {
  test.setTimeout(120_000);
  const u = uniq().replace(/[^a-z]/g, 'x');
  const ns = `https://example.org/diary-${u}#`;
  await signIn(page, { name: `Diary ${u}`, role: 'steward' });
  const made = await page.request.post('/api/ontologies', { data: {
    title: `Diary ${u}`, description: 'Visits and when they were.', prefix: `d${u}`, governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/',
    turtle: `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix schema: <https://schema.org/> . @prefix dcterms: <http://purl.org/dc/terms/> . @prefix d: <${ns}> .
d:Visit a owl:Class ; rdfs:label "visit"@en ; skos:definition "An occasion when someone went somewhere."@en ; rdfs:subClassOf schema:Event .
schema:Event a owl:Class ; rdfs:label "event"@en .
schema:name a owl:DatatypeProperty ; rdfs:label "name"@en .
dcterms:issued a owl:DatatypeProperty ; rdfs:label "date issued"@en .`,
  } });
  expect(made.ok(), await made.text()).toBeTruthy();
  const { id } = await made.json();
  const at = (iri: string) => `/o/${id}/browse?term=${encodeURIComponent(iri)}`;
  const stop = page.getByRole('button', { name: 'Stop reusing', exact: true });
  const approve = () => page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  const openRequest = () => page.getByRole('status').filter({ hasText: 'Proposed as' }).getByRole('link', { name: /change request #/ }).click();

  // The ontology's own terms aren't reused, so there is nothing to stop.
  await page.goto(at(`${ns}Visit`));
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
  await expect(stop).toHaveCount(0);

  // One that is in use says by what, and links there.
  await page.goto(at('https://schema.org/Event'));
  await stop.click();
  const inUse = page.getByRole('form', { name: 'Stop reusing event' });
  await expect(inUse.getByRole('list', { name: 'What uses it' }).getByRole('listitem')).toHaveText(['visit (broader class)']);
  await expect(inUse.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await inUse.getByRole('button', { name: 'visit', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'visit', exact: true })).toBeVisible();

  // Nothing uses this one, so the owner lets it go.
  await page.goto(at('https://schema.org/name'));
  await stop.click();
  await page.getByRole('form', { name: 'Stop reusing name' }).getByRole('button', { name: 'Propose change' }).click();
  await openRequest();
  await expect(page.getByText('Nothing here uses it. The vocabulary that defines it still has it.')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Level: minor/ })).toBeVisible();
  await approve();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
  expect((await page.request.get(`/api/ontologies/${id}/terms/${encodeURIComponent('https://schema.org/name')}`)).status()).toBe(404);
  await expectNoCrash(page);

  // A contributor may propose it too, and the owner decides.
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await page.goto(at('http://purl.org/dc/terms/issued'));
  await stop.click();
  await page.getByRole('form', { name: 'Stop reusing date issued' }).getByRole('button', { name: 'Propose change' }).click();
  await openRequest();
  await approve();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  await expectNoCrash(page);

  // Signed out, the API refuses.
  await page.context().clearCookies();
  const refused = await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'x', description: 'x', kind: 'feature', submit: true, ops: [{ op: 'stopReusingTerm', iri: 'dcterms:issued' }] } });
  expect(refused.status()).toBe(401);
});
