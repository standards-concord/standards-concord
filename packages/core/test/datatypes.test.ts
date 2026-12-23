import { describe, expect, it } from 'vitest';
import {
  applyChangeOps, classifyChange, compactIRI, datatypeText, deriveShapes, diffOntologies, fromLinkML, lint, OntologyGraph, parseData, ShapesValidator, toKGCL, toLinkML, toManchester, toShacl, toShaclc,
  upstreamOps, validate,
} from '../src/index.js';
import type { ChangeOp, DatatypeView } from '../src/index.js';

const E = 'https://example.org/journal#';
const S = 'http://schema.org/';
const X = 'http://www.w3.org/2001/XMLSchema#';
const THING = 'http://www.w3.org/2002/07/owl#Thing';

const empty = () => {
  const g = OntologyGraph.empty({ iri: 'https://example.org/journal', namespace: E, prefix: 'journal', title: 'Journal', description: 'Private journals.', license: 'https://creativecommons.org/licenses/by/4.0/' });
  g.prefixes.schema = S;
  return g;
};
const MOOD: ChangeOp = { op: 'addDatatype', localName: 'MoodValue', label: 'mood value', definition: 'A name for how a writer felt.', base: X + 'string', values: ['good', 'bad'] };
const LAT: ChangeOp = { op: 'addDatatype', localName: 'Latitude', label: 'latitude value', definition: 'Degrees north of the equator.', base: X + 'double', facets: { minInclusive: '-90', maxInclusive: '90' } };
const TEXT: ChangeOp = { op: 'addDatatype', localName: 'ShortText', label: 'short text', definition: 'Text that is not blank.', base: X + 'string', facets: { pattern: '.*\\S.*', maxLength: 20 } };
const MODEL: ChangeOp[] = [
  { op: 'reuseTerm', iri: 'schema:CreativeWork', kind: 'class', label: 'creative work' },
  { op: 'reuseTerm', iri: 'schema:Place', kind: 'class', label: 'place' },
  { op: 'reuseTerm', iri: 'schema:latitude', kind: 'datatypeProperty', label: 'latitude' },
  { op: 'reuseTerm', iri: 'schema:headline', kind: 'datatypeProperty', label: 'headline' },
  { op: 'reuseTerm', iri: 'schema:image', kind: 'objectProperty', label: 'image' },
  MOOD, LAT, TEXT,
  {
    op: 'addClass', localName: 'Entry', label: 'journal entry', definition: 'A creative work that records a day.', subClassOf: ['schema:CreativeWork'],
    restrictions: [
      { property: 'schema:headline', kind: 'exactly', cardinality: 1 },
      { property: 'schema:headline', kind: 'only', filler: 'journal:ShortText' },
      { property: 'schema:image', kind: 'only', filler: THING },
    ],
  },
  { op: 'addDatatypeProperty', localName: 'mood', label: 'mood', definition: 'How the writer felt.', domain: ['journal:Entry'], range: ['journal:MoodValue'], functional: true },
  { op: 'addRestriction', classIri: 'schema:Place', restriction: { property: 'schema:latitude', kind: 'only', filler: 'journal:Latitude' } },
];
const model = () => applyChangeOps(empty(), MODEL).graph;
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops).graph;
const datatype = (g: OntologyGraph, name: string) => g.term(E + name) as DatatypeView;

async function check(g: OntologyGraph, data: string) {
  const quads = await parseData(`@prefix j: <${E}> . @prefix s: <${S}> . @prefix xsd: <${X}> .\n${data}`, 'turtle', { baseIRI: 'https://example.org/data' });
  const validator = ShapesValidator.fromTurtle(await toShacl(g));
  const report = await validator.validate(quads);
  // The batched run, which large data uses, has to agree.
  expect((await validator.validate(quads, [], { batchChars: 1 })).conforms).toBe(report.conforms);
  // Derived shapes used to lose batching to sh:codeIdentifier without anyone noticing.
  expect((validator as unknown as { batching?: unknown }).batching).toBeDefined();
  return report;
}

describe('defining datatypes', () => {
  it('shows what each datatype allows', () => {
    const g = model();
    expect(datatype(g, 'MoodValue')).toMatchObject({ kind: 'datatype', base: X + 'string', values: ['good', 'bad'], label: 'mood value' });
    expect(datatype(g, 'Latitude')).toMatchObject({ base: X + 'double', facets: { minInclusive: '-90', maxInclusive: '90' } });
    expect(g.view().datatypes?.map((d) => d.iri)).toEqual([E + 'Latitude', E + 'MoodValue', E + 'ShortText']);
    const text = (n: string) => datatypeText(datatype(g, n), (i) => compactIRI(i, g.prefixes));
    expect(text('MoodValue')).toBe('xsd:string, one of "good", "bad"');
    expect(text('Latitude')).toBe('xsd:double, at least -90, at most 90');
    expect(text('ShortText')).toBe('xsd:string, at most 20 characters, matching .*\\S.*');
  });

  it('passes lint and the OWL reasoner', async () => {
    const v = await validate(model());
    expect(v.reasoner).toMatchObject({ consistent: true, checked: 'complete' });
    expect(v.lint.filter((i) => i.severity === 'error')).toEqual([]);
    expect(v.passed).toBe(true);
  });

  it.each<[string, Partial<Extract<ChangeOp, { op: 'addDatatype' }>>, RegExp]>([
    ['nothing said', { values: undefined }, /say which values/],
    ['no values', { values: [] }, /at least one value/],
    ['a repeated value', { values: ['a', 'a'] }, /listed twice/],
    ['values and facets together', { values: ['a'], facets: { maxLength: 3 } }, /not both/],
    ['a base that is not built in', { base: E + 'Entry' }, /built-in/],
    ['a bound on text', { values: undefined, facets: { minInclusive: '1' } }, /needs a number datatype/],
    ['a pattern on a number', { base: X + 'integer', values: undefined, facets: { pattern: '1' } }, /needs a text datatype/],
    ['a broken pattern', { values: undefined, facets: { pattern: '(' } }, /not a valid pattern/],
    ['half a whole number', { base: X + 'integer', values: undefined, facets: { minInclusive: '0.5' } }, /whole number/],
    ['a value that is not a number', { base: X + 'decimal', values: ['one'] }, /plain number/],
    ['two lower bounds', { base: X + 'decimal', values: undefined, facets: { minInclusive: '1', minExclusive: '1' } }, /not both/],
    ['a facet that does not exist', { values: undefined, facets: { shiny: 'yes' } as never }, /unknown facet/],
  ])('refuses %s', (_, over, message) => {
    expect(() => apply(empty(), { ...MOOD, ...over } as ChangeOp)).toThrow(message);
  });

  it('replaces what a datatype allows, leaving nothing of the old definition behind', () => {
    const g = model();
    const wider = apply(g, { op: 'setDatatype', iri: 'journal:MoodValue', base: X + 'string', values: ['good', 'bad', 'mixed'] });
    expect(datatype(wider, 'MoodValue').values).toEqual(['good', 'bad', 'mixed']);
    const back = apply(wider, { op: 'setDatatype', iri: 'journal:MoodValue', base: X + 'string', values: ['good', 'bad'] });
    expect(diffOntologies(g, back)).toMatchObject({ addedTriples: 0, removedTriples: 0 });
    expect(() => apply(g, { op: 'setDatatype', iri: 'journal:Entry', base: X + 'string', values: ['x'] })).toThrow(/not a datatype/);
  });

  it('classifies narrowing as major and widening as minor', () => {
    const g = model();
    const level = (op: ChangeOp) => {
      const next = apply(g, op);
      const c = classifyChange(diffOntologies(g, next), g, next);
      return { level: c.level, rules: c.reasons.map((r) => r.rule) };
    };
    // Tightening used to look like a change to nothing, so it could go out as a patch and break people's data.
    expect(level({ op: 'setDatatype', iri: E + 'MoodValue', base: X + 'string', values: ['good'] })).toEqual({ level: 'major', rules: ['datatype-narrowed'] });
    expect(level({ op: 'setDatatype', iri: E + 'MoodValue', base: X + 'string', values: ['good', 'bad', 'mixed'] })).toEqual({ level: 'minor', rules: ['datatype-widened'] });
    expect(level({ op: 'setDatatype', iri: E + 'Latitude', base: X + 'double', facets: { minInclusive: '0', maxInclusive: '90' } }).level).toBe('major');
    expect(level({ op: 'setDatatype', iri: E + 'Latitude', base: X + 'double', facets: { minInclusive: '-90' } }).level).toBe('minor');
    expect(level({ op: 'setDatatype', iri: E + 'Latitude', base: X + 'decimal', facets: { minInclusive: '-90', maxInclusive: '90' } }).level).toBe('major');
    expect(level({ op: 'setDatatype', iri: E + 'ShortText', base: X + 'string', facets: { pattern: '[a-z]+', maxLength: 20 } }).level).toBe('major');
  });

  it('is described in KGCL and Manchester syntax', () => {
    expect(toKGCL([MOOD], { xsd: X }, E)[0]).toMatch(/^# create datatype .*MoodValue.*: xsd:string, one of "good", "bad"$/);
    expect(toManchester(model())).toContain('Datatype: journal:MoodValue');
  });

  it('lints local names', () => {
    const g = OntologyGraph.fromTurtle(`@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix e: <https://example.org/e#> .
      <https://example.org/e> a owl:Ontology . e:bad_name a rdfs:Datatype ; owl:equivalentClass [ a rdfs:Datatype ; owl:oneOf ( "a" ) ] . e:goodName a rdfs:Datatype ; owl:equivalentClass [ a rdfs:Datatype ; owl:oneOf ( "a" ) ] .`);
    return g.then((x) => expect(lint(x).filter((i) => i.code === 'naming-datatype').map((i) => i.iri)).toEqual(['https://example.org/e#bad_name']));
  });
});

describe('reusing terms of other vocabularies', () => {
  it('declares the term without claiming it', () => {
    const g = model();
    expect(g.term(S + 'Place')).toMatchObject({ kind: 'class', label: 'place' });
    expect(g.term(S + 'Place')?.definedBy ?? []).toEqual([]);
  });

  it.each<[string, Partial<Extract<ChangeOp, { op: 'reuseTerm' }>>, RegExp]>([
    ['a term of its own namespace', { iri: E + 'Thing' }, /own namespace/],
    ['a term it already has', { iri: S + 'Place' }, /already declared/],
    ['OWL itself', { iri: THING }, /needs no declaration/],
    ['something that is not an IRI', { iri: 'Place' }, /IRI/],
    ['a term with no label', { iri: S + 'Person', label: ' ' }, /label is required/],
    ['an individual', { iri: S + 'Person', kind: 'individual' as never }, /cannot reuse/],
  ])('refuses %s', (_, over, message) => {
    expect(() => apply(model(), { op: 'reuseTerm', iri: S + 'Person', kind: 'class', label: 'person', ...over })).toThrow(message);
  });

  it('derives a shape for a reused class only when this ontology says something about it', () => {
    const { shapes } = deriveShapes(model());
    expect(shapes.map((s) => s.targetClass).sort()).toEqual([S + 'Place', E + 'Entry'].sort());
  });

  it('gives a reused class a shape name of its own when an own class has the same name', () => {
    const g = apply(model(), { op: 'addClass', localName: 'Place', label: 'writing place', definition: 'A place where someone writes.' });
    const names = Object.fromEntries(deriveShapes(g).shapes.map((s) => [s.targetClass, s.iri.replace(/^.*#/, '')]));
    expect(names).toMatchObject({ [E + 'Place']: 'PlaceShape', [S + 'Place']: 'schema-PlaceShape' });
  });
});

describe('checking data', () => {
  it('checks listed values, bounds, patterns and that object properties hold things', async () => {
    const g = model();
    const good = `<#e> a j:Entry ; s:headline "Hello" ; j:mood "good" ; s:image <https://example.org/a.png> . <#p> a s:Place ; s:latitude "51.5"^^xsd:double .`;
    expect((await check(g, good)).conforms).toBe(true);
    for (const bad of [
      good.replace('"good"', '"great"'), good.replace('"Hello"', '"   "'), good.replace('"Hello"', '"More than twenty characters"'), good.replace('51.5', '91'), good.replace('<https://example.org/a.png>', '"a picture"'),
    ]) expect((await check(g, bad)).conforms, bad).toBe(false);
  });

  it('says the same in SHACL compact syntax', async () => {
    // toShaclc throws unless its output parses back to the same shapes.
    const text = await toShaclc(model());
    expect(text).toContain('in=["good" "bad"]');
    expect(text).toContain('nodeKind=sh:BlankNodeOrIRI');
  });

  it('does not ask for the type owl:Thing, which no data states', async () => {
    const g = apply(empty(), { op: 'addClass', localName: 'Entry', label: 'entry', definition: 'A record of a day.' }, { op: 'addObjectProperty', localName: 'about', label: 'about', definition: 'What it is about.', domain: [E + 'Entry'], range: [THING] });
    expect((await check(g, '<#e> a j:Entry ; j:about <#x> .')).conforms).toBe(true);
    expect((await check(g, '<#e> a j:Entry ; j:about "x" .')).conforms).toBe(false);
  });
});

describe('LinkML', () => {
  it('writes datatypes as enums and types, and reads the same datatypes back', async () => {
    const g = model();
    const yaml = toLinkML(g);
    expect(yaml).toMatch(/MoodValue:\n {4}enum_uri: journal:MoodValue/);
    expect(yaml).toMatch(/minimum_value: -90\n {4}maximum_value: 90/);
    expect(yaml).not.toContain('External class journal:');
    const back = await fromLinkML(yaml);
    for (const n of ['MoodValue', 'Latitude', 'ShortText']) {
      const { base, values, facets, label, definition } = datatype(g, n);
      expect(datatype(back, n)).toMatchObject(JSON.parse(JSON.stringify({ base, values, facets, label, definition })));
    }
  });

  it('keeps what is said about reused terms', async () => {
    const yaml = toLinkML(model());
    expect(yaml).toMatch(/Place:\n {4}class_uri: schema:Place/);
    expect(yaml).toContain('slot_uri: schema:latitude');
    const back = await fromLinkML(yaml);
    expect(back.term(S + 'latitude')?.definedBy ?? []).toEqual([]);
    expect(deriveShapes(back).shapes.map((s) => s.targetClass)).toContain(S + 'Place');
  });

  it('reads patterns that can match anywhere', async () => {
    const g = await fromLinkML('id: https://example.org/x\nname: x\ndefault_prefix: https://example.org/x#\ntypes:\n  Code:\n    typeof: string\n    pattern: ^AB\n');
    expect(g.view().datatypes?.[0]).toMatchObject({ facets: { pattern: '(AB)[\\s\\S]*' } });
  });
});

it('hands datatypes upstream before the properties that use them', () => {
  const target = OntologyGraph.empty({ iri: 'https://example.org/core', namespace: 'https://example.org/core#', prefix: 'core', title: 'Core', description: 'Core terms.' });
  const plan = upstreamOps(model(), [E + 'mood', E + 'MoodValue'], target);
  expect(plan.ops.map((o) => o.op)).toEqual(['addDatatype', 'addDatatypeProperty']);
  const next = applyChangeOps(target, plan.ops).graph;
  expect(next.term('https://example.org/core#mood')).toMatchObject({ range: ['https://example.org/core#MoodValue'] });
});
