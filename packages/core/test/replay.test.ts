import { describe, expect, it } from 'vitest';
import { applyChangeOps, canonicalTriples, OntologyGraph, replayOps, termDescription } from '../src/index.js';
import type { ChangeOp } from '../src/index.js';
import { X, baseOntology } from './helpers.js';

const lines = (g: OntologyGraph) => [...canonicalTriples(g.store)].sort();
const ctx = { date: '2026-01-02', author: 'Test Author', provenance: 'a fork' };
const S = 'https://schema.org/';

/** Edits of many kinds, some of which can't be applied: the first, two in a row and the last. */
const ops: ChangeOp[] = [
  { op: 'removeTerm', iri: X('Nothing') },
  { op: 'addClass', localName: 'Site', label: 'site', definition: 'Somewhere people go.' },
  { op: 'reuseTerm', iri: `${S}Place`, kind: 'class', label: 'place' },
  { op: 'setSuperClasses', iri: X('Site'), superClasses: [`${S}Place`] },
  { op: 'addObjectProperty', localName: 'near', label: 'near', definition: 'What is close by.', domain: [X('Site')], range: [`${S}Place`] },
  { op: 'addRestriction', classIri: X('Site'), restriction: { property: X('near'), kind: 'max', cardinality: 3 } },
  { op: 'updateRestriction', classIri: X('Site'), restriction: { property: X('near'), kind: 'max', cardinality: 3 }, set: { messages: [{ text: 'Three at most.', language: 'en' }] } },
  { op: 'addClass', localName: 'Site', label: 'site again', definition: 'Said twice.' },
  { op: 'stopReusingTerm', iri: `${S}Place` },
  { op: 'addDisjointness', classes: [X('Site'), X('Person')] },
  { op: 'reuseTerm', iri: 'http://purl.org/dc/terms/created', kind: 'datatypeProperty', label: 'date made' },
  { op: 'stopReusingTerm', iri: 'http://purl.org/dc/terms/created' },
  { op: 'renameTerm', iri: X('Site'), newLocalName: 'Venue' },
  { op: 'removeRestriction', classIri: X('Venue'), restriction: { property: X('near'), kind: 'max', cardinality: 3 } },
  { op: 'updateAnnotations', iri: X('Missing'), set: { label: 'missing' } },
];

describe('replaying edits', () => {
  it('comes to the same as applying them one at a time, leaving out those that fail', () => {
    const base = baseOntology();
    const before = lines(base);
    let g = base;
    const touched = ops.map((op) => {
      try {
        const r = applyChangeOps(g, [op], ctx);
        g = r.graph;
        return r.touched;
      } catch { return []; }
    });
    const seen = new Map<number, string>();
    const { graph, steps } = replayOps(base, ops, ctx, (i, now) => seen.set(i, termDescription(now, X('Site'))));
    expect(lines(graph)).toEqual(lines(g));
    expect(steps.map((s) => s.touched)).toEqual(touched);
    expect(steps.flatMap((s, i) => (s.error ? [i] : []))).toEqual([0, 7, 8, 14]);
    expect(steps[0].error).toMatch(/^term <.*Nothing> does not exist/);
    expect([...seen.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 9, 10, 11, 12, 13]);
    // Each step is seen as it was then, not as it was when a term was last described.
    expect(new Set([seen.get(1), seen.get(3), seen.get(5), seen.get(6), seen.get(9), seen.get(12)]).size).toBe(6);
    expect(seen.get(9)).toContain('Three at most.');
    expect(lines(base)).toEqual(before);
  });

  it('copes with none, and with only failures', () => {
    const base = baseOntology();
    expect(replayOps(base, []).steps).toEqual([]);
    const { graph, steps } = replayOps(base, [ops[0], ops[0]]);
    expect(lines(graph)).toEqual(lines(base));
    expect(steps.every((s) => s.error)).toBe(true);
  });
});
