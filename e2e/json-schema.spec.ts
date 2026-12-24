import fs from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { expect, networkQuiet, signIn, test, type Page } from './fixtures';

/**
 * Data as plain JSON: the JSON Schema and the JSON-LD context of a version, where they are offered, and the same
 * document checked by both the schema and Validate data. See docs/json-schema.md.
 */

const PAGE = '/def/volunteering/1.0.0';

const document = (origin: string) => ({
  '@context': `${origin}${PAGE}.context.jsonld`,
  '@id': 'https://example.org/park-clean-up',
  '@type': 'VolunteeringOpportunity',
  title: ['Park clean-up'],
  offeredBy: [{ '@id': 'https://example.org/friends', '@type': 'Organisation' }],
  hasRole: [{ '@id': 'https://example.org/picker', '@type': 'Role' }],
});

async function setEditor(page: Page, text: string) {
  await page.getByTestId('validate-editor').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(text);
}

test('an editor finds the JSON Schema on the Source page, with the addresses of both files, and downloads it', async ({ page }) => {
  await signIn(page, { name: 'E2E schema', role: 'editor' });
  await page.goto('/o/volunteering/source?ref=1.0.0');
  await page.getByLabel('Format', { exact: true }).selectOption({ label: 'JSON Schema' });
  await expect(page.getByTestId('source-code')).toContainText('https://json-schema.org/draft/2020-12/schema');
  const addresses = page.getByTestId('schema-addresses');
  await expect(addresses).toContainText(`${PAGE}.context.jsonld`);
  await expect(addresses.getByRole('link')).toHaveAttribute('href', new RegExp(`${PAGE}\\.schema\\.json$`));
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download', exact: true }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/\.schema\.json$/);
  expect(JSON.parse(fs.readFileSync(await file.path(), 'utf8')).$defs).toHaveProperty('VolunteeringOpportunity');
});

test('Validate data takes a document that names the version’s own context, and agrees with the JSON Schema', async ({ page }) => {
  await signIn(page, { name: 'E2E schema checker', role: 'viewer' });
  await page.goto('/o/volunteering/validate');
  await networkQuiet(page);
  const good = document(new URL(page.url()).origin);
  const ajv = new Ajv2020({ allErrors: true });
  addFormats.default(ajv);
  const matches = ajv.compile(await (await page.request.get(`${PAGE}.schema.json`)).json());

  expect(matches(good), JSON.stringify(matches.errors)).toBe(true);
  await setEditor(page, JSON.stringify(good, null, 2));
  await expect(page.getByTestId('validation-verdict')).toContainText('Conforms to the shapes');

  const { hasRole: _, ...bad } = good;
  expect(matches(bad)).toBe(false);
  await setEditor(page, JSON.stringify(bad, null, 2));
  await expect(page.getByTestId('validation-verdict')).toContainText('1 violation');
});

test('signed out, the public page says how to use the data as JSON and links to the schema, but Source asks for sign-in', async ({ page }) => {
  await page.goto(PAGE);
  await page.getByRole('tab', { name: /Download and cite/ }).click();
  const section = page.locator('section.block').filter({ has: page.getByRole('heading', { name: 'Use with JSON' }) });
  await expect(section).toContainText(`${PAGE}.context.jsonld`);
  const href = await section.getByRole('link').getAttribute('href');
  const schema = await page.request.get(href!);
  expect(schema.headers()['content-type']).toMatch(/schema\+json/);
  expect((await schema.json()).title).toMatch(/Volunteering/);
  await page.goto('/o/volunteering/source?format=jsonschema');
  await expect(page).toHaveURL(/\/login/);
});
