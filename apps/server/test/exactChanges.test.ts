import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChangeRequest } from '@concord/shared';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { get, list, openDb } from '../src/db.js';
import { llm } from '../src/llm/provider.js';
import { triageBudget } from '../src/services/budget.js';
import { CHANGE_OPERATIONS, shapeProblems } from '../src/services/changeOpSchema.js';
import { checkEditCount, getCR, MAX_EDITS, MAX_RULE_CODES, updateOps } from '../src/services/changeRequests.js';
import { ontologyStore } from '../src/services/ontologyStore.js';
import { getProject } from '../src/services/ontologies.js';
import { getUser } from '../src/services/users.js';

/** Exact change operations from connected agents: propose_exact_change, revise_change, get_change_operations. */

const app = createApp();
let n = 0;
beforeAll(async () => { await openDb(); });
beforeEach(() => { triageBudget.max = 1000; });

async function person(role: string) {
  const agent = request.agent(app);
  const { body } = await agent.post('/api/auth/demo').send({ name: `Exact ${++n} ${Date.now()}`, role });
  const token = (await agent.post('/api/agent-tokens').send({ name: 'Agent' })).body as { id: string; token: string };
  const rpc = (method: string, params: object) =>
    request(app).post('/mcp').set('Authorization', `Bearer ${token.token}`).set('Accept', 'application/json, text/event-stream').set('X-Agent-Name', 'Test agent')
      .send({ jsonrpc: '2.0', id: 1, method, params });
  const result = async (method: string, params: object) => {
    const res = await rpc(method, params);
    expect(res.status, res.text).toBe(200);
    return JSON.parse(res.text.includes('data:') ? res.text.split('\n').find((l) => l.startsWith('data:'))!.slice(5) : res.text).result;
  };
  const tool = async (name: string, args: object) => {
    const r = await result('tools/call', { name, arguments: args });
    const text = r.content[0].text as string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { error: !!r.isError, text, get json(): any { expect(r.isError, text).toBeFalsy(); return JSON.parse(text); } };
  };
  return { agent, id: body.user.id as string, token, rpc, result, tool };
}
type Person = Awaited<ReturnType<typeof person>>;

async function make(owner: Person, governanceTemplate = 'steward-led') {
  const ns = `https://example.org/exact${++n}#`;
  const made = await owner.agent.post('/api/ontologies').send({
    title: `Exact ${n}`, description: 'A journal.', prefix: `ex${n}`, governanceTemplate, license: 'https://creativecommons.org/licenses/by/4.0/',
    turtle: `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> .
<${ns}Entry> a owl:Class ; rdfs:label "entry"@en ; skos:definition "Something a person writes in a journal."@en .`,
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return { id: made.body.id as string, slug: made.body.slug as string, prefix: made.body.prefix as string, ns };
}
const cls = (localName: string, extra: object = {}) => ({ op: 'addClass', localName, label: localName.toLowerCase(), definition: `A ${localName} kept in a journal.`, ...extra });
const requests = async (id: string) => (await list<ChangeRequest>('changeRequests', id)).length;
const say = { title: 'Add pages', description: 'Our app records them.' };

describe('the operations agents are shown', () => {
  it('are generated from the ChangeOp type, and are up to date with it', () => {
    execFileSync('node', [path.join(config.repoRoot, 'scripts/change-op-schema.mjs'), '--check'], { stdio: 'pipe' });
  });

  it('can be read from a tool, by name, and as a resource', async () => {
    const p = await person('contributor');
    const all = (await p.tool('get_change_operations', {})).json;
    expect(all.operations.map((o: { op: string }) => o.op)).toEqual(Object.keys(CHANGE_OPERATIONS));
    expect(all.operations.find((o: { op: string }) => o.op === 'addClass')).toMatchObject({ required: ['localName', 'label', 'definition'], optional: expect.arrayContaining(['subClassOf', 'restrictions']) });
    expect(shapeProblems(all.example)).toEqual([]);
    const one = (await p.tool('get_change_operations', { operations: ['moveConcept'] })).json;
    expect(one.operations.moveConcept.required).toEqual(['op', 'iri', 'broader']);
    expect(await p.tool('get_change_operations', { operations: ['addClas'] })).toMatchObject({ error: true, text: expect.stringContaining('no operation "addClas"') });
    const r = await p.result('resources/read', { uri: 'concord://change-operations' });
    expect(JSON.parse(r.contents[0].text)).toEqual(CHANGE_OPERATIONS);
  });

  it('names what is wrong with an operation', () => {
    expect(shapeProblems(cls('Page'))).toEqual([]);
    expect(shapeProblems({ op: 'moveConcept', iri: 'x:a', broader: null })).toEqual([]);
    expect(shapeProblems({ op: 'addClass', localName: 'Page', label: 'page' })).toEqual([expect.stringMatching(/^definition: expected string/)]);
    expect(shapeProblems({ ...cls('Page'), subclassOf: ['x:Entry'] })).toEqual(['it has no field "subclassOf"']);
    expect(shapeProblems({ op: 'addRestriction', classIri: 'x:Entry', restriction: { property: 'x:p', kind: 'atLeast' } })).toEqual([expect.stringMatching(/^restriction\.kind: .*"some"/)]);
    expect(shapeProblems({ op: 'moveConcept', iri: 'x:a', broader: 3 })).toEqual(['broader: expected string, received number, or expected null, received number']);
    expect(shapeProblems({ op: 'toString' })).toEqual([expect.stringContaining('no operation "toString"')]);
  });
});

describe('proposing exact edits', () => {
  it('opens a change request with exactly those edits, for review, without asking the model to draft them', async () => {
    const owner = await person('steward');
    const o = await make(owner, 'solo-maintainer');
    const dev = await person('contributor');
    const tasks: string[] = [];
    const original = llm.json;
    llm.json = (async (...args: Parameters<typeof original>) => { tasks.push(args[0].task); return original(...args); }) as typeof original;
    let made;
    const operations = [cls('Page', { subClassOf: [`${o.prefix}:Entry`] }), { op: 'addObjectProperty', localName: 'hasPage', label: 'has page', definition: 'Links an entry to a page it covers.', domain: [`${o.prefix}:Entry`], range: [`${o.prefix}:Page`] }];
    try {
      made = (await dev.tool('propose_exact_change', { ontology: o.slug, ...say, operations })).json;
    } finally {
      llm.json = original;
    }
    expect(tasks).not.toContain('draft-change');
    expect(made).toMatchObject({ status: 'review', level: 'minor', validationPassed: true, operations: 2, version: expect.any(String) });
    const cr = await getCR(made.id);
    expect(cr).toMatchObject({ authorId: dev.id, origin: { type: 'agent', agentName: 'Test agent' }, ops: operations, aiDrafting: { model: 'connected agent', tasks: ['agent-edits'] } });
    // Whoever's agent it was can't approve it for them; the owner can.
    await dev.agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: 1 });
    expect((await getCR(cr.id)).status).toBe('review');
    await owner.agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: 1 });
    expect((await getCR(cr.id)).status).toBe('merged');
  });

  it('a dry run says what would happen and saves nothing, not even a membership', async () => {
    const owner = await person('steward');
    const o = await make(owner);
    const reader = await person('contributor'); // of the demo ontology, not of this one
    const before = await requests(o.id);
    const r = (await reader.tool('propose_exact_change', { ontology: o.slug, ...say, dryRun: true, operations: [cls('Page'), { op: 'removeTerm', iri: `${o.prefix}:Entry` }] })).json;
    expect(r).toMatchObject({ dryRun: true, saved: false, operations: 2, level: 'major', currentVersion: '0.0.0' });
    expect(r.nextVersionAtLeast).toMatch(/^\d+\.\d+\.\d+$/);
    expect(r.diff.terms).toEqual(expect.arrayContaining([expect.objectContaining({ change: 'added', term: `${o.prefix}:Page` }), expect.objectContaining({ change: 'removed' })]));
    expect(r.warnings.join()).toContain('removed outright');
    expect(r.checks).toMatchObject({ passed: true, reasoner: 'consistent' });
    expect(await requests(o.id)).toBe(before);
    expect(await get('memberships', `${o.id}:${reader.id}`)).toBeUndefined();
  });

  it('takes the example in docs/agents.md, and well-known prefixes an ontology never declared', async () => {
    const doc = fs.readFileSync(path.join(config.repoRoot, 'docs/agents.md'), 'utf8').match(/```json\n([\s\S]*?)```/)![1];
    const dev = await person('contributor');
    expect((await dev.tool('propose_exact_change', JSON.parse(doc))).json).toMatchObject({ saved: false, level: 'minor', checks: { passed: true } });
    const o = await make(dev);
    const r = (await dev.tool('propose_exact_change', { ontology: o.slug, ...say, dryRun: true, operations: [{ op: 'addDatatypeProperty', localName: 'writtenAt', label: 'written at', definition: 'When an entry was written.', domain: [`${o.prefix}:Entry`], range: ['xsd:dateTime'] }] })).json;
    expect(r.checks.passed).toBe(true);
  });

  it('names each wrong operation and saves nothing', async () => {
    const owner = await person('steward');
    const o = await make(owner);
    const send = (operations: unknown[]) => owner.tool('propose_exact_change', { ontology: o.slug, ...say, operations });
    const shapes = await send([cls('Page'), { op: 'addClass', localName: 'Cover' }, { op: 'renameEverything' }]);
    expect(shapes.error).toBe(true);
    expect(shapes.text).toMatch(/Nothing was saved/);
    expect(shapes.text).toMatch(/Operation 2 of the 3 you sent \(addClass Cover\): label: .*; definition: /);
    expect(shapes.text).toMatch(/Operation 3 of the 3 you sent \(renameEverything\): there is no operation "renameEverything"/);
    // Right in shape, but not possible in this ontology.
    const refused = await send([cls('Page'), cls('Cover', { subClassOf: [`${o.prefix}:Nowhere`] })]);
    expect(refused).toMatchObject({ error: true, text: expect.stringMatching(/Operation 2 of the 2 you sent \(addClass Cover\) can't be applied: .*Nowhere.*not a declared class/) });
    expect((await send([])).error).toBe(true);
    const many = await send(Array.from({ length: MAX_EDITS + 1 }, (_, i) => cls(`Many${i}`)));
    expect(many).toMatchObject({ error: true, text: expect.stringContaining(`at most ${MAX_EDITS} edits`) });
    expect(await requests(o.id)).toBe(0);
  });

  it('follows the same rules on who may as any other change: newcomers join as contributors, simulated members and archived ontologies are refused', async () => {
    const owner = await person('steward');
    const o = await make(owner);
    const reader = await person('contributor');
    const made = (await reader.tool('propose_exact_change', { ontology: o.slug, ...say, operations: [cls('Page')] })).json;
    expect(await get('memberships', `${o.id}:${reader.id}`)).toMatchObject({ roles: ['contributor'] });
    expect((await getCR(made.id)).status).toBe('review');

    const shut = await make(owner);
    const draft = (await owner.tool('propose_exact_change', { ontology: shut.slug, ...say, submit: false, operations: [cls('Page')] })).json;
    const archived = await owner.agent.post(`/api/ontologies/${shut.id}/archive`).send({});
    expect(archived.status, JSON.stringify(archived.body)).toBeLessThan(300);
    for (const dryRun of [false, true]) {
      expect(await owner.tool('propose_exact_change', { ontology: shut.slug, ...say, dryRun, operations: [cls('Cover')] })).toMatchObject({ error: true, text: expect.stringContaining('is archived') });
      expect(await owner.tool('revise_change', { id: draft.id, version: draft.version, dryRun, operations: [cls('Cover')] })).toMatchObject({ error: true, text: expect.stringContaining('is archived') });
    }
    expect((await getCR(draft.id)).ops).toHaveLength(1);
  });

  it('stops at a revoked token', async () => {
    const owner = await person('steward');
    const o = await make(owner);
    const { version, id } = (await owner.tool('propose_exact_change', { ontology: o.slug, ...say, submit: false, operations: [cls('Page')] })).json;
    expect((await owner.agent.delete(`/api/agent-tokens/${owner.token.id}`)).status).toBeLessThan(300);
    for (const [name, args] of [['propose_exact_change', { ontology: o.slug, ...say, operations: [cls('Cover')] }], ['revise_change', { id, version, operations: [cls('Cover')] }]] as const)
      expect((await owner.rpc('tools/call', { name, arguments: args })).status).toBe(401);
    expect(await requests(o.id)).toBe(1);
    expect((await getCR(id)).ops).toHaveLength(1);
  });

  it('counts against the same budget as other changes, dry runs included', async () => {
    const owner = await person('steward');
    const o = await make(owner);
    triageBudget.max = 1;
    const args = { ontology: o.slug, ...say, operations: [cls('Page')] };
    expect((await owner.tool('propose_exact_change', { ...args, dryRun: true })).error).toBe(false);
    expect(await owner.tool('propose_exact_change', args)).toMatchObject({ error: true, text: expect.stringContaining('up to 1 changes checked') });
    expect(await requests(o.id)).toBe(0);
  });
});

describe('revising a draft', () => {
  const draftOf = async (p: Person, o: { slug: string }, operations = [cls('Page')]) =>
    (await p.tool('propose_exact_change', { ontology: o.slug, ...say, submit: false, operations })).json as { id: string; version: string; status: string };

  it('adds in later calls, numbers what is there, removes, and sends it for review once', async () => {
    const owner = await person('steward');
    const o = await make(owner);
    const first = await draftOf(owner, o);
    expect(first.status).toBe('draft');
    const more = (await owner.tool('revise_change', { id: first.id, version: first.version, operations: [cls('Cover'), cls('Spine')] })).json;
    expect(more).toMatchObject({ status: 'draft', operations: 3 });
    expect(more.version).not.toBe(first.version);
    const seen = (await owner.tool('get_change_request', { id: first.id, operations: true })).json;
    expect(seen).toMatchObject({ version: more.version, operationList: [{ number: 1, operation: { localName: 'Page' } }, { number: 2 }, { number: 3, operation: { localName: 'Spine' } }] });

    // Dropping one another relies on: said by its number in the request, and nothing is saved.
    const dependent = (await owner.tool('revise_change', { id: first.id, version: more.version, operations: [cls('Endpaper', { subClassOf: [`${o.prefix}:Cover`] })] })).json;
    expect(await owner.tool('revise_change', { id: first.id, version: dependent.version, remove: [2] })).toMatchObject({ error: true, text: expect.stringMatching(/Operation 4 already in the change request \(addClass Endpaper\) can't be applied/) });
    expect((await owner.tool('revise_change', { id: first.id, version: dependent.version, remove: [9] })).text).toContain('there is no 9 to remove');
    expect((await getCR(first.id)).ops).toHaveLength(4);

    const dry = (await owner.tool('revise_change', { id: first.id, version: dependent.version, remove: [3], dryRun: true })).json;
    expect(dry).toMatchObject({ saved: false, operations: 3 });
    const sent = (await owner.tool('revise_change', { id: first.id, version: dependent.version, remove: [3], title: 'Pages and covers', submit: true })).json;
    expect(sent).toMatchObject({ status: 'review', operations: 3, title: 'Pages and covers' });
    const cr = await getCR(first.id);
    expect(cr.ops.map((op) => 'localName' in op && op.localName)).toEqual(['Page', 'Cover', 'Endpaper']);
    expect(cr.timeline.some((e) => e.message.includes('The agent Test agent revised this: removed 1 edit.'))).toBe(true);
    // An agent's later edits don't make it look as if a person had rewritten them.
    expect(cr.aiDrafting?.editedBy).toBeUndefined();

    const replaced = (await owner.tool('revise_change', { id: first.id, version: sent.version, remove: 'all', operations: [cls('Leaf')] })).json;
    expect(replaced).toMatchObject({ operations: 1 });
    expect(await owner.tool('revise_change', { id: first.id, version: replaced.version, remove: 'all' })).toMatchObject({ error: true, text: expect.stringContaining('no operations left') });
  });

  it('new edits under review cost earlier approvals, as in the web app', async () => {
    const owner = await person('steward');
    const o = await make(owner, 'membership-vote');
    const dev = await person('contributor');
    const made = (await dev.tool('propose_exact_change', { ontology: o.slug, ...say, operations: [cls('Page')] })).json;
    await owner.agent.post(`/api/change-requests/${made.id}/reviews`).send({ decision: 'approve', round: 1 });
    const { version } = (await dev.tool('get_change_request', { id: made.id })).json;
    const revised = await dev.tool('revise_change', { id: made.id, version, operations: [cls('Cover')] });
    expect(revised.error, revised.text).toBe(false);
    const detail = (await owner.agent.get(`/api/change-requests/${made.id}`)).body;
    expect(detail).toMatchObject({ round: 2, status: 'review' });
    expect(detail.reviews[0].stale).toBe(true);
    expect(detail.governance.approvedBy).toEqual([]);
  });

  it('refuses another person’s draft, even to an owner, and a person’s own', async () => {
    const owner = await person('steward');
    const o = await make(owner);
    const dev = await person('contributor');
    const theirs = await draftOf(dev, o);
    for (const dryRun of [true, false])
      expect(await owner.tool('revise_change', { id: theirs.id, version: theirs.version, dryRun, operations: [cls('Cover')] })).toMatchObject({ error: true, text: expect.stringContaining('wasn’t made by an agent for you') });
    const byHand = (await owner.agent.post(`/api/ontologies/${o.id}/change-requests`).send({ ...say, ops: [cls('Leaf')] })).body;
    const { version } = (await owner.tool('get_change_request', { id: byHand.id })).json;
    expect((await owner.tool('revise_change', { id: byHand.id, version, title: 'Mine now' })).error).toBe(true);
    expect((await getCR(theirs.id)).ops).toHaveLength(1);
    expect((await getCR(byHand.id)).title).toBe(say.title);
    expect((await owner.tool('revise_change', { id: 'cr_nope', version: 'x', title: 'No' })).error).toBe(true);
  });

  it('never overwrites newer edits: an editor’s, a rewording, or another call’s made at the same time', async () => {
    const owner = await person('steward');
    const o = await make(owner);
    const dev = await person('contributor');
    const made = await draftOf(dev, o);
    const reworded = { ...cls('Page'), definition: 'One side of a sheet, as the editor put it.' };
    await owner.agent.patch(`/api/change-requests/${made.id}`).send({ ops: [reworded] }).expect(200);
    const stale = await dev.tool('revise_change', { id: made.id, version: made.version, remove: 'all', operations: [cls('Cover')] });
    expect(stale).toMatchObject({ error: true, text: expect.stringMatching(/has changed since the version you sent/) });
    expect((await getCR(made.id)).ops).toEqual([reworded]);

    const now = (await dev.tool('get_change_request', { id: made.id })).json;
    await owner.agent.patch(`/api/change-requests/${made.id}`).send({ description: 'Clearer.' }).expect(200);
    expect((await dev.tool('revise_change', { id: made.id, version: now.version, description: 'Mine.' })).error).toBe(true);
    expect((await getCR(made.id)).description).toBe('Clearer.');

    // Changed after the version was read and before the edit is stored: refused under the lock.
    const cr = await getCR(made.id);
    const actor = (await getUser(dev.id))!;
    const { contentVersion, reviseExactChange } = await import('../src/services/agentEdits.js');
    const working = ontologyStore.working;
    let raced = false;
    ontologyStore.working = (async (...args: Parameters<typeof working>) => {
      if (!raced) {
        raced = true;
        await updateOps(await getCR(made.id), (await getUser(owner.id))!, { ops: [cls('Editor')] as ChangeRequest['ops'] });
      }
      return working.apply(ontologyStore, args);
    }) as typeof working;
    try {
      await expect(reviseExactChange(made.id, actor, 'Test agent', { version: contentVersion(cr), operations: [cls('Cover')], submit: false, dryRun: false })).rejects.toThrow(/has changed since/);
    } finally {
      ontologyStore.working = working;
    }
    expect(raced).toBe(true);
    expect((await getCR(made.id)).ops.map((op) => 'localName' in op && op.localName)).toEqual(['Editor']);

    // Two calls from the same version: one is saved.
    const { version } = (await dev.tool('get_change_request', { id: made.id })).json;
    const both = await Promise.all(['Left', 'Right'].map((name) => dev.tool('revise_change', { id: made.id, version, operations: [cls(name)] })));
    expect(both.filter((r) => !r.error)).toHaveLength(1);
    expect((await getCR(made.id)).ops).toHaveLength(2);
  });

  it('can’t touch a decided request', async () => {
    const owner = await person('steward');
    const o = await make(owner);
    const made = await draftOf(owner, o);
    await owner.agent.post(`/api/change-requests/${made.id}/withdraw`).send({}).expect(200);
    expect(await owner.tool('revise_change', { id: made.id, version: made.version, operations: [cls('Cover')], submit: true })).toMatchObject({ error: true, text: expect.stringContaining('is withdrawn') });
  });
});

// A change request's merge commit lists its edits. The list used to be a command-line argument, which Linux limits to
// 128 KB, so a long change passed its checks and its review and then failed to merge (spawnSync git E2BIG).
it('a change at the limit, with long definitions, is built up in two calls and merges', async () => {
  const owner = await person('steward');
  const o = await make(owner, 'solo-maintainer');
  const long = (i: number) => ({ op: 'addClass', localName: `Kind${i}`, label: `kind ${i}`, definition: `Kind ${i}: ${'a thing an application keeps a record of, described at some length. '.repeat(4)}` });
  const operations = Array.from({ length: MAX_EDITS }, (_, i) => long(i));
  const first = (await owner.tool('propose_exact_change', { ontology: o.slug, ...say, submit: false, operations: operations.slice(0, MAX_EDITS / 2) })).json;
  const all = (await owner.tool('revise_change', { id: first.id, version: first.version, operations: operations.slice(MAX_EDITS / 2), submit: true })).json;
  expect(all).toMatchObject({ status: 'review', operations: MAX_EDITS, validationPassed: true });
  const over = await owner.tool('revise_change', { id: first.id, version: all.version, operations: [cls('OneMore')] });
  expect(over).toMatchObject({ error: true, text: expect.stringContaining(`at most ${MAX_EDITS} edits`) });
  const { round } = (await owner.agent.get(`/api/change-requests/${first.id}`)).body;
  const merged = await owner.agent.post(`/api/change-requests/${first.id}/reviews`).send({ decision: 'approve', round });
  expect(merged.body.status, JSON.stringify(merged.body).slice(0, 500)).toBe('merged');
  expect(merged.body.kgcl.join('\n').length).toBeGreaterThan(128 * 1024);
  expect((await ontologyStore.working(await getProject(o.id))).view().classes.length).toBeGreaterThan(MAX_EDITS);
});

it('refuses rules that list too many codes between them', () => {
  const rules = (each: number, n: number) => Array.from({ length: n }, () => ({ op: 'addRestriction', restriction: { oneOf: Array(each).fill('x:a') } }));
  expect(() => checkEditCount(rules(MAX_RULE_CODES / 10, 10))).not.toThrow();
  expect(() => checkEditCount([...rules(MAX_RULE_CODES / 10, 10), ...rules(1, 1)])).toThrow(/at most 10,000 codes between them, and these list 10,001/);
  const inClass = { op: 'addClass', restrictions: [null, { oneOf: Array(MAX_RULE_CODES).fill('x:a') }, { oneOf: ['x:a'] }] };
  expect(() => checkEditCount([inClass])).toThrow(/these list 10,001/);
  // Whatever an agent sends in its place is refused later, by the check on each operation's shape.
  expect(() => checkEditCount([null, 3, { restriction: { oneOf: 'x' } }])).not.toThrow();
});
