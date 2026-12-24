import { describe, expect, it } from 'vitest';
import { NS, OntologyGraph, applyChangeOps, classifyChange, diffOntologies, fromLinkML, importOntology, toLinkML, toShacl } from '../src/index.js';
import type { ChangeOp, FieldRule } from '../src/index.js';

/** Corners of rules between fields and of properties that take links or text, found by trying random edits and files from elsewhere. */

const E = 'https://example.org/edges#';
const X = NS.xsd;
const definition = 'Something with a definition.';
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, { date: '2026-01-01', author: 'An Author' }).graph;
const text = (localName: string, range = 'string'): ChangeOp => ({ op: 'addDatatypeProperty', localName, label: localName, definition, domain: ['v:Thing'], range: [X + range] });
const base = () => apply(OntologyGraph.empty({ iri: 'https://example.org/edges', namespace: E, prefix: 'v', title: 'Edges', license: 'https://creativecommons.org/licenses/by/4.0/' }),
  { op: 'addClass', localName: 'Thing', label: 'thing', definition }, { op: 'addClass', localName: 'Place', label: 'place', definition },
  text('phone'), text('email'), text('note'), text('count', 'integer'), text('price', 'decimal'), text('weight', 'double'));
const add = (rule: FieldRule): ChangeOp => ({ op: 'addFieldRule', classIri: 'v:Thing', rule });
const file = (body: string) => `@prefix v: <${E}> . @prefix owl: <${NS.owl}> . @prefix rdfs: <${NS.rdfs}> . @prefix xsd: <${X}> . @prefix sh: <${NS.sh}> . @prefix dcam: <http://purl.org/dc/dcam/> . @prefix dcterms: <${NS.dcterms}> .
<https://example.org/edges> a owl:Ontology ; dcterms:title "Edges" ; dcterms:license <https://creativecommons.org/licenses/by/4.0/> .
v:Thing a owl:Class . v:Event a owl:Class . v:Place a owl:Class . v:location a owl:AnnotationProperty ; dcam:rangeIncludes v:Place , xsd:string .
${body}`;
const load = async (body: string) => importOntology(file(body), { title: 'Edges', prefix: 'v' } as never);

describe('writing rules between fields', () => {
  // The parts of a rule with a message got names of their own or not depending on the order of the triples in memory,
  // so the same ontology was written in two ways.
  it('writes the same Turtle whatever order the statements came in', async () => {
    const g = apply(base(), add({ kind: 'group', count: 'atLeastOne', properties: ['v:phone', 'v:email'], messages: [{ text: 'Say how to reach them.' }] }));
    const said = await g.toTurtle();
    const quads = g.store.getQuads(null, null, null, null);
    // Backwards, the parts of the rule come before the rule itself.
    const backwards = OntologyGraph.empty({ iri: 'https://example.org/edges', namespace: E, prefix: 'v', title: 'x' });
    backwards.store.removeQuads(backwards.store.getQuads(null, null, null, null));
    backwards.store.addQuads([...quads].reverse());
    Object.assign(backwards.prefixes, g.prefixes);
    expect(await backwards.toTurtle()).toBe(said);
    expect(await (await OntologyGraph.fromTurtle(said)).toTurtle()).toBe(said);
  });

  // Each "is given" was the same object, which YAML wrote as an alias; past a hundred of them the file couldn't be read back.
  it('writes LinkML in full, so that an ontology with many rules can be read back', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `field${i}`);
    const pairs = names.flatMap((a, i) => names.slice(i + 1).map((b) => add({ kind: 'group', count: 'exactlyOne', properties: [`v:${a}`, `v:${b}`] })));
    const g = apply(base(), ...names.map((n) => text(n)), ...pairs);
    const yaml = toLinkML(g);
    expect(yaml).not.toMatch(/: [&*]a\d/);
    expect((await fromLinkML(yaml)).classView(E + 'Thing').fieldRules).toEqual(g.classView(E + 'Thing').fieldRules);
  });
});

describe('rules that no data could follow', () => {
  // SHACL compares terms: a decimal and a double are never the same, so every record broke "the same as" and none "different from".
  it('refuses "the same as" and "different from" between datatypes with no value in common', () => {
    for (const compare of ['equals', 'disjoint'] as const) {
      expect(() => apply(base(), add({ kind: 'compare', property: 'v:price', compare, other: 'v:weight' }))).toThrow(/no two of their values count as the same/);
      // A whole number may be written in either of these.
      expect(() => apply(base(), add({ kind: 'compare', property: 'v:count', compare, other: 'v:price' }))).not.toThrow();
    }
    expect(() => apply(base(), add({ kind: 'compare', property: 'v:price', compare: 'lessThan', other: 'v:weight' }))).not.toThrow();
  });
});

describe('files from elsewhere', () => {
  // The limits on a new rule kept a longer one, read from a file, from ever being taken off.
  it('removes a rule that is longer than a new one may be', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `v:p${i}`);
    const { graph } = await load(`${names.map((p) => `${p} a owl:DatatypeProperty .`).join('\n')}
      v:Thing rdfs:subClassOf [ a owl:Class ; owl:unionOf ( ${names.map((p) => `[ a owl:Restriction ; owl:onProperty ${p} ; owl:minCardinality 1 ]`).join(' ')} ) ] .`);
    const [rule] = graph.classView(E + 'Thing').fieldRules!;
    expect(rule).toMatchObject({ kind: 'group', count: 'atLeastOne' });
    expect(apply(graph, { op: 'removeFieldRule', classIri: 'v:Thing', rule }).classView(E + 'Thing').fieldRules).toBeUndefined();
    expect(() => apply(graph, { op: 'removeFieldRule', classIri: 'v:Thing', rule }, add(rule))).toThrow(/at most 10/);
  });

  // A union as the domain was kept on what had become an annotation property, whose domain OWL 2 DL wants to be a named class.
  it('turns "A or B" as the domain of a property that takes links or text into a rule on each', async () => {
    const { graph, ...rest } = await load(`v:where a owl:ObjectProperty , owl:DatatypeProperty ; rdfs:domain [ a owl:Class ; owl:unionOf ( v:Thing v:Event ) ] ; rdfs:range v:Place .`);
    expect(graph.kindsOf(E + 'where')).toEqual(new Set(['eitherProperty']));
    expect(graph.store.getObjects(E + 'where', NS.rdfs + 'domain', null)).toEqual([]);
    for (const cls of ['Thing', 'Event']) expect(graph.classView(E + cls).restrictions).toEqual([{ property: E + 'where', kind: 'only', anyOf: [NS.rdfs + 'Literal', E + 'Place'] }]);
    expect(JSON.stringify(rest)).toMatch(/a rule on each of those classes/);
  });

  // "5" as a whole number was read as the text "5", and the shapes then asked for the text.
  it('leaves a given value that is a number, or text in a language, as the note it was', async () => {
    for (const value of ['5', '"home"@en']) {
      const { graph } = await load(`v:Thing sh:property [ sh:path v:location ; sh:hasValue ${value} ] .`);
      expect(graph.classView(E + 'Thing').restrictions).toEqual([]);
      expect(await toShacl(graph)).not.toContain('sh:hasValue');
      expect(await graph.toTurtle()).toContain(`sh:hasValue ${value}`);
    }
    expect((await load('v:Thing sh:property [ sh:path v:location ; sh:hasValue "home" ] .')).graph.classView(E + 'Thing').restrictions).toEqual([{ property: E + 'location', kind: 'value', literal: 'home' }]);
  });

  // OWL 2 DL wants every annotation property declared. Only an edit declared these, so an imported file could be published without.
  it('declares the words that rules about links or text are written with', async () => {
    const { graph } = await load('v:Thing sh:property [ sh:path v:location ; sh:minCount 1 ] .');
    for (const iri of ['http://purl.org/dc/dcam/rangeIncludes', NS.sh + 'property', NS.sh + 'path', NS.sh + 'minCount']) expect(graph.kindsOf(iri)).toEqual(new Set(['annotationProperty']));
  });
});

it('keeps dcam:rangeIncludes, which says what a property can hold, out of the data', () => {
  const reuse = (kind: 'objectProperty' | 'datatypeProperty'): ChangeOp => ({ op: 'reuseTerm', iri: 'http://purl.org/dc/dcam/rangeIncludes', kind, label: 'range includes' });
  for (const kind of ['objectProperty', 'datatypeProperty'] as const) expect(() => apply(base(), reuse(kind))).toThrow(/data can't use it/);
});

describe('the version step when a reuse stops', () => {
  const step = (a: OntologyGraph, b: OntologyGraph) => { const c = classifyChange(diffOntologies(a, b), a, b); return [c.level, c.reasons.map((r) => r.rule)]; };
  const stop = (iri: string): ChangeOp => ({ op: 'stopReusingTerm', iri });

  // "No change" was all it said of a property that the ontology's own description uses as well.
  it('says that a property has gone from the model though the header still uses it', () => {
    const used = apply(base(), { op: 'reuseTerm', iri: `${NS.dcterms}title`, kind: 'datatypeProperty', label: 'title' });
    expect(step(used, apply(used, stop(`${NS.dcterms}title`)))).toEqual(['minor', ['reused-term-dropped']]);
    // With rules of its own it was part of what data is checked against.
    const ruled = apply(used, { op: 'setDomainRange', iri: `${NS.dcterms}title`, domain: ['v:Thing'], range: [`${X}string`] });
    expect(step(ruled, base())[0]).toBe('major');
  });

  // It counted as major, as the removal of the ontology's own terms does.
  it('is minor for a property that takes links or text too', () => {
    const used = apply(base(), { op: 'reuseTerm', iri: 'https://schema.org/location', kind: 'eitherProperty', label: 'location' });
    expect(step(used, apply(used, stop('https://schema.org/location')))).toEqual(['minor', ['reused-term-dropped']]);
  });
});
