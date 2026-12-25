import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { OntologyGraph, applyChangeOps } from '@concord/core';
import type { ChangeOp, FieldRule } from '@concord/core/types';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { type ProposedTerm, ProposedTermSchema } from '../src/llm/schemas.js';
import { describeOp, proposalToOps } from '../src/services/proposals.js';

/** Rules about a record that another links to (docs/rules-between-fields.md), through the API and in agents' proposals. */

const app = createApp();
let n = 0;
beforeAll(async () => { await openDb(); });
type Agent = ReturnType<typeof request.agent>;
async function person(role: string) {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: `Linked ${++n} ${Date.now()}`, role });
  return agent;
}
const file = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix v: <${ns}> .
v:Purchase a owl:Class ; rdfs:label "purchase"@en ; skos:definition "Buying a home."@en .
v:Appraisal a owl:Class ; rdfs:label "appraisal report"@en ; skos:definition "What a home is worth."@en .
v:appraisal a owl:ObjectProperty ; rdfs:label "appraisal"@en ; skos:definition "Its appraisal."@en ; rdfs:domain v:Purchase ; rdfs:range v:Appraisal .
v:completedOn a owl:DatatypeProperty ; rdfs:label "completion date"@en ; skos:definition "When it was done."@en ; rdfs:domain v:Appraisal ; rdfs:range xsd:date .
v:outcome a owl:DatatypeProperty ; rdfs:label "outcome"@en ; skos:definition "How it went."@en ; rdfs:domain v:Appraisal ; rdfs:range xsd:string .
v:closingOn a owl:DatatypeProperty ; rdfs:label "closing date"@en ; skos:definition "When it closes."@en ; rdfs:domain v:Purchase ; rdfs:range xsd:date .`;
const inTime: FieldRule = { kind: 'compare', property: 'v:completedOn', compare: 'lessThan', other: 'v:closingOn', link: 'v:appraisal' };
const fine: FieldRule = { kind: 'linked', link: 'v:appraisal', property: 'v:outcome', values: ['accepted', 'waived'] };
const add = (rule: object) => ({ op: 'addFieldRule', classIri: 'v:Purchase', rule });
async function make(agent: Agent) {
  const ns = `https://example.org/linked${++n}${Date.now()}#`;
  const res = await agent.post('/api/ontologies').send({ title: `Linked ${n}`, description: 'Homes.', prefix: 'v', governanceTemplate: 'solo-maintainer', turtle: file(ns), license: 'https://creativecommons.org/licenses/by/4.0/' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id as string, slug: res.body.slug as string, ns };
}
const propose = (agent: Agent, id: string, ops: object[]) => agent.post(`/api/ontologies/${id}/change-requests`).send({ title: 'A change', description: 'Why.', submit: true, ops });
async function merge(agent: Agent, id: string, ops: object[]) {
  const { body: cr } = await propose(agent, id, ops);
  const done = await agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round ?? 1 });
  expect(done.body.status, JSON.stringify([cr.error, done.body.validation?.lint])).toBe('merged');
}
const [LATE, REFUSED] = ['The appraisal’s completion date must be before closing date', 'The appraisal’s outcome must be “accepted” or “waived”'];

it('a release checks the linked records in data, and says the rules on its page and in its skill', async () => {
  const owner = await person('steward');
  const { id, slug, ns } = await make(owner);
  for (const bad of [add({ ...inTime, link: 'v:closingOn' }), add({ ...inTime, link: 4 }), add({ ...fine, values: 'accepted' }), add({ ...fine, property: undefined }), add({ ...inTime, other: 'v:outcome' })]) {
    const { body } = await propose(owner, id, [bad]);
    expect([body.status, body.validation?.lint[0].code], JSON.stringify(bad)).toEqual(['needs-work', 'change-not-applicable']);
  }
  const many = Array.from({ length: 30_000 }, (_, i) => String(i));
  expect((await propose(owner, id, [add({ ...fine, values: many })])).body.error).toMatch(/codes/);
  await merge(owner, id, [add(inTime), add(fine)]);
  const draft = await owner.post(`/api/ontologies/${id}/releases`).send({});
  const published = await owner.post(`/api/releases/${draft.body.id}/publish`).send({});
  expect(published.body.status, JSON.stringify(published.body)).toBe('published');
  const at = `/def/${slug}/${published.body.version}`;
  const send = async (data: string) => (await request(app).post(at).set('Content-Type', 'text/turtle').set('Accept', 'application/json').send(`@prefix v: <${ns}> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . <https://d.example/1> a v:Purchase ; v:closingOn "2026-03-01"^^xsd:date ; v:appraisal <https://d.example/2> . ${data}`)).body.results.map((r: { message: string }) => r.message).sort();
  const appraisal = (day: string, outcome: string) => `<https://d.example/2> a v:Appraisal ; v:completedOn "${day}"^^xsd:date ; v:outcome "${outcome}" .`;
  expect(await send(appraisal('2026-04-01', 'refused'))).toEqual([LATE, REFUSED]);
  expect(await send(appraisal('2026-02-01', 'waived'))).toEqual([]);
  expect(await send('<https://d.example/2> a v:Appraisal .')).toEqual([]);
  const html = (await request(app).get(at).set('Accept', 'text/html')).text;
  const text = html.replace(/<[^>]+>/g, '');
  expect(text).toContain(LATE);
  expect(text).toContain(REFUSED);
  const skill = (await request(app).get(`${at}/SKILL.md`)).text;
  expect(skill).toContain('The `v:appraisal`’s `v:completedOn` must be before `v:closingOn`');
}, 120_000);

it('a fork’s rule about a linked record replays on what upstream changed since', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const dev = await person('contributor');
  const { body: fork } = await dev.post(`/api/ontologies/${id}/forks`).send({ name: 'Ours' });
  const at = `/api/ontologies/${id}/forks/${fork.slug}`;
  const edited = await dev.post(`${at}/edits`).send({ ops: [add(inTime), add(fine)] });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  await merge(owner, id, [{ op: 'addClass', localName: 'Other', label: 'other', definition: 'Another thing.' }]);
  expect((await dev.post(`${at}/sync`)).body.synced).toBe(true);
  // The properties it names are not changed by it.
  expect((await dev.get(at)).body.terms.map((t: { curie: string }) => t.curie)).toEqual(['v:Purchase']);
}, 120_000);

it('an agent’s proposal can hold both, about terms it adds itself', async () => {
  const E = 'https://example.org/v#';
  const g = await OntologyGraph.fromTurtle(`${file(E)} <https://example.org/v> a owl:Ontology .`);
  const terms = [
    { action: 'add', kind: 'datatypeProperty', localName: 'signedOn', label: 'signed on', definition: 'When it was signed.', domain: ['v:Purchase'], range: ['xsd:date'] },
    { action: 'update', kind: 'class', existing: 'v:Purchase', fieldRules: [
      { kind: 'compare', link: 'v:appraisal', property: 'v:completedOn', compare: 'lessThanOrEquals', other: 'signedOn', message: 'Appraise it first.' },
      { kind: 'linked', link: 'v:appraisal', property: 'v:outcome', values: ['accepted'] }, { kind: 'linked', link: 'v:appraisal', property: 'v:outcome' },
    ] },
  ].map((t) => ProposedTermSchema.parse(t)) as ProposedTerm[];
  const { ops, warnings } = proposalToOps(g, terms);
  expect(warnings.join()).toMatch(/left out/);
  const rules = applyChangeOps(g, ops).graph.classView(E + 'Purchase').fieldRules;
  expect(rules).toHaveLength(2);
  expect(rules).toContainEqual({ kind: 'compare', property: E + 'completedOn', compare: 'lessThanOrEquals', other: E + 'signedOn', link: E + 'appraisal', messages: [{ text: 'Appraise it first.', language: 'en' }] });
  expect(rules).toContainEqual({ kind: 'linked', link: E + 'appraisal', property: E + 'outcome', values: ['accepted'], datatype: 'http://www.w3.org/2001/XMLSchema#string' });
  expect(describeOp(add(inTime) as ChangeOp, (x) => x)).toBe('Add a rule to v:Purchase: “The v:appraisal’s v:completedOn must be before (or less than) v:closingOn”');
});
