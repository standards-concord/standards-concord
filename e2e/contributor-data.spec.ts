import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** Dublin Core's contributor used by the model's data, beside the people the ontology itself credits. It used to be refused, as Concord keeps credits with it. */

test('a model says who contributed to its records, and the ontology keeps its own contributors', async ({ page }) => {
  test.setTimeout(120_000);
  const u = uniq().replace(/[^a-z]/g, 'x');
  const ns = `https://example.org/counter-${u}#`;
  await signIn(page, { name: `Counter ${u}`, role: 'steward' });
  const made = await page.request.post('/api/ontologies', { data: {
    title: `Counter ${u}`, description: 'Counters that only go up.', prefix: `n${u}`, governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/',
    turtle: `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix dcterms: <http://purl.org/dc/terms/> . @prefix n: <${ns}> .
<${ns.slice(0, -1)}> a owl:Ontology ; dcterms:contributor "The counting group" .
n:Counter a owl:Class ; rdfs:label "counter"@en ; skos:definition "A number that only goes up."@en .`,
  } });
  expect(made.ok(), await made.text()).toBeTruthy();
  const { id, slug } = await made.json();
  const openRequest = () => page.getByRole('status').filter({ hasText: 'Proposed as' }).getByRole('link', { name: /change request #/ }).click();
  const approve = () => page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();
  const reuse = page.getByRole('form', { name: 'Reuse a term', exact: true });
  const fill = async () => {
    await page.goto(`/o/${id}/browse?new=reuse`);
    await reuse.getByLabel('Address').fill('dcterms:contributor');
    await reuse.getByLabel('Kind of term').selectOption({ label: 'Property that links to another thing' });
    await reuse.getByRole('button', { name: 'Propose change' }).click();
    await openRequest();
  };

  // A contributor may propose it, and the owner decides.
  const owner = (await page.context().cookies()).find((c) => c.name === 'concord_session')!;
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await fill();
  await approve();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  await page.context().clearCookies({ name: 'concord_session' });
  await page.context().addCookies([owner]);
  await page.reload();
  await expect(page.getByRole('button', { name: /^Level: minor/ })).toBeVisible();
  await approve();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();

  await page.goto(`/o/${id}/browse?term=${encodeURIComponent(`${ns}Counter`)}`);
  await page.getByRole('button', { name: 'Add a rule', exact: true }).click();
  const add = page.getByRole('form', { name: 'Add a rule to counter' });
  await add.getByRole('combobox', { name: /^Property/ }).selectOption({ label: 'contributor' });
  await add.getByLabel('How many').selectOption({ label: 'At most' });
  await add.getByRole('textbox', { name: 'Number' }).fill('1');
  await add.getByRole('button', { name: 'Propose change' }).click();
  await openRequest();
  await approve();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();
  await expectNoCrash(page);

  // The rule is about data, and the page still credits the group.
  expect(await (await page.request.get(`/def/${slug}/draft.shacl.ttl`)).text()).toContain('sh:path dcterms:contributor');
  const turtle = await (await page.request.get(`/def/${slug}/draft.ttl`)).text();
  expect(turtle).toMatch(/dc:contributor "The counting group"/);
  expect(turtle).toMatch(/dcterms:contributor a owl:ObjectProperty/);
  await page.context().clearCookies();
  await page.goto(`/def/${slug}/draft`);
  await expect(page.getByText('The counting group').first()).toBeVisible();
});
