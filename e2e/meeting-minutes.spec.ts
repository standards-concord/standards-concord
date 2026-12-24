// AUTHORED-BY Claude Opus 5.6
import type { Browser, Page } from '@playwright/test';
import { test, expect, expectNoCrash, returningVisitor, settle, signIn, uniq } from './fixtures';

/**
 * Putting a meeting right after it is uploaded, and what is made from it: minutes are kept whole, a meeting has the
 * day it was held, a line can be corrected or taken out and the meeting deleted, the people quoted learn of it and
 * can take their words back, and a use case can be edited. Each test makes its own ontology.
 */

const MINUTES = `Harbour group
Present: Sam Rivers, Una Lee
Apologies: Mei Chen

Una Lee: Harbour masters keep the berths in a shared spreadsheet.
Everyone wants it to be open.

Decisions:
- A berth has a maximum length.`;

const other = async (browser: Browser) => {
  const context = await browser.newContext();
  await returningVisitor(context);
  return await context.newPage();
};
const json = async (r: Awaited<ReturnType<Page['request']['get']>>) => {
  expect(r.ok(), `${r.url()}: ${r.status()} ${await r.text()}`).toBeTruthy();
  return await r.json();
};

/** An owner's own ontology, and a member of it with their own browser. */
async function group(page: Page, browser: Browser) {
  const u = uniq().replace(/[^a-z0-9]/g, '');
  // Shaped as names are, or a line would not read as somebody speaking.
  const owner = `Una Lee ${u.toUpperCase()}`;
  const member = `Sam Rivers ${u.toUpperCase()}`;
  await signIn(page, { name: owner });
  const o = (await json(await page.request.post('/api/ontologies', { data: { title: `Berths ${u}`, prefix: `m${u}`, description: 'Harbour berths.', governanceTemplate: 'steward-led' } }))) as { id: string };
  const invite = await json(await page.request.post(`/api/ontologies/${o.id}/invites`, { data: { roles: ['member'] } }));
  const secret = /\/join\/([^"/]+)/.exec(JSON.stringify(invite))![1];
  const theirs = await other(browser);
  await signIn(theirs, { name: member });
  await json(await theirs.request.post(`/api/invites/${secret}/accept`, { data: {} }));
  return { id: o.id, owner, member, theirs };
}

const upload = async (page: Page, id: string, title: string, transcript: string) =>
  (await json(await page.request.post(`/api/ontologies/${id}/meetings/upload`, { data: { title, transcript } }))) as { id: string };
const openTranscript = async (page: Page) => {
  const views = page.getByRole('radiogroup', { name: 'Meeting views' });
  await expect(views).toBeVisible({ timeout: 30_000 });
  await views.getByRole('radio', { name: /Transcript/ }).click();
};

test('minutes are kept whole, with the day the meeting was held, and no heading taken for a person', async ({ page, browser }) => {
  // Lines before the first speaker were dropped without a word, "Present" and "Decisions" became participants, and
  // the list gave the day of the upload as the day of the call.
  const { id, theirs } = await group(page, browser);
  await page.goto(`/o/${id}/meetings`);
  await settle(page);
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  const d = page.getByRole('dialog', { name: 'Upload a transcript or minutes' });
  await d.getByLabel('Title').fill('November minutes');
  await d.getByLabel(/Date held/).fill('2026-11-12');
  await d.getByRole('radio', { name: 'Paste text' }).click();
  await d.getByRole('textbox', { name: 'Transcript' }).fill(MINUTES);
  await d.getByRole('button', { name: 'Upload and analyse' }).click();
  await expect(page).toHaveURL(/\/meetings\/[^/]+$/, { timeout: 30_000 });

  await expect(page.getByText('A call with 1 participant (Una Lee)')).toBeVisible({ timeout: 30_000 });
  await openTranscript(page);
  const main = page.getByRole('main');
  for (const line of ['Harbour group', 'Present: Sam Rivers, Una Lee', 'Apologies: Mei Chen', /A berth has a maximum length/]) await expect(main.getByText(line).first()).toBeVisible();
  await expect(main.getByText('12 Nov 2026')).toBeVisible();

  // Another member reads it, and isn't offered what only its uploader and the group's editors may do.
  await theirs.goto(page.url());
  await openTranscript(theirs);
  await expect(theirs.getByText('Apologies: Mei Chen')).toBeVisible();
  for (const name of ['Edit', 'Delete', 'Edit transcript']) await expect(theirs.getByRole('button', { name, exact: true })).toHaveCount(0);

  await page.goto(`/o/${id}/meetings`);
  await expect(page.getByRole('main').getByText(/12 Nov 2026/)).toBeVisible();
  await expectNoCrash(page);
  await theirs.context().close();
});

test('a meeting can be renamed and dated, a line corrected or removed, and the meeting deleted', async ({ page, browser }) => {
  // Nothing about an uploaded meeting could be changed: a confidential line, once uploaded, stayed for good.
  const { id, theirs, owner, member } = await group(page, browser);
  const m = await upload(page, id, 'Untitled document (3)', `${owner}: Harbour masters keep that in a shared spredsheet.\n${member}: Quayside Holdings pays 4,200 a month.\n${owner}: A berth has a maximum length.`);
  const uc = await json(await page.request.post(`/api/meetings/${m.id}/propose`));
  const useCase = uc.useCases[0].id as string;
  await page.goto(`/o/${id}/meetings/${m.id}`);

  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Edit this meeting' });
  await edit.getByLabel('Title').fill('Harbour call');
  await edit.getByLabel('Date held').fill('2026-11-05');
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { name: 'Harbour call' })).toBeVisible();
  await expect(page.getByRole('main').getByText('5 Nov 2026')).toBeVisible();

  await openTranscript(page);
  await page.getByRole('button', { name: 'Edit transcript' }).click();
  await page.getByRole('textbox', { name: 'Line 1', exact: true }).fill('Harbour masters keep that in a shared spreadsheet.');
  await page.getByRole('button', { name: 'Remove line 2' }).click();
  await page.getByRole('button', { name: 'Save 2 changes' }).click();
  const confirm = page.getByRole('dialog', { name: 'Remove 1 line and correct 1 line?' });
  await expect(confirm).toContainText('can’t be brought back');
  await confirm.getByRole('button', { name: 'Remove and save' }).click();
  await expect(confirm).toHaveCount(0);
  await openTranscript(page);
  await expect(page.getByText(/1 line removed by /)).toBeVisible();
  await expect(page.getByText('in a shared spreadsheet')).toBeVisible();
  await expect(page.getByText(/Quayside/)).toHaveCount(0);

  // Nothing another member can read still says it.
  for (const path of [`/api/meetings/${m.id}`, `/api/ontologies/${id}/use-cases`, `/api/activity?ontologyId=${id}`]) expect(await (await theirs.request.get(path)).text(), path).not.toMatch(/Quayside|4,200|Untitled document/);

  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  const gone = page.getByRole('dialog', { name: 'Delete this meeting?' });
  await gone.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('heading', { name: 'Harbour call' })).toBeVisible();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await gone.getByRole('button', { name: 'Delete meeting' }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${id}/meetings$`));
  await expect(page.getByRole('main').getByText('Harbour call')).toHaveCount(0);

  // What was made from it is its author's alone until they have checked it, and says so.
  expect((await theirs.request.get(`/api/use-cases/${useCase}`)).status()).toBe(404);
  await page.goto(`/o/${id}/use-cases/${useCase}`);
  await expect(page.getByText(/Take out anything that came from them before you share it again/)).toBeVisible();
  await expectNoCrash(page);
  await theirs.context().close();
});

test('someone quoted in a use case is told, the author is reminded before it is public, and the words can be withdrawn', async ({ page, browser }) => {
  // A member's words became someone else's use case, could be made public with one click, and they had no say in it.
  const { id, theirs, member } = await group(page, browser);
  const m = await upload(page, id, 'Berth call', `${member}: Which berths near the fuel dock are free tomorrow morning?\n${member}: We need a Berth class with a maximum length.`);
  await page.goto(`/o/${id}/meetings/${m.id}`);
  await page.getByRole('button', { name: 'Turn into use cases' }).click();
  const made = page.getByText(/They quote what people said, so anyone quoted can withdraw their words/);
  await expect(made).toBeVisible({ timeout: 30_000 });
  const list = (await json(await page.request.get(`/api/ontologies/${id}/use-cases`))) as { id: string }[];
  const url = `/o/${id}/use-cases/${list[0].id}`;

  await page.goto(url);
  await expect(page.getByTestId('quoting')).toContainText(`It quotes ${member}, from a meeting.`);
  await page.getByRole('radio', { name: /Public/ }).click();
  const share = page.getByRole('dialog', { name: 'Make this use case public?' });
  await expect(share).toContainText(`It quotes ${member}`);
  await expect(share.getByRole('button', { name: 'Use an anonymised version' })).toBeVisible();
  await share.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('radio', { name: /Working group/ })).toHaveAttribute('aria-checked', 'true');
  // The version without names is offered from here, though the group already sees the original.
  await page.getByRole('radio', { name: /Public/ }).click();
  await share.getByRole('button', { name: 'Use an anonymised version' }).click();
  await expect(page.getByRole('region', { name: 'Anonymised version' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Anonymised version' })).not.toContainText(member);

  await theirs.goto(`/o/${id}/use-cases`);
  await expect(theirs.getByText('Quotes you')).toBeVisible();
  await theirs.goto(url);
  await expect(theirs.getByText('This use case quotes you.')).toBeVisible();
  await theirs.getByRole('button', { name: 'Withdraw your words' }).click();
  await theirs.getByRole('dialog', { name: 'Withdraw your words?' }).getByRole('button', { name: 'Withdraw' }).click();
  await expect(theirs).toHaveURL(new RegExp(`/o/${id}/use-cases$`));
  await expect(theirs.getByText('Quotes you')).toHaveCount(0);

  await page.goto(url);
  await expect(page.getByText(`${member} withdrew the words this use case quotes`)).toBeVisible();
  await expect(page.getByRole('radiogroup', { name: 'Who can see this use case?' })).toHaveCount(0);
  await expectNoCrash(page);
  await theirs.context().close();
});

test('the author of a finished use case can edit its answers and add a question; others can’t', async ({ page, browser }) => {
  // A finished use case was fixed: a wrong answer, or a question thought of later, meant starting again.
  const { id, theirs } = await group(page, browser);
  const s = await json(await page.request.post(`/api/ontologies/${id}/interviews`, { data: {} }));
  const url = `/o/${id}/use-cases/${s.useCaseId}`;
  await json(await page.request.patch(`/api/use-cases/${s.useCaseId}`, { data: { sections: { name: 'Find a free bert', goal: 'See which berths are free' } } }));
  await page.goto(`/o/${id}/interview/${s.id}`);

  // Finishing with no questions says why they matter first.
  await page.getByRole('button', { name: 'Finish' }).click();
  const warn = page.getByRole('dialog', { name: 'Finish without any questions?' });
  await warn.getByRole('button', { name: 'Keep going' }).click();
  await expect(page.getByRole('textbox', { name: /Type your answer/ })).toBeVisible();
  await page.getByRole('button', { name: 'Finish' }).click();
  await warn.getByRole('button', { name: 'Finish anyway' }).click();
  await expect(page.getByRole('heading', { name: 'What happens to this use case?' })).toBeVisible({ timeout: 30_000 });

  await json(await page.request.post(`/api/use-cases/${s.useCaseId}/visibility`, { data: { visibility: 'public' } }));
  const cr = await json(await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'Add berths', naturalLanguage: 'Add a Berth class', useCaseIds: [s.useCaseId] } }));
  await page.goto(url);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const form = page.getByRole('form', { name: 'Edit this use case' });
  // What happens to a change drafted from it is said here.
  await expect(form.getByRole('note')).toContainText(`#${cr.number} was drafted from this use case and won’t change with it.`);
  await form.getByLabel('Title').fill('Find a free berth');
  await form.getByRole('button', { name: 'Add a question' }).click();
  await form.getByLabel('Question 1').fill('Which berths are free tomorrow?');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Find a free berth' })).toBeVisible();
  await expect(page.getByText('Which berths are free tomorrow?').first()).toBeVisible();

  await theirs.goto(url);
  await expect(theirs.getByRole('heading', { name: 'Find a free berth' })).toBeVisible();
  await expect(theirs.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
  await expectNoCrash(page);
  await theirs.context().close();
});

test('a use case whose changes are released isn’t called covered until someone has checked', async ({ page, request }) => {
  // The 1.0.0 document claimed a use case was covered because a change citing it had shipped.
  const all = (await (await request.get('/api/ontologies')).json()) as { id: string; demo?: boolean }[];
  const demo = all.find((o) => o.demo)!;
  await signIn(page, { name: `Reader ${uniq()}`, role: 'contributor' });
  await page.goto(`/o/${demo.id}/requirements/1.0.0`);
  await settle(page);
  await expect(page.getByText(/^Covered means that every question a use case asks passes its test, or an editor confirmed it\./)).toBeVisible();
  await expect(page.getByText(/^Covered: /).first()).toBeVisible();
  await expectNoCrash(page);
});
