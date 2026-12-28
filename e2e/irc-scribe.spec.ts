// AUTHORED-BY Claude Opus 5.5
import type { Browser, Page } from '@playwright/test';
import { test, expect, returningVisitor, settle, signIn, uniq } from './fixtures';

/**
 * Concord writing the minutes in the group's IRC channel during a call (services/ircScribe.ts), against the tests'
 * own IRC server (e2e/irc-stub.mjs) and a simulated call kept open, with the offline stand-in's summaries: someone
 * who runs the call switches it on after saying they know the channel is public; it writes a short summary per turn;
 * a decision goes in only when they put it in; it stands down when a person scribes and pauses when someone says
 * "off the record". Others in the group see what it wrote and get no controls. Each test makes its own ontology and
 * channel.
 */

const CONTROL = `http://127.0.0.1:${process.env.E2E_IRC_CONTROL_PORT ?? 8804}`;
const json = async (r: Awaited<ReturnType<Page['request']['get']>>) => {
  expect(r.ok(), `${r.url()}: ${r.status()} ${await r.text()}`).toBeTruthy();
  return await r.json();
};
const say = async (page: Page, channel: string, nick: string, text: string) => json(await page.request.post(`${CONTROL}/say`, { data: { channel, nick, text } }));
type IrcState = { clients: { nick: string; channels: string[] }[]; said: { nick: string; channel: string; text: string }[] };
const wrote = async (page: Page, channel: string) => ((await json(await page.request.get(`${CONTROL}/state`))) as IrcState).said.filter((s) => s.nick.startsWith('concord') && s.channel === channel).map((s) => s.text);

/** An owner's own ontology with its channel set, a simulated call kept open, and a member in their own browser. */
async function group(page: Page, browser: Browser, lines: { speaker: string; text: string }[], delayMs = 1500) {
  const u = uniq().replace(/[^a-z0-9]/g, '');
  const channel = `#port-${u}`.slice(0, 40);
  await signIn(page, { name: `Ada Quill ${u.toUpperCase()}` });
  const o = (await json(await page.request.post('/api/ontologies', { data: { title: `Port ${u}`, prefix: `s${u}`, description: 'Port data.', governanceTemplate: 'steward-led' } }))) as { id: string };
  await json(await page.request.patch(`/api/ontologies/${o.id}`, { data: { ircChannel: channel } }));
  const invite = await json(await page.request.post(`/api/ontologies/${o.id}/invites`, { data: { roles: ['member'] } }));
  const secret = /\/join\/([^"/]+)/.exec(JSON.stringify(invite))![1];
  const context = await browser.newContext();
  await returningVisitor(context);
  const member = await context.newPage();
  await signIn(member, { name: `Mo ${u.toUpperCase()}` });
  await json(await member.request.post(`/api/invites/${secret}/accept`, { data: {} }));
  const m = (await json(await page.request.post(`/api/ontologies/${o.id}/meetings/simulate`, { data: { title: 'Port weekly', lines, delayMs, keepOpen: true } }))) as { id: string };
  return { id: o.id, mid: m.id, channel, member };
}

async function open(page: Page, id: string, mid: string) {
  await page.goto(`/o/${id}/meetings/${mid}`);
  await settle(page);
  await expect(page.getByRole('heading', { name: 'Port weekly' })).toBeVisible({ timeout: 30_000 });
}

/** Switches writing on through the dialog: nothing starts until the box is ticked. */
async function startWriting(page: Page, channel: string) {
  await page.getByRole('button', { name: `Write the minutes in ${channel}` }).click();
  const dialog = page.getByRole('dialog', { name: `Write the minutes in ${channel}` });
  await expect(dialog).toContainText('W3C channels are public');
  await expect(dialog.getByRole('button', { name: 'Start writing' })).toBeDisabled();
  await dialog.getByRole('checkbox', { name: /I know the channel is public/ }).check();
  await dialog.getByRole('button', { name: 'Start writing' }).click();
  await expect(page.getByTestId('irc-status')).toContainText(`Writing the minutes in ${channel}`, { timeout: 20_000 });
}

const lots = (n: number) => Array.from({ length: n }, (_, i) => ({ speaker: i % 2 ? 'Tom Okafor' : 'Aisha Rahman', text: `Point number ${i} is about berths.` }));

test('an owner has Concord write the minutes: a summary per turn, and a decision only when they put it in', async ({ page, browser }) => {
  const { id, mid, channel, member } = await group(page, browser, [
    { speaker: 'Mei Chen', text: 'Welcome, everyone.' },
    { speaker: 'Aisha Rahman', text: 'We should model a berth as a kind of place.' },
    { speaker: 'Tom Okafor', text: 'The codes come from the port authority list.' },
    { speaker: 'Tom Okafor', text: 'They change every year.' },
    { speaker: 'Aisha Rahman', text: 'Let’s agree to add an expenses flag.' },
    ...lots(20),
  ]);
  await open(page, id, mid);
  await startWriting(page, channel);
  // It says who it is, then scribe+, then a summary per turn: two lines by one speaker are one summary.
  await expect.poll(async () => (await wrote(page, channel)).slice(0, 2), { timeout: 20_000 }).toEqual([expect.stringMatching(/^Concord is taking notes for Ada Quill/), 'scribe+']);
  await expect.poll(async () => await wrote(page, channel), { timeout: 30_000 }).toContain('TomOkafor: says the codes come from the port authority list');
  expect((await wrote(page, channel)).filter((t) => t.startsWith('TomOkafor:'))).toHaveLength(1);
  const card = page.getByRole('region', { name: 'What Concord wrote' });
  await expect(card.getByText('TomOkafor: says the codes come from the port authority list')).toBeVisible({ timeout: 15_000 });

  // It sounds like a decision: nothing RESOLVED until the owner puts it in, then exactly one line.
  const suggestion = page.getByRole('region', { name: 'Sounds like a decision' });
  await expect(suggestion.getByLabel('Decision')).toHaveValue('Add an expenses flag', { timeout: 30_000 });
  expect((await wrote(page, channel)).some((t) => t.startsWith('RESOLVED'))).toBe(false);
  await suggestion.getByRole('button', { name: 'Put in the minutes' }).dblclick();
  await expect.poll(async () => (await wrote(page, channel)).filter((t) => t === 'RESOLVED: Add an expenses flag'), { timeout: 20_000 }).toHaveLength(1);

  // An agenda item taken up is the topic.
  await page.getByLabel('Agenda, one item a line').fill('Berth codes\nExpenses');
  await page.getByRole('button', { name: 'Save the agenda' }).click();
  await page.getByRole('button', { name: 'Take up Expenses' }).click();
  await expect.poll(async () => await wrote(page, channel), { timeout: 20_000 }).toContain('Topic: Expenses');
  await expect(page.getByRole('button', { name: 'Take up Expenses' })).toHaveText('On it');

  // Someone else in the group sees what Concord wrote, and no control.
  await open(member, id, mid);
  await expect(member.getByTestId('irc-status')).toContainText(`Writing the minutes in ${channel}`);
  await expect(member.getByRole('region', { name: 'What Concord wrote' }).getByText('RESOLVED: Add an expenses flag')).toBeVisible({ timeout: 15_000 });
  await expect(member.getByRole('button', { name: /^(Pause|Put in the minutes|Write the minutes in)/ })).toHaveCount(0);
  expect((await member.request.put(`/api/meetings/${mid}/irc`, { data: { mode: 'scribe', acknowledgePublic: true } })).status()).toBe(403);
  expect((await member.request.post(`/api/meetings/${mid}/irc/lines`, { data: { kind: 'decision', text: 'x', clientId: 'm' } })).status()).toBe(403);
  expect((await member.request.post(`/api/meetings/${mid}/irc/pause`)).status()).toBe(403);
  await member.context().close();

  await page.getByRole('button', { name: 'End call and analyse' }).click();
  await expect(page.getByRole('radiogroup', { name: 'Meeting views' })).toBeVisible({ timeout: 45_000 });
  // The decision is in the minutes as put in; Concord's summaries are kept with the call, not in its transcript.
  await expect(page.getByRole('list', { name: 'Decisions in the minutes' }).getByText('Add an expenses flag')).toBeVisible();
  // Nobody typed present+, so the minutes say who took part (the call's speakers), labelled as that, not "present".
  await page.getByRole('button', { name: '3 took part' }).click();
  await expect(page.getByText(': Mei Chen, Aisha Rahman, Tom Okafor')).toBeVisible();
  await page.getByText(/What Concord wrote in #port-/).click();
  await expect(page.getByText('TomOkafor: says the codes come from the port authority list')).toBeVisible();
  await page.getByRole('radio', { name: 'Transcript' }).click();
  await expect(page.getByText('The codes come from the port authority list.')).toBeVisible();
  await expect(page.locator('[id^="line-"]').filter({ hasText: 'says the codes come from' })).toHaveCount(0);
});

test('Concord stands down when a person scribes, and “concord, stop” in the channel stops its notes', async ({ page, browser }) => {
  const { id, mid, channel, member } = await group(page, browser, lots(40), 2500);
  await member.context().close();
  await open(page, id, mid);
  await startWriting(page, channel);
  await expect.poll(async () => (await wrote(page, channel)).some((t) => / says point number/.test(t)), { timeout: 30_000 }).toBe(true);
  await say(page, channel, 'harsh', 'scribe+ harsh');
  await expect(page.getByTestId('irc-status')).toContainText(`harsh is scribing, so Concord is only listening in ${channel}`, { timeout: 15_000 });
  await expect.poll(async () => await wrote(page, channel), { timeout: 15_000 }).toContain('Concord will only listen from here: harsh is scribing.');
  await page.getByRole('button', { name: 'Write again' }).click();
  await expect(page.getByTestId('irc-status')).toContainText(`Writing the minutes in ${channel}`);
  await say(page, channel, 'mei', 'concord, stop');
  await expect(page.getByTestId('irc-status')).toContainText('Paused: Asked to stop by mei in the channel', { timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
  await page.getByRole('button', { name: 'End call and analyse' }).click();
  await expect(page.getByRole('radiogroup', { name: 'Meeting views' })).toBeVisible({ timeout: 45_000 });
});

test('“off the record” said in the call pauses the notes, and what follows it never reaches the channel', async ({ page, browser }) => {
  // The call starts before Concord is asked to write: with "off the record" only the second line, a slow join
  // (a few seconds) found it already said, so it paused before it was ever seen writing. Three lines come first.
  const { id, mid, channel, member } = await group(page, browser, [
    ...lots(3),
    { speaker: 'Aisha Rahman', text: 'We should model a berth as a kind of place.' },
    { speaker: 'Tom Okafor', text: 'This is off the record, but the budget is cut.' },
    { speaker: 'Aisha Rahman', text: 'The secret plan is to merge with the other port.' },
  ], 3000);
  await member.context().close();
  await open(page, id, mid);
  await startWriting(page, channel);
  await expect(page.getByTestId('irc-status')).toContainText('Paused: Tom Okafor said “off the record” in the call', { timeout: 30_000 });
  await expect(page.getByText('The secret plan is to merge with the other port.')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect.poll(async () => await wrote(page, channel), { timeout: 15_000 }).toContain('(Concord is taking notes again.)');
  expect((await wrote(page, channel)).some((t) => /budget|secret/.test(t))).toBe(false);
  await page.getByRole('button', { name: 'End call and analyse' }).click();
  await expect(page.getByRole('radiogroup', { name: 'Meeting views' })).toBeVisible({ timeout: 45_000 });
});
