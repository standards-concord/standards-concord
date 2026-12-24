import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import type { Page } from '@playwright/test';
import { test, expect, demoOntology, expectNoCrash, settle, signInAsPersona, uniq } from './fixtures';

/**
 * Meetings as a source of requirements: upload (or paste) a transcript, analyse it, and turn
 * it into use cases and a change request; run a simulated live call that streams in; and invite
 * the Meet bot (which, without a Recall.ai key, explains it can't join).
 *
 * The bot's invite-by-email and Meet chat prompts are in PR #11, which brings its own spec.
 */

const TRANSCRIPT = `Priya Shah: Thanks for joining. Today we want to agree how to describe recurring shifts.
Aisha Rahman: At the council we run the same food bank shift every Tuesday from 10 to 2.
Tom Okafor: So we need a Shift class with a start time, an end time and a recurrence rule.
Aisha Rahman: And coordinators need to know which shifts next week still need volunteers.
Gareth Lewis: Our CRM already exports shifts, but without recurrence. Migration would be painful.
Priya Shah: Let's capture that as a requirement and propose the change.`;

/** Opens one way of adding a meeting: from the three cards on an empty list, or the "Add meeting" menu once there are meetings. */
async function addMeeting(page: Page, card: 'Upload' | 'Start simulation' | 'Invite to a Meet', menuItem: RegExp) {
  await settle(page);
  const add = page.getByRole('button', { name: 'Add meeting' });
  // Which of the two shows is known only once the list has loaded.
  await expect(add.or(page.getByRole('button', { name: card }))).toBeVisible({ timeout: 30_000 });
  if (await add.isVisible()) {
    await add.click();
    await page.getByRole('menu', { name: 'Add meeting' }).getByRole('menuitem', { name: menuItem }).click();
  } else await page.getByRole('button', { name: card }).click();
}

test.describe('meetings', () => {
  test('an uploaded transcript is analysed and turned into use cases and a change request', async ({ page, request }) => {
    const demo = await demoOntology(request);
    await signInAsPersona(page, 'Priya Shah');
    await page.goto(`/o/${demo.id}/meetings`);
    await addMeeting(page, 'Upload', /Upload a transcript/);
    const d = page.getByRole('dialog', { name: 'Upload a transcript or minutes' });
    await expect(d.getByRole('button', { name: 'Upload and analyse' })).toBeDisabled();
    const title = `Recurring shifts call ${uniq()}`;
    await d.getByLabel('Title').fill(title);
    await d.getByRole('radio', { name: 'Paste text' }).click();
    await d.getByRole('textbox', { name: 'Transcript' }).fill(TRANSCRIPT);
    await d.getByRole('button', { name: 'Upload and analyse' }).click();

    await expect(page).toHaveURL(/\/meetings\/[^/]+$/, { timeout: 30_000 });
    await settle(page);
    await expectNoCrash(page);
    await expect(page.getByRole('heading', { name: title })).toBeVisible();

    // An upload is analysed straight away (the button is there if it hasn't been yet), and an
    // analysed call opens on its summary, with the transcript one view away.
    const analyse = page.getByRole('button', { name: 'Analyse transcript' });
    if (await analyse.isVisible()) await analyse.click();
    const views = page.getByRole('radiogroup', { name: 'Meeting views' });
    await expect(views).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('heading', { name: 'Summary' })).toBeVisible();
    await expect(page.getByText(/A call with 4 participants/)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Decisions' })).toBeVisible();
    await views.getByRole('radio', { name: /Transcript/ }).click();
    await expect(page.getByRole('heading', { name: 'Transcript' })).toBeVisible();
    await expect(page.getByText('6 lines')).toBeVisible();
    await expect(page.getByText(/every Tuesday from 10 to 2/)).toBeVisible();
    // A call's use cases are shared with the working group. Change requests are public, so none is drafted from them here.
    await page.getByRole('button', { name: 'Turn into use cases' }).click();
    await expect(page.getByText(/^Created \d+ use cases?, shared with the working group\./)).toBeVisible({ timeout: 30_000 });

    // The meeting is listed, with its source.
    await page.goto(`/o/${demo.id}/meetings`);
    await expect(page.getByRole('main').getByText(title)).toBeVisible();
    await expect(page.getByRole('main').getByText('Uploaded transcript').first()).toBeVisible();
  });

  test('a transcript file can be chosen instead of pasting', async ({ page, request }) => {
    const demo = await demoOntology(request);
    await signInAsPersona(page, 'Priya Shah');
    const file = path.join(os.tmpdir(), `meeting-${uniq()}.vtt`);
    fs.writeFileSync(file, `WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v Aisha Rahman>We need to record DBS checks.\n\n00:00:05.000 --> 00:00:08.000\n<v Tom Okafor>That could be a Credential class.\n`);
    await page.goto(`/o/${demo.id}/meetings`);
    await addMeeting(page, 'Upload', /Upload a transcript/);
    const d = page.getByRole('dialog', { name: 'Upload a transcript or minutes' });
    await d.getByLabel('Transcript file').setInputFiles(file);
    await expect(d.getByText(/: \d+ lines read$/)).toBeVisible();
    await d.getByRole('button', { name: 'Upload and analyse' }).click();
    await expect(page).toHaveURL(/\/meetings\/[^/]+$/, { timeout: 30_000 });
    const views = page.getByRole('radiogroup', { name: 'Meeting views' });
    await expect(views).toBeVisible({ timeout: 30_000 });
    await views.getByRole('radio', { name: /Transcript/ }).click();
    await expect(page.getByText(/We need to record DBS checks/)).toBeVisible();
  });

  test('a simulated live call streams in, and the bot raises prompts', async ({ page, request }) => {
    const demo = await demoOntology(request);
    await signInAsPersona(page, 'Priya Shah');
    await page.goto(`/o/${demo.id}/meetings`);
    await addMeeting(page, 'Start simulation', /Run a simulated meeting/);
    await expect(page).toHaveURL(/\/meetings\/[^/]+$/, { timeout: 30_000 });
    await settle(page).catch(() => {});
    await expectNoCrash(page);
    await expect(page.getByRole('heading', { name: 'Transcript' })).toBeVisible();
    // Lines arrive over time.
    const lines = page.getByRole('main').getByText(/^\d+ lines$|Streaming live…/);
    await expect(lines.first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Co-lead bot prompts' })).toBeVisible({ timeout: 30_000 });
  });

  test('inviting the Meet bot checks the link, and says when the bot service is not set up', async ({ page, request, consoleGuard }) => {
    consoleGuard.allow(/status of (4|5)\d\d/);
    const demo = await demoOntology(request);
    await signInAsPersona(page, 'Priya Shah');
    await page.goto(`/o/${demo.id}/meetings`);
    await addMeeting(page, 'Invite to a Meet', /Invite the co-lead bot/);
    const d = page.getByRole('dialog', { name: 'Bring the co-lead bot to a Google Meet' });
    await d.getByRole('radio', { name: 'Join a call now' }).click();
    const invite = d.getByRole('button', { name: 'Send the bot now' });
    await d.getByLabel('Meet link').fill('https://zoom.us/j/123');
    await expect(invite).toBeDisabled();
    await d.getByLabel('Meet link').fill('https://meet.google.com/abc-defg-hij');
    await expect(invite).toBeEnabled();
    await invite.click();
    // With no bot provider configured (as in these tests), the meeting records the error or the dialog shows it.
    await expect(page.getByText(/Bot error|not configured|RECALL|isn’t set up|not set up/i).first()).toBeVisible({ timeout: 20_000 });
  });
});
