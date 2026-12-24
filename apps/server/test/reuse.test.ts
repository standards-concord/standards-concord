import request from 'supertest';
import { applyChangeOps, OntologyGraph } from '@concord/core';
import { beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import type { ProposedTerm } from '../src/llm/schemas.js';
import { describeOp, proposalToOps } from '../src/services/proposals.js';

/** Taking back the reuse of a term from another vocabulary (docs/features.md). */

const app = createApp();
beforeAll(async () => { await openDb(); });

it('says what uses a reused term, and lets it go once nothing does', async () => {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: `Reuse ${Date.now()}`, role: 'steward' });
  const ns = `https://example.org/reuse${Date.now()}#`;
  const turtle = `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix dcterms: <http://purl.org/dc/terms/> . @prefix v: <${ns}> .
v:Visit a owl:Class ; rdfs:label "visit"@en ; skos:definition "An occasion when a person went somewhere."@en ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty dcterms:issued ; owl:maxCardinality 1 ] .
dcterms:issued a owl:DatatypeProperty ; rdfs:label "issued"@en .`;
  const { id } = (await agent.post('/api/ontologies').send({ title: `Reuse ${Date.now()}`, description: 'Visits.', prefix: 'v', governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/', turtle }).expect(201)).body;
  const issued = 'http://purl.org/dc/terms/issued';
  const term = () => agent.get(`/api/ontologies/${id}/terms/${encodeURIComponent(issued)}`);
  expect((await term()).body.reuseUses).toEqual([{ iri: `${ns}Visit`, label: 'visit', via: 'a rule' }]);
  expect((await agent.get(`/api/ontologies/${id}/terms/${encodeURIComponent(`${ns}Visit`)}`)).body.reuseUses).toBeUndefined();
  const stop = { op: 'stopReusingTerm', iri: 'dcterms:issued' };
  const propose = (ops: object[]) => agent.post(`/api/ontologies/${id}/change-requests`).send({ title: 'Stop', description: 'Not needed.', submit: true, ops });
  const refused = await propose([stop]);
  // As with any edit that can't be applied, the request is kept, with what is wrong, and can't be merged.
  expect(JSON.stringify(refused.body.validation)).toMatch(/still used here: “visit”/);
  const cr = (await propose([{ op: 'removeRestriction', classIri: 'v:Visit', restriction: { property: issued, kind: 'max', cardinality: 1 } }, stop])).body;
  expect((await agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round ?? 1 })).body.status).toBe('merged');
  expect((await term()).status).toBe(404);
}, 60_000);

it('an agent can propose it, after what used the term', () => {
  const empty = OntologyGraph.empty({ iri: 'https://example.org/r', namespace: 'https://example.org/r#', prefix: 'r', title: 'Rooms', description: 'Rooms.' });
  const { graph } = applyChangeOps(empty, [{ op: 'reuseTerm', iri: 'schema:Place', kind: 'class', label: 'place' }, { op: 'addClass', localName: 'Room', label: 'room', definition: 'Part of a building.', subClassOf: ['schema:Place'] }]);
  const { ops } = proposalToOps(graph, [{ action: 'stop-reusing', kind: 'class', existing: 'schema:Place' }, { action: 'update', kind: 'class', existing: 'r:Room', superClasses: [] }] as unknown as ProposedTerm[]);
  expect(ops.map((o) => o.op)).toEqual(['setSuperClasses', 'stopReusingTerm']);
  expect(describeOp(ops[1], (x) => x)).toMatch(/^Stop reusing .*Place$/);
  expect(applyChangeOps(graph, ops).graph.isDeclared('https://schema.org/Place')).toBe(false);
});
