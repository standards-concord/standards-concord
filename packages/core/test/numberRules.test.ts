/** "How many" rules with numbers that say nothing (0). */
import { describe, expect, it } from 'vitest';
import { applyChangeOps, OntologyGraph, toShacl, toShaclc } from '../src/index.js';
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
