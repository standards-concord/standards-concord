import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** Two terms with one label: whoever proposes it sees so in the checks. For codes in one list this used to go unsaid. */

test('the checks say when a new code or a borrowed term has a label already in use', async ({ page }) => {
  test.setTimeout(120_000);
  const u = uniq().replace(/[^a-z]/g, 'x');
  const ns = `https://example.org/sites-${u}#`;
  await signIn(page, { name: `Sites ${u}`, role: 'steward' });
  const made = await page.request.post('/api/ontologies', { data: {
    title: `Sites ${u}`, description: 'Sites and what they are for.', prefix: `l${u}`, governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/',
    turtle: `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix l: <${ns}> .
skos:Concept a owl:Class . skos:ConceptScheme a owl:Class . skos:inScheme a owl:ObjectProperty . skos:broader a owl:ObjectProperty . skos:topConceptOf a owl:ObjectProperty .
l:Site a owl:Class ; rdfs:label "place"@en ; skos:definition "Somewhere people go."@en .
l:Uses a owl:NamedIndividual, skos:ConceptScheme ; skos:prefLabel "uses"@en ; skos:definition "What a place is for."@en .
l:sport a owl:NamedIndividual, skos:Concept ; skos:prefLabel "sport"@en ; skos:definition "For playing."@en ; skos:inScheme l:Uses ; skos:topConceptOf l:Uses .`,
  } });
  expect(made.ok(), await made.text()).toBeTruthy();
  const { id } = await made.json();
  const openRequest = () => page.getByRole('status').filter({ hasText: 'Proposed as' }).getByRole('link', { name: /change request #/ }).click();

  // Anyone taking part sees it on what they propose.
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await page.goto(`/o/${id}/browse?term=${encodeURIComponent(`${ns}Uses`)}`);
  await page.getByRole('button', { name: 'Propose codes', exact: true }).click();
  const codes = page.getByRole('form', { name: 'Propose codes' });
  await codes.getByLabel('Label', { exact: true }).fill('Sport');
  await codes.getByLabel('Definition', { exact: true }).fill('For games.');
  await codes.getByRole('button', { name: 'Edit', exact: true }).click();
  await codes.getByLabel('IRI local name').fill('sport-2');
  await codes.getByRole('button', { name: 'Propose change' }).click();
  await openRequest();
  await page.getByRole('tab', { name: /Checks|Validation/ }).click();
  await expect(page.getByText(/label "sport" is used by .*sport, .*sport-2 in .*Uses, so people can't tell them apart/)).toBeVisible();

  await page.goto(`/o/${id}/browse?new=reuse`);
  const reuse = page.getByRole('form', { name: 'Reuse a term', exact: true });
  await reuse.getByLabel('Address').fill('https://schema.org/Place');
  await expect(reuse.getByLabel('Label', { exact: true })).toHaveValue('place');
  await reuse.getByRole('button', { name: 'Propose change' }).click();
  await openRequest();
  await page.getByRole('tab', { name: /Checks|Validation/ }).click();
  await expect(page.getByText(/label "place" is used by/)).toBeVisible();
  await expectNoCrash(page);
});
