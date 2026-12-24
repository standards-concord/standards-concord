import { describe, expect, it } from 'vitest';
import { applyChangeOps, canonicalTriples, checkData, classifyChange, diffOntologies, OntologyGraph, prepareOntology, termDescription, toShacl, validate } from '../src/index.js';
import { toWrapperClasses } from '../src/codegen.js';
import type { ChangeOp } from '../src/index.js';

/** A model that says who contributed to its records, beside the credits of the ontology itself (credits.ts). */

const E = 'https://example.org/counter#';
const DCT = 'http://purl.org/dc/terms/';
const CONTRIBUTOR = `${DCT}contributor`;
const ann = 'https://people.example/ann';
const apply = (g: OntologyGraph, ops: ChangeOp[], author?: string) => applyChangeOps(g, ops, { date: '2026-12-24', author }).graph;
const objects = (g: OntologyGraph, s: string, p: string) => g.store.getQuads(s, p, null, null).map((q) => q.object.value).sort();
const counter = () => apply(OntologyGraph.empty({ iri: 'https://example.org/counter', namespace: E, prefix: 'c', title: 'Counters', description: 'Counters that only go up.' }), [
  { op: 'setMetadata', set: { contributors: [ann, 'Ben Field'] } },
  { op: 'addClass', localName: 'Counter', label: 'counter', definition: 'A number that only goes up.' },
  { op: 'addConceptScheme', localName: 'States', label: 'states', definition: 'What a counter can be.' },
  { op: 'addConcept', scheme: `${E}States`, localName: 'open', label: 'open', definition: 'Still counting.' },
], 'Ann Smith');
const reuse = (kind: 'objectProperty' | 'datatypeProperty'): ChangeOp => ({ op: 'reuseTerm', iri: 'dcterms:contributor', kind, label: 'contributor' });
const rules: ChangeOp[] = [
  { op: 'addRestriction', classIri: `${E}Counter`, restriction: { property: CONTRIBUTOR, kind: 'exactly', cardinality: 1, nodeKind: 'iri' } as never },
];

describe('dcterms:contributor as a property of the data', () => {
  it.each(['objectProperty', 'datatypeProperty'] as const)('is reused as %s, and the ontology keeps its own credits apart', async (kind) => {
    const g = counter();
    const made = apply(g, [reuse(kind), ...rules.map((r) => (kind === 'objectProperty' ? r : { ...r, restriction: { property: CONTRIBUTOR, kind: 'exactly', cardinality: 1 } }) as ChangeOp)]);
    const change = classifyChange(diffOntologies(g, made), g, made);
    expect(change.reasons.map((r) => r.rule)).toContain('term-added');
    expect(change.reasons.map((r) => r.rule)).not.toContain('term-kind-changed');
    // The header says the same as before, and so does everything about the class but its new rule.
    expect(made.metadata().contributors).toEqual(g.metadata().contributors);
    expect([...new Set(diffOntologies(g, made).terms.map((t) => t.iri))].sort()).toEqual([`${E}Counter`, CONTRIBUTOR].sort());
    expect(termDescription(made, `${E}open`)).toBe(termDescription(g, `${E}open`));
    const back = await OntologyGraph.fromTurtle(await made.toTurtle());
    expect([...back.kindsOf(CONTRIBUTOR)]).toEqual([kind]);
    expect(back.store.countQuads(null, CONTRIBUTOR, null, null)).toBe(0);
    const checked = await validate(back);
    expect(checked.lint.filter((i) => i.severity === 'error')).toEqual([]);
    expect(checked.reasoner.consistent).toBe(true);
    expect(checked.reasoner.profile ?? []).toEqual([]);
    // Later credits go beside the others.
    const later = apply(back, [{ op: 'setMetadata', set: { contributors: ['Cy'] } }, { op: 'addClass', localName: 'Reset', label: 'reset', definition: 'A new start.' }], 'Dee');
    expect(later.metadata().contributors).toEqual(['Cy']);
    expect(objects(later, `${E}Reset`, 'http://purl.org/dc/elements/1.1/contributor')).toEqual(['Dee']);
    expect(later.store.countQuads(null, CONTRIBUTOR, null, null)).toBe(0);
  });

  it('checks the data that uses it', async () => {
    const g = apply(counter(), [reuse('objectProperty'), ...rules]);
    const shapes = await toShacl(g);
    expect(shapes).toContain('sh:path dcterms:contributor');
    const prepared = await prepareOntology(g, shapes);
    const conforms = async (line: string) => (await checkData(prepared, `<https://d.example/1> a <${E}Counter> ${line} .`, 'turtle', { baseIRI: 'https://d.example/', maxTriples: 50 })).conforms;
    expect(await conforms(`; <${CONTRIBUTOR}> <${ann}>`)).toBe(true);
    expect(await conforms('')).toBe(false);
    expect((await toWrapperClasses(g)).ts).toContain(CONTRIBUTOR);
  });

  it('goes back to how it was when the reuse stops, once nothing uses it', () => {
    const g = counter();
    const made = apply(g, [reuse('objectProperty'), ...rules]);
    expect(() => apply(made, [{ op: 'stopReusingTerm', iri: 'dcterms:contributor' }])).toThrow(/still used here: “counter”/);
    const gone = apply(apply(g, [reuse('objectProperty')]), [{ op: 'stopReusingTerm', iri: 'dcterms:contributor' }]);
    expect([...canonicalTriples(gone.store)].sort()).toEqual([...canonicalTriples(g.store)].sort());
  });

  it('takes a file that already mixes the two', async () => {
    // Its header credits people by name with a property it declares as links between things.
    const g = await OntologyGraph.fromTurtle(`@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix dcterms: <${DCT}> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix c: <${E}> .
      <https://example.org/counter> a owl:Ontology ; dcterms:title "Counters" ; dcterms:contributor "Ann Smith" .
      dcterms:contributor a owl:ObjectProperty ; rdfs:label "contributor" .
      c:Counter a owl:Class ; rdfs:label "counter" ; skos:definition "A number that only goes up." .`);
    const made = apply(g, rules);
    expect((await validate(made)).reasoner).toMatchObject({ consistent: true });
    expect(made.metadata().contributors).toEqual(['Ann Smith']);
    expect(apply(made, [{ op: 'setMetadata', set: { contributors: ['Ben'] } }]).metadata().contributors).toEqual(['Ben']);
  });

  it.each([
    ['a class', [{ op: 'reuseTerm', iri: CONTRIBUTOR, kind: 'class', label: 'contributor' }]],
    ['a rule about it before it is reused', rules],
    ['taking it out, which would erase the credits', [reuse('objectProperty'), { op: 'removeTerm', iri: CONTRIBUTOR }]],
  ] as [string, ChangeOp[]][])('still refuses %s', (_, ops) => {
    expect(() => apply(counter(), ops)).toThrow(/recorded by Concord/);
  });
});
