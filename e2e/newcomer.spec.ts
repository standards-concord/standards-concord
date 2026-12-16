import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { test, expect, expectNoCrash, signIn, uniq } from './fixtures';

/**
 * "New to Concord?": the first time someone opens the home page in a browser, a pop-up offers the walkthrough
 * videos on /welcome. Newcomers get there in one click; anyone who has used Concord before closes it, and it
 * doesn't come back in that browser. Other pages, and deep links through sign-in, are left alone.
 */

// Each test starts as a browser that has never opened Concord (the fixtures otherwise mark it as seen).
test.use({ newcomer: true });

const prompt = (page: Page) => page.getByRole('dialog', { name: 'New to Concord?' });

test('a first-time visitor to the home page is offered the walkthrough, and gets there in one click', async ({ page }) => {
  await page.goto('/');
  // Signed out, the home page is sign-in, with the pop-up over it.
  await expect(page).toHaveURL(/\/login\?next=%2F$/);
  const dialog = prompt(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/You don’t need an account to watch them/)).toBeVisible();
  const watch = dialog.getByRole('link', { name: 'Watch the walkthrough' });
  await expect(watch).toHaveAttribute('href', '/welcome');
  await expect(watch).toBeFocused();
  const axe = await new AxeBuilder({ page }).include('[role="dialog"]').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(axe.violations).toEqual([]);

  await watch.click();
  await expect(page).toHaveURL(/\/welcome$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Help us test Concord' })).toBeVisible();
  await expect(prompt(page)).toHaveCount(0);

  // Back on the home page later, it doesn't ask again.
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Try the demo' })).toBeVisible();
  await expect(prompt(page)).toHaveCount(0);
  await expectNoCrash(page);
});

test('someone who has used Concord before says no thanks, and it stays away', async ({ page }) => {
  await page.goto('/');
  await prompt(page).getByRole('button', { name: 'No thanks' }).click();
  await expect(prompt(page)).toHaveCount(0);

  // Sign-in is usable straight away, and a reload doesn't bring the pop-up back.
  await expect(page.getByRole('button', { name: 'Try the demo' })).toBeEnabled();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Try the demo' })).toBeVisible();
  await expect(prompt(page)).toHaveCount(0);

  // Nor does trying the demo and coming back to the home page signed in.
  await page.getByRole('button', { name: 'Try the demo' }).click();
  await expect(page).toHaveURL(/\/alpha$/);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(prompt(page)).toHaveCount(0);
});

test('someone already signed in sees it once on the home page, and Escape closes it', async ({ page }) => {
  await signIn(page, { name: `Newcomer ${uniq()}`, role: 'contributor' });
  await page.goto('/');
  await expect(page).toHaveURL(/\/$/);
  await expect(prompt(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(prompt(page)).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(prompt(page)).toHaveCount(0);
});

test('it fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const dialog = prompt(page);
  await expect(dialog.getByRole('link', { name: 'Watch the walkthrough' })).toBeInViewport();
  await expect(dialog.getByRole('button', { name: 'No thanks' })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('a link to the home page with tracking or a hash still shows it', async ({ page }) => {
  // Links shared in mail or on social sites often get ?utm_… added; sign-in keeps it in `next`.
  await page.goto('/?utm_source=paper#top');
  await expect(page).toHaveURL(/\/login\?next=/);
  await expect(prompt(page)).toBeVisible();
});

test('other pages and deep links through sign-in are left alone', async ({ page }) => {
  // Signing in on the way to a particular page: the person knows where they're going.
  await page.goto('/login?next=%2Fsettings');
  await expect(page.getByRole('button', { name: 'Try the demo' })).toBeVisible();
  await expect(prompt(page)).toHaveCount(0);

  // Plain sign-in, with nowhere to go next, is where signing out leads.
  await page.goto('/login');
  await expect(page.getByRole('button', { name: 'Try the demo' })).toBeVisible();
  await expect(prompt(page)).toHaveCount(0);

  for (const path of ['/privacy', '/appearance', '/connect']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(prompt(page)).toHaveCount(0);
  }
});

test('someone who found the walkthrough page first isn’t sent back to it', async ({ page }) => {
  await page.goto('/welcome');
  await expect(page.getByRole('heading', { level: 1, name: 'Help us test Concord' })).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Try the demo' })).toBeVisible();
  await expect(prompt(page)).toHaveCount(0);
});

test('someone sent straight to the guided walkthrough isn’t asked later on the home page', async ({ page }) => {
  await signIn(page, { name: `Tester ${uniq()}`, role: 'contributor' });
  await page.goto('/alpha');
  await expect(page.getByRole('heading', { name: 'Guided walkthrough' })).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(prompt(page)).toHaveCount(0);
});

test.describe('a returning visitor', () => {
  // A browser that has seen it before, as in every other spec.
  test.use({ newcomer: false });

  test('opens the home page without the pop-up', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Try the demo' })).toBeVisible();
    await expect(prompt(page)).toHaveCount(0);
  });
});
