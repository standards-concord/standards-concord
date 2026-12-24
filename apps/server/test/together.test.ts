import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { OntologyGraph, applyChangeOps, type FieldRule } from '@concord/core';
import type { ChangeOp } from '@concord/core/types';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { ontologyDigest } from '../src/llm/context.js';
import { type ProposedTerm, ProposedTermSchema } from '../src/llm/schemas.js';
import { describeOp, proposalToOps } from '../src/services/proposals.js';

/** Rules between fields, properties that take links or text, datatypes as values, ordered code lists and credits in one ontology, through the API and for agents. */

const app = createApp();
let n = 0;
beforeAll(async () => { await openDb(); });
type Agent = ReturnType<typeof request.agent>;
async function person(role: string) {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: `Together ${++n} ${Date.now()}`, role });
  return agent;
}
const file = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix v: <${ns}> .
v:Visit a owl:Class ; rdfs:label "visit"@en ; skos:definition "An occasion when a person went somewhere."@en .
v:Place a owl:Class ; rdfs:label "place"@en ; skos:definition "Somewhere a person can go."@en .
v:phone a owl:DatatypeProperty ; rdfs:label "phone"@en ; skos:definition "A phone number."@en ; rdfs:domain v:Visit ; rdfs:range xsd:string .
v:holds a owl:ObjectProperty ; rdfs:label "holds"@en ; skos:definition "The kind of value a note about a visit holds."@en ; rdfs:domain v:Visit .
v:Stages a skos:ConceptScheme ; skos:prefLabel "stages"@en ; skos:definition "How far a visit has come."@en .
${['done', 'planned', 'cancelled'].map((c) => `v:${c} a skos:Concept ; skos:prefLabel "${c}"@en ; skos:definition "The visit is ${c}."@en ; skos:inScheme v:Stages .`).join('\n')}`;
const either = (localName: string, range: string[]) => ({ op: 'addEitherProperty', localName, label: localName, definition: `The ${localName} of a visit.`, domain: ['v:Visit'], range });
const add = (rule: object) => ({ op: 'addFieldRule', classIri: 'v:Visit', rule });
const reach: FieldRule = { kind: 'group', count: 'atLeastOne', properties: ['v:location', 'v:phone'] };
const online: FieldRule = { kind: 'condition', when: { property: 'v:location', is: 'oneOf', values: ['online'], datatype: 'xsd:string' }, then: { property: 'v:phone', is: 'given' } };
const stage: FieldRule = { kind: 'condition', when: { property: 'v:phone', is: 'given' }, then: { property: 'v:stage', is: 'oneOf', values: ['v:done', 'v:planned'] } };
const credited: FieldRule = { kind: 'group', count: 'exactlyOne', properties: ['dcterms:contributor', 'v:location'] };
const ALL = [
  either('location', ['v:Place', 'xsd:string']), either('stage', ['owl:Thing', 'xsd:string']),
  { op: 'setCodeOrder', scheme: 'v:Stages', order: ['v:planned', 'v:done', 'v:cancelled'] },
  { op: 'reuseTerm', iri: 'dcterms:contributor', kind: 'eitherProperty', label: 'contributor' },
  add({ ...reach, messages: [{ text: 'How do we <i>find</i> you?', language: 'en' }] }), add(online), add({ ...stage, strength: 'should' }), add({ ...credited, strength: 'may' }),
  { op: 'addRestriction', classIri: 'v:Visit', restriction: { property: 'v:holds', kind: 'only', oneOf: ['xsd:string', 'xsd:date'] } },
];

async function make(agent: Agent) {
  const ns = `https://example.org/together${++n}${Date.now()}#`;
  const res = await agent.post('/api/ontologies').send({ title: `Visits ${n}`, description: 'Places people visited.', prefix: 'v', governanceTemplate: 'solo-maintainer', turtle: file(ns), license: 'https://creativecommons.org/licenses/by/4.0/' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id as string, slug: res.body.slug as string, ns };
}
const propose = (agent: Agent, id: string, ops: object[]) => agent.post(`/api/ontologies/${id}/change-requests`).send({ title: 'A change', description: 'Why.', submit: true, ops });
async function merge(agent: Agent, id: string, ops: object[]) {
  const { body: cr } = await propose(agent, id, ops);
  const done = await agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round ?? 1 });
  expect(done.body.status, JSON.stringify([cr.error, cr.validation?.lint, done.body.validation?.lint])).toBe('merged');
  return cr;
}

it('a release checks data against all of them, and says them on its page and in its skill', async () => {
  const owner = await person('steward');
  const { id, slug, ns } = await make(owner);
  await merge(owner, id, ALL);
  const draft = await owner.post(`/api/ontologies/${id}/releases`).send({});
  const published = await owner.post(`/api/releases/${draft.body.id}/publish`).send({});
  expect(published.body.status, JSON.stringify(published.body)).toBe('published');
  const at = `/def/${slug}/${published.body.version}`;
  const check = async (data: string) => (await request(app).post(at).set('Content-Type', 'text/turtle').set('Accept', 'application/json')
    .send(`@prefix v: <${ns}> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . <https://d.example/1> a v:Visit ${data} . <https://d.example/park> a v:Place .`)).body as { conforms: boolean; results: { message: string }[] };
  const said = async (data: string) => (await check(data)).results.map((r) => r.message);
  expect(await check('; v:location "the park"')).toMatchObject({ conforms: true, results: [] });
  expect(await check('; v:location <https://d.example/park> ; v:holds xsd:date')).toMatchObject({ conforms: true, results: [] });
  expect(await said('')).toContain('How do we <i>find</i> you?');
  expect(await said('; v:location "online"')).toEqual(['When location is “online”, phone must be given']);
  expect(await check('; v:location "online" ; v:phone "1"')).toMatchObject({ conforms: true, results: [{ message: 'When phone is given, stage should be planned or done' }] });
  expect((await check('; v:location "here" ; v:holds xsd:time')).conforms).toBe(false);
  const page = (await request(app).get(at).set('Accept', 'text/html')).text;
  const text = page.replace(/<[^>]+>/g, '');
  for (const words of ['At least one of location and phone must be given', 'When location is “online”, phone must be given', 'When phone is given, stage should be planned or done']) expect(text).toContain(words);
  expect(page).toContain('How do we &lt;i&gt;find&lt;/i&gt; you?');
  const skill = (await request(app).get(`${at}/SKILL.md`)).text;
  expect(skill).toContain('At least one of `v:location` and `v:phone` must be given');
  expect(skill).toMatch(/When `v:phone` is given, `v:stage` should be `v:planned` or `v:done`/);
}, 120_000);

it('in a fork only the class with the rule counts as changed, and the fork clashes only where both changed the same rule', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  await merge(owner, id, ALL.slice(0, 4));
  const dev = await person('contributor');
  const { body: fork } = await dev.post(`/api/ontologies/${id}/forks`).send({ name: 'Ours' });
  const at = `/api/ontologies/${id}/forks/${fork.slug}`;
  const terms = async () => (await dev.get(at)).body.terms.map((t: { curie: string }) => t.curie);
  // The first rule about such a property brings SHACL words along, which are nobody's change.
  const edited = await dev.post(`${at}/edits`).send({ ops: [add(reach), add(online)] });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  expect(await terms()).toEqual(['v:Visit']);
  await merge(owner, id, [{ op: 'setCodeOrder', scheme: 'v:Stages', order: ['v:done', 'v:planned', 'v:cancelled'] }, { op: 'updateAnnotations', iri: 'v:Place', set: { comment: 'Any place.' } }]);
  const synced = await dev.post(`${at}/sync`);
  expect(synced.body.synced, JSON.stringify(synced.body)).toBe(true);
  expect(await terms()).toEqual(['v:Visit']);
  await merge(owner, id, [add({ ...reach, messages: [{ text: 'Another.', language: 'en' }] })]);
  const clash = (await dev.post(`${at}/sync`)).body;
  expect(clash.synced).toBeFalsy();
  expect(clash.conflicts.map((c: { curie: string }) => c.curie)).toEqual(['v:Visit']);
}, 120_000);

it('a reused term stays while a rule names it, and the owner is told which', async () => {
  const owner = await person('steward');
  const { id, ns } = await make(owner);
  await merge(owner, id, ALL);
  const iri = 'http://purl.org/dc/terms/contributor';
  expect((await owner.get(`/api/ontologies/${id}/terms/${encodeURIComponent(iri)}`)).body.reuseUses).toEqual([{ iri: `${ns}Visit`, label: 'visit', via: 'a rule' }]);
  const stop = { op: 'stopReusingTerm', iri: 'dcterms:contributor' };
  const held = (await propose(owner, id, [stop])).body;
  expect(held.status).toBe('needs-work');
  expect(held.validation.lint[0].message).toMatch(/still used here: “visit”/);
  await merge(owner, id, [{ op: 'removeFieldRule', classIri: 'v:Visit', rule: { ...credited, strength: 'may' } }, stop]);
}, 120_000);

it('a connected agent can make the exact edits, and is told what can’t work', async () => {
  const owner = await person('steward');
  const { id, slug } = await make(owner);
  const { token } = (await owner.post('/api/agent-tokens').send({ name: 'Agent' })).body;
  const exact = async (operations: object[]) => {
    const res = await request(app).post('/mcp').set('Authorization', `Bearer ${token}`).set('Accept', 'application/json, text/event-stream').set('X-Agent-Name', 'Test agent')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'propose_exact_change', arguments: { ontology: slug, title: 'Say more', description: 'Our app needs it.', dryRun: true, operations } } });
    const { result } = JSON.parse(res.text.includes('data:') ? res.text.split('\n').find((l) => l.startsWith('data:'))!.slice(5) : res.text);
    return result.content[0].text as string;
  };
  expect(JSON.parse(await exact(ALL))).toMatchObject({ saved: false, level: 'major', checks: { passed: true } });
  expect(await exact([...ALL, add({ kind: 'compare', property: 'v:location', compare: 'lessThan', other: 'v:phone' })])).toMatch(/can hold a link or text/);
  expect(await exact([...ALL, { op: 'stopReusingTerm', iri: 'dcterms:contributor' }])).toMatch(/still used here: “visit”/);
  expect((await owner.get(`/api/ontologies/${id}/change-requests`)).body.items ?? []).toEqual([]);
}, 120_000);

it('a drafted proposal can use links-or-text properties in rules between fields, by code or by text', async () => {
  const E = 'https://example.org/v#';
  const g0 = await OntologyGraph.fromTurtle(`${file(E)} <https://example.org/v> a owl:Ontology .`);
  const after = (from: OntologyGraph, ...terms: object[]) => { const { ops, warnings } = proposalToOps(from, terms.map((t) => ProposedTermSchema.parse(t)) as ProposedTerm[]); return { ops, warnings, graph: applyChangeOps(from, ops).graph }; };
  const about = (...fieldRules: object[]) => ({ action: 'update', kind: 'class', existing: 'v:Visit', fieldRules });
  const property = (localName: string, range: string[]) => ({ action: 'add', kind: 'eitherProperty', localName, label: localName, definition: `The ${localName}.`, domain: ['v:Visit'], range });
  const given = { property: 'v:phone', is: 'given' };
  const { graph, warnings } = after(g0, property('location', ['v:Place', 'xsd:string']), property('stage', ['owl:Thing', 'xsd:string']), about(
    { kind: 'group', count: 'atLeastOne', properties: ['location', 'v:phone'] },
    // Plain words are text, whether or not the datatype is given, and the name of a code is a link.
    { kind: 'condition', when: { property: 'location', is: 'oneOf', values: ['online'], datatype: 'xsd:string' }, then: given },
    { kind: 'condition', when: given, then: { property: 'stage', is: 'oneOf', values: ['v:done', 'v:planned'] } }));
  expect(warnings).toEqual([]);
  const rules = graph.classView(`${E}Visit`).fieldRules!;
  expect(rules).toHaveLength(3);
  expect(rules).toContainEqual({ kind: 'condition', when: { property: `${E}location`, is: 'oneOf', values: ['online'], datatype: 'http://www.w3.org/2001/XMLSchema#string' }, then: { property: `${E}phone`, is: 'given' } });
  expect(rules.flatMap((r) => (r.kind === 'condition' ? r.then.values ?? [] : [])).sort()).toEqual([`${E}done`, `${E}planned`]);
  expect(ontologyDigest(graph)).toMatch(/\[rule: At least one of v:(location|phone) and v:(location|phone) must be given\]/);
  expect(describeOp(add(online) as ChangeOp, (x) => x)).toContain('When v:location is “online”, v:phone must be given');
  // Without a datatype, words that name nothing here are still text.
  expect(after(graph, about({ kind: 'condition', when: { property: 'v:location', is: 'oneOf', values: ['by phone'] }, then: given })).graph.classView(`${E}Visit`).fieldRules).toHaveLength(4);
});
