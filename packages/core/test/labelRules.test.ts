/** Class rules about rdfs:label and rdfs:comment, which are built in and never declared. */
import { describe, expect, it } from 'vitest';
import {
  applyChangeOps, classifyChange, deriveShapes, diffOntologies, entailedHierarchy, fromLinkML, lint, OntologyGraph, owlReasoner, parseData, ShapesValidator, toKGCL, toLinkML, toShacl, toShaclc, validate,
} from '../src/index.js';
import { codeModel } from '../src/codemodel.js';
import type { ChangeOp, Restriction } from '../src/index.js';

const E = 'https://example.org/rooms#';
const X = 'http://www.w3.org/2001/XMLSchema#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const empty = () => OntologyGraph.empty({ iri: 'https://example.org/rooms', namespace: E, prefix: 'rooms', title: 'Rooms', description: 'Rooms.', license: 'https://creativecommons.org/licenses/by/4.0/' });
const ROOM: ChangeOp = { op: 'addClass', localName: 'Room', label: 'room', definition: 'A part of a building.' };
const rule = (restriction: Restriction): ChangeOp => ({ op: 'addRestriction', classIri: 'rooms:Room', restriction });
const ONE = rule({ property: 'rdfs:label', kind: 'exactly', cardinality: 1 });
const TEXT = rule({ property: 'rdfs:label', kind: 'only', filler: 'xsd:string' });
const NOTE = rule({ property: 'rdfs:comment', kind: 'max', cardinality: 2 });
const labelled = () => applyChangeOps(empty(), [ROOM, ONE, TEXT, NOTE]).graph;
const problems = async (shapes: string, data: string, prefixes = '') => ShapesValidator.fromTurtle(shapes).validate(await parseData(`@prefix r: <${E}> . @prefix rdfs: <${RDFS}> . @prefix xsd: <${X}> . ${prefixes}\n${data}`, 'turtle', { baseIRI: 'https://example.org/data' }));

describe('class rules about rdfs:label and rdfs:comment', () => {
  it('are in the shapes, in Turtle and in the compact syntax, and check data', async () => {
    const shapes = await toShacl(labelled());
    expect(shapes).toMatch(/sh:datatype xsd:string ;\s+sh:maxCount 1 ;\s+sh:minCount 1 ;\s+sh:path rdfs:label \]/);
    expect(await toShaclc(labelled())).toMatch(/rdfs:label\s+xsd:string \[1\.\.1\]/);
    expect((await problems(shapes, 'r:a a r:Room ; rdfs:label "Hall" .')).conforms).toBe(true);
    for (const bad of ['r:a a r:Room .', 'r:a a r:Room ; rdfs:label "Hall", "Lobby" .', 'r:a a r:Room ; rdfs:label 4 .', 'r:a a r:Room ; rdfs:label "Hall" ; rdfs:comment "a", "b", "c" .']) {
      expect((await problems(shapes, bad)).conforms, bad).toBe(false);
    }
  });

  it('never declare the built-in property, and leave each term’s own label a note', () => {
    const g = labelled();
    expect(g.kindsOf(RDFS + 'label').size).toBe(0);
    expect(g.term(E + 'Room')?.label).toBe('room');
    expect(lint(g).filter((i) => i.severity === 'error')).toEqual([]);
    expect(applyChangeOps(g, [{ op: 'renameTerm', iri: 'rooms:Room', newLocalName: 'Space' }]).graph.term(E + 'Space')).toMatchObject({ restrictions: expect.arrayContaining([expect.objectContaining({ property: RDFS + 'label' })]) });
  });

  // OWL has no rules about annotation properties: sparq refused the whole ontology for one, so it could not be validated.
  it('are left out of the logic check, which says so and still finds other contradictions', async () => {
    const ok = await owlReasoner(labelled());
    expect(ok).toMatchObject({ available: true, checked: 'complete', consistent: true, unsatisfiable: [] });
    expect(ok.explanation).toMatch(/rdfs:comment, rdfs:label were left out of the logic check.*SHACL shapes still check them/);
    expect((await validate(labelled())).passed).toBe(true);
    expect((await entailedHierarchy(labelled())).status).toBe('complete');
    const bad = applyChangeOps(labelled(), [
      { op: 'addClass', localName: 'Garden', label: 'garden', definition: 'Open land.', disjointWith: ['rooms:Room'] },
      { op: 'addClass', localName: 'Atrium', label: 'atrium', definition: 'A room open to the sky.', subClassOf: ['rooms:Garden', 'rooms:Room'] },
    ]).graph;
    expect((await owlReasoner(bad)).unsatisfiable).toEqual([E + 'Atrium']);
  });

  it('are typed as text in generated code', () => {
    const shapes = deriveShapes(labelled());
    const room = codeModel(shapes, shapes.propertyInfo).classes.find((c) => c.targetClass === E + 'Room')!;
    expect(room.effective.get(RDFS + 'label')).toMatchObject({ name: 'label', datatype: X + 'string', minCount: 1, maxCount: 1 });
  });

  it('show in the diff, are classified, and can be removed again', () => {
    const before = applyChangeOps(empty(), [ROOM]).graph;
    const after = labelled();
    const diff = diffOntologies(before, after);
    expect(toKGCL([ONE], before.prefixes).join('\n')).toContain('rdfs:label');
    expect(classifyChange(diff).level).toBe('major');
    const undone = applyChangeOps(after, [ONE, TEXT, NOTE].map((o) => ({ ...o, op: 'removeRestriction' }) as ChangeOp)).graph;
    expect(diffOntologies(before, undone)).toMatchObject({ addedTriples: 0, removedTriples: 0 });
    expect(undone.term(E + 'Room')?.label).toBe('room');
  });

  it('go to LinkML and back without declaring the property', async () => {
    const yaml = toLinkML(labelled());
    expect(yaml).toContain('slot_uri: rdfs:label');
    const back = await fromLinkML(yaml);
    expect(back.kindsOf(RDFS + 'label').size).toBe(0);
    expect(back.term(E + 'Room')).toMatchObject({ label: 'room', restrictions: expect.arrayContaining([
      expect.objectContaining({ property: RDFS + 'label', kind: 'exactly', cardinality: 1 }),
      expect.objectContaining({ property: RDFS + 'label', kind: 'only', filler: X + 'string' }),
    ]) });
  });

  it('take datatypes only, and no other built-in term can have a rule', () => {
    const g = applyChangeOps(empty(), [ROOM]).graph;
    const add = (r: Restriction) => () => applyChangeOps(g, [rule(r)]);
    expect(add({ property: 'rdfs:label', kind: 'only', filler: 'rooms:Room' })).toThrow('need a datatype');
    expect(add({ property: 'rdfs:label', kind: 'value', filler: 'rooms:Room' })).toThrow('need a datatype');
    for (const p of ['rdfs:seeAlso', 'rdfs:subClassOf', 'rdf:value', 'rdf:type', 'owl:sameAs']) {
      expect(add({ property: p, kind: 'max', cardinality: 1 }), p).toThrow('only about rdfs:label and rdfs:comment');
    }
    expect(() => applyChangeOps(g, [{ op: 'reuseTerm', iri: 'rdfs:label', kind: 'datatypeProperty', label: 'label' }])).toThrow('give a class a rule about it directly');
    expect(() => applyChangeOps(g, [{ op: 'reuseTerm', iri: 'rdfs:seeAlso', kind: 'objectProperty', label: 'see also' }])).toThrow('needs no declaration');
  });
});

/** The rules of @jeswr/solid-environment (codegen/environment.shapes.ttl), as edits. */
const reuse = (iri: string, kind: 'class' | 'objectProperty' | 'datatypeProperty'): ChangeOp => ({ op: 'reuseTerm', iri, kind, label: iri.split(':')[1].replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase() });
const on = (classIri: string, property: string, kind: 'exactly' | 'max', filler?: string): ChangeOp[] => [
  { op: 'addRestriction', classIri, restriction: { property, kind, cardinality: 1 } },
  ...(filler ? [{ op: 'addRestriction', classIri, restriction: { property, kind: 'only', filler } } as ChangeOp] : []),
];
const code = (scheme: string, iri: string): ChangeOp => ({ op: 'reuseConcept', scheme, iri, label: iri.split(':')[1] });
const ENVIRONMENT: ChangeOp[] = [
  ...['sosa:Sensor', 'sosa:Platform', 'sosa:FeatureOfInterest', 'sosa:Observation', 'qudt:QuantityValue'].map((c) => reuse(c, 'class')),
  ...['schema:manufacturer', 'schema:model', 'sosa:resultTime', 'qudt:numericValue'].map((p) => reuse(p, 'datatypeProperty')),
  ...['sosa:isHostedBy', 'sosa:madeBySensor', 'sosa:observedProperty', 'sosa:hasFeatureOfInterest', 'sosa:hasResult', 'qudt:unit'].map((p) => reuse(p, 'objectProperty')),
  { op: 'addDatatype', localName: 'Name', label: 'name text', definition: 'Text that is not blank.', base: 'xsd:string', facets: { minLength: 1, pattern: '[\\s\\S]*\\S[\\s\\S]*' } },
  { op: 'addConceptScheme', localName: 'Properties', label: 'observable properties', definition: 'What a sensor can observe.' },
  ...['CO2Concentration', 'PM2_5MassConcentration', 'PM10MassConcentration', 'VOCIndex', 'AirQualityIndex', 'AirTemperature', 'RelativeHumidity', 'FanSpeedLevel', 'FilterLifeRemaining'].map((c) => code('rooms:Properties', `envr:${c}`)),
  { op: 'addConceptScheme', localName: 'Units', label: 'units', definition: 'Units of a result.' },
  ...['PPM', 'MicroGM-PER-M3', 'DEG_C', 'PERCENT', 'UNITLESS'].map((c) => code('rooms:Units', `unit:${c}`)),
  ...on('sosa:Sensor', 'rdfs:label', 'exactly', 'rooms:Name'),
  ...on('sosa:Sensor', 'schema:manufacturer', 'max', 'xsd:string'),
  ...on('sosa:Sensor', 'schema:model', 'max', 'xsd:string'),
  ...on('sosa:Sensor', 'sosa:isHostedBy', 'max', 'sosa:Platform'),
  ...on('sosa:Platform', 'rdfs:label', 'max', 'xsd:string'),
  ...on('sosa:FeatureOfInterest', 'rdfs:label', 'exactly', 'rooms:Name'),
  ...on('sosa:Observation', 'sosa:madeBySensor', 'exactly'),
  ...on('sosa:Observation', 'sosa:observedProperty', 'exactly', 'rooms:Properties'),
  ...on('sosa:Observation', 'sosa:hasFeatureOfInterest', 'exactly'),
  ...on('sosa:Observation', 'sosa:resultTime', 'exactly', 'xsd:dateTime'),
  ...on('sosa:Observation', 'sosa:hasResult', 'exactly', 'qudt:QuantityValue'),
  ...on('qudt:QuantityValue', 'qudt:numericValue', 'exactly', 'xsd:decimal'),
  ...on('qudt:QuantityValue', 'qudt:unit', 'exactly', 'rooms:Units'),
];
const SOSA = '@prefix sosa: <http://www.w3.org/ns/sosa/> .';
/** The label rules of that file, as its authors wrote them. */
const THEIRS = `@prefix sh: <http://www.w3.org/ns/shacl#> . @prefix rdfs: <${RDFS}> . @prefix xsd: <${X}> . ${SOSA}
[] a sh:NodeShape ; sh:targetClass sosa:Sensor ; sh:property [ sh:path rdfs:label ; sh:datatype xsd:string ; sh:minLength 1 ; sh:pattern "\\\\S" ; sh:minCount 1 ; sh:maxCount 1 ] .
[] a sh:NodeShape ; sh:targetClass sosa:Platform ; sh:property [ sh:path rdfs:label ; sh:datatype xsd:string ; sh:maxCount 1 ] .
[] a sh:NodeShape ; sh:targetClass sosa:FeatureOfInterest ; sh:property [ sh:path rdfs:label ; sh:datatype xsd:string ; sh:minLength 1 ; sh:pattern "\\\\S" ; sh:minCount 1 ; sh:maxCount 1 ] .`;

it('a published sensor model’s label rules can be agreed as edits, and the shapes accept and refuse the same labels', async () => {
  const g = empty();
  Object.assign(g.prefixes, { sosa: 'http://www.w3.org/ns/sosa/', qudt: 'http://qudt.org/schema/qudt/', unit: 'http://qudt.org/vocab/unit/', envr: 'https://jeswr.org/ns/sectors/environment#', schema: 'https://schema.org/' });
  const model = applyChangeOps(g, ENVIRONMENT).graph;
  const shapes = await toShacl(model);
  for (const cls of ['Sensor', 'Platform', 'FeatureOfInterest']) {
    for (const [label, ok] of [['"Hall"', true], ['"two\\nlines"', true], ['', cls === 'Platform'], ['""', cls === 'Platform'], ['" \\n "', cls === 'Platform'], ['"a", "b"', false], ['4', false], ['"Hall"@en', false]] as const) {
      const data = `r:x a sosa:${cls} ${label && `; rdfs:label ${label}`} .`;
      const verdicts = await Promise.all([shapes, THEIRS].map(async (s) => (await problems(s, data, SOSA)).conforms));
      expect(verdicts, data).toEqual([ok, ok]);
    }
  }
  expect(await toShaclc(model)).toContain('rdfs:label');
  expect(await owlReasoner(model)).toMatchObject({ available: true, consistent: true, unsatisfiable: [] });
});
