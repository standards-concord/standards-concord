// AUTHORED-BY Claude Opus 5.5
import type { Browser, Page } from '@playwright/test';
import { test, expect, returningVisitor, settle, signIn, uniq } from './fixtures';

/**
 * Concord reading the group's IRC channel beside a call its bot is in (here a simulated call kept open), against
 * the tests' own IRC server (e2e/irc-stub.mjs): someone who runs the call has Concord read the channel, what is typed
 * there shows with the call marked as from the channel, and when the call ends it goes into the transcript with what
 * was said, and the minutes keep what the channel marked. Others in the group get no controls. Each test makes its
 * own ontology and channel.
 */

const CONTROL = `http://127.0.0.1:${process.env.E2E_IRC_CONTROL_PORT ?? 8804}`;
const json = async (r: Awaited<ReturnType<Page['request']['get']>>) => {
  expect(r.ok(), `${r.url()}: ${r.status()} ${await r.text()}`).toBeTruthy();
  return await r.json();
};
const say = async (page: Page, channel: string, nick: string, text: string) => json(await page.request.post(`${CONTROL}/say`, { data: { channel, nick, text } }));
type IrcState = { clients: { nick: string; channels: string[] }[]; said: { nick: string; channel: string; text: string }[] };
const ircState = async (page: Page) => (await json(await page.request.get(`${CONTROL}/state`))) as IrcState;
const inChannel = async (page: Page, channel: string) => (await ircState(page)).clients.some((c) => c.nick === 'concord' && c.channels.includes(channel.toLowerCase()));

const SCRIPT = [
  { speaker: 'Ana Ruiz', text: 'Let us start with berth codes.' },
  { speaker: 'Tom Okafor', text: 'We need codes for berths with tidal limits.' },
  { speaker: 'Ana Ruiz', text: 'Agreed, they follow the port authority list.' },
];

/** An owner's own ontology with its channel set, a simulated call kept open, and a member in their own browser. */
async function group(page: Page, browser: Browser) {
  const u = uniq().replace(/[^a-z0-9]/g, '');
  const channel = `#harbour-${u}`.slice(0, 40);
  await signIn(page, { name: `Ada Quill ${u.toUpperCase()}` });
  const o = (await json(await page.request.post('/api/ontologies', { data: { title: `Harbour ${u}`, prefix: `r${u}`, description: 'Harbour data.', governanceTemplate: 'steward-led' } }))) as { id: string };
  await json(await page.request.patch(`/api/ontologies/${o.id}`, { data: { ircChannel: channel } }));
  const invite = await json(await page.request.post(`/api/ontologies/${o.id}/invites`, { data: { roles: ['member'] } }));
  const secret = /\/join\/([^"/]+)/.exec(JSON.stringify(invite))![1];
  const context = await browser.newContext();
  await returningVisitor(context);
  const member = await context.newPage();
  await signIn(member, { name: `Mo ${u.toUpperCase()}` });
  await json(await member.request.post(`/api/invites/${secret}/accept`, { data: {} }));
  const m = (await json(await page.request.post(`/api/ontologies/${o.id}/meetings/simulate`, { data: { title: 'Harbour weekly', lines: SCRIPT, delayMs: 400, keepOpen: true } }))) as { id: string };
  return { id: o.id, mid: m.id, channel, member };
}

async function open(page: Page, id: string, mid: string) {
  await page.goto(`/o/${id}/meetings/${mid}`);
  await settle(page);
  await expect(page.getByRole('heading', { name: 'Harbour weekly' })).toBeVisible({ timeout: 30_000 });
}

test('an owner has Concord read the channel during a call; what is typed goes into the minutes with what is said', async ({ page, browser }) => {
  const { id, mid, channel, member } = await group(page, browser);
  await open(page, id, mid);
  await page.getByRole('button', { name: `Read ${channel}` }).click();
  const status = page.getByTestId('irc-status');
  await expect(status).toContainText(`Reading ${channel} on 127.0.0.1 as concord beside the call`, { timeout: 20_000 });
  await expect.poll(async () => (await ircState(page)).said.filter((s) => s.nick === 'concord' && s.channel === channel).map((s) => s.text)).toEqual([expect.stringMatching(/only listens/)]);

  await say(page, channel, 'ana', 'Topic: Berth codes');
  await say(page, channel, 'ana', 'RESOLVED: berth codes follow the port authority list');
  // Shown with the call as it is typed, marked as from the channel.
  const typed = page.locator('[id^="line-"]').filter({ hasText: 'RESOLVED: berth codes follow the port authority list' });
  await expect(typed).toBeVisible({ timeout: 15_000 });
  await expect(typed.getByText(`in ${channel}`)).toBeVisible();
  // Spoken lines carry on meanwhile.
  await expect(page.getByText('Agreed, they follow the port authority list.')).toBeVisible({ timeout: 15_000 });

  // Someone else in the group sees what is typed, and no control.
  await open(member, id, mid);
  await expect(member.getByTestId('irc-status')).toContainText(`Reading ${channel}`);
  await expect(member.getByRole('button', { name: new RegExp(`(Read|Stop reading) ${channel}`) })).toHaveCount(0);
  expect((await member.request.put(`/api/meetings/${mid}/irc`, { data: { mode: 'listen' } })).status()).toBe(403);
  expect((await member.request.post(`/api/meetings/${mid}/irc/stop`)).status()).toBe(403);
  await member.context().close();

  await page.getByRole('button', { name: 'End call and analyse' }).click();
  await expect(status).toContainText(`Concord read ${channel} on 127.0.0.1 and has left. 2 lines from the channel went into the transcript.`, { timeout: 30_000 });
  await expect.poll(async () => await inChannel(page, channel)).toBe(false);
  await expect(page.getByRole('radiogroup', { name: 'Meeting views' })).toBeVisible({ timeout: 30_000 });
  // The decision is kept as the channel marked it, beside what was said.
  await expect(page.getByText('berth codes follow the port authority list').first()).toBeVisible();
  await page.getByRole('radio', { name: 'Transcript' }).click();
  await expect(page.getByText('We need codes for berths with tidal limits.')).toBeVisible();
  // Read as minutes now: marked as a decision, and still as from the channel.
  const merged = page.locator('[id^="line-"]').filter({ hasText: 'berth codes follow the port authority list' }).filter({ hasText: 'Decision' });
  await expect(merged.getByText(`in ${channel}`)).toBeVisible();
  // It never wrote anything else into the channel.
  expect((await ircState(page)).said.filter((s) => s.nick === 'concord' && s.channel === channel)).toHaveLength(1);
});

test('stopping reading leaves the channel and the call goes on', async ({ page, browser }) => {
  const { id, mid, channel, member } = await group(page, browser);
  await member.context().close();
  await open(page, id, mid);
  await page.getByRole('button', { name: `Read ${channel}` }).click();
  await expect(page.getByTestId('irc-status')).toContainText('beside the call', { timeout: 20_000 });
  await page.getByRole('button', { name: `Stop reading ${channel}` }).click();
  await expect(page.getByTestId('irc-status')).toContainText(/has left\. Stopped by Ada Quill/, { timeout: 20_000 });
  await expect.poll(async () => await inChannel(page, channel)).toBe(false);
  // Still live: it can read the channel again, and end the call as usual.
  await expect(page.getByRole('button', { name: 'End call and analyse' })).toBeVisible();
  await expect(page.getByRole('button', { name: `Read ${channel}` })).toBeVisible();
  await page.getByRole('button', { name: 'End call and analyse' }).click();
  await expect(page.getByRole('radiogroup', { name: 'Meeting views' })).toBeVisible({ timeout: 30_000 });
});
