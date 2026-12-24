import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import type { SessionInfo } from '../packages/shared/src/index';
import { test, expect, demoOntology, settle, signIn, signInAsPersona, uniq } from './fixtures';

/**
 * What a demo account can lose, and who may reset the demo. The test server has no Google or GitHub sign-in,
 * so tests change what /api/session says is configured; everything else is the real server.
 */
async function session(page: Page, change: (s: SessionInfo) => SessionInfo) {
  await page.route('**/api/session', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch();
    await route.fulfill({ response: res, json: change(await res.json()) });
  });
}
// The page asks for its session again after signing out, so a test can end with one of these still being answered.
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'wait' }));
const withOnlyDemoSignIn = (page: Page) => session(page, (s) => ({ ...s, providers: { ...s.providers, google: false, github: false, solid: false } }));
const withRealSignIn = (page: Page) => session(page, (s) => ({ ...s, providers: { ...s.providers, google: true, github: true } }));

async function newOntology(page: Page) {
  const title = `Kept here ${uniq()}`;
  const r = await page.request.post('/api/ontologies', { data: { title, prefix: 'kh', description: 'A group run from a demo account.' } });
  expect(r.ok()).toBeTruthy();
  return { id: ((await r.json()) as { id: string }).id, title };
}
const openAccountMenu = (page: Page, name: string) => page.getByRole('banner').getByRole('button', { name }).click();
const signOut = (page: Page) => page.getByRole('navigation', { name: 'Account' }).getByRole('button', { name: 'Sign out' }).click();
const accessible = async (page: Page, selector: string) =>
  expect((await new AxeBuilder({ page }).include(selector).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([]);

test('an invitation warns a demo account and offers signing in first, coming back to the invitation', async ({ page }) => {
  // Someone who joined a real group with a demo account lost their place in it for good when they signed out.
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, { name: `Inviter ${uniq()}` });
  const o = await newOntology(page);
  const made = await page.request.post(`/api/ontologies/${o.id}/invites`, { data: { roles: ['reviewer'] } });
  expect(made.ok(), await made.text()).toBeTruthy();
  const secret = /\/join\/([^"/]+)/.exec(await made.text())![1];

  await signIn(page, { name: `Invited ${uniq()}` });
  await withOnlyDemoSignIn(page);
  await page.goto(`/join/${secret}`);
  const note = page.getByRole('note', { name: 'Demo account' });
  // With no other way to sign in, it says so rather than offering one.
  await expect(note).toContainText('lives only in this browser');
  await expect(note).toContainText('no other way to sign in yet');
  await expect(note.getByRole('link')).toHaveCount(0);

  await page.unroute('**/api/session');
  await withRealSignIn(page);
  await page.reload();
  await expect(note).toContainText('Sign in first and you can come back from any device.');
  for (const provider of ['google', 'github'])
    await expect(note.getByRole('link', { name: `Sign in with ${provider === 'google' ? 'Google' : 'GitHub'}` })).toHaveAttribute('href', `/auth/${provider}?returnTo=${encodeURIComponent(`/join/${secret}`)}`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await accessible(page, 'main');
  // It is a warning, not a wall.
  await page.getByRole('button', { name: /^Join as Invited/ }).click();
  await expect(page.getByRole('status').filter({ hasText: `You've joined ${o.title}` })).toBeVisible();
});

test('starting an ontology with a demo account warns that the group depends on this browser', async ({ page }) => {
  await signIn(page, { name: `Founder ${uniq()}` });
  await withRealSignIn(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'New ontology' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New ontology' });
  await expect(dialog.getByRole('note', { name: 'Demo account' })).toContainText('nobody can run the group once you sign out');
  await expect(dialog.getByRole('link', { name: 'Sign in with Google' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Create ontology' })).toBeVisible();
});

test('starting an ontology as a simulated member warns that anyone can act as them', async ({ page }) => {
  // Nothing was said, though whoever picks the same person next runs the group.
  await signInAsPersona(page, 'Tom Okafor');
  await page.goto('/');
  await page.getByRole('button', { name: 'New ontology' }).first().click();
  const note = page.getByRole('dialog', { name: 'New ontology' }).getByRole('note', { name: 'Demo account' });
  await expect(note).toContainText('You’re acting as Tom Okafor, a simulated member. Anyone trying the demo can act as them');
});

test('signing out of a demo account that owns an ontology asks first', async ({ page }) => {
  // One click used to end the only account that could run the group, with nothing said.
  await page.setViewportSize({ width: 390, height: 844 });
  const name = `Only owner ${uniq()}`;
  await signIn(page, { name });
  const o = await newOntology(page);
  await withRealSignIn(page);
  await page.goto('/settings');
  await settle(page);
  await openAccountMenu(page, name);
  await signOut(page);
  const dialog = page.getByRole('dialog', { name: 'Sign out of your demo account?' });
  await expect(dialog).toContainText(`It owns ${o.title}.`);
  await expect(dialog.getByRole('link', { name: 'Sign in with GitHub' })).toHaveAttribute('href', '/auth/github?returnTo=%2Fsettings');
  await accessible(page, '[role=dialog]');
  // With no field to start in, focus used to stay on the page behind.
  await expect(dialog).toBeFocused();
  await dialog.getByRole('button', { name: 'Stay signed in' }).click();
  await expect(dialog).toHaveCount(0);
  expect(((await (await page.request.get('/api/session')).json()) as SessionInfo).user?.name).toBe(name);

  await openAccountMenu(page, name);
  await signOut(page);
  await dialog.getByRole('button', { name: 'Sign out and lose it' }).click();
  await expect(page).toHaveURL(/\/login/);
  await expect.poll(async () => ((await (await page.request.get('/api/session')).json()) as SessionInfo).user).toBeUndefined();
});

test('a demo account playing a simulated member is still asked about its own group on signing out', async ({ page }) => {
  // Signing out as the persona also forgets the account remembered behind it.
  await signIn(page, { name: `Behind ${uniq()}` });
  const o = await newOntology(page);
  const people = (await (await page.request.get('/api/personas')).json()) as { id: string; name: string }[];
  await page.request.post('/api/auth/demo', { data: { userId: people.find((p) => p.name === 'Tom Okafor')!.id } });
  await page.goto('/settings');
  await openAccountMenu(page, 'Tom Okafor');
  await signOut(page);
  await expect(page.getByRole('dialog', { name: 'Sign out of your demo account?' })).toContainText(o.title);
});

test('signing out with nothing to lose just signs out', async ({ page }) => {
  const name = `Passing by ${uniq()}`;
  await signIn(page, { name });
  await page.goto('/settings');
  await openAccountMenu(page, name);
  await signOut(page);
  await expect(page).toHaveURL(/\/login/);
});

test('simulated members are offered to a demo group but not to one with a real owner', async ({ page }) => {
  // Anyone trying the demo can act as a simulated member, so one in a real group could review and vote for anybody.
  // The refusal itself needs an owner with a real sign-in, which this server can't give: see demoAccounts.test.ts.
  await signIn(page, { name: `Governor ${uniq()}` });
  const o = await newOntology(page);
  await page.goto(`/o/${o.id}/governance#roles`);
  await page.getByRole('button', { name: 'Invite people' }).click();
  await expect(page.getByText('Add a simulated member')).toBeVisible();
  await page.route(`**/api/ontologies/${o.id}`, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), realOwner: true } });
  });
  await page.reload();
  await page.getByRole('button', { name: 'Invite people' }).click();
  await expect(page.getByRole('button', { name: 'Create invitation link' })).toBeVisible();
  await expect(page.getByText('Add a simulated member')).toHaveCount(0);
});

test('only people allowed to reset the demo see the button, and it asks before clearing anything', async ({ page }) => {
  // Everyone used to see "Reset simulation", and one click cleared the whole server's data, other groups' included.
  // What a reset clears is tested against a server of its own (demoSeed.test.ts); this suite's specs share one demo.
  await signInAsPersona(page, 'Tom Okafor');
  const demo = await demoOntology(page.request);
  const toSimulateStep = async () => {
    await page.goto('/alpha');
    await page.getByRole('listitem').getByRole('button', { name: '4', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Simulate the others', exact: true })).toBeVisible();
  };
  await toSimulateStep();
  await expect(page.getByRole('button', { name: /^Reset/ })).toHaveCount(0);
  expect((await page.request.post('/api/simulation/reset', { data: {} })).status()).toBe(403);

  await session(page, (s) => ({ ...s, canResetDemo: true }));
  let resets = 0;
  await page.route('**/api/simulation/reset', (route) => {
    resets++;
    return route.fulfill({ json: { ok: true } });
  });
  await toSimulateStep();
  await page.getByRole('button', { name: 'Reset the demo' }).click();
  const dialog = page.getByRole('dialog', { name: 'Reset the demo?' });
  await expect(dialog).toContainText(`deletes everything in ${demo.title}`);
  await expect(dialog).toContainText('Other ontologies and everyone’s accounts stay as they are');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(resets).toBe(0);
  await page.getByRole('button', { name: 'Reset the demo' }).click();
  await dialog.getByRole('button', { name: 'Reset the demo' }).click();
  await expect(dialog).toHaveCount(0);
  expect(resets).toBe(1);
});
