import { expect, expectNoCrash, signIn, test, uniq } from './fixtures';

/** An ontology whose file names no licence: saying so, reading what it means, and adding one later. */

const letters = () => uniq().replace(/[^a-z]/g, 'x');
const turtle = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix p: <${ns}> .
p:Pond a owl:Class ; rdfs:label "pond"@en ; skos:definition "A small body of still water."@en .`;

// Importing used to insist on a licence's address, so people had to make one up.
test('someone starts from a file with no licence, is told what that means, and adds a licence later', async ({ page }) => {
  const u = letters();
  await signIn(page, { name: `Pond ${u}`, role: 'steward' });
  await page.goto('/');
  await page.getByRole('button', { name: 'New ontology', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New ontology', exact: true });
  await dialog.getByLabel('Title').fill(`Ponds ${u}`);
  await dialog.getByLabel('Prefix').fill(`p${u}`);
  await dialog.getByLabel('Description').fill('Ponds and who looks after them.');
  await dialog.getByLabel('Governance policy').selectOption({ label: 'Solo maintainer' });
  await dialog.getByRole('checkbox', { name: /^Start from an ontology I already have/ }).check();
  await dialog.getByLabel('Or paste it here').fill(turtle(`https://example.org/ponds-${u}#`));
  const known = dialog.getByLabel(/^If the file names no licence/);
  await known.selectOption({ label: 'I don’t know' });
  await expect(dialog.getByText(/ask them before you publish it here/)).toBeVisible();
  await expect(dialog.getByLabel('Licence, if the file has none')).toHaveCount(0);
  await known.selectOption({ label: 'It has no licence' });
  await expect(dialog.getByText(/nobody else has clear permission to copy, change or build on the ontology/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Create ontology', exact: true }).click();
  await expect(page).toHaveURL(/\/o\/ont_[^/]+$/);
  const url = page.url();
  const { slug } = await (await page.request.get(`/api/ontologies/${url.split('/o/')[1]}`)).json();

  const licence = page.getByRole('definition').filter({ hasText: 'None stated.' });
  await page.getByRole('button', { name: /^Ontology details/ }).click();
  await expect(licence).toBeVisible();

  // It can be released, and the release says what people will be told.
  await page.goto(`${url}/releases`);
  await page.getByRole('button', { name: 'Draft the first release' }).click();
  await page.getByRole('dialog', { name: 'Draft a release' }).getByRole('button', { name: /^Draft v/ }).click();
  await expect(page.getByTestId('release-no-licence')).toContainText('You can still publish it.');
  await page.getByRole('button', { name: /^Publish/ }).first().click();
  await expect(page.getByText('Published', { exact: true }).first()).toBeVisible();
  await page.goto(`/def/${slug}`);
  await expect(page.getByText(/None stated\. You can read this ontology/)).toBeVisible();

  // Anyone taking part may propose one; only the owner's approval adds it.
  await signIn(page, { name: `Visitor ${u}`, role: 'contributor' });
  await page.goto(url);
  await page.getByRole('button', { name: /^Ontology details/ }).click();
  await licence.getByRole('button', { name: 'Add a licence' }).click();
  const add = page.getByRole('dialog', { name: 'Add a licence' });
  await expect(add.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  await add.getByLabel('Licence address').fill('https://creativecommons.org/publicdomain/zero/1.0/');
  await add.getByRole('button', { name: 'Propose change' }).click();
  await expect(page).toHaveURL(/\/changes\//);
  await expect(page.getByText('Licence: https://creativecommons.org/publicdomain/zero/1.0/').first()).toBeVisible();
  await expect(page.getByText(/Your approval is recorded but only/)).toBeVisible();
  await expectNoCrash(page);

  // Signed out, there is no button to propose one.
  await page.context().clearCookies();
  await page.goto(url);
  await expect(page.getByRole('button', { name: 'Add a licence' })).toHaveCount(0);
});
