import AxeBuilder from '@axe-core/playwright';
import { test, expect, settle, signIn, uniq } from './fixtures';

// The policy page said a veto role "can block" a release, but nobody had a way to: a No was one vote among the rest,
// and a release with no vote rule went out whenever a steward pressed Publish.
test('someone with a veto stops a release with a reason, which holds until they lift it', async ({ page, consoleGuard }) => {
  consoleGuard.allow(/409/); // drafting the vetoed changes again, on purpose
  const as = async (name: string) => {
    const { user } = await signIn(page, { name: `${name} ${uniq()}`, role: 'contributor' });
    return { ...user, cookies: (await page.context().cookies()).filter((c) => c.name === 'concord_session') };
  };
  const steward = await as('Steward');
  const oversight = await as('Overseer');
  const owner = await as('Owner');
  const post = async (url: string, data: object) => {
    const r = await page.request.post(url, { data });
    expect(r.ok(), await r.text()).toBeTruthy();
    return r.json();
  };
  const o = await post('/api/ontologies', { title: `Vetoes ${uniq()}`, prefix: 'vt', description: 'A group with oversight.', governanceTemplate: 'solo-maintainer' });
  const policy = { ...o.governance, odiPrivilege: 'veto', automation: { ...o.governance.automation, autoDraftRelease: false } };
  for (const rule of Object.values(policy.releases) as { vetoRoles: string[] }[]) rule.vetoRoles = [];
  expect((await page.request.put(`/api/ontologies/${o.id}/governance`, { data: { policy } })).ok()).toBeTruthy();
  for (const [who, role] of [[steward, 'steward'], [oversight, 'odi']] as const)
    expect((await page.request.put(`/api/ontologies/${o.id}/members/${who.id}`, { data: { roles: [role] } })).ok()).toBeTruthy();
  const cr = await post(`/api/ontologies/${o.id}/change-requests`, { title: 'Add Shift', description: 'Why.', submit: true, ops: [{ op: 'addClass', localName: 'Shift', label: 'shift', definition: 'A period of work.' }] });
  await post(`/api/change-requests/${cr.id}/reviews`, { decision: 'approve', round: 1 });
  const r = await post(`/api/ontologies/${o.id}/releases`, {});
  const back = async (who: { cookies: typeof owner.cookies }, path = `/o/${o.id}/releases/${r.id}`) => {
    await page.context().addCookies(who.cookies);
    await page.goto(path);
    await settle(page);
  };

  const draftAgain = async () => {
    await page.getByRole('button', { name: 'Draft release' }).click();
    await page.getByRole('dialog', { name: 'Draft a release' }).getByRole('button', { name: /^Draft v/ }).click();
  };

  // A steward publishes, and has no veto here.
  await back(steward);
  await expect(page.getByRole('button', { name: `Publish v${r.version}` })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Veto this release' })).toHaveCount(0);

  await back(oversight);
  await page.getByRole('button', { name: 'Veto this release' }).click();
  const dialog = page.getByRole('dialog', { name: `Veto v${r.version}?` });
  await expect(dialog.getByRole('button', { name: 'Veto the release' })).toBeDisabled();
  await dialog.getByLabel('Why?').fill('Shift must cover overnight work.');
  expect((await new AxeBuilder({ page }).include('[role=dialog]').analyze()).violations).toEqual([]);
  await dialog.getByRole('button', { name: 'Veto the release' }).click();
  const note = page.getByTestId('release-veto');
  await expect(note).toContainText(`${oversight.name} vetoed this release`);
  await expect(note).toContainText('Shift must cover overnight work.');
  await expect(page.getByTestId('approval-record')).toContainText(`Vetoed by ${oversight.name}`);

  // The steward sees who and why, and can't put the same changes out again.
  await back(steward);
  await expect(note).toContainText('The same changes can’t be released while the veto stands.');
  await expect(note.getByRole('button')).toHaveCount(0);
  const again = await page.request.post(`/api/ontologies/${o.id}/releases`, { data: {} });
  expect(again.status()).toBe(409);
  await page.goto(`/o/${o.id}/releases`);
  await settle(page);
  await draftAgain();
  await expect(page.getByText(`${oversight.name} vetoed release`)).toBeVisible();

  await back(oversight);
  await note.getByRole('button', { name: 'Lift the veto' }).click();
  await expect(note).toContainText('The veto was lifted on');
  await back(steward, `/o/${o.id}/releases`);
  await draftAgain();
  await expect(page.getByText(`${oversight.name} vetoed release`)).toHaveCount(0);
  await expect.poll(async () => ((await (await page.request.get(`/api/ontologies/${o.id}/releases`)).json()) as { status: string }[]).filter((x) => x.status === 'draft').length).toBe(1);
});
