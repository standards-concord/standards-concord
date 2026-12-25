import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { OntologyGraph, applyChangeOps } from '@concord/core';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { ontologyDigest } from '../src/llm/context.js';
import type { ProposedTerm } from '../src/llm/schemas.js';
import { describeOp, proposalToOps } from '../src/services/proposals.js';

/** Properties whose values are kept in order (docs/ordered-lists.md), through the API. */

const app = createApp();
let n = 0;
beforeAll(async () => { await openDb(); });
type Agent = ReturnType<typeof request.agent>;
async function person(role: string) {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: `Ordered ${++n} ${Date.now()}`, role });
  return agent;
}
const PREFIXES = `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> .`;
const file = (ns: string) => `${PREFIXES} @prefix v: <${ns}> .
v:Recipe a owl:Class ; rdfs:label "recipe"@en ; skos:definition "A text that says how to cook something."@en .
v:Step a owl:Class ; rdfs:label "step"@en ; skos:definition "One thing to do."@en .
v:steps a owl:ObjectProperty ; rdfs:label "steps"@en ; skos:definition "What to do."@en ; rdfs:domain v:Recipe ; rdfs:range v:Step .`;
async function make(agent: Agent) {
  const ns = `https://example.org/ordered${++n}${Date.now()}#`;
  const res = await agent.post('/api/ontologies').send({ title: `Recipes ${n}`, description: 'How to cook.', prefix: 'v', governanceTemplate: 'solo-maintainer', turtle: file(ns), license: 'https://creativecommons.org/licenses/by/4.0/' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id as string, slug: res.body.slug as string, ns };
}
const propose = (agent: Agent, id: string, ops: object[]) => agent.post(`/api/ontologies/${id}/change-requests`).send({ title: 'A change', description: 'Why.', submit: true, ops });
async function merge(agent: Agent, id: string, ops: object[]) {
  const { body: cr } = await propose(agent, id, ops);
  const done = await agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round ?? 1 });
  expect(done.body.status, JSON.stringify([cr.error, done.body.validation?.lint])).toBe('merged');
  return cr;
}
const inOrder = { op: 'setOrdered', iri: 'v:steps', ordered: true };

it('a release asks data for a list, and its page, skill and context say so', async () => {
  const owner = await person('steward');
  const { id, slug, ns } = await make(owner);
  const cr = await merge(owner, id, [inOrder, { op: 'addRestriction', classIri: 'v:Recipe', restriction: { property: 'v:steps', kind: 'min', cardinality: 2 } }]);
  expect(cr.classification).toMatchObject({ level: 'major' });
  expect(cr.classification.reasons.map((r: { rule: string }) => r.rule)).toContain('order-kept');
  const draft = await owner.post(`/api/ontologies/${id}/releases`).send({});
  const published = await owner.post(`/api/releases/${draft.body.id}/publish`).send({});
  expect(published.body.status, JSON.stringify(published.body)).toBe('published');
  const at = `/def/${slug}/${published.body.version}`;
  const check = async (steps: string) => (await request(app).post(at).set('Content-Type', 'text/turtle').set('Accept', 'application/json').send(`${PREFIXES} @prefix v: <${ns}> . @prefix d: <https://d.example/> . d:1 a v:Recipe ; v:steps ${steps} . d:stir a v:Step . d:bake a v:Step .`)).body;
  expect((await check('( d:stir d:bake d:stir )')).conforms).toBe(true);
  expect((await check('( d:stir d:stir )')).conforms).toBe(true);
  expect((await check('( d:stir )')).conforms).toBe(false);
  expect(JSON.stringify(await check('d:stir , d:bake'))).toContain('give them in one complete list');
  const page = (await request(app).get(at).set('Accept', 'text/html')).text;
  expect(page).toContain('The order of its values matters. Data gives them in one list.');
  expect((await request(app).get(`${at}/SKILL.md`)).text).toMatch(/`v:steps`.*In order: give the values in one list\./);

  const query = (await owner.post(`/api/ontologies/${id}/query-chat`).send({ messages: [{ role: 'user', content: 'List every recipe and its steps' }], target: 'ontology' })).body.query;
  expect(query).toMatch(/v:steps\/rdf:rest\*\/rdf:first \?/);
  expect(query).toContain('PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>');
}, 120_000);

it('a contributor can propose it but not merge it, and what can’t be is refused in words', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const visitor = await person('contributor');
  const asked = await propose(visitor, id, [inOrder]);
  await visitor.post(`/api/change-requests/${asked.body.id}/reviews`).send({ decision: 'approve', round: 1 });
  expect((await owner.get(`/api/change-requests/${asked.body.id}`)).body.status).toBe('review');
  expect((await propose(request.agent(app), id, [inOrder])).status).toBe(401);

  const functional = { op: 'setCharacteristics', iri: 'v:steps', characteristics: ['functional'] };
  for (const [ops, words] of [[[functional, inOrder], /one value has no order/], [[{ ...inOrder, ordered: false }], /not kept in order/], [[{ op: 'setOrdered', iri: 'v:steps' }], /ordered/]] as [object[], RegExp][]) {
    const { body } = await propose(owner, id, ops);
    expect(JSON.stringify(body), JSON.stringify(ops)).toMatch(words);
    expect(body.status).not.toBe('review');
  }
  // Someone else's change got there first, so the one that waited no longer applies.
  await merge(owner, id, [inOrder]);
  const late = await owner.post(`/api/change-requests/${asked.body.id}/reviews`).send({ decision: 'approve', round: 1 });
  expect(late.body.status).not.toBe('merged');
}, 120_000);

it('a fork’s change follows upstream, and clashes when upstream changes the same property', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const dev = await person('contributor');
  const { body: fork } = await dev.post(`/api/ontologies/${id}/forks`).send({ name: 'Ours' });
  const at = `/api/ontologies/${id}/forks/${fork.slug}`;
  const edited = await dev.post(`${at}/edits`).send({ ops: [inOrder] });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  await merge(owner, id, [{ op: 'updateAnnotations', iri: 'v:Step', set: { comment: 'Any step.' } }]);
  const synced = await dev.post(`${at}/sync`);
  expect(synced.body.synced, JSON.stringify(synced.body)).toBe(true);
  await merge(owner, id, [{ op: 'setCharacteristics', iri: 'v:steps', characteristics: ['functional'] }]);
  const clash = (await dev.post(`${at}/sync`)).body;
  expect(clash.synced).toBeFalsy();
  expect(clash.conflicts.map((c: { curie: string }) => c.curie)).toEqual(['v:steps']);
}, 120_000);

it('an agent’s proposal can add such a property, and turn it on and off', async () => {
  const g = await OntologyGraph.fromTurtle(`${file('https://example.org/v#')} <https://example.org/v> a owl:Ontology .`);
  const run = (from: OntologyGraph, terms: object[]) => { const { ops } = proposalToOps(from, terms as unknown as ProposedTerm[]); return { ops, graph: applyChangeOps(from, ops).graph }; };
  const steps = { action: 'update', kind: 'objectProperty', existing: 'v:steps' };
  const words = (iri: string) => iri.replace('https://example.org/v#', 'v:').replace('http://www.w3.org/2001/XMLSchema#', 'xsd:');
  const on = run(g, [
    { ...steps, ordered: true },
    ...['objectProperty', 'datatypeProperty', 'eitherProperty'].map((kind) => ({ action: 'add', kind, localName: kind, label: kind, definition: 'd', domain: ['v:Recipe'], range: { objectProperty: ['v:Step'], datatypeProperty: ['xsd:date'], eitherProperty: ['v:Step', 'xsd:string'] }[kind], ordered: true })),
  ]);
  const view = on.graph.view();
  expect([...view.objectProperties, ...view.datatypeProperties, ...view.eitherProperties!].map((p) => p.ordered)).toEqual([true, true, true, true]);
  expect(on.ops.map((op) => describeOp(op, words)).join('\n')).toMatch(/v:Step, in order\): d[\s\S]*xsd:date, in order\): d[\s\S]*, in order\): d\nKeep the values of v:steps in order, in a list/);
  expect(ontologyDigest(on.graph)).toContain('(values in order, in one RDF list, so SPARQL reads them with /rdf:rest*/rdf:first)');
  expect(ontologyDigest(g)).not.toContain('in order');
  // Said again it is no change.
  expect(run(on.graph, [{ ...steps, ordered: true }]).ops).toEqual([]);
  expect(run(on.graph, [{ ...steps, ordered: false }]).graph.propertyView('https://example.org/v#steps', 'objectProperty').ordered).toBeUndefined();
});
