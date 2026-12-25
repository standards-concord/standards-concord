import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { OntologyGraph, applyChangeOps } from '@concord/core';
import type { ChangeOp, FieldRule } from '@concord/core/types';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { type ProposedTerm, ProposedTermSchema } from '../src/llm/schemas.js';
import { describeOp, proposalToOps } from '../src/services/proposals.js';

/** Values that go together in one list, and the types a record states (docs/rules-between-fields.md), through the API and in agents' proposals. */

const app = createApp();
let n = 0;
beforeAll(async () => { await openDb(); });
type Agent = ReturnType<typeof request.agent>;
async function person(role: string) {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: `Types ${++n} ${Date.now()}`, role });
  return agent;
}
const file = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix v: <${ns}> .
v:Credential a owl:Class ; rdfs:label "credential"@en ; skos:definition "A signed claim."@en .
v:Income a owl:Class ; rdfs:label "income credential"@en ; skos:definition "A credential about income."@en ; rdfs:subClassOf v:Credential .
v:tag a owl:DatatypeProperty ; rdfs:label "tag"@en ; skos:definition "A word."@en ; rdfs:domain v:Income ; rdfs:range xsd:string .`;
const both: FieldRule = { kind: 'types', is: 'includes', types: ['v:Credential'] };
const tags: FieldRule = { kind: 'condition', when: { property: 'v:tag', is: 'oneOf', values: ['loan'] }, then: { property: 'v:tag', is: 'includes', values: ['cash-out', 'plain'] } };
const add = (rule: object, classIri = 'v:Income') => ({ op: 'addFieldRule', classIri, rule });
async function make(agent: Agent) {
  const ns = `https://example.org/types${++n}${Date.now()}#`;
  const res = await agent.post('/api/ontologies').send({ title: `Types ${n}`, description: 'Claims.', prefix: 'v', governanceTemplate: 'solo-maintainer', turtle: file(ns), license: 'https://creativecommons.org/licenses/by/4.0/' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id as string, slug: res.body.slug as string, ns };
}
const propose = (agent: Agent, id: string, ops: object[]) => agent.post(`/api/ontologies/${id}/change-requests`).send({ title: 'A change', description: 'Why.', submit: true, ops });
async function merge(agent: Agent, id: string, ops: object[]) {
  const { body: cr } = await propose(agent, id, ops);
  const done = await agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round ?? 1 });
  expect(done.body.status, JSON.stringify([cr.error, done.body.validation?.lint])).toBe('merged');
}

it('a release checks both kinds of rule in data, and says them on its page and in its skill', async () => {
  const owner = await person('steward');
  const { id, slug, ns } = await make(owner);
  for (const bad of [add({ ...both, types: [] }), add({ ...both, types: 'v:Credential' }), add({ kind: 'types' }), add({ ...both, is: 'excludes', types: ['v:Income'] }), add({ ...tags, then: { ...tags.when, is: 'includes' } })]) {
    const { body } = await propose(owner, id, [bad]);
    expect([body.status, body.validation?.lint[0].code], JSON.stringify(bad)).toEqual(['needs-work', 'change-not-applicable']);
  }
  await merge(owner, id, [add(both), add(tags)]);
  const draft = await owner.post(`/api/ontologies/${id}/releases`).send({});
  const published = await owner.post(`/api/releases/${draft.body.id}/publish`).send({});
  expect(published.body.status, JSON.stringify(published.body)).toBe('published');
  const at = `/def/${slug}/${published.body.version}`;
  const send = async (data: string) => (await request(app).post(at).set('Content-Type', 'text/turtle').set('Accept', 'application/json').send(`@prefix v: <${ns}> . <https://d.example/1> a ${data} .`)).body.results.map((r: { message: string }) => r.message);
  expect(await send('v:Income')).toEqual(['A record must also state the type credential']);
  expect(await send('v:Income, v:Credential ; v:tag "loan"')).toEqual(['When tag includes “loan”, it must also include “cash-out” or “plain”']);
  expect(await send('v:Income, v:Credential ; v:tag "loan", "plain"')).toEqual([]);
  const text = (await request(app).get(at).set('Accept', 'text/html')).text.replace(/<[^>]+>/g, '');
  expect(text).toContain('A record must also state the type credential');
  expect(text).toContain('When tag includes “loan”, it must also include “cash-out” or “plain”');
  const skill = (await request(app).get(`${at}/SKILL.md`)).text;
  expect(skill).toContain('A record must also state the type `v:Credential`');
}, 120_000);

it('a fork’s rules replay on what upstream changed since', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const dev = await person('contributor');
  const { body: fork } = await dev.post(`/api/ontologies/${id}/forks`).send({ name: 'Ours' });
  const at = `/api/ontologies/${id}/forks/${fork.slug}`;
  const edited = await dev.post(`${at}/edits`).send({ ops: [add(both), add(tags)] });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  await merge(owner, id, [{ op: 'addClass', localName: 'Other', label: 'other', definition: 'Another thing.' }]);
  expect((await dev.post(`${at}/sync`)).body.synced).toBe(true);
  expect((await dev.get(at)).body.terms.map((t: { curie: string }) => t.curie)).toEqual(['v:Income']);
}, 120_000);

it('an agent’s proposal can hold both, about terms it adds itself', async () => {
  const E = 'https://example.org/v#';
  const g = await OntologyGraph.fromTurtle(`${file(E)} <https://example.org/v> a owl:Ontology .`);
  const terms = [
    { action: 'add', kind: 'class', localName: 'Signed', label: 'signed', definition: 'Anything signed.' },
    { action: 'update', kind: 'class', existing: 'v:Income', fieldRules: [
      { kind: 'types', states: 'includes', types: ['v:Credential', 'Signed'], message: 'Name all three.' }, { kind: 'types', states: 'excludes' },
      { kind: 'condition', when: { property: 'v:tag', is: 'oneOf', values: ['a'] }, then: { property: 'v:tag', is: 'excludes', values: ['b'] } },
    ] },
  ].map((t) => ProposedTermSchema.parse(t)) as ProposedTerm[];
  const { ops, warnings } = proposalToOps(g, terms);
  expect(warnings.join()).toMatch(/left out/);
  const rules = applyChangeOps(g, ops).graph.classView(E + 'Income').fieldRules;
  expect(rules).toHaveLength(2);
  expect(rules).toContainEqual({ kind: 'types', is: 'includes', types: [E + 'Credential', E + 'Signed'], messages: [{ text: 'Name all three.', language: 'en' }] });
  expect(rules).toContainEqual({ kind: 'condition', when: { property: E + 'tag', is: 'oneOf', values: ['a'], datatype: `http://www.w3.org/2001/XMLSchema#string` }, then: { property: E + 'tag', is: 'excludes', values: ['b'], datatype: `http://www.w3.org/2001/XMLSchema#string` } });
  expect(describeOp(add(both) as ChangeOp, (x) => x)).toBe('Add a rule to v:Income: “A record must also state the type v:Credential”');
});
