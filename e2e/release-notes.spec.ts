import type { APIResponse } from '@playwright/test';
import { test, expect, settle, signIn, uniq } from './fixtures';

const json = async (res: APIResponse) => {
  expect(res.ok(), await res.text()).toBeTruthy();
  return res.json();
};
const def = (label: string) => `Something people on a dig call ${label}.`;

// The notes used to stop at six lines of change language for each request, so a removed term could go unsaid, and the
// migration script they promised had no address.
test('release notes put what breaks first, in plain sentences, with the migration script to download', async ({ page, browser }) => {
  test.slow();
  await signIn(page, { name: `Notes steward ${uniq()}`, role: 'steward' });
  const o = await json(await page.request.post('/api/ontologies', { data: { title: `Dig records ${uniq()}`, prefix: 'dig', description: 'Digs and plots.', governanceTemplate: 'steward-led' } }));
  const policy = o.governance;
  for (const level of ['patch', 'minor', 'major']) {
    Object.assign(policy.changes[level], { minApprovals: 1, reviewPeriodDays: 0, autoMerge: false, vote: undefined, selfApproval: true });
    Object.assign(policy.releases[level], { vote: undefined, autoMerge: false });
  }
  policy.automation.autoDraftRelease = false;
  await json(await page.request.put(`/api/ontologies/${o.id}/governance`, { data: { policy } }));
  const merge = async (title: string, ops: unknown[]) => {
    const cr = await json(await page.request.post(`/api/ontologies/${o.id}/change-requests`, { data: { title, submit: true, ops } }));
    await json(await page.request.post(`/api/change-requests/${cr.id}/reviews`, { data: { decision: 'approve', round: cr.round } }));
    expect((await json(await page.request.post(`/api/change-requests/${cr.id}/merge`))).status).toBe('merged');
  };
  await merge('First terms', [
    ...['Plot', 'Patrol', 'Trench'].map((n) => ({ op: 'addClass', localName: n, label: n.toLowerCase(), definition: def(n.toLowerCase()) })),
    { op: 'addDatatypeProperty', localName: 'plotName', label: 'plot name', definition: def('a plot name'), domain: [`${o.namespace}Plot`], range: ['http://www.w3.org/2001/XMLSchema#string'] },
  ]);
  const first = await json(await page.request.post(`/api/ontologies/${o.id}/releases`, { data: {} }));
  await json(await page.request.post(`/api/releases/${first.id}/publish`, { data: {} }));

  await merge('Tidy up the terms', [
    ...[1, 2, 3, 4, 5, 6, 7].map((n) => ({ op: 'addClass', localName: `Find${n}`, label: `find type ${n}`, definition: def(`find type ${n}`) })),
    { op: 'addRestriction', classIri: `${o.namespace}Plot`, restriction: { property: `${o.namespace}plotName`, kind: 'min', cardinality: 1 } },
    { op: 'deprecateTerm', iri: `${o.namespace}Trench`, reason: 'Use plot instead', replacedBy: `${o.namespace}Plot` },
    { op: 'removeTerm', iri: `${o.namespace}Patrol` },
  ]);
  await page.goto(`/o/${o.id}/releases`);
  await page.getByRole('button', { name: 'Draft release', exact: true }).first().click();
  await page.getByRole('dialog', { name: 'Draft a release' }).getByRole('button', { name: 'Draft v1.0.0' }).click();
  await expect(page).toHaveURL(/\/releases\/rel_/);
  await settle(page);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: 'What can break existing data' })).toBeVisible();
  const text = (await main.innerText()).replace(/\s+/g, ' ');
  const at = ['Remove term patrol. Breaking: data using this term will no longer validate.', 'Add restriction to plot. plot name min 1.', 'Terms no longer recommended', 'Deprecate trench. Use plot instead. Replaced by plot.', 'New terms and rules', 'Add class find type 7.'].map((s) => {
    expect(text).toContain(s);
    return text.indexOf(s);
  });
  expect(at).toEqual([...at].sort((a, b) => a - b));
  expect(text).not.toContain('KGCL');

  await page.getByRole('button', { name: 'Publish v1.0.0' }).click();
  const script = page.getByRole('link', { name: 'Migration script (migration.rq)' });
  await expect(script).toBeVisible({ timeout: 30_000 });

  // Anyone reading the public page gets the same notes and can download the script, without an account.
  const context = await browser.newContext();
  const visitor = await context.newPage();
  await visitor.goto(`/def/${o.slug}/1.0.0#tab-changes`);
  await expect(visitor.getByRole('heading', { name: 'What changed in 1.0.0' })).toBeVisible();
  await expect(visitor.locator('#tab-changes')).toContainText('Remove term patrol.');
  const [download] = await Promise.all([visitor.waitForEvent('download'), visitor.getByRole('link', { name: 'Migration script (migration.rq)' }).click()]);
  expect(download.suggestedFilename()).toBe(`${o.slug}-1.0.0-migration.rq`);
  await context.close();
});
