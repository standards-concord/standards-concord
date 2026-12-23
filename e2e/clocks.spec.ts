// AUTHORED-BY Claude Opus 5.6
import type { OntologyProject } from '@concord/shared';
import { test, expect, demoOntology, settle, signIn, signInAsPersona, uniq } from './fixtures';

/**
 * Each ontology has its own clock. One clock used to serve the whole site, so anyone fast-forwarding the demo ended
 * every other group's review periods and votes, and dated their releases in the future.
 */
const chip = /^Simulated clock/;

test('fast-forwarding the demo moves the demo only, and a group’s own clock moves only that group', async ({ page, browser }) => {
  const demo = await demoOntology(page.request);
  await signIn(page, { name: `Clock owner ${uniq()}`, role: 'steward' });
  const made = await page.request.post('/api/ontologies', { data: { title: `Own clock ${uniq()}`, description: 'A group with its own clock.', prefix: `oc${uniq()}` } });
  const mine = (await made.json()) as OntologyProject;
  const created = await page.request.post(`/api/ontologies/${mine.id}/change-requests`, {
    data: { title: 'Add Rota', description: 'Who is on duty.', kind: 'feature', submit: true, ops: [{ op: 'addClass', localName: 'Rota', label: 'Rota', definition: 'A list of who is on duty when.' }] },
  });
  expect(created.status(), await created.text()).toBe(201);
  const change = `/o/${mine.id}/changes/${(await created.json()).id}`;

  // Someone else fast-forwards the demo, on the demo's own pages.
  const other = await browser.newPage();
  await signInAsPersona(other, 'Mei Chen');
  await other.goto(`/o/${demo.id}`);
  const demoClock = other.getByRole('button', { name: chip });
  await demoClock.click();
  await expect(other.getByText('Everyone trying the demo shares it.')).toBeVisible();
  const before = await demoClock.innerText();
  await other.getByRole('button', { name: '7 days', exact: true }).click();
  await expect(demoClock).not.toHaveText(before);

  // This group's review period is untouched, and its clock still shows today.
  await page.goto(change);
  await settle(page);
  await expect(page.getByText(/Review period: open for comment until/)).toBeVisible();
  const clock = page.getByRole('button', { name: chip });
  await expect(clock).toBeVisible();
  await expect(clock).not.toContainText('+');

  // Its owner can move it, and that ends the review period here.
  await clock.click();
  await page.getByRole('button', { name: '7 days', exact: true }).click();
  await expect(clock).toContainText('(+7d)');
  await page.reload();
  await settle(page);
  await expect(clock).toContainText('(+7d)');
  await expect(page.getByText(/Review period: open for comment until/)).toHaveCount(0);

  // Someone who doesn't run the group sees that it was moved, and can't move it.
  await other.goto(change);
  await settle(other);
  await other.getByRole('button', { name: 'Simulated clock', exact: false }).click();
  await expect(other.getByText(/Its owner or a steward has fast-forwarded it/)).toBeVisible();
  await expect(other.getByRole('button', { name: '7 days', exact: true })).toHaveCount(0);
  expect((await other.request.post('/api/simulation/clock', { data: { advanceDays: 1, ontologyId: mine.id } })).status()).toBe(403);

  // The guide moves the demo's clock from any page, and shows the time it now says there.
  await other.goto('/alpha');
  await settle(other);
  const simulated = other.getByText(/^Simulated time: .*, in the demo$/);
  if (!(await simulated.isVisible())) await other.getByTitle('Simulate the others').click();
  const shown = await simulated.innerText();
  await other.getByRole('button', { name: '+1 day', exact: true }).click();
  await expect(simulated).not.toHaveText(shown);
  const { clockOffsetMs } = await (await other.request.get(`/api/ontologies/${demo.id}`)).json();
  const day = new Date(Date.now() + clockOffsetMs).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  await expect(simulated).toContainText(day);

  // Pages about no single ontology have no clock to show.
  await other.goto('/');
  await settle(other);
  await expect(other.getByRole('button', { name: chip })).toHaveCount(0);
  await other.close();
});
