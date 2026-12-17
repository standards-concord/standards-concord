import type { GovernanceTemplateId, OntologyProject } from '@concord/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { get, openDb, put } from '../src/db.js';
import { GOVERNANCE_TEMPLATES } from '../src/services/governance.js';
import { createProject, RETIRED_TEMPLATE_WORDING, retireTemplateWording, setGovernance } from '../src/services/ontologies.js';
import { defaultStartupTasks } from '../src/startup.js';
import { createUser } from '../src/services/users.js';

/**
 * Each ontology keeps its own copy of its governance policy, name and description included. When the "ODI stewarded"
 * template became "Independent oversight" (0.55.0), ontologies that had picked it earlier kept showing the old,
 * ODI-worded name and description on Governance, the Overview and every change request. The `template-wording`
 * start-up task brings them up to date.
 */
const current = GOVERNANCE_TEMPLATES['odi-stewarded'];
let n = 0;
async function ontologyWith(governance: Partial<OntologyProject['governance']>, template: GovernanceTemplateId = 'odi-stewarded') {
  const owner = await createUser({ name: 'Template Wording Owner', provider: 'demo', subject: `template-wording-${Date.now()}-${n++}` });
  const o = await createProject({ title: `Template wording ${n}`, description: 'Test.', prefix: `tw${Date.now() % 100000}${n}`, domain: 'tests', governanceTemplate: template } as never, owner);
  const stored = { ...o, governance: { ...o.governance, ...governance } };
  await put('ontologies', stored);
  return stored;
}

beforeAll(async () => {
  await openDb();
});

describe('bringing copied governance template wording up to date', () => {
  it('renames saved working group policies, keeping custom suffixes, descriptions and rules', async () => {
    const name = 'Working group (W3C style)';
    const plain = await ontologyWith({ name }, 'working-group');
    const custom = await ontologyWith({ templateId: 'custom', name: `${name} (customised)`, description: 'Our rules.' }, 'working-group');
    const other = await ontologyWith({ name }, 'steward-led');
    await retireTemplateWording();
    for (const o of [plain, custom, other]) {
      const after = await get<OntologyProject>('ontologies', o.id);
      const expected = o === other ? name : 'Working group (formal vote)' + (o === custom ? ' (customised)' : '');
      expect(after?.governance).toEqual({ ...o.governance, name: expected });
      expect(after?.updatedAt).toBe(o.updatedAt);
    }
    expect(await retireTemplateWording()).toBe(0);
  });

  it('gives an ontology on the old template the current name and description, keeping its rules', async () => {
    const o = await ontologyWith({ name: RETIRED_TEMPLATE_WORDING.name, description: RETIRED_TEMPLATE_WORDING.description });
    expect(await retireTemplateWording()).toBeGreaterThanOrEqual(1);
    const after = await get<OntologyProject>('ontologies', o.id);
    expect(after?.governance).toEqual({ ...o.governance, name: 'Independent oversight', description: current.description });
    expect(after?.updatedAt).toBe(o.updatedAt);
    // Nothing left to change: a second run writes nothing.
    expect(await retireTemplateWording()).toBe(0);
  });

  it('renames a customised copy but keeps its own rules', async () => {
    const o = await ontologyWith({ templateId: 'custom', name: `${RETIRED_TEMPLATE_WORDING.name} (customised)`, description: RETIRED_TEMPLATE_WORDING.description, odiPrivilege: 'veto' });
    await retireTemplateWording();
    const after = await get<OntologyProject>('ontologies', o.id);
    expect(after?.governance).toMatchObject({ templateId: 'custom', name: 'Independent oversight (customised)', description: current.description, odiPrivilege: 'veto' });
  });

  it('leaves other templates, and names and descriptions that are not the old wording, alone', async () => {
    const other = await ontologyWith({}, 'steward-led');
    const own = await ontologyWith({ templateId: 'custom', name: 'Our own policy', description: 'Written by us.' });
    await retireTemplateWording();
    expect((await get<OntologyProject>('ontologies', other.id))?.governance).toEqual(other.governance);
    expect((await get<OntologyProject>('ontologies', own.id))?.governance).toEqual(own.governance);
  });

  // Saved copies of the W3C template kept the old description, which didn't say it is only one example.
  // Those copies still have the 28-day Advisory Committee ballot, so they get the 0.57.0 wording that describes it,
  // not the current template's (which decides releases within the Working Group).
  it('updates the saved W3C template description without changing customised rules', async () => {
    const ballotWording = 'One of several ways to agree changes. This example uses W3C voting rules. Editors handle fixes. New terms pass if nobody objects. Breaking changes also need the Chair’s approval. The Chair can call a vote on objections. Minor and major releases go to a 28-day Advisory Committee vote.';
    const oldWording = "Follows the W3C Process. Editors make editorial fixes. New terms are accepted if nobody objects during a Call for Consensus. Breaking changes also need the Chair's sign-off. If someone objects, the Chair can call a vote. Versions with new or changed terms go to a 28-day Advisory Committee ballot before they are published.";
    const policy = await ontologyWith({ templateId: 'custom', description: oldWording }, 'w3c-process');
    const own = await ontologyWith({ templateId: 'custom', description: 'Our own rules.' }, 'w3c-process');
    await retireTemplateWording();
    expect((await get<OntologyProject>('ontologies', policy.id))?.governance).toEqual({ ...policy.governance, description: ballotWording });
    expect((await get<OntologyProject>('ontologies', own.id))?.governance).toEqual(own.governance);
    expect(await retireTemplateWording()).toBe(0);
  });

  // Policies saved from the template before 0.59.0 still have its Advisory Committee ballot, but the Governance page
  // marked the new template (whose releases the Working Group decides) as Selected beside them.
  it('makes a saved W3C policy with the old release ballot a customised copy, keeping its rules', async () => {
    const w3c = GOVERNANCE_TEMPLATES['w3c-process'];
    const ballot = { voterRoles: ['reviewer' as const], threshold: 0.51, quorum: 0, durationDays: 28 };
    const releases = { ...w3c.releases, minor: { ...w3c.releases.minor, lazyConsensus: false, autoMerge: false, vote: ballot }, major: { ...w3c.releases.major, autoMerge: false, vote: ballot } };
    const old = await ontologyWith({ releases }, 'w3c-process');
    const current = await ontologyWith({}, 'w3c-process');
    await retireTemplateWording();
    expect((await get<OntologyProject>('ontologies', old.id))?.governance).toEqual({ ...old.governance, templateId: 'custom', name: 'W3C Working Group (customised)' });
    expect((await get<OntologyProject>('ontologies', current.id))?.governance).toEqual(current.governance);
    expect(await retireTemplateWording()).toBe(0);
  });

  it('runs at start-up, on every server', async () => {
    expect((await defaultStartupTasks()).map((t) => t.name)).toContain('template-wording');
  });
});

it('saves only valid role labels and complete built-in source lists on customised policies', async () => {
  const owner = await createUser({ name: 'Policy Owner', provider: 'demo', subject: 'policy-labels' });
  const o = await createProject({ title: 'Policy labels', description: 'Test.', prefix: 'labels', domain: 'tests', governanceTemplate: 'w3c-process' }, owner);
  const basedOn = o.governance.basedOn;
  const roleLabels = { steward: ' Chair ', unknown: 'Other', editor: 'x'.repeat(41), member: '   ', owner: 'x'.repeat(40) };
  await setGovernance(o, { ...o.governance, templateId: 'custom', roleLabels }, owner);
  const saved = await get<OntologyProject>('ontologies', o.id);
  expect(saved?.governance.roleLabels).toEqual({ steward: 'Chair', owner: 'x'.repeat(40) });
  expect(saved?.governance.basedOn).toHaveLength(2);
  expect(saved?.governance.basedOn).toEqual(basedOn);
  await setGovernance(o, { ...o.governance, roleLabels: { member: ' ' }, basedOn: [{ label: 'Other', url: 'https://example.org/' }] }, owner);
  const cleaned = await get<OntologyProject>('ontologies', o.id);
  expect(cleaned?.governance).not.toHaveProperty('roleLabels');
  expect(cleaned?.governance).not.toHaveProperty('basedOn');
});
