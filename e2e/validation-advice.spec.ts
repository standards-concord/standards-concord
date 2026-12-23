import type { GovernancePolicy } from '../packages/shared/src/index';
import { test, expect, settle, signIn, uniq } from './fixtures';

test('a group that treats validation as advice can approve and merge a change with failing checks', async ({ page }) => {
  // Merging ignored the policy's switch: the approved change was sent back to "needs work" every time, for good.
  await signIn(page, { name: `Relaxed steward ${uniq()}` });
  const made = await page.request.post('/api/ontologies', { data: { title: `Relaxed ${uniq()}`, prefix: 'rx', description: 'Validation is advice here.', governanceTemplate: 'steward-led' } });
  const o = (await made.json()) as { id: string; governance: GovernancePolicy };
  const policy = o.governance;
  policy.requireValidation = false;
  policy.automation.autoDraftRelease = false;
  for (const rule of Object.values(policy.changes)) Object.assign(rule, { minApprovals: 1, reviewPeriodDays: 0, autoMerge: false, lazyConsensus: false, selfApproval: true, vote: undefined });
  expect((await page.request.put(`/api/ontologies/${o.id}/governance`, { data: { policy } })).ok()).toBeTruthy();
  // Two classes with one label: the edits apply, but the checks report an error.
  const ops = ['Shift', 'Duty'].map((localName) => ({ op: 'addClass', localName, label: 'shift', definition: `What the group means by ${localName}.` }));
  const proposed = await page.request.post(`/api/ontologies/${o.id}/change-requests`, { data: { title: 'Two words for one thing', description: 'As the group wants it.', kind: 'feature', ops, submit: true } });
  expect(proposed.ok(), await proposed.text()).toBeTruthy();
  const cr = (await proposed.json()) as { id: string };

  await page.goto(`/o/${o.id}/changes/${cr.id}`);
  await settle(page);
  await page.getByRole('button', { name: 'Approve', exact: true }).first().click();
  await page.getByRole('button', { name: 'Merge into working draft' }).click();
  await expect(page.getByRole('button', { name: 'Merge into working draft' })).toHaveCount(0);
  await expect.poll(async () => ((await (await page.request.get(`/api/change-requests/${cr.id}`)).json()) as { status: string }).status).toBe('merged');
  await page.goto(`/o/${o.id}/browse`);
  await expect(page.getByRole('tree', { name: /Classes/ }).getByRole('treeitem', { name: /^shift\b/ }).first()).toBeVisible();
});
