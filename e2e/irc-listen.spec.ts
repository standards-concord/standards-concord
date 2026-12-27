// AUTHORED-BY Claude Opus 5.5
import type { Browser, Page } from '@playwright/test';
import { test, expect, returningVisitor, settle, signIn, uniq } from './fixtures';

/**
 * Concord listening to a group's IRC channel during a call, against the tests' own IRC server (e2e/irc-stub.mjs):
 * an owner sets the channel and starts listening, Concord says once who it is, what is said shows on the call's page
 * as it is said, anyone in the channel can make it leave, and the call is then written up from what the scribe
 * marked. Whoever runs calls can start and stop it; other members don't get the controls. Each test makes its own
 * ontology and channel.
 */

const CONTROL = `http://127.0.0.1:${process.env.E2E_IRC_CONTROL_PORT ?? 8804}`;

const json = async (r: Awaited<ReturnType<Page['request']['get']>>) => {
  expect(r.ok(), `${r.url()}: ${r.status()} ${await r.text()}`).toBeTruthy();
  return await r.json();
};
const say = async (page: Page, channel: string, nick: string, text: string) => json(await page.request.post(`${CONTROL}/say`, { data: { channel, nick, text } }));
type IrcState = { clients: { nick: string; channels: string[] }[]; said: { nick: string; channel: string; text: string }[]; quits: string[] };
const ircState = async (page: Page) => (await json(await page.request.get(`${CONTROL}/state`))) as IrcState;
const inChannel = async (page: Page, channel: string) => (await ircState(page)).clients.some((c) => c.nick === 'concord' && c.channels.includes(channel.toLowerCase()));

/** An owner's own ontology, and one more person in it with the given role, in their own browser. */
async function group(page: Page, browser: Browser, role: 'member' | 'editor') {
  const u = uniq().replace(/[^a-z0-9]/g, '');
  await signIn(page, { name: `Ada Quill ${u.toUpperCase()}` });
  const o = (await json(await page.request.post('/api/ontologies', { data: { title: `Harbour ${u}`, prefix: `i${u}`, description: 'Harbour data.', governanceTemplate: 'steward-led' } }))) as { id: string };
  const invite = await json(await page.request.post(`/api/ontologies/${o.id}/invites`, { data: { roles: [role] } }));
  const secret = /\/join\/([^"/]+)/.exec(JSON.stringify(invite))![1];
  const context = await browser.newContext();
  await returningVisitor(context);
  const theirs = await context.newPage();
  await signIn(theirs, { name: `${role === 'editor' ? 'Eda' : 'Mo'} ${u.toUpperCase()}` });
  await json(await theirs.request.post(`/api/invites/${secret}/accept`, { data: {} }));
  return { id: o.id, channel: `#harbour-${u}`.slice(0, 40), them: theirs };
}

async function openIrc(page: Page, id: string) {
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

test('an owner has Concord listen to the channel; it keeps what is said and leaves when anyone asks', async ({ page, browser }) => {
  const { id, channel } = await group(page, browser, 'member');
  const dialog = await openIrc(page, id);
  await dialog.getByLabel('The group’s IRC channel').fill(channel);
  await dialog.getByLabel('Title (optional)').fill('Harbour weekly');
  await dialog.getByRole('button', { name: 'Start listening' }).click();
  await page.waitForURL(/\/meetings\/[^/]+$/);
  const status = page.getByTestId('irc-status');
  await expect(status).toContainText(`Listening in ${channel} on 127.0.0.1 as concord`, { timeout: 20_000 });
  await expect(page.getByRole('heading', { name: 'Harbour weekly' })).toBeVisible();

  // It says once who it is, and that it only listens.
  await expect.poll(async () => (await ircState(page)).said.filter((s) => s.nick === 'concord' && s.channel === channel).map((s) => s.text)).toEqual([expect.stringMatching(/only listens/)]);

  await say(page, channel, 'ana', 'Topic: Berth codes');
  await say(page, channel, 'ana', 'tom: we need codes for berths with tidal limits');
  await say(page, channel, 'ana', 'RESOLVED: berth codes follow the port authority list');
  await say(page, channel, 'ana', 'ACTION: tom to draft the berth code list');
  // Lines show on the call's page as they are said.
  await expect(page.getByText('we need codes for berths with tidal limits')).toBeVisible({ timeout: 15_000 });

  await say(page, channel, 'gareth', 'concord, bye');
  await expect(status).toContainText('has left. Asked to leave in the channel by gareth.', { timeout: 20_000 });
  await expect.poll(async () => await inChannel(page, channel)).toBe(false);
  // Written up from what the scribe marked: the decision and the action, exactly as written.
  await expect(page.getByRole('radiogroup', { name: 'Meeting views' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('berth codes follow the port authority list').first()).toBeVisible();
  await expect(page.getByText(/draft the berth code list/).first()).toBeVisible();
  // It never wrote the minutes, or anything else, into the channel.
  expect((await ircState(page)).said.filter((s) => s.nick === 'concord' && s.channel === channel)).toHaveLength(1);
});

test('an editor starts and stops listening; another member gets neither control', async ({ page, browser }) => {
  const { id, channel, them: editor } = await group(page, browser, 'editor');
  await json(await page.request.patch(`/api/ontologies/${id}`, { data: { ircChannel: channel } }));
  const dialog = await openIrc(editor, id);
  // Only owners and stewards change the channel: an editor sees it, and starts listening there.
  await expect(dialog.getByLabel('The group’s IRC channel')).toHaveValue(channel);
  await expect(dialog.getByLabel('The group’s IRC channel')).toHaveAttribute('readonly', '');
  await dialog.getByRole('button', { name: 'Start listening' }).click();
  await editor.waitForURL(/\/meetings\/[^/]+$/);
  await expect(editor.getByTestId('irc-status')).toContainText(`Listening in ${channel}`, { timeout: 20_000 });
  const meetingUrl = editor.url();
  await say(editor, channel, 'ana', 'present+ ana');
  await expect(editor.getByText('present+ ana')).toBeVisible({ timeout: 15_000 });
  await editor.getByRole('button', { name: 'Stop listening' }).click();
  await expect(editor.getByTestId('irc-status')).toContainText(/has left\. Stopped by Eda/, { timeout: 20_000 });
  await expect.poll(async () => await inChannel(editor, channel)).toBe(false);
  await editor.context().close();

  // Someone who doesn't run calls: no way to start listening, and none to stop it.
  const { id: id2, them: member } = await group(page, browser, 'member');
  await member.goto(`/o/${id2}/meetings`);
  await settle(member);
  await expect(member.getByRole('heading', { name: 'Meetings', exact: true })).toBeVisible();
  await expect(member.getByRole('button', { name: 'Upload' })).toBeVisible();
  await expect(member.getByRole('button', { name: 'Listen to the IRC channel' })).toHaveCount(0);
  const refused = await member.request.post(`/api/ontologies/${id2}/meetings/irc`, { data: {} });
  expect(refused.status()).toBe(403);
  const stop = await member.request.post(`${meetingUrl.replace(/^https?:\/\/[^/]+\/o\/[^/]+\/meetings\//, '/api/meetings/')}/irc/stop`);
  expect([403, 404]).toContain(stop.status());
  await member.context().close();
});
