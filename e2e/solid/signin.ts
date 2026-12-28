import type { Page } from '@playwright/test';
import { expect } from '../fixtures';
import { SOLID } from './accounts';

export type Account = (typeof SOLID)['admin'];

/**
 * Sign in at Concord's login page ("Sign in with Solid", then the suite's picker) with a
 * WebID, or with the Solid server's address as "Other provider", then at the Solid server.
 */
export async function solidSignIn(page: Page, account: Account, opts: { provider?: string; next?: string } = {}) {
  await page.goto(`/login${opts.next ? `?next=${encodeURIComponent(opts.next)}` : ''}`);
  await page.getByRole('button', { name: 'Sign in with Solid' }).click();
  const picker = page.getByRole('dialog', { name: 'Sign in with Solid' });
  if (opts.provider) {
    await picker.getByRole('button', { name: 'Other provider' }).click();
    await picker.getByLabel('Provider address').fill(opts.provider);
    await picker.getByRole('form', { name: 'Sign in with another provider' }).getByRole('button', { name: 'Continue' }).click();
  } else {
    await picker.getByRole('textbox', { name: 'WebID' }).fill(account.webId);
    await picker.getByRole('form', { name: 'Sign in with your WebID' }).getByRole('button', { name: 'Continue' }).click();
  }
  // The Solid server's own pages: log in, pick the WebID, authorize Concord.
  await expect(page).toHaveURL(new RegExp(`^${SOLID.css}/`));
  const pick = page.getByText('Choose your WebID to authorize');
  const email = page.getByLabel('Email');
  await expect(email.or(pick)).toBeVisible();
  // Log in unless this browser already is (then it goes straight to the WebID picker). The
  // server's login page redirects itself a couple of times while its script loads, so a
  // submit can land on a page that is going away: try again until the picker shows.
  await expect(async () => {
    if (await email.isVisible()) {
      await email.fill(account.email);
      await page.getByLabel('Password').fill(account.password);
      await page.getByRole('button', { name: 'Log in' }).click();
    }
    await expect(pick).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 45_000 });
  await page.getByRole('button', { name: 'Authorize' }).click();
  // Back at Concord, signed in.
  await page.waitForURL((u) => u.origin !== SOLID.css && u.pathname === (opts.next ?? '/'));
}

