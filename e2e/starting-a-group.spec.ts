// AUTHORED-BY Claude Opus 5.6
import type { Page } from '@playwright/test';
import { test, expect, settle, signIn, uniq } from './fixtures';

/** What someone setting up a real group reads: how to begin, which rules suit them, and what those rules really do. */

test('the signed-out home page tells someone starting a group what to do, and why a link needs sign-in', async ({ page }) => {
  // It only offered the demo, and said nothing about why an invitation or the validator had led here.
  await page.goto('/');
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByText('Starting a working group? Sign in, then choose New ontology.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Guide to running a group' })).toHaveAttribute('href', /\/docs\/running-a-group\.md$/);
  await page.goto('/login?next=%2Fjoin%2Fabc');
  await expect(page.getByText('Sign in to accept your invitation.')).toBeVisible();
  await page.goto('/o/volunteering/validate?version=1.0.0');
  await expect(page.getByText('Sign in to check a file against this standard.')).toBeVisible();
  await page.goto('/def/volunteering/1.0.0');
  await expect(page.locator('#validate')).toContainText('upload a file in the validator (you need to sign in).');
});

const dialog = (page: Page) => page.getByRole('dialog', { name: 'New ontology' });

test('each policy says whom it suits and which is the default, before one is chosen', async ({ page }) => {
  // The options were bare names under one called "Default".
  await signIn(page, { name: `Policy chooser ${uniq()}`, role: 'steward' });
  await page.goto('/');
  await page.getByRole('button', { name: 'New ontology' }).click();
  const policy = dialog(page).getByLabel('Governance policy');
  await expect(policy).toHaveValue('steward-led');
  const groups = await policy.locator('optgroup').evaluateAll((all) => all.map((g) => `${(g as HTMLOptGroupElement).label}: ${g.textContent}`));
  expect(groups).toContain('A small team with early drafts (the default): Steward-led');
  expect(groups).toContain('One person: Solo maintainer');
  // One added to the server without a line saying whom it suits would be "Other".
  expect(groups.join()).not.toContain('Other');
  // What it means is right under it, not below the next question.
  await policy.selectOption({ label: 'Solo maintainer' });
  const about = dialog(page).getByText(/^For an ontology one person looks after/);
  await expect(about).toBeVisible();
  expect((await about.boundingBox())!.y).toBeLessThan((await dialog(page).getByTestId('credit-creator').boundingBox())!.y);
});

for (const width of [1400, 390])
  test(`a file that can’t be used says so where it is seen without scrolling at ${width}px`, async ({ page, consoleGuard }) => {
    // The message was the last thing in the long form, far below the button that had been pressed.
    consoleGuard.allow(/status of 4\d\d/);
    await page.setViewportSize({ width, height: 800 });
    await signIn(page, { name: `Faulty file ${uniq()}`, role: 'steward' });
    await page.goto('/');
    await page.getByRole('button', { name: 'New ontology' }).click();
    const d = dialog(page);
    await d.getByLabel('Title').fill(`Faulty ${uniq()}`);
    await d.getByLabel('Description').fill('A file with a prefix missing.');
    await d.getByLabel('Start from an ontology I already have').check();
    await d.getByLabel('Or paste it here').fill('<https://example.org/x> a owl:Ontology .');
    await d.getByLabel('Title').scrollIntoViewIfNeeded();
    await d.getByRole('button', { name: 'Create ontology' }).click();
    await expect(d.getByRole('alert')).toContainText('owl:');
    await expect(d.getByRole('alert')).toBeInViewport();
    await expect(d.getByRole('button', { name: 'Create ontology' })).toBeInViewport();
  });

test('release rules without a vote say a steward or owner publishes, as the release page does', async ({ page }) => {
  // They promised sign-offs, days open for comment and automatic publishing. None of it applies to a release without a vote.
  await signIn(page, { name: `Release rules ${uniq()}`, role: 'steward' });
  const post = async (url: string, data: object = {}) => {
    const r = await page.request.post(url, { data });
    expect(r.ok(), `${url}: ${await r.text()}`).toBeTruthy();
    return r.json();
  };
  const o = await post('/api/ontologies', { title: `Release rules ${uniq()}`, prefix: `rr${uniq()}`, description: 'What a release needs.', governanceTemplate: 'solo-maintainer' });
  const policy = structuredClone(o.governance);
  policy.automation.autoDraftRelease = false;
  policy.changes.minor = { ...policy.changes.minor, autoMerge: true, reviewPeriodDays: 0 };
  policy.releases.minor = { ...policy.releases.minor, approverRoles: ['steward'], minApprovals: 1, reviewPeriodDays: 3, lazyConsensus: true, autoMerge: true };
  policy.releases.major = { ...policy.releases.major, vote: { voterRoles: ['owner'], quorum: 0.5, threshold: 0.5, durationDays: 5 } };
  expect((await page.request.put(`/api/ontologies/${o.id}/governance`, { data: { policy } })).ok()).toBeTruthy();
  await page.goto(`/o/${o.id}/governance`);
  const rules = page.getByRole('list', { name: 'What each kind of release needs' }).getByRole('listitem');
  await expect(rules.nth(1)).toContainText('a Steward or Owner publishes it when it is ready, with no vote or waiting period');
  await expect(rules.nth(1)).not.toContainText(/sign-off|open for comment|automatically|nobody objects/);
  // A tie passes at 50%, and the rule used to leave that to be discovered.
  await expect(rules.nth(2)).toContainText('a vote (at least half in favour, so a tie passes, 50% turnout)');

  const word = `Plot${uniq()}`;
  const c = await post(`/api/ontologies/${o.id}/change-requests`, { title: `Add ${word}`, description: 'Why.', submit: true, ops: [{ op: 'addClass', localName: word, label: word.toLowerCase(), definition: 'A piece of ground someone looks after.' }] });
  await post(`/api/change-requests/${c.id}/reviews`, { decision: 'approve', round: 1 });
  const r = await post(`/api/ontologies/${o.id}/releases`);
  expect(r.status).toBe('draft');
  await page.goto(`/o/${o.id}/releases/${r.id}`);
  await page.getByRole('button', { name: 'Approval details' }).click();
  await expect(page.getByText('There is no vote or waiting period. A Steward or Owner publishes it when it is ready.')).toBeVisible();
  await settle(page);
  await expect(page.getByText(/^Review period/)).toHaveCount(0);
  await expect(page.getByText('Approvals', { exact: true })).toHaveCount(0);
});
