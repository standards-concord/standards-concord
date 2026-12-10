import type { OntologyProject } from '@concord/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { get, openDb, put } from '../src/db.js';
import { GOVERNANCE_TEMPLATES } from '../src/services/governance.js';
import { createProject, RETIRED_TEMPLATE_WORDING, retireTemplateWording } from '../src/services/ontologies.js';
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
async function ontologyWith(governance: Partial<OntologyProject['governance']>, template: 'odi-stewarded' | 'steward-led' = 'odi-stewarded') {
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

  it('runs at start-up, on every server', async () => {
    expect((await defaultStartupTasks()).map((t) => t.name)).toContain('template-wording');
  });
});
