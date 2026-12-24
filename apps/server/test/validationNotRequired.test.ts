import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { ChangeOp, OntologyProject, User } from '@concord/shared';
import { put } from '../src/db.js';
import { addReview, approvalHolds, createChangeRequest, detail, getCR, merge, tick } from '../src/services/changeRequests.js';
import { createProject, updateProject } from '../src/services/ontologies.js';
import { ontologyStore } from '../src/services/ontologyStore.js';
import { createUser } from '../src/services/users.js';

/**
 * A policy can say that validation needn't pass (requireValidation: false). The merge used to ignore that: a change
 * approved with failing checks was sent back to needs-work each time it was merged, went back to review and approval by
 * itself, and never landed. A change that can't be applied, or couldn't be checked, still never merges.
 */
async function setUp(requireValidation: boolean): Promise<{ project: OntologyProject; owner: User }> {
  const owner = await createUser({ name: 'Relaxed owner', provider: 'demo', subject: randomUUID() });
  const project = await createProject({ title: `Relaxed ${randomUUID()}`, description: 'Validation is advice here.', prefix: 'rx', governanceTemplate: 'steward-led' }, owner);
  project.governance.requireValidation = requireValidation;
  project.governance.automation.autoDraftRelease = false;
  for (const rule of Object.values(project.governance.changes)) Object.assign(rule, { minApprovals: 1, reviewPeriodDays: 0, autoMerge: false, lazyConsensus: false, selfApproval: true, vote: undefined });
  await updateProject(project);
  return { project, owner };
}
const propose = (project: OntologyProject, owner: User, ops: ChangeOp[]) =>
  createChangeRequest(project, owner, { title: 'A change', description: 'As the group wants it.', kind: 'feature', origin: { type: 'direct' }, submit: true, ops });
const term = (localName: string, label = localName.toLowerCase()) => ({ op: 'addClass', localName, label, definition: `What the group means by ${localName}.` }) satisfies ChangeOp;
/** Two terms with one label: the lint reports an error, so validation fails, though the edits apply. */
const failing: ChangeOp[] = [term('Shift', 'shift'), term('Duty', 'shift')];

it('merges a change with failing checks where the policy does not require validation', async () => {
  const { project, owner } = await setUp(false);
  const cr = await propose(project, owner, failing);
  expect(cr.validation?.passed).toBe(false);
  await addReview(await getCR(cr.id), owner, 'approve');
  const approved = await getCR(cr.id);
  expect(approved.status).toBe('approved');
  expect(await approvalHolds(approved)).toEqual({ ok: true });
  expect((await merge(approved, owner)).status).toBe('merged');
  expect((await ontologyStore.working(project)).view().classes.map((c) => c.iri)).toContain(`${project.namespace}Duty`);
});

it('still refuses it where the policy requires validation', async () => {
  const { project, owner } = await setUp(true);
  const cr = await propose(project, owner, failing);
  await addReview(await getCR(cr.id), owner, 'approve').catch(() => undefined);
  expect((await getCR(cr.id)).status).toBe('needs-work');
});

it('never merges a change that no longer applies, and does not approve it again by itself', async () => {
  const { project, owner } = await setUp(false);
  const [first, second] = [await propose(project, owner, [term('Shift')]), await propose(project, owner, [term('Shift')])];
  for (const c of [first, second]) await addReview(await getCR(c.id), owner, 'approve');
  expect((await getCR(second.id)).status).toBe('approved');
  expect((await merge(await getCR(first.id), owner)).status).toBe('merged');
  const head = await ontologyStore.head(project);
  const out = await merge(await getCR(second.id), owner);
  expect(out.status).toBe('needs-work');
  expect(await ontologyStore.head(project)).toBe(head);
  // It used to go straight back to review, as if the problem had cleared.
  await tick();
  const after = await detail(await getCR(second.id));
  expect(after.status).toBe('needs-work');
  expect(after.governance.unmet[0]).toMatch(/#1 merged first and already changes “shift”, so these edits no longer apply/);
});

it('never merges a change whose check could not finish', async () => {
  const { project, owner } = await setUp(false);
  const cr = await propose(project, owner, failing);
  const report = (await getCR(cr.id)).validation!;
  await put('changeRequests', { ...(await getCR(cr.id)), validation: { ...report, lint: [{ severity: 'error', code: 'triage-failed', message: 'The checker stopped.' }] } }, project.id);
  await addReview(await getCR(cr.id), owner, 'approve');
  expect((await getCR(cr.id)).status).toBe('needs-work');
});
