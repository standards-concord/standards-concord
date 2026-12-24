import { expect, it } from 'vitest';
import { OntologyGraph, applyChangeOps } from '@concord/core';
import { proposalToOps } from '../src/services/proposals.js';
import type { ProposedTerm } from '../src/llm/schemas.js';

it('changing what a datatype allows keeps its base when the proposal doesn’t name one', () => {
  // Used to assume xsd:string, so whole-number data that passed would stop passing.
  const X = 'http://www.w3.org/2001/XMLSchema#';
  const empty = OntologyGraph.empty({ iri: 'https://example.org/r', namespace: 'https://example.org/r#', prefix: 'r', title: 'Ratings', description: 'Ratings.' });
  const { graph } = applyChangeOps(empty, [{ op: 'addDatatype', localName: 'Rating', label: 'rating', definition: 'A score.', base: `${X}integer`, values: ['1', '2', '3'] }]);
  const update = (extra: object) => proposalToOps(graph, [{ action: 'update', kind: 'datatype', existing: 'r:Rating', values: ['1', '2', '3', '4'], ...extra } as unknown as ProposedTerm]).ops;
  expect(update({})).toEqual([expect.objectContaining({ op: 'setDatatype', iri: 'https://example.org/r#Rating', base: `${X}integer` })]);
  expect(update({ base: 'xsd:string' })).toEqual([expect.objectContaining({ base: `${X}string` })]);
});

it('a proposal can give a class rules about rdfs:label, and reusing rdfs:label adds nothing', () => {
  const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
  const graph = OntologyGraph.empty({ iri: 'https://example.org/r', namespace: 'https://example.org/r#', prefix: 'r', title: 'Rooms', description: 'Rooms.' });
  const { ops, warnings } = proposalToOps(graph, [
    { action: 'reuse', kind: 'datatypeProperty', existing: 'rdfs:label' },
    { action: 'add', kind: 'class', localName: 'Room', label: 'room', definition: 'Part of a building.', restrictions: [{ property: 'rdfs:label', kind: 'exactly', cardinality: 1 }, { property: 'rdfs:label', kind: 'only', filler: 'xsd:string' }] },
  ] as unknown as ProposedTerm[]);
  expect(warnings).toEqual([expect.stringContaining('needs no reuse')]);
  expect(ops.map((o) => o.op)).toEqual(['addClass']);
  expect(applyChangeOps(graph, ops).graph.view().classes[0].restrictions).toEqual(expect.arrayContaining([expect.objectContaining({ property: `${RDFS}label`, kind: 'exactly', cardinality: 1 })]));
});
