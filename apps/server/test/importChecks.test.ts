import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { addReview, createChangeRequest, detail, getCR, merge } from '../src/services/changeRequests.js';
import { createProject, getProject, setGovernance, setRoles, updateProject } from '../src/services/ontologies.js';
import { ontologyStore } from '../src/services/ontologyStore.js';
import { createUser } from '../src/services/users.js';
import { crForViewer } from '../src/services/useCases.js';

// The governance policy's import rules (importChecks) gate approval and merging, with the policy as it is at the time.
const person = (name: string) => createUser({ name, provider: 'demo', subject: randomUUID(), simulated: true });
const NOWHERE = 'https://elsewhere.example/not-hosted';

async function setup() {
  const owner = await person('Import rules owner');
  const reviewer = await person('Import rules reviewer');
  const project = await createProject({ title: `Import rules ${randomUUID()}`, description: 'Import rules at merge.', prefix: 'irules' }, owner);
  project.governance.automation.autoDraftRelease = false;
  for (const rule of Object.values(project.governance.changes)) Object.assign(rule, {
    minApprovals: 1, reviewPeriodDays: 0, autoMerge: false, lazyConsensus: false, vote: undefined,
  });
  await updateProject(project);
  await setRoles(project.id, reviewer.id, ['reviewer']);
  const approvedChange = async (title: string) => {
    const cr = await createChangeRequest(project, owner, {
      title, description: 'Import a standard Concord does not host.', kind: 'feature', submit: true, origin: { type: 'direct' },
      ops: [{ op: 'addImport', iri: `${NOWHERE}/${randomUUID()}` }],
    });
    expect(cr.validation?.passed).toBe(true);
    await addReview(await getCR(cr.id), reviewer, 'approve', undefined, cr.round);
    expect((await detail(await getCR(cr.id))).status).toBe('approved');
    return cr;
  };
  const rules = async (importChecks: unknown) => {
    const p = await getProject(project.id);
    return setGovernance(p, { ...p.governance, importChecks } as typeof p.governance, owner);
  };
  return { owner, project, approvedChange, rules };
}

it('a rule turned on after approval stops the merge, and the draft does not move', async () => {
  const { owner, project, approvedChange, rules } = await setup();
  const cr = await approvedChange('Import after approval');
  await rules({ failOnUnresolved: true });
  // The gate reads the stored checks under the rules as they are now.
  const now = await detail(await getCR(cr.id));
  expect(now.governance.validationOk).toBe(false);
  expect(now.governance.unmet.join(' ')).toContain("imports that can't be loaded as failures");
  const head = await ontologyStore.head(project);
  // The approval stops holding, and the refusal says which rule.
  await expect(merge(await getCR(cr.id), owner)).rejects.toThrow(/approval no longer holds: Validation must pass\. This ontology's process treats imports that can't be loaded as failures: https:\/\/elsewhere/);
  expect((await getCR(cr.id)).status).not.toBe('merged');
  expect((await getCR(cr.id)).status).not.toBe('approved');
  expect(await ontologyStore.head(project)).toBe(head);
});

it('with the rule off again, an approved change merges, and a merged change keeps the verdict it was decided on', async () => {
  const { owner, approvedChange, rules } = await setup();
  const cr = await approvedChange('Import, merged');
  await rules({ failOnUnresolved: true });
  await rules({ failOnUnresolved: false });
  expect((await merge(await getCR(cr.id), owner)).status).toBe('merged');
  // Tightening later doesn't re-judge a decided change.
  await rules({ failOnUnresolved: true });
  const shown = await crForViewer(await detail(await getCR(cr.id)), owner);
  expect(shown.validation?.passed).toBe(true);
  expect(shown.validation?.processFailures).toBeUndefined();
});

it('stores only the two switches, as booleans, and drops them when both are off', async () => {
  const { rules } = await setup();
  expect((await rules({ failOnUnresolved: 'yes', failOnImportedUnsatisfiable: true, extra: 1 })).governance.importChecks).toEqual({ failOnUnresolved: false, failOnImportedUnsatisfiable: true });
  expect((await rules({ failOnUnresolved: false })).governance.importChecks).toBeUndefined();
  expect((await rules('nonsense')).governance.importChecks).toBeUndefined();
});
