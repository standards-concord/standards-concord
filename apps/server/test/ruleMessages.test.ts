import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { OntologyGraph, applyChangeOps } from '@concord/core';
import type { ChangeOp } from '@concord/core/types';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import type { ProposedTerm } from '../src/llm/schemas.js';
import { describeOp, proposalToOps } from '../src/services/proposals.js';

/** Messages of rules, and rules that ask for a web address (docs/profiles.md), through the API: proposing, forking, releasing, checking data. */

const app = createApp();
let n = 0;
beforeAll(async () => { await openDb(); });
type Agent = ReturnType<typeof request.agent>;
async function person(role: string) {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: `Message ${++n} ${Date.now()}`, role });
  return agent;
}
const file = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix v: <${ns}> .
v:Visit a owl:Class ; rdfs:label "visit"@en ; skos:definition "An occasion when a person went somewhere."@en ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty v:place ; owl:minCardinality 1 ] .
v:place a owl:ObjectProperty ; rdfs:label "place"@en ; skos:definition "Where a visit was."@en .
v:note a owl:DatatypeProperty ; rdfs:label "note"@en ; skos:definition "What was written about a visit."@en .`;
const place = { property: 'v:place', kind: 'min', cardinality: 1 };
const WHERE = { text: 'Say <b>where</b> the visit was.', language: 'en' };
const say = (set: object, extra: object = {}) => ({ op: 'updateRestriction', classIri: 'v:Visit', restriction: place, set, ...extra });

async function make(agent: Agent) {
  const ns = `https://example.org/messages${++n}${Date.now()}#`;
  const res = await agent.post('/api/ontologies').send({ title: `Visits ${n}`, description: 'Places people visited.', prefix: 'v', governanceTemplate: 'solo-maintainer', turtle: file(ns), license: 'https://creativecommons.org/licenses/by/4.0/' });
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

it('a message is a patch and asking for an address is breaking, and a contributor can propose but not merge them', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const visitor = await person('contributor');
  const said = await propose(visitor, id, [say({ messages: [WHERE] })]);
  expect(said.body.classification).toMatchObject({ level: 'patch', reasons: [{ rule: 'rule-message-changed' }] });
  const asked = await propose(visitor, id, [say({ nodeKind: 'iri' })]);
  expect(asked.body.classification).toMatchObject({ level: 'major', reasons: [{ rule: 'address-required' }] });
  await visitor.post(`/api/change-requests/${asked.body.id}/reviews`).send({ decision: 'approve', round: 1 });
  expect((await owner.get(`/api/change-requests/${asked.body.id}`)).body.status).toBe('review');
  expect((await propose(request.agent(app), id, [say({ messages: [WHERE] })])).status).toBe(401);
  for (const bad of [say({ messages: [{ text: '' }] }), say({ messages: 'x' }), say({}), { ...say({}), set: undefined }, say({ messages: [{ text: 'x', language: 5 }] })]) {
    const { body } = await propose(owner, id, [bad]);
    expect([body.status, body.validation.lint[0].code], JSON.stringify(bad)).toEqual(['needs-work', 'change-not-applicable']);
  }
}, 90_000);

it('a release shows the message in data checks, on its page and in its skill', async () => {
  const owner = await person('steward');
  const { id, slug, ns } = await make(owner);
  await merge(owner, id, [say({ messages: [WHERE, { text: 'Où ?', language: 'fr' }], nodeKind: 'iri' })]);
  const draft = await owner.post(`/api/ontologies/${id}/releases`).send({});
  const published = await owner.post(`/api/releases/${draft.body.id}/publish`).send({});
  expect(published.body.status, JSON.stringify(published.body)).toBe('published');
  const at = `/def/${slug}/${published.body.version}`;
  const send = (accept: string, data: string) => request(app).post(at).set('Content-Type', 'text/turtle').set('Accept', accept).send(`@prefix v: <${ns}> . <https://d.example/1> a v:Visit ${data} .`);
  const nameless = (await send('application/json', '; v:place [ v:note "the park" ]')).body;
  expect(nameless).toMatchObject({ conforms: false, summary: { violations: 1 }, results: [{ message: WHERE.text, messages: [WHERE, { text: 'Où ?', language: 'fr' }], constraint: 'http://www.w3.org/ns/shacl#NodeKindConstraintComponent' }] });
  expect((await send('application/json', '; v:place <https://d.example/park>')).body.conforms).toBe(true);
  const report = (await send('text/turtle', '')).text;
  expect(report).toContain('"Où ?"@fr');
  const page = (await request(app).get(at).set('Accept', 'text/html')).text;
  expect(page).toContain('Message: <span lang="en">“Say &lt;b&gt;where&lt;/b&gt; the visit was.”</span>');
  expect(page).toContain('(each value needs a web address)');
  expect(page).not.toContain('<b>where</b>');
  expect((await request(app).get(`${at}/SKILL.md`)).text).toMatch(/`v:place`: at least 1 \(required\); each value needs an IRI, not a blank node; message if broken/);
}, 120_000);

it('a fork’s message follows upstream, and only the class it is on counts as changed', async () => {
  const owner = await person('steward');
  const { id } = await make(owner);
  const dev = await person('contributor');
  const { body: fork } = await dev.post(`/api/ontologies/${id}/forks`).send({ name: 'Ours' });
  const at = `/api/ontologies/${id}/forks/${fork.slug}`;
  const edited = await dev.post(`${at}/edits`).send({ ops: [say({ messages: [WHERE], nodeKind: 'iri' })] });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  expect((await dev.get(at)).body.terms.map((t: { curie: string }) => t.curie)).toEqual(['v:Visit']);
  // Another change to the property the rule is about doesn't touch what the fork says.
  await merge(owner, id, [{ op: 'updateAnnotations', iri: 'v:place', set: { comment: 'Any place.' } }]);
  const synced = await dev.post(`${at}/sync`);
  expect(synced.body.synced, JSON.stringify(synced.body)).toBe(true);
  // Another message upstream does.
  await merge(owner, id, [say({ messages: [{ text: 'Where was it?', language: 'en' }] })]);
  const clash = (await dev.post(`${at}/sync`)).body;
  expect(clash.synced).toBeFalsy();
  expect(clash.conflicts.map((c: { curie: string }) => c.curie)).toEqual(['v:Visit']);
}, 120_000);

it('an agent’s proposal can give a rule a message, and changes to a rule keep it', async () => {
  const g = await OntologyGraph.fromTurtle(`@prefix sh: <http://www.w3.org/ns/shacl#> .\n${file('https://example.org/v#')}`);
  const terms = (rule: object) => [{ action: 'update', kind: 'class', existing: 'v:Visit', restrictions: [{ ...place, ...rule }] }] as unknown as ProposedTerm[];
  const after = (from: OntologyGraph, rule: object) => { const { ops } = proposalToOps(from, terms(rule)); const { graph } = applyChangeOps(from, ops); return { ops, graph, rules: graph.classView('https://example.org/v#Visit').restrictions }; };
  const said = after(g, { message: 'Where?', webAddress: true });
  expect(said.ops).toMatchObject([{ op: 'updateRestriction' }]);
  expect(said.rules).toMatchObject([{ messages: [{ text: 'Where?', language: 'en' }], nodeKind: 'iri' }]);
  const advised = after(said.graph, { strength: 'should' });
  expect(advised.rules).toMatchObject([{ strength: 'should', messages: [{ text: 'Where?' }], nodeKind: 'iri' }]);
  expect(after(advised.graph, { strength: 'should', webAddress: false }).rules[0].nodeKind).toBeUndefined();
  const line = (op: ChangeOp) => describeOp(op, (x) => x);
  expect(line(said.ops[0])).toMatch(/place min: message: “Where\?”; each value needs a web address$/);
  expect(line({ op: 'updateRestriction', classIri: 'v:Visit', restriction: place as never, set: { messages: [], nodeKind: null } })).toBe('Change the restriction on v:Visit, v:place min: remove its message; values no longer need a web address');
});

it('gives a rule on codes its message, and keeps it when the rule becomes advice', () => {
  const E = 'https://example.org/v#';
  const code = (localName: string): ChangeOp => ({ op: 'addConcept', scheme: 'v:Statuses', localName, label: localName, definition: `It is ${localName}.` });
  const g = applyChangeOps(OntologyGraph.empty({ iri: 'https://example.org/v', namespace: E, prefix: 'v', title: 'Visits', description: 'Visits' }), [
    { op: 'addClass', localName: 'Visit', label: 'visit', definition: 'Going somewhere.' },
    { op: 'addConceptScheme', localName: 'Statuses', label: 'statuses', definition: 'How far it got.' }, code('planned'), code('done'),
    { op: 'addObjectProperty', localName: 'status', label: 'status', definition: 'How far it got.' },
    { op: 'addRestriction', classIri: 'v:Visit', restriction: { property: 'v:status', kind: 'only', oneOf: ['v:planned', 'v:done'] } },
  ]).graph;
  const terms = (rule: object): ProposedTerm[] => [{ action: 'update', kind: 'class', existing: 'v:Visit', restrictions: [{ property: 'v:status', kind: 'only', oneOf: ['v:done', 'v:planned'], ...rule }] } as never];
  const after = (from: OntologyGraph, rule: object) => { const { ops } = proposalToOps(from, terms(rule)); const { graph } = applyChangeOps(from, ops); return { ops, graph, rules: graph.classView(E + 'Visit').restrictions }; };
  const said = after(g, { message: 'Planned or done?' });
  expect(said.ops).toMatchObject([{ op: 'updateRestriction' }]);
  const kept = { oneOf: [E + 'done', E + 'planned'], messages: [{ text: 'Planned or done?', language: 'en' }] };
  expect(said.rules).toMatchObject([kept]);
  // Other codes take the old ones' place, and the message stays.
  expect(after(said.graph, { oneOf: ['v:done'] }).rules).toMatchObject([{ ...kept, oneOf: [E + 'done'] }]);
  expect(after(said.graph, { strength: 'should' }).rules).toMatchObject([{ ...kept, strength: 'should' }]);
});
