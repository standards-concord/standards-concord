import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { OntologyGraph, applyChangeOps, toShacl } from '@concord/core';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import type { ProposedTerm } from '../src/llm/schemas.js';
import { describeOp, proposalToOps } from '../src/services/proposals.js';

/** Profiles and advice (docs/profiles.md) through the API: starting, marking, forking, releasing and checking data. */

const app = createApp();
let n = 0;
beforeAll(async () => { await openDb(); });
type Agent = ReturnType<typeof request.agent>;
async function person(role: string) {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: `Profile ${++n} ${Date.now()}`, role });
  return agent;
}
const S = 'https://schema.org/';
const file = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix schema: <${S}> . @prefix v: <${ns}> .
v:Visit a owl:Class ; rdfs:label "visit"@en ; skos:definition "An occasion when a person went somewhere."@en .
schema:Place a owl:Class ; rdfs:label "Place"@en ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty schema:name ; owl:cardinality 1 ] .
schema:name a owl:DatatypeProperty ; rdfs:label "name"@en . schema:telephone a owl:DatatypeProperty ; rdfs:label "telephone"@en .`;
const phone = { property: 'schema:telephone', kind: 'min', cardinality: 1, strength: 'should' };
const claimsPlace = (ttl: string) => /schema:Place a owl:Class ;[^#]*?owl:Restriction/.test(ttl.split(/\n(?=\S)/).filter((x) => x.startsWith('schema:Place ')).join('\n'));

async function make(agent: Agent, extra: object = {}) {
  const ns = `https://example.org/visits${++n}${Date.now()}#`;
  const res = await agent.post('/api/ontologies').send({ title: `Visits ${n}`, description: 'Places people visited.', prefix: 'v', governanceTemplate: 'solo-maintainer', turtle: file(ns), license: 'https://creativecommons.org/licenses/by/4.0/', ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id as string, slug: res.body.slug as string, ns };
}
const source = async (agent: Agent, id: string, format: string) => (await agent.get(`/api/ontologies/${id}/source?format=${format}`)).text;
async function propose(agent: Agent, id: string, ops: object[]) {
  const res = await agent.post(`/api/ontologies/${id}/change-requests`).send({ title: 'A change', description: 'Why.', submit: true, ops });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
async function merge(agent: Agent, id: string, ops: object[]) {
  const cr = await propose(agent, id, ops);
  const done = await agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round ?? 1 });
  expect(done.body.status, JSON.stringify(done.body.validation?.lint)).toBe('merged');
  return done.body;
}

it('an ontology can start as a profile, from a file or empty, and other ontologies are left as they are', async () => {
  const owner = await person('steward');
  const plain = await make(owner);
  const profile = await make(owner, { profile: true });
  expect(claimsPlace(await source(owner, plain.id, 'turtle'))).toBe(true);
  expect(claimsPlace(await source(owner, profile.id, 'turtle'))).toBe(false);
  const shapes = async (x: { id: string; ns: string }) => (await source(owner, x.id, 'shacl')).replaceAll(x.ns, 'NS#').replaceAll(x.ns.slice(0, -1), 'NS').replace(/Visits \d+/, 'Visits');
  expect(await shapes(profile)).toBe(await shapes(plain));
  const made = await owner.post('/api/ontologies').send({ title: `Empty ${++n}`, description: 'x', prefix: 'e', profile: true });
  expect((await owner.get(`/api/ontologies/${made.body.id}/view`)).body.metadata.profile).toBe(true);
}, 60_000);

it('making a released version a profile on the way in is a major release, as it is once here', async () => {
  // It used to be a minor release that said it was compatible with the version that claimed those rules of everyone.
  const owner = await person('steward');
  const ns = `https://example.org/visits${++n}${Date.now()}#`;
  const iri = ns.slice(0, -1);
  const turtle = `${file(ns)}\n<${iri}> a owl:Ontology ; owl:versionInfo "0.1.0" ; owl:versionIRI <${iri}/0.1.0> .`;
  const plan = async (extra: object) => (await owner.get(`/api/ontologies/${(await make(owner, { turtle: turtle.replaceAll(iri, `${iri}${n}`), ...extra })).id}/releases/next`)).body;
  expect(await plan({})).toMatchObject({ version: '0.2.0', level: 'minor' });
  expect(await plan({ profile: true })).toMatchObject({ version: '1.0.0', level: 'major' });
}, 60_000);

it('marking is a major change request that a contributor can propose but not merge', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const visitor = await person('contributor');
  const cr = await propose(visitor, id, [{ op: 'setProfile', profile: true }]);
  expect(cr.classification).toMatchObject({ level: 'major', reasons: [{ rule: 'profile-set' }] });
  await visitor.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round ?? 1 });
  expect((await owner.get(`/api/change-requests/${cr.id}`)).body.status).toBe('review');
  expect(claimsPlace(await source(owner, id, 'turtle'))).toBe(true);
  expect((await request(app).post(`/api/ontologies/${id}/change-requests`).send({ title: 'x', description: 'x', ops: [{ op: 'setProfile', profile: true }] })).status).toBe(401);
  expect((await owner.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round ?? 1 })).body.status).toBe('merged');
  expect(claimsPlace(await source(owner, id, 'turtle'))).toBe(false);
}, 60_000);

it('a release of a profile with advice warns about data without failing it, and its page and skill say so', async () => {
  const owner = await person('steward');
  const { id, slug } = await make(owner, { profile: true });
  expect((await merge(owner, id, [{ op: 'addRestriction', classIri: 'schema:Place', restriction: phone }])).classification.level).toBe('minor');
  const draft = await owner.post(`/api/ontologies/${id}/releases`).send({});
  const published = await owner.post(`/api/releases/${draft.body.id}/publish`).send({});
  expect(published.body.status, JSON.stringify(published.body)).toBe('published');
  const at = `/def/${slug}/${published.body.version}`;
  const check = async (data: string) => (await request(app).post(at).set('Content-Type', 'text/turtle').set('Accept', 'application/json').send(`@prefix schema: <${S}> . <https://d.example/1> a schema:Place ${data} .`)).body;
  expect(await check('; schema:name "Cafe"')).toMatchObject({ conforms: true, valid: true, summary: { violations: 0, warnings: 1 }, results: [{ severity: 'Warning' }] });
  expect(await check('')).toMatchObject({ conforms: false, valid: false, summary: { violations: 1, warnings: 1 } });
  const ttl = (await request(app).get(`${at}.ttl`)).text;
  expect(claimsPlace(ttl)).toBe(false);
  expect(ttl).toMatch(/v:Place-should a owl:Class/);
  const page = (await request(app).get(at).set('Accept', 'text/html')).text;
  expect(page).toMatch(/In data that follows this profile it also has to meet the conditions below, apart from those marked as advice/);
  expect(page).toMatch(/\(advice: should\)/);
  expect(page).not.toMatch(/id="Place-should"/);
  const skill = (await request(app).get(`${at}/SKILL.md`)).text;
  expect(skill).toMatch(/`schema:name`: exactly 1 \(required\)/);
  expect(skill).toMatch(/`schema:telephone`: at least 1 \(advised/);
}, 90_000);

it('a fork can be marked as a profile, take rules, drop them again and follow upstream', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const dev = await person('contributor');
  const { body: fork } = await dev.post(`/api/ontologies/${id}/forks`).send({ name: 'Ours' });
  const at = `/api/ontologies/${id}/forks/${fork.slug}`;
  const edit = async (ops: object[]) => { const r = await dev.post(`${at}/edits`).send({ ops }); expect(r.status, JSON.stringify(r.body)).toBe(200); };
  await edit([{ op: 'setProfile', profile: true }]);
  await edit([{ op: 'addRestriction', classIri: 'schema:Place', restriction: phone }]);
  const names = async () => (await dev.get(at)).body.terms.map((t: { curie: string }) => t.curie);
  expect(await names()).toEqual(['whether the ontology is a profile', 'schema:Place']);
  // Only the mark is in common with a fork that wasn't marked, so upstream's own rule doesn't conflict with it.
  const dropped = await dev.post(`${at}/discard`).send({ terms: ['schema:Place'] });
  expect(dropped.status, JSON.stringify(dropped.body)).toBe(200);
  await merge(owner, id, [{ op: 'addRestriction', classIri: 'schema:Place', restriction: phone }]);
  const synced = await dev.post(`${at}/sync`);
  expect(synced.body.synced, JSON.stringify(synced.body)).toBe(true);
  const proposed = await dev.post(`${at}/propose`).send({});
  expect(proposed.status, JSON.stringify(proposed.body)).toBe(200);
  expect(proposed.body.changeRequest.ops).toEqual([{ op: 'setProfile', profile: true }]);
}, 90_000);

it('an agent’s proposal can allow some codes of a list', async () => {
  const base = await OntologyGraph.fromTurtle(`${file('https://example.org/v#')}\n<https://example.org/v> a owl:Ontology .`);
  const code = (localName: string) => ({ op: 'addConcept' as const, localName, label: localName, definition: localName, scheme: `${base.namespace}Kinds` });
  const g = applyChangeOps(base, [{ op: 'addConceptScheme', localName: 'Kinds', label: 'kinds', definition: 'Kinds of place.' }, code('park'), code('shop'), { op: 'addObjectProperty', localName: 'placeKind', label: 'place kind', definition: 'Its kind.' }]).graph;
  const terms = [{ action: 'update', kind: 'class', existing: 'schema:Place', restrictions: [{ property: `${g.namespace}placeKind`, kind: 'only', oneOf: [`${g.namespace}park`] }] }] as unknown as ProposedTerm[];
  const { ops } = proposalToOps(g, terms);
  expect(ops).toMatchObject([{ op: 'addRestriction', restriction: { kind: 'only', oneOf: [`${g.namespace}park`] } }]);
  // Datatypes are named the same way.
  const typed = proposalToOps(g, [{ ...terms[0], restrictions: [{ property: `${g.namespace}placeKind`, kind: 'only', oneOf: ['xsd:date'] }] }] as unknown as ProposedTerm[]);
  expect(typed.ops).toMatchObject([{ op: 'addRestriction', restriction: { oneOf: ['http://www.w3.org/2001/XMLSchema#date'] } }]);
  expect(describeOp(ops[0], (x) => x.replace(g.namespace, ''))).toMatch(/placeKind only one of park$/);
  expect(await toShacl(applyChangeOps(g, ops).graph)).toMatch(/sh:in \(\s*\S*park\s*\)/);
});

it('an agent’s proposal can give advice, and change a must to advice', async () => {
  const g = await OntologyGraph.fromTurtle(file('https://example.org/v#'));
  const terms = (strength?: string) => [{ action: 'update', kind: 'class', existing: 'schema:Place', restrictions: [{ property: 'schema:name', kind: 'exactly', cardinality: 1, strength }] }] as unknown as ProposedTerm[];
  const ops = proposalToOps(g, terms('should')).ops;
  expect(ops).toMatchObject([{ op: 'removeRestriction', restriction: { kind: 'exactly' } }, { op: 'addRestriction', restriction: { kind: 'exactly', strength: 'should' } }]);
  expect(describeOp(ops[1], (x) => x)).toMatch(/exactly 1 \(advice: should\)$/);
  expect(proposalToOps(g, terms('must')).ops).toEqual([expect.objectContaining({ op: 'addRestriction', restriction: expect.not.objectContaining({ strength: expect.anything() }) })]);
});
