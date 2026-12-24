import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { OntologyGraph, applyChangeOps, type FieldRule } from '@concord/core';
import type { ChangeOp } from '@concord/core/types';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { ontologyDigest } from '../src/llm/context.js';
import { type ProposedTerm, ProposedTermSchema } from '../src/llm/schemas.js';
import { checkRuleCodes } from '../src/services/changeRequests.js';
import { describeOp, proposalToOps } from '../src/services/proposals.js';

/** Rules between the properties of a record (docs/rules-between-fields.md), through the API: proposing, forking, releasing, checking data. */

const app = createApp();
let n = 0;
beforeAll(async () => { await openDb(); });
type Agent = ReturnType<typeof request.agent>;
async function person(role: string) {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: `Between ${++n} ${Date.now()}`, role });
  return agent;
}
const file = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix v: <${ns}> .
v:Loan a owl:Class ; rdfs:label "loan"@en ; skos:definition "Money lent to a person."@en .
v:start a owl:DatatypeProperty ; rdfs:label "start date"@en ; skos:definition "When a loan starts."@en ; rdfs:domain v:Loan ; rdfs:range xsd:date .
v:end a owl:DatatypeProperty ; rdfs:label "end date"@en ; skos:definition "When a loan ends."@en ; rdfs:domain v:Loan ; rdfs:range xsd:date .
v:email a owl:DatatypeProperty ; rdfs:label "email"@en ; skos:definition "An email address."@en ; rdfs:domain v:Loan ; rdfs:range xsd:string .
v:phone a owl:DatatypeProperty ; rdfs:label "phone"@en ; skos:definition "A phone number."@en ; rdfs:domain v:Loan ; rdfs:range xsd:string .`;
const before: FieldRule = { kind: 'compare', property: 'v:start', compare: 'lessThan', other: 'v:end' };
const reach: FieldRule = { kind: 'group', count: 'atLeastOne', properties: ['v:email', 'v:phone'] };
const ORDER = { text: 'End <b>after</b> the start.', language: 'en' };
const add = (rule: object, classIri = 'v:Loan') => ({ op: 'addFieldRule', classIri, rule });

async function make(agent: Agent) {
  const ns = `https://example.org/between${++n}${Date.now()}#`;
  const res = await agent.post('/api/ontologies').send({ title: `Loans ${n}`, description: 'Money lent to people.', prefix: 'v', governanceTemplate: 'solo-maintainer', turtle: file(ns), license: 'https://creativecommons.org/licenses/by/4.0/' });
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

it('a rule is breaking and advice is not, a contributor can propose but not merge one, and one that can’t work is refused', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const visitor = await person('contributor');
  const must = await propose(visitor, id, [add(before)]);
  expect(must.body.classification).toMatchObject({ level: 'major', reasons: [{ rule: 'field-rule-added' }] });
  expect(must.body.classification.reasons[0].message).toContain('v:start must be before v:end');
  expect((await propose(visitor, id, [add({ ...before, strength: 'should' })])).body.classification.level).toBe('minor');
  await visitor.post(`/api/change-requests/${must.body.id}/reviews`).send({ decision: 'approve', round: 1 });
  expect((await owner.get(`/api/change-requests/${must.body.id}`)).body.status).toBe('review');
  expect((await propose(request.agent(app), id, [add(before)])).status).toBe(401);
  for (const bad of [add({ ...before, other: 'v:email' }), add({}), { op: 'addFieldRule', classIri: 'v:Loan' }, add({ ...reach, properties: 'v:email' }), add({ kind: 'condition', when: null, then: 5 })]) {
    const { body } = await propose(owner, id, [bad]);
    expect([body.status, body.validation?.lint[0].code], JSON.stringify(bad)).toEqual(['needs-work', 'change-not-applicable']);
  }
}, 90_000);

it('a release checks data against the rules, and says them on its page and in its skill', async () => {
  const owner = await person('steward');
  const { id, slug, ns } = await make(owner);
  await merge(owner, id, [add({ ...before, messages: [ORDER] }), add({ ...reach, strength: 'should' })]);
  const draft = await owner.post(`/api/ontologies/${id}/releases`).send({});
  const published = await owner.post(`/api/releases/${draft.body.id}/publish`).send({});
  expect(published.body.status, JSON.stringify(published.body)).toBe('published');
  const at = `/def/${slug}/${published.body.version}`;
  const send = (data: string) => request(app).post(at).set('Content-Type', 'text/turtle').set('Accept', 'application/json').send(`@prefix v: <${ns}> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . <https://d.example/1> a v:Loan ${data} .`);
  const wrong = (await send('; v:email "a@example.org" ; v:start "2026-03-01"^^xsd:date ; v:end "2026-02-01"^^xsd:date')).body;
  expect(wrong).toMatchObject({ conforms: false, summary: { violations: 1 }, results: [{ message: ORDER.text, constraint: 'http://www.w3.org/ns/shacl#LessThanConstraintComponent' }] });
  const silent = (await send('')).body;
  expect(silent).toMatchObject({ conforms: true, summary: { violations: 0, warnings: 1 }, results: [{ message: 'At least one of email and phone should be given' }] });
  const page = (await request(app).get(at).set('Accept', 'text/html')).text;
  const text = page.replace(/<[^>]+>/g, '');
  expect(text).toContain('Start date must be before end date');
  expect(text).toContain('At least one of email and phone should be given');
  expect(page).toContain('“End &lt;b&gt;after&lt;/b&gt; the start.”');
  const skill = (await request(app).get(`${at}/SKILL.md`)).text;
  expect(skill).toContain('- `v:start` must be before `v:end`; message if broken');
}, 120_000);

it('a fork’s rule follows upstream, and only the class it is on counts as changed', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const dev = await person('contributor');
  const { body: fork } = await dev.post(`/api/ontologies/${id}/forks`).send({ name: 'Ours' });
  const at = `/api/ontologies/${id}/forks/${fork.slug}`;
  await merge(owner, id, [add(before)]);
  expect((await dev.post(`${at}/sync`)).body.synced).toBe(true);
  const edited = await dev.post(`${at}/edits`).send({ ops: [{ op: 'updateFieldRule', classIri: 'v:Loan', rule: before, set: { messages: [ORDER] }, expect: { messages: [] } }] });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  expect((await dev.get(at)).body.terms.map((t: { curie: string }) => t.curie)).toEqual(['v:Loan']);
  await merge(owner, id, [{ op: 'updateFieldRule', classIri: 'v:Loan', rule: before, set: { messages: [{ text: 'Another.', language: 'en' }] } }]);
  const clash = (await dev.post(`${at}/sync`)).body;
  expect(clash.synced).toBeFalsy();
  expect(clash.conflicts.map((c: { curie: string }) => c.curie)).toEqual(['v:Loan']);
}, 120_000);

it('an agent’s proposal adds rules to new and existing classes, and changes to a rule keep its message', async () => {
  const E = 'https://example.org/v#';
  const g = applyChangeOps(await OntologyGraph.fromTurtle(`${file(E)} <https://example.org/v> a owl:Ontology .`), [{ op: 'addConceptScheme', localName: 'Statuses', label: 'statuses', definition: 'How far it got.' }, { op: 'addConcept', scheme: E + 'Statuses', localName: 'closed', label: 'closed', definition: 'Paid back.' }]).graph;
  const after = (from: OntologyGraph, ...terms: object[]) => { const { ops, warnings } = proposalToOps(from, terms.map((t) => ProposedTermSchema.parse(t)) as ProposedTerm[]); return { ops, warnings, graph: applyChangeOps(from, ops).graph }; };
  const about = (...fieldRules: object[]) => ({ action: 'update', kind: 'class', existing: 'v:Loan', fieldRules });
  const said = after(g, { action: 'add', kind: 'objectProperty', localName: 'status', label: 'status', definition: 'How far a loan got.', domain: ['v:Loan'] },
    about({ ...before, message: 'Ends later.' }, { kind: 'condition', when: { property: 'status', is: 'oneOf', values: ['v:closed'] }, then: { property: 'v:end', is: 'given' } }, { kind: 'compare', property: 'v:start' }),
    { action: 'add', kind: 'class', localName: 'Gift', label: 'gift', definition: 'Money given.', fieldRules: [{ ...reach, strength: 'may' }] });
  expect(said.warnings.join()).toMatch(/left out/);
  expect(said.graph.classView(E + 'Loan').fieldRules).toHaveLength(2);
  expect(said.graph.classView(E + 'Loan').fieldRules).toContainEqual({ kind: 'condition', when: { property: E + 'status', is: 'oneOf', values: [E + 'closed'] }, then: { property: E + 'end', is: 'given' } });
  expect(said.graph.classView(E + 'Gift').fieldRules).toMatchObject([{ kind: 'group', strength: 'may' }]);
  const advised = after(said.graph, about({ ...before, strength: 'should' })).graph;
  expect(advised.classView(E + 'Loan').fieldRules).toContainEqual({ kind: 'compare', property: E + 'start', compare: 'lessThan', other: E + 'end', strength: 'should', messages: [{ text: 'Ends later.', language: 'en' }] });
  expect(after(advised, about({ ...before, strength: 'should', message: 'Later!' })).ops).toMatchObject([{ op: 'updateFieldRule' }]);
  expect(after(advised, about({ ...before, strength: 'should' })).ops).toEqual([]);
  expect(ontologyDigest(advised)).toContain('[rule: When v:status is v:closed, v:end must be given]');
  const line = (op: object) => describeOp(op as ChangeOp, (x) => x);
  expect(line(add({ ...before, messages: [ORDER] }))).toBe('Add a rule to v:Loan: “v:start must be before (or less than) v:end”; message: “End <b>after</b> the start.”');
  expect(line({ op: 'updateFieldRule', classIri: 'v:Loan', rule: reach, set: { messages: [] } })).toBe('Change the rule “At least one of v:email and v:phone must be given” of v:Loan: remove its message');
});

it('counts the values that conditions list', () => {
  const values = Array.from({ length: 6000 }, (_, i) => String(i));
  const rule = { kind: 'condition', when: { property: 'v:email', is: 'oneOf', values }, then: { property: 'v:phone', is: 'given' } };
  expect(() => checkRuleCodes([add(rule)])).not.toThrow();
  expect(() => checkRuleCodes([add(rule), add(rule)])).toThrow(/at most 10,000/);
  expect(() => checkRuleCodes([{ op: 'addClass', fieldRules: [rule, rule] }])).toThrow(/at most 10,000/);
});
