// AUTHORED-BY Claude Opus 5.5
import type { Page } from '@playwright/test';
import { test, expect, settle } from './fixtures';
import { SOLID } from './solid/accounts';
import { solidSignIn } from './solid/signin';

/**
 * A Concord administrator allows a group's IRC channel before Concord may join it (IRC_CHANNEL_APPROVAL's default),
 * against the Solid suite's server, which has an administrator (solid.config.ts). Someone who isn't one sees why
 * Concord can't join yet, and the server refuses them the switch. Nothing joins a channel here.
 */

async function ontologyWithChannel(page: Page, label: string) {
  const u = `${label}${Date.now().toString(36)}`;
  const channel = `#harbour-${u}`.slice(0, 40);
  const r = await page.request.post('/api/ontologies', { data: { title: `Harbour ${u}`, prefix: `a${u}`.slice(0, 20), description: 'Harbour data.', governanceTemplate: 'steward-led' } });
  expect(r.ok(), await r.text()).toBeTruthy();
  const { id } = (await r.json()) as { id: string };
  expect((await page.request.patch(`/api/ontologies/${id}`, { data: { ircChannel: channel } })).ok()).toBeTruthy();
  return { id, channel };
}

async function openListen(page: Page, id: string) {
  await page.goto(`/o/${id}/meetings`);
  await settle(page);
  const button = page.getByRole('button', { name: 'Listen to the IRC channel' });
  const add = page.getByRole('button', { name: 'Add meeting' });
  await expect(button.or(add)).toBeVisible({ timeout: 30_000 });
  if (await add.isVisible()) {
    await add.click();
    await page.getByRole('menu', { name: 'Add meeting' }).getByRole('menuitem', { name: /Listen to the IRC channel/ }).click();
  } else await button.click();
  return page.getByRole('dialog', { name: 'Listen to the IRC channel' });
}

test('an administrator allows a group’s channel and can take it back; someone else is told why Concord can’t join', async ({ page, browser }) => {
  await solidSignIn(page, SOLID.admin);
  const { id, channel } = await ontologyWithChannel(page, 'adm');
  await page.goto(`/o/${id}/meetings`);
  await settle(page);
  const control = page.getByTestId('irc-allow');
  await expect(control).toContainText(`Concord may not join ${channel} for this group yet.`);
  await control.getByRole('button', { name: `Allow Concord in ${channel}` }).click();
  await expect(control).toContainText(`Concord may join ${channel} for this group`);
  expect(((await (await page.request.get(`/api/ontologies/${id}`)).json()) as { ircAllowed?: { channel: string } }).ircAllowed?.channel).toBe(channel);
  await control.getByRole('button', { name: `No longer allow ${channel}` }).click();
  await expect(control).toContainText(`Concord may not join ${channel} for this group yet.`);
  // In the Listen dialog an administrator gets the tick box: Start listening waits for it.
  const dialog = await openListen(page, id);
  await expect(dialog.getByRole('button', { name: 'Start listening' })).toBeDisabled();
  await expect(dialog.getByRole('checkbox', { name: /Allow Concord in this channel for this group/ })).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // Someone who isn't an administrator, in a group of their own: no switch, the reason, and the server refuses them.
  const other = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const visitor = await other.newPage();
  await solidSignIn(visitor, SOLID.visitor);
  const theirs = await ontologyWithChannel(visitor, 'vis');
  await visitor.goto(`/o/${theirs.id}/meetings`);
  await settle(visitor);
  await expect(visitor.getByRole('heading', { name: 'Meetings', exact: true })).toBeVisible();
  await expect(visitor.getByTestId('irc-allow')).toHaveCount(0);
  const theirDialog = await openListen(visitor, theirs.id);
  await expect(theirDialog.getByTestId('irc-not-allowed')).toContainText('A Concord administrator has to allow this channel');
  await expect(theirDialog.getByRole('button', { name: 'Start listening' })).toBeDisabled();
  expect((await visitor.request.put(`/api/ontologies/${theirs.id}/irc-allowed`, { data: { channel: theirs.channel } })).status()).toBe(403);
  const refused = await visitor.request.post(`/api/ontologies/${theirs.id}/meetings/irc`, { data: {} });
  expect(refused.status()).toBe(409);
  expect(await refused.text()).toMatch(/administrator must allow/);
  await other.close();
});
