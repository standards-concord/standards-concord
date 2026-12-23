/** "How many" rules with numbers that say nothing (0) or are very large. */
import { describe, expect, it } from 'vitest';
import { applyChangeOps, entailedHierarchy, entailmentReasons, OntologyGraph, owlReasoner, toShacl, toShaclc, validate } from '../src/index.js';
import type { ChangeOp, Restriction } from '../src/index.js';

const E = 'https://example.org/fleet#';
const model = (rules: Omit<Restriction, 'property'>[], property = 'fleet:seat', more: ChangeOp[] = []) =>
  applyChangeOps(OntologyGraph.empty({ iri: 'https://example.org/fleet', namespace: E, prefix: 'fleet', title: 'Fleet', description: 'Buses.', license: 'https://creativecommons.org/licenses/by/4.0/' }), [
    { op: 'addClass', localName: 'Bus', label: 'bus', definition: 'A large road vehicle.' },
    { op: 'addClass', localName: 'Seat', label: 'seat', definition: 'A place to sit.' },
    { op: 'addObjectProperty', localName: 'seat', label: 'has seat', definition: 'A seat of a bus.', domain: ['fleet:Bus'], range: ['fleet:Seat'] },
    { op: 'addDatatypeProperty', localName: 'tag', label: 'tag', definition: 'A tag of a bus.', domain: ['fleet:Bus'], range: ['xsd:string'] },
    ...rules.map((r) => ({ op: 'addRestriction', classIri: 'fleet:Bus', restriction: { property, ...r } }) as ChangeOp),
    ...more,
  ]).graph;

describe('"at least 0"', () => {
  // The Turtle shapes had sh:minCount 0, which SHACLC has no way to say, so the compact file could not be written at all.
  it.each([
    ['any value', [{ kind: 'min', cardinality: 0 }]],
    ['values of one class', [{ kind: 'min', cardinality: 0, filler: 'fleet:Bus' }]],
    ['with a maximum', [{ kind: 'min', cardinality: 0 }, { kind: 'max', cardinality: 2 }]],
    ['with a maximum of one class', [{ kind: 'min', cardinality: 0, filler: 'fleet:Bus' }, { kind: 'max', cardinality: 2, filler: 'fleet:Bus' }]],
    ['exactly none', [{ kind: 'exactly', cardinality: 0 }]],
    ['exactly none of one class', [{ kind: 'exactly', cardinality: 0, filler: 'fleet:Bus' }]],
  ] as [string, Omit<Restriction, 'property'>[]][])('can be written in the compact syntax: %s', async (_, rules) => {
    const g = model(rules);
    const turtle = await toShacl(g);
    expect(turtle).toMatch(/sh:(minCount|qualifiedMinCount) 0/);
    expect(await toShaclc(g)).toContain('shape');
    expect(await toShaclc(g, { extended: true })).toContain('shape');
  });
});

// shaclc-parse stops reading a prefixed name at an underscore, so names such as unit:DEG_C broke the file's own check.
it('names with an underscore can be written in the compact syntax', async () => {
  const g = model([], 'fleet:seat', [{ op: 'reuseTerm', iri: 'http://qudt.org/vocab/unit/DEG_C', kind: 'objectProperty', label: 'degrees' }, { op: 'addRestriction', classIri: 'fleet:Bus', restriction: { property: 'http://qudt.org/vocab/unit/DEG_C', kind: 'max', cardinality: 1 } }]);
  g.prefixes.unit = 'http://qudt.org/vocab/unit/';
  expect(await toShaclc(g)).toContain('<http://qudt.org/vocab/unit/DEG_C>');
});

describe('large numbers', () => {
  // sparq refuses any number above 64 and gave up on "exactly 30", so such an ontology could never be validated.
  it.each([['min', 100], ['max', 100], ['exactly', 100], ['exactly', 30], ['max', 5_000_000]] as const)('%s %d is checked with a note, and kept in full in the shapes', async (kind, cardinality) => {
    for (const property of ['fleet:seat', 'fleet:tag']) {
      const g = model([{ kind, cardinality }], property);
      const r = await owlReasoner(g);
      expect(r).toMatchObject({ available: true, checked: 'complete', consistent: true, unsatisfiable: [] });
      // "Exactly 30" is only too much for a relationship.
      if (cardinality > 64 || property === 'fleet:seat') expect(r.explanation).toContain(`Class rules with large numbers about ${property}`);
      expect((await validate(g)).passed).toBe(true);
      expect((await entailedHierarchy(g)).status).toBe(r.explanation ? 'unknown' : 'complete');
      expect(await toShacl(g)).toContain(`${kind === 'max' ? 'sh:maxCount' : 'sh:minCount'} ${cardinality}`);
    }
  }, 60_000);

  it('a large minimum still clashes with a small maximum, and other contradictions are still found', async () => {
    expect((await owlReasoner(model([{ kind: 'min', cardinality: 100 }, { kind: 'max', cardinality: 10 }]))).unsatisfiable).toEqual([E + 'Bus']);
    expect((await owlReasoner(model([{ kind: 'exactly', cardinality: 100 }, { kind: 'max', cardinality: 1 }]))).unsatisfiable).toEqual([E + 'Bus']);
    const other = model([{ kind: 'max', cardinality: 100 }], 'fleet:seat', [
      { op: 'addClass', localName: 'Both', label: 'both', definition: 'A bus and a seat.', subClassOf: ['fleet:Bus', 'fleet:Seat'] },
      { op: 'addDisjointness', classes: ['fleet:Bus', 'fleet:Seat'] },
    ]);
    expect((await owlReasoner(other)).unsatisfiable).toEqual([E + 'Both']);
  });

  // The weaker copy of one version was compared with the full copy of the other, so a release said a subclass was lost.
  it('two versions are not compared when a rule was left out of either', async () => {
    const before = model([{ kind: 'max', cardinality: 3 }]);
    const after = applyChangeOps(before, [{ op: 'addClass', localName: 'Coach', label: 'coach', definition: 'A bus for long trips.' }, { op: 'addRestriction', classIri: 'fleet:Coach', restriction: { property: 'fleet:seat', kind: 'exactly', cardinality: 30 } }]).graph;
    expect((await entailmentReasons(before, after)).map((r) => r.rule)).toEqual(['entailment-unchecked']);
    // A rule about a label says nothing the logic could use, so it doesn't stop the comparison.
    const labelled = applyChangeOps(before, [{ op: 'addRestriction', classIri: 'fleet:Bus', restriction: { property: 'rdfs:label', kind: 'exactly', cardinality: 1 } }]).graph;
    expect(await entailmentReasons(before, labelled)).toEqual([]);
  }, 60_000);

  it('numbers it can reason with are not left out', async () => {
    expect((await owlReasoner(model([{ kind: 'max', cardinality: 64 }]))).explanation).toBeUndefined();
  });
});
