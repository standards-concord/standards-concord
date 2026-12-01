import { expect, signIn, test, type Page } from './fixtures';

/**
 * Validate data asks for what no tool can work out from the data itself: a
 * dataset's licence, publisher, contact point, how current it is and where it
 * came from. It is advice: it never changes whether the data conforms.
 */

const P = '@prefix vol: <https://w3id.org/odi/volunteering#> .\n@prefix dcat: <http://www.w3.org/ns/dcat#> .\n@prefix dcterms: <http://purl.org/dc/terms/> .\n@prefix ex: <https://example.org/> .\n';

async function setEditor(page: Page, text: string) {
  await page.getByTestId('validate-editor').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(text);
}

test.describe('Dataset information in Validate data', () => {
  test('a member is told what a dataset description leaves out, and the data still conforms', async ({ page }) => {
    await signIn(page, { name: 'Dataset publisher', role: 'contributor' });
    await page.goto('/o/volunteering/validate');
    const section = page.getByTestId('dataset-metadata');

    // Data that doesn't describe a dataset gets one line of advice, not a list of failures.
    await setEditor(page, `${P}ex:r a vol:Role .\n`);
    await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');
    await expect(section.getByRole('heading', { name: 'What only you can say about this data' })).toBeVisible();
    await expect(section).toContainText('doesn’t describe itself as a dataset');

    await setEditor(page, `${P}ex:r a vol:Role .\nex:listing a dcat:Dataset ; dcterms:publisher ex:org ; dcterms:license <https://creativecommons.org/licenses/by/4.0/> .\n`);
    const items = section.getByRole('list', { name: 'Dataset information' });
    await expect(items.getByRole('listitem')).toHaveCount(5);
    await expect(items.getByRole('listitem').filter({ hasText: 'Licence' })).toContainText('Given');
    await expect(items.getByRole('listitem').filter({ hasText: 'Publisher' })).toContainText('Given');
    const contact = items.getByRole('listitem').filter({ hasText: 'Contact point' });
    await expect(contact).toContainText('Not given');
    await expect(contact).toContainText('dcat:contactPoint');
    await expect(items.getByRole('listitem').filter({ hasText: 'Where it came from' })).toContainText('Not given');
    // Advice only: the verdict is unchanged.
    await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');
    await expect(section).toContainText('doesn’t affect whether the data conforms');
    // A dataset without an IRI used to be named by its parser label ("n3-0"); past 20 datasets the page said it
    // had checked 20 without saying there were more.
    await setEditor(page, `${P}[] a dcat:Dataset ; dcterms:license <https://creativecommons.org/licenses/by/4.0/> .\n`);
    await expect(section).toContainText('Checked the dataset description (it has no IRI of its own).');
    await setEditor(page, `${P}${Array.from({ length: 30 }, (_, i) => `ex:d${i} a dcat:Dataset .`).join('\n')}\n`);
    await expect(section).toContainText('Checked the first 20 of 30 dataset descriptions; the rest were not checked.');
    // A literal that spells a dataset class used to make its subject a dataset.
    await setEditor(page, `${P}ex:x a "http://www.w3.org/ns/dcat#Dataset" .\n`);
    await expect(section).toContainText('doesn’t describe itself as a dataset');
  });

  test('someone signed out cannot open the validator page, but the public check gives the same advice', async ({ page }) => {
    await page.goto('/o/volunteering/validate');
    await expect(page).toHaveURL(/\/login/);
    const res = await page.request.post('/def/volunteering', { headers: { 'Content-Type': 'text/turtle' }, data: `${P}ex:listing a dcat:Dataset .\n` });
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.valid).toBe(true);
    expect(body.metadata.datasets).toEqual(['https://example.org/listing']);
    expect(body.metadata.items.every((i: { found: boolean }) => !i.found)).toBe(true);
  });
});
