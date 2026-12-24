import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { OntologyGraph, applyChangeOps } from '@concord/core';
import type { ChangeOp, ClassView } from '@concord/core/types';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { ontologyDigest } from '../src/llm/context.js';
import type { ProposedTerm } from '../src/llm/schemas.js';
import { describeOp, proposalToOps } from '../src/services/proposals.js';

/** Rules about how an address looks, one exact value, counts from a code list, and properties as values, through the API and in an agent's proposal. */

const app = createApp();
let n = 0;
beforeAll(async () => { await openDb(); });
type Agent = ReturnType<typeof request.agent>;
async function person(role: string) {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: `Values ${++n} ${Date.now()}`, role });
  return agent;
}
const file = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix v: <${ns}> .
v:Loan a owl:Class ; rdfs:label "loan"@en ; skos:definition "Money lent."@en ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty v:proof ; owl:maxCardinality 1 ] .
v:proof a owl:ObjectProperty ; rdfs:label "proof"@en ; skos:definition "A page that shows it."@en .
v:type a owl:ObjectProperty ; rdfs:label "type"@en ; skos:definition "What it is for."@en .
v:demo a owl:DatatypeProperty ; rdfs:label "demo"@en ; skos:definition "Whether it is made up."@en ; rdfs:range xsd:boolean .
v:Purpose a skos:ConceptScheme, owl:NamedIndividual ; skos:prefLabel "Purpose"@en ; skos:definition "Why money is lent."@en .
v:buy a skos:Concept, owl:NamedIndividual ; skos:prefLabel "buy"@en ; skos:definition "To buy."@en ; skos:inScheme v:Purpose ; skos:topConceptOf v:Purpose .
v:build a skos:Concept, owl:NamedIndividual ; skos:prefLabel "build"@en ; skos:definition "To build."@en ; skos:inScheme v:Purpose ; skos:topConceptOf v:Purpose .`;
const proof = { property: 'v:proof', kind: 'max', cardinality: 1 };
const add = (restriction: object) => ({ op: 'addRestriction', classIri: 'v:Loan', restriction });
const starts = (addressPattern: string | null, extra: object = {}) => ({ op: 'updateRestriction', classIri: 'v:Loan', restriction: proof, set: { addressPattern }, ...extra });

async function make(agent: Agent) {
  const ns = `https://example.org/values${++n}${Date.now()}#`;
  const res = await agent.post('/api/ontologies').send({ title: `Loans ${n}`, description: 'Loans people take.', prefix: 'v', governanceTemplate: 'solo-maintainer', turtle: file(ns), license: 'https://creativecommons.org/licenses/by/4.0/' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id as string, slug: res.body.slug as string, ns };
}
const propose = (agent: Agent, id: string, ops: object[]) => agent.post(`/api/ontologies/${id}/change-requests`).send({ title: 'A change', description: 'Why.', submit: true, ops });
async function merge(agent: Agent, id: string, ops: object[]) {
  const { body: cr } = await propose(agent, id, ops);
  const done = await agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round ?? 1 });
  expect(done.body.status, JSON.stringify([cr.error, done.body.validation?.lint])).toBe('merged');
  return done.body;
}
const rules = async (agent: Agent, id: string) => ((await agent.get(`/api/ontologies/${id}/view`)).body.classes as ClassView[]).find((c) => c.label === 'loan')!.restrictions;

it('a contributor proposes them, a stranger cannot, and a bad one says why', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const helper = await person('contributor');
  for (const op of [starts('^https://'), add({ property: 'v:type', kind: 'exactly', cardinality: 1, filler: 'v:Purpose' }), add({ property: 'v:demo', kind: 'value', literal: 'true' }), add({ property: 'v:type', kind: 'only', oneOf: ['v:proof', 'v:demo'] })]) {
    const { body } = await propose(helper, id, [op]);
    expect([body.status, body.classification?.level], JSON.stringify([op, body.validation?.lint])).toEqual(['review', 'major']);
    expect((await propose(request.agent(app), id, [op])).status).toBe(401);
  }
  for (const [op, why] of [[starts('('), /pattern/], [add({ property: 'v:demo', kind: 'value', literal: 'perhaps' }), /must be .*true.* or .*false/], [add({ property: 'v:demo', kind: 'max', cardinality: 1, addressPattern: '^https://' }), /plain values/]] as const) {
    const { body } = await propose(helper, id, [op]);
    expect(body.status).toBe('needs-work');
    expect(JSON.stringify(body.validation.lint)).toMatch(why);
  }
}, 90_000);

it('two edits of how one address looks do not overwrite each other', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const late = (await propose(owner, id, [starts('^https://b\\.example/', { expect: { addressPattern: null } })])).body;
  await merge(owner, id, [starts('^https://a\\.example/', { expect: { addressPattern: null } })]);
  const res = await owner.post(`/api/change-requests/${late.id}/reviews`).send({ decision: 'approve', round: late.round ?? 1 });
  expect(res.body.status).not.toBe('merged');
  expect((await rules(owner, id))[0].addressPattern).toBe('^https://a\\.example/');
}, 90_000);

it('a fork that changes how an address looks has changed that class alone, and follows upstream', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const dev = await person('contributor');
  const { body: fork } = await dev.post(`/api/ontologies/${id}/forks`).send({ name: 'Ours' });
  const at = `/api/ontologies/${id}/forks/${fork.slug}`;
  const edited = await dev.post(`${at}/edits`).send({ ops: [starts('^https://')] });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  expect((await dev.get(at)).body.terms.map((t: { curie: string }) => t.curie)).toEqual(['v:Loan']);
  await merge(owner, id, [{ op: 'updateAnnotations', iri: 'v:proof', set: { comment: 'Any page.' } }]);
  const synced = await dev.post(`${at}/sync`);
  expect(synced.body.synced, JSON.stringify(synced.body)).toBe(true);
  await merge(owner, id, [starts('^http://')]);
  const clash = (await dev.post(`${at}/sync`)).body;
  expect(clash.synced).toBeFalsy();
  expect(clash.conflicts.map((c: { curie: string }) => c.curie)).toEqual(['v:Loan']);
}, 120_000);

it('a release checks data against them, and its page and skill say them in words', async () => {
  const owner = await person('steward');
  const { id, slug, ns } = await make(owner);
  await merge(owner, id, [starts('^https?://'), add({ property: 'v:type', kind: 'exactly', cardinality: 1, filler: 'v:Purpose' }), add({ property: 'v:type', kind: 'max', cardinality: 1, oneOf: ['v:buy'] }), add({ property: 'v:demo', kind: 'value', literal: 'true' })]);
  const draft = await owner.post(`/api/ontologies/${id}/releases`).send({});
  const published = await owner.post(`/api/releases/${draft.body.id}/publish`).send({});
  expect(published.body.status, JSON.stringify(published.body)).toBe('published');
  const at = `/def/${slug}/${published.body.version}`;
  const failed = async (data: string) => ((await request(app).post(at).set('Content-Type', 'text/turtle').set('Accept', 'application/json').send(`@prefix v: <${ns}> . <https://d.example/1> a v:Loan ${data} .`)).body.results as { path?: string }[]).map((r) => JSON.stringify(r)).join();
  expect(await failed('; v:type v:buy ; v:proof <https://a.example/>')).not.toMatch(/Pattern|Qualified/);
  expect(await failed('; v:type v:buy, v:build ; v:proof <urn:x:y>')).toMatch(/Pattern.*Qualified|Qualified.*Pattern/);
  const page = (await request(app).get(at).set('Accept', 'text/html')).text;
  expect(page).toContain('each web address has to start with “http://” or “https://”');
  expect(page).toContain('of these:');
  const skill = (await request(app).get(`${at}/SKILL.md`)).text;
  expect(skill).toContain('each value needs an IRI, which has to start with “http://” or “https://”');
  expect(skill).toContain('`v:type`: exactly 1 code from the list `v:Purpose`');
  expect(skill).toContain('`v:type`: at most 1 of the codes `v:buy`');
  expect(skill).toContain('`v:demo`: the value `"true"`');
}, 120_000);

it('an agent proposes them in its own words, and changes them later', () => {
  const g = applyChangeOps(OntologyGraph.empty({ iri: 'https://example.org/l', namespace: 'https://example.org/l#', prefix: 'l', title: 'L', description: 'l' }), [
    { op: 'addConceptScheme', localName: 'Purpose', label: 'Purpose', definition: 'Why.' }, { op: 'addConcept', localName: 'buy', label: 'buy', definition: 'To buy.', scheme: 'l:Purpose' }, { op: 'addConcept', localName: 'build', label: 'build', definition: 'To build.', scheme: 'l:Purpose' },
  ]).graph;
  const compact = (iri: string) => iri.replace('https://example.org/l#', 'l:');
  const terms = [
    { action: 'add', kind: 'class', localName: 'Loan', label: 'loan', definition: 'Money lent.', restrictions: [
      { property: 'isDemo', kind: 'value', value: 'true' },
      { property: 'proof', kind: 'max', cardinality: 1, addressStartsWith: ['https://'] },
      { property: 'type', kind: 'exactly', cardinality: 1, filler: 'l:Purpose' },
      { property: 'type', kind: 'max', cardinality: 1, oneOf: ['l:buy', 'l:build'] },
    ] },
    { action: 'add', kind: 'datatypeProperty', localName: 'isDemo', label: 'is demo', definition: 'Made up.', range: ['xsd:boolean'] },
    { action: 'add', kind: 'objectProperty', localName: 'proof', label: 'proof', definition: 'A page.' },
    { action: 'add', kind: 'objectProperty', localName: 'type', label: 'type', definition: 'What for.' },
  ] as unknown as ProposedTerm[];
  // A rule about a property that comes later in the same proposal used to fail, as the class was added first.
  const { ops } = proposalToOps(g, terms);
  const after = applyChangeOps(g, ops).graph;
  const loan = (x: OntologyGraph) => (x.term('https://example.org/l#Loan') as ClassView).restrictions;
  expect(loan(after)).toHaveLength(4);
  expect(ops.map((op) => describeOp(op, compact)).join('\n')).toMatch(/web address of each value has to start with “https:\/\/”/);
  expect(ontologyDigest(after)).toContain('[the web address of each value has to start with “https://”]');

  const again = (restriction: object) => proposalToOps(after, [{ action: 'update', kind: 'class', existing: 'l:Loan', restrictions: [restriction] }] as unknown as ProposedTerm[]).ops;
  const proofRule = { property: 'l:proof', kind: 'max', cardinality: 1 };
  const applied = (ops: ChangeOp[]) => loan(applyChangeOps(after, ops).graph).find((r) => r.property.endsWith('#proof'))!;
  const moved = again({ ...proofRule, addressStartsWith: ['https://a.example/'] });
  expect(applied(moved).addressPattern).toBe('^https://a\\.example/');
  expect(moved.map((op) => describeOp(op, compact)).join()).toContain('start with “https://a.example/”');
  expect(applied(again({ ...proofRule, addressStartsWith: [] }))).toMatchObject({ nodeKind: 'iri' });
  expect(applied(again({ ...proofRule, addressStartsWith: [] })).addressPattern).toBeUndefined();
  expect(applied(again({ ...proofRule, webAddress: false })).nodeKind).toBeUndefined();
  // Made advice, it keeps what it asks of addresses.
  expect(applied(again({ ...proofRule, strength: 'should' }))).toMatchObject({ strength: 'should', addressPattern: '^https://' });
  // Another count of codes is a rule of its own, not other codes for the first.
  expect(again({ property: 'l:type', kind: 'min', cardinality: 1, oneOf: ['l:buy'] })).toEqual([expect.objectContaining({ op: 'addRestriction' })]);
});
