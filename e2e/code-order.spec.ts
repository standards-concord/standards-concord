import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** The order a code list's editors choose, in place of alphabetical order: here, on the public page and in the shapes. */

test('the codes of a list are put in an order of their own', async ({ page }) => {
  test.setTimeout(150_000);
  const u = uniq().replace(/[^a-z]/g, 'x');
  const ns = `https://example.org/orders-${u}#`;
  const names = ['open', 'paid', 'part paid', 'sent', 'lost'];
  await signIn(page, { name: `Orders ${u}`, role: 'steward' });
  const made = await page.request.post('/api/ontologies', { data: {
    title: `Orders ${u}`, description: 'Orders and where they are.', prefix: `r${u}`, governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/',
    turtle: `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix r: <${ns}> .
skos:Concept a owl:Class . skos:ConceptScheme a owl:Class . skos:inScheme a owl:ObjectProperty . skos:broader a owl:ObjectProperty . skos:topConceptOf a owl:ObjectProperty .
r:Statuses a owl:NamedIndividual, skos:ConceptScheme ; skos:prefLabel "statuses"@en ; skos:definition "Where an order is."@en .
${names.map((n) => `r:${n.replace(' ', '-')} a owl:NamedIndividual, skos:Concept ; skos:prefLabel "${n}"@en ; skos:definition "The order is ${n}."@en ; skos:inScheme r:Statuses ; ${n === 'part paid' ? 'skos:broader r:paid' : 'skos:topConceptOf r:Statuses'} .`).join('\n')}
r:Order a owl:Class ; rdfs:label "order"@en ; skos:definition "A request to buy something."@en .
r:status a owl:ObjectProperty ; rdfs:label "status"@en ; skos:definition "Where the order is."@en ; rdfs:domain r:Order .`,
  } });
  expect(made.ok(), await made.text()).toBeTruthy();
  const { id, slug } = await made.json();
  const at = `/o/${id}/browse?term=${encodeURIComponent(`${ns}Statuses`)}`;
  const codes = page.getByRole('list', { name: 'Codes in statuses' }).getByRole('button');
  const change = page.getByRole('button', { name: 'Change the order', exact: true });
  const form = page.getByRole('form', { name: 'Change the order' });
  const openRequest = () => page.getByRole('status').filter({ hasText: 'Proposed as' }).getByRole('link', { name: /change request #/ }).click();
  const approve = () => page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: 'Approve', exact: true }).click();

  await page.goto(at);
  await expect(codes).toHaveText(['lost', 'open', 'paid', 'part paid', 'sent']);
  await change.click();
  // With the keyboard: the focus stays with the code that moves, and its new place is read out.
  const down = form.getByRole('button', { name: 'Move lost down', exact: true });
  await down.press('Enter');
  await expect(form.getByRole('status')).toHaveText('lost is now 2 of 4.');
  await expect(down).toBeFocused();
  await down.press('Enter');
  await down.press('Enter');
  await expect(form.getByRole('status')).toHaveText('lost is now 4 of 4.');
  await expect(form.getByRole('button', { name: 'Move lost up', exact: true })).toBeFocused();
  // By number, taking the codes under it along.
  await form.getByLabel('Place of sent', { exact: true }).fill('1');
  await form.getByLabel('Place of sent', { exact: true }).press('Enter');
  await form.getByRole('button', { name: 'Move sent down', exact: true }).click();
  await form.getByRole('button', { name: 'Move sent down', exact: true }).click();
  await expect(form.getByRole('listitem').filter({ hasText: 'part paid' }).first().getByText('paid', { exact: true })).toBeVisible();
  await expect(form.getByLabel('Place of part paid', { exact: true })).toBeDisabled();
  await form.getByRole('button', { name: 'Propose change' }).click();
  await openRequest();
  await expect(page.getByRole('heading', { name: /Change the order of the codes in “statuses”/ })).toBeVisible();
  await expect(page.getByText('Now in this order: open, paid, part paid, sent, lost')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Level: patch/ })).toBeVisible();
  await approve();
  await expect(page.getByRole('button', { name: /^Status: Merged/ })).toBeVisible();

  await page.goto(at);
  await expect(codes).toHaveText(['open', 'paid', 'part paid', 'sent', 'lost']);
  await expect(page.getByText('In the order this list’s editors chose.')).toBeVisible();
  await expectNoCrash(page);

  // A contributor may propose going back, and the owner decides.
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await page.goto(at);
  await change.click();
  await expect(form.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await form.getByRole('button', { name: 'Propose going back to no chosen order' }).click();
  await openRequest();
  await approve();
  await expect(page.getByRole('button', { name: /^Status: In review/ })).toBeVisible();
  await expectNoCrash(page);

  // Anyone can read the list in its order, and only signed-in people can propose another.
  await page.context().clearCookies();
  await page.goto(`/def/${slug}/draft#sec-code-lists`);
  await expect(page.getByRole('list', { name: 'Codes in statuses' }).locator('.code-label')).toHaveText(['open', 'paid', 'part paid', 'sent', 'lost']);
});
