import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { OntologyGraph, applyChangeOps } from '@concord/core';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import type { ProposedTerm } from '../src/llm/schemas.js';
import { describeOp, proposalToOps } from '../src/services/proposals.js';

/** Properties whose values are links in one place and text in another (docs/either-properties.md), through the API. */

const app = createApp();
let n = 0;
beforeAll(async () => { await openDb(); });
type Agent = ReturnType<typeof request.agent>;
async function person(role: string) {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: `Either ${++n} ${Date.now()}`, role });
  return agent;
}
const PREFIXES = `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> .`;
const file = (ns: string, kinds: string) => `${PREFIXES} @prefix v: <${ns}> .
v:Visit a owl:Class ; rdfs:label "visit"@en ; skos:definition "An occasion when a person went somewhere."@en .
v:Place a owl:Class ; rdfs:label "place"@en ; skos:definition "Somewhere a person can go."@en .
v:location a ${kinds} ; rdfs:label "location"@en ; skos:definition "Where a visit was."@en ; rdfs:domain v:Visit .`;
async function make(agent: Agent, kinds = 'owl:ObjectProperty') {
  const ns = `https://example.org/either${++n}${Date.now()}#`;
  const res = await agent.post('/api/ontologies').send({ title: `Visits ${n}`, description: 'Places people visited.', prefix: 'v', governanceTemplate: 'solo-maintainer', turtle: file(ns, kinds), license: 'https://creativecommons.org/licenses/by/4.0/' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id as string, slug: res.body.slug as string, ns, notes: res.body.importNotes as string[] | undefined };
}
const propose = (agent: Agent, id: string, ops: object[]) => agent.post(`/api/ontologies/${id}/change-requests`).send({ title: 'A change', description: 'Why.', submit: true, ops });
async function merge(agent: Agent, id: string, ops: object[]) {
  const { body: cr } = await propose(agent, id, ops);
  const done = await agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round ?? 1 });
  expect(done.body.status, JSON.stringify([cr.error, done.body.validation?.lint])).toBe('merged');
  return cr;
}
const rule = (restriction: object) => ({ op: 'addRestriction', classIri: 'v:Visit', restriction: { property: 'v:location', ...restriction } });

it('a file that says a property is of both kinds makes one that takes links or text, with a note, and its release checks data so', async () => {
  const owner = await person('steward');
  const { id, slug, ns, notes } = await make(owner, 'owl:ObjectProperty , owl:DatatypeProperty');
  expect(notes).toEqual([expect.stringMatching(/links to things and also that it holds text.*Concord made it a property that takes links or text/)]);
  const view = (await owner.get(`/api/ontologies/${id}/view`)).body;
  expect(view.eitherProperties).toMatchObject([{ iri: `${ns}location`, kind: 'eitherProperty' }]);
  await merge(owner, id, [rule({ kind: 'min', cardinality: 1 }), rule({ kind: 'only', anyOf: ['v:Place', 'xsd:string'] })]);
  const draft = await owner.post(`/api/ontologies/${id}/releases`).send({});
  const published = await owner.post(`/api/releases/${draft.body.id}/publish`).send({});
  expect(published.body.status, JSON.stringify(published.body)).toBe('published');
  expect(published.body.version).toBe('1.0.0');
  const at = `/def/${slug}/${published.body.version}`;
  const check = async (data: string) => (await request(app).post(at).set('Content-Type', 'text/turtle').set('Accept', 'application/json').send(`${PREFIXES} @prefix v: <${ns}> . <https://d.example/1> a v:Visit ${data} . <https://d.example/park> a v:Place .`)).body.conforms;
  expect(await check('; v:location "the park"')).toBe(true);
  expect(await check('; v:location <https://d.example/park>')).toBe(true);
  expect(await check('; v:location 5')).toBe(false);
  expect(await check('')).toBe(false);
  const page = (await request(app).get(at).set('Accept', 'text/html')).text;
  expect(page).toContain('Link or text properties');
  expect(page).toMatch(/<\/a> <span class="kw">or<\/span> <a [^>]*>place<\/a>/);
  const skill = (await request(app).get(`${at}/SKILL.md`)).text;
  expect(skill).toMatch(/`v:location`: at least 1 \(required\)/);
  expect(skill).toMatch(/`v:location`: only values that are `xsd:string` or `v:Place`/);
}, 120_000);

it('changing a property’s kind is breaking both ways, a contributor can propose but not merge it, and a rule can hold it back', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const visitor = await person('contributor');
  const toEither = { op: 'setPropertyKind', iri: 'v:location', kind: 'eitherProperty', range: ['v:Place', 'xsd:string'] };
  const asked = await propose(visitor, id, [toEither]);
  expect(asked.body.classification).toMatchObject({ level: 'major', reasons: [{ rule: 'term-kind-changed' }] });
  await visitor.post(`/api/change-requests/${asked.body.id}/reviews`).send({ decision: 'approve', round: 1 });
  expect((await owner.get(`/api/change-requests/${asked.body.id}`)).body.status).toBe('review');
  expect((await propose(request.agent(app), id, [toEither])).status).toBe(401);

  await merge(owner, id, [toEither]);
  const back = { op: 'setPropertyKind', iri: 'v:location', kind: 'objectProperty' };
  await merge(owner, id, [rule({ kind: 'min', cardinality: 1, filler: 'xsd:string' })]);
  const held = await propose(owner, id, [back]);
  expect(held.body.status).toBe('needs-work');
  expect(held.body.validation.lint[0].message).toMatch(/is about text.*change or remove that rule first/);
  await merge(owner, id, [{ ...rule({ kind: 'min', cardinality: 1, filler: 'xsd:string' }), op: 'removeRestriction' }]);
  expect((await merge(owner, id, [back])).classification).toMatchObject({ level: 'major' });
  expect((await owner.get(`/api/ontologies/${id}/view`)).body.eitherProperties).toBeUndefined();

  for (const bad of [{ ...toEither, range: ['xsd:string'] }, { ...toEither, kind: 'class' }, { op: 'addEitherProperty', localName: 'x', label: 'x', definition: 'x', range: [] }]) {
    const { body } = await propose(owner, id, [bad]);
    expect([body.status, body.validation.lint[0].code], JSON.stringify(bad)).toEqual(['needs-work', 'change-not-applicable']);
  }
}, 120_000);

it('a fork’s change of kind follows upstream, and clashes when upstream changes what the property can hold', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const dev = await person('contributor');
  const { body: fork } = await dev.post(`/api/ontologies/${id}/forks`).send({ name: 'Ours' });
  const at = `/api/ontologies/${id}/forks/${fork.slug}`;
  const edited = await dev.post(`${at}/edits`).send({ ops: [{ op: 'setPropertyKind', iri: 'v:location', kind: 'eitherProperty', range: ['v:Place', 'xsd:string'] }, rule({ kind: 'only', anyOf: ['v:Place', 'xsd:string'] })] });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  expect((await dev.get(at)).body.terms.map((t: { curie: string }) => t.curie).sort()).toEqual(['v:Visit', 'v:location']);
  // A change to another term is followed.
  await merge(owner, id, [{ op: 'updateAnnotations', iri: 'v:Place', set: { comment: 'Any place.' } }]);
  const synced = await dev.post(`${at}/sync`);
  expect(synced.body.synced, JSON.stringify(synced.body)).toBe(true);
  // Upstream makes the same property take something else.
  await merge(owner, id, [{ op: 'setPropertyKind', iri: 'v:location', kind: 'eitherProperty', range: ['owl:Thing', 'xsd:date'] }]);
  const clash = (await dev.post(`${at}/sync`)).body;
  expect(clash.synced).toBeFalsy();
  expect(clash.conflicts.map((c: { curie: string }) => c.curie)).toEqual(['v:location']);
}, 120_000);

it('an agent’s proposal can add such a property, make one of an existing property and set its rules', async () => {
  const g = await OntologyGraph.fromTurtle(`${file('https://example.org/v#', 'owl:ObjectProperty')} <https://example.org/v> a owl:Ontology .`);
  const run = (terms: object[]) => { const { ops } = proposalToOps(g, terms as unknown as ProposedTerm[]); return { ops, view: applyChangeOps(g, ops).graph.view() }; };
  const added = run([{ action: 'add', kind: 'eitherProperty', localName: 'guide', label: 'guide', definition: 'Who showed the visitor around.', domain: ['v:Visit'], range: ['owl:Thing', 'xsd:string'] }]);
  expect(added.view.eitherProperties).toMatchObject([{ iri: 'https://example.org/v#guide', range: ['http://www.w3.org/2001/XMLSchema#string', 'http://www.w3.org/2002/07/owl#Thing'] }]);
  const changed = run([
    { action: 'update', kind: 'eitherProperty', existing: 'v:location', range: ['v:Place', 'xsd:string'] },
    { action: 'update', kind: 'class', existing: 'v:Visit', restrictions: [{ property: 'v:location', kind: 'only', anyOf: ['v:Place', 'xsd:string'] }] },
  ]);
  expect(changed.ops).toMatchObject([{ op: 'setPropertyKind', kind: 'eitherProperty' }, { op: 'addRestriction' }]);
  expect(changed.view.classes.find((c) => c.iri.endsWith('Visit'))!.restrictions).toMatchObject([{ kind: 'only', anyOf: ['http://www.w3.org/2001/XMLSchema#string', 'https://example.org/v#Place'] }]);
  expect(changed.ops.map((op) => describeOp(op, (x) => x.replace('https://example.org/v#', 'v:').replace('http://www.w3.org/2001/XMLSchema#', 'xsd:'))).join('\n')).toMatch(/take links or text \(v:Place or xsd:string\)[\s\S]*v:location only .*v:Place or xsd:string/);
});
