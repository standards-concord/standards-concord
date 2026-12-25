import fs from 'node:fs';
import { expect, signIn, test } from './fixtures';

/**
 * Rust types for data that follows an ontology, where they are offered. See docs/rust.md. What the file says is in
 * packages/core/test/rust.test.ts, and that it compiles is for `pnpm --filter @concord/core rust-proof`.
 */

const PAGE = '/def/volunteering/1.0.0';

for (const role of ['editor', 'viewer'] as const) {
  test(`${role === 'editor' ? 'an editor' : 'a viewer'} finds the Rust types on the Source page, learns how to use them, and downloads them`, async ({ page }) => {
    await signIn(page, { name: `E2E rust ${role}`, role });
    await page.goto('/o/volunteering/source?ref=1.0.0');
    await page.getByLabel('Format', { exact: true }).selectOption({ label: 'Rust' });
    await expect(page.getByTestId('source-code')).toContainText('Rust types for data written as JSON');
    const use = page.getByTestId('rust-use');
    await expect(use).toContainText('serde_json');
    await expect(use.getByRole('link')).toHaveAttribute('href', new RegExp(`${PAGE}\\.rs$`));
    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download', exact: true }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/\.rs$/);
    const text = fs.readFileSync(await file.path(), 'utf8');
    expect(text).toContain('pub struct VolunteeringOpportunity {');
    expect(text).toContain('#[serde(rename = "hasRole"');
    // It names the context of the version it was made for, not of the draft.
    expect(text).toMatch(new RegExp(`pub const CONTEXT: &str = "[^"]*${PAGE}\\.context\\.jsonld";`));
  });
}

test('the working draft’s types are those of the draft', async ({ page }) => {
  await signIn(page, { name: 'E2E rust draft', role: 'editor' });
  await page.goto('/o/volunteering/source?format=rust');
  await expect(page.getByTestId('rust-use').getByRole('link')).toHaveAttribute('href', /\/def\/volunteering\/draft\.rs$/);
});

test('signed out, the public page links to the Rust types, but Source asks for sign-in', async ({ page }) => {
  await page.goto(PAGE);
  await page.getByRole('tab', { name: /Download and cite/ }).click();
  const section = page.locator('section.block').filter({ has: page.getByRole('heading', { name: 'Use with JSON' }) });
  const href = await section.getByRole('link', { name: /\.rs$/ }).getAttribute('href');
  const file = await page.request.get(href!);
  expect(file.status()).toBe(200);
  expect(file.headers()['content-type']).toMatch(/^text\/rust/);
  expect(await file.text()).toContain('pub struct VolunteeringOpportunity {');
  await page.goto('/o/volunteering/source?format=rust');
  await expect(page).toHaveURL(/\/login/);
});
