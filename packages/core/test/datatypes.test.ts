import { describe, expect, it } from 'vitest';
import {
  applyChangeOps, classifyChange, compactIRI, datatypeText, deriveShapes, diffOntologies, fromLinkML, lint, OntologyGraph, parseData, ShapesValidator, toKGCL, toLinkML, toManchester, toShacl, toShaclc,
  upstreamOps, validate,
} from '../src/index.js';
import { codeModel } from '../src/codemodel.js';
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
    ['a broken pattern', { values: undefined, facets: { pattern: '(' } }, /valid regular expression/],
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
  const D = 'http://purl.org/dc/terms/';
  it('reuses Dublin Core dates and titles that Concord also writes about the ontology itself', async () => {
    // Used to be refused: dates as Concord's own records, titles as already declared for the header.
    const first = applyChangeOps(empty(), [{ op: 'addClass', localName: 'Note', label: 'note', definition: 'Something written down.' }], { date: '2026-12-23' }).graph;
    const g = await OntologyGraph.fromTurtle(await first.toTurtle());
    expect([...g.kindsOf(`${D}created`)]).toEqual(['annotationProperty']);
    const made = applyChangeOps(g, [
      { op: 'reuseTerm', iri: `${D}created`, kind: 'datatypeProperty', label: 'date created' },
      { op: 'reuseTerm', iri: `${D}title`, kind: 'datatypeProperty', label: 'title' },
      { op: 'addRestriction', classIri: `${E}Note`, restriction: { property: `${D}created`, kind: 'only', filler: X + 'dateTime' } },
      { op: 'addRestriction', classIri: `${E}Note`, restriction: { property: `${D}created`, kind: 'max', cardinality: 2 } },
      { op: 'removeRestriction', classIri: `${E}Note`, restriction: { property: `${D}created`, kind: 'max', cardinality: 2 } },
      { op: 'addRestriction', classIri: `${E}Note`, restriction: { property: `${D}created`, kind: 'exactly', cardinality: 1 } },
      { op: 'addRestriction', classIri: `${E}Note`, restriction: { property: `${D}title`, kind: 'max', cardinality: 1 } },
    ], { date: '2026-12-24' }).graph;
    // New rules on an existing class are major, but reusing the terms is not: it used to read as a change of kind.
    const rules = classifyChange(diffOntologies(g, made), g, made).reasons.map((r) => r.rule);
    expect(rules).toContain('term-added');
    expect(rules).not.toContain('term-kind-changed');
    const back = await OntologyGraph.fromTurtle(await made.toTurtle());
    expect([...back.kindsOf(`${D}created`)]).toEqual(['datatypeProperty']);
    expect([...back.kindsOf(`${D}title`)]).toEqual(['datatypeProperty']);
    expect(await back.toTurtle()).toMatch(/^journal:Note a owl:Class[\s\S]*?dcterms:created "2026-12-23"/m);
    expect(back.metadata().title).toBe('Journal');
    const checked = await validate(back);
    expect(checked.lint.filter((i) => i.severity === 'error')).toEqual([]);
    expect(checked.reasoner.consistent).toBe(true);
    expect(await toShacl(back)).toMatch(/sh:maxCount 1 ;\s+sh:minCount 1 ;\s+sh:or \( \[ sh:datatype xsd:dateTime \][^;]*;\s+sh:path dcterms:created/);
  });

  it('keeps its records of when an individual was made out of the rules for its data', async () => {
    // Concord's date on the individual used to count as data, and broke the ontology's rule that a note has a date and time.
    const g = applyChangeOps(empty(), [
      { op: 'addClass', localName: 'Note', label: 'note', definition: 'Something written down.' },
      { op: 'reuseTerm', iri: `${D}created`, kind: 'datatypeProperty', label: 'date created' },
      { op: 'addRestriction', classIri: `${E}Note`, restriction: { property: `${D}created`, kind: 'only', filler: X + 'dateTime' } },
      { op: 'addIndividual', localName: 'firstNote', label: 'first note', types: [`${E}Note`] },
    ], { date: '2026-12-23' }).graph;
    expect(await g.toTurtle()).toMatch(/journal:firstNote a[^;]*;[\s\S]*?dcterms:created "2026-12-23"/);
    expect((await validate(g)).reasoner.consistent).toBe(true);
    // Only Concord's own dates are left out: data that breaks the rule is still found.
    const wrong = await OntologyGraph.fromTurtle(`${await g.toTurtle()}\njournal:firstNote dcterms:created "soon" .`);
    expect((await validate(wrong)).reasoner.consistent).toBe(false);
  });

  it('is major when individuals already use the term, because their values become facts', () => {
    const g = applyChangeOps(empty(), [
      { op: 'addClass', localName: 'Note', label: 'note', definition: 'Something written down.' },
      { op: 'addIndividual', localName: 'firstNote', label: 'first note', types: [`${E}Note`] },
    ]).graph;
    g.store.addQuad(g.store.getQuads(`${E}firstNote`, null, null, null)[0].subject as never, { termType: 'NamedNode', value: `${D}title` } as never, { termType: 'Literal', value: 'Mine', language: '', datatype: { termType: 'NamedNode', value: X + 'string' } } as never);
    const after = applyChangeOps(g, [{ op: 'reuseTerm', iri: `${D}title`, kind: 'datatypeProperty', label: 'title' }]).graph;
    expect(classifyChange(diffOntologies(g, after), g, after).level).toBe('major');
  });

  it.each([
    ['a SKOS annotation', [{ op: 'reuseTerm', iri: 'http://www.w3.org/2004/02/skos/core#definition', kind: 'datatypeProperty', label: 'definition' }], /already declared/],
    ['provenance records', [{ op: 'reuseTerm', iri: `${D}provenance`, kind: 'datatypeProperty', label: 'provenance' }], /recorded by Concord/],
    ['a date as an object property', [{ op: 'reuseTerm', iri: `${D}created`, kind: 'objectProperty', label: 'created' }], /recorded by Concord/],
    ['a restriction on a date nobody reused', [{ op: 'addRestriction', classIri: `${E}Entry`, restriction: { property: `${D}created`, kind: 'exactly', cardinality: 1 } }], /recorded by Concord/],
    ['a date’s own domain', [{ op: 'reuseTerm', iri: `${D}created`, kind: 'datatypeProperty', label: 'created' }, { op: 'setDomainRange', iri: `${D}created`, domain: [`${E}Entry`] }], /recorded by Concord/],
    ['removing a reused date, which would erase the records', [{ op: 'reuseTerm', iri: `${D}created`, kind: 'datatypeProperty', label: 'created' }, { op: 'removeTerm', iri: `${D}created` }], /recorded by Concord/],
    ['the licence as text', [{ op: 'reuseTerm', iri: `${D}license`, kind: 'datatypeProperty', label: 'licence' }], /with links/],
  ] as [string, ChangeOp[], RegExp][])('refuses %s', async (_, ops, message) => {
    const g = await OntologyGraph.fromTurtle(await applyChangeOps(empty(), [{ op: 'addClass', localName: 'Entry', label: 'entry', definition: 'Something written on a day.' }], { date: '2026-12-23' }).graph.toTurtle());
    expect(() => applyChangeOps(g, ops)).toThrow(message);
  });

  it('writes a well-known vocabulary with its usual prefix, leaving prefixes in use alone', async () => {
    // Used to write whole addresses unless the ontology already had the prefix.
    const make = (prefixes: Record<string, string>, before: ChangeOp[] = []) => {
      const g = OntologyGraph.empty({ iri: 'https://example.org/journal', namespace: E, prefix: 'journal', title: 'Journal', description: 'Private journals.' });
      Object.assign(g.prefixes, prefixes);
      return applyChangeOps(g, [...before, { op: 'reuseTerm', iri: `${S}Place`, kind: 'class', label: 'place' }, { op: 'reuseTerm', iri: 'http://xmlns.com/foaf/0.1/Person', kind: 'class', label: 'person' }]).graph;
    };
    const written = await make({}).toTurtle();
    expect(written).toContain(`@prefix sdo: <${S}>`);
    expect(written).toMatch(/^sdo:Place a owl:Class/m);
    expect(written).toMatch(/^foaf:Person a owl:Class/m);
    // schema: used to move to the http addresses, so a change request already open meant something else once this merged.
    expect(make({}).prefixes.schema).toBe('https://schema.org/');
    expect(make({ foaf: 'https://example.org/friends#' }).prefixes.foaf).toBe('https://example.org/friends#');
    expect(await make({ s: S }).toTurtle()).toMatch(/^s:Place a owl:Class/m);
  });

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

describe('found in review of the first version', () => {
  it('reusing another vocabulary’s Person never renames the Person class apps already import', async () => {
    // Used to give Person to foaf:Person, whose IRI sorts first, and rename our own to Person2, in a minor release.
    const g = apply(empty(), { op: 'addClass', localName: 'Person', label: 'person', definition: 'A human being.' }, { op: 'reuseTerm', iri: 'http://aaa.example/Person', kind: 'class', label: 'outside person' },
      { op: 'addDatatypeProperty', localName: 'nick', label: 'nick', definition: 'A short name.', range: ['xsd:string'] },
      { op: 'addRestriction', classIri: 'http://aaa.example/Person', restriction: { property: 'journal:nick', kind: 'exactly', cardinality: 1 } });
    const shacl = await toShacl(g);
    const shapeOf = (iri: string) => shacl.split(/\n\n/).find((b) => new RegExp(`sh:targetClass (<${iri}>|${compactIRI(iri, g.prefixes)}) `).test(b))!;
    expect(shapeOf(`${E}Person`)).toContain('sh:codeIdentifier "Person"');
    expect(shapeOf('http://aaa.example/Person')).toContain('sh:codeIdentifier "Person2"');
  });

  it('classifies bounds it cannot compare as numbers, instead of failing', async () => {
    const file = (facet: string, base: string) => OntologyGraph.fromTurtle(`@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix xsd: <${X}> . @prefix j: <${E}> .
<https://example.org/journal> a owl:Ontology . j:T a rdfs:Datatype ; owl:equivalentClass [ a rdfs:Datatype ; owl:onDatatype xsd:${base} ; owl:withRestrictions ( [ xsd:maxInclusive "${facet}"^^xsd:${base} ] ) ] .`);
    for (const [a, b, base] of [['1.0E2', '90', 'double'], ['2026-01-01', '2027-01-01', 'date']]) {
      const [before, after] = [await file(a, base), await file(b, base)];
      expect(classifyChange(diffOntologies(before, after), before, after)).toMatchObject({ level: 'major', reasons: [expect.objectContaining({ rule: 'datatype-changed' })] });
    }
  });

  it.each([
    ['a value the base cannot hold', { base: `${X}byte`, values: ['1000'] }, /outside what/],
    ['a bound the base cannot hold', { base: `${X}nonNegativeInteger`, facets: { minInclusive: '-5' } }, /outside what/],
    ['bounds the wrong way round', { base: `${X}decimal`, facets: { minInclusive: '5', maxInclusive: '1' } }, /no number is within/],
    ['bounds with nothing between', { base: `${X}decimal`, facets: { minInclusive: '5', maxExclusive: '5.0' } }, /no number is within/],
    ['lengths the wrong way round', { base: `${X}string`, facets: { minLength: 5, maxLength: 1 } }, /minLength is more/],
  ])('refuses %s', (_, d, why) => {
    expect(() => apply(empty(), { op: 'addDatatype', localName: 'T', label: 't', definition: 'A test.', ...d })).toThrow(why);
  });

  it('errors the ontology already had are warnings on a change; ones the change adds still fail it', async () => {
    const before = await OntologyGraph.fromTurtle((await model().toTurtle()) + `\n<${E}has_part> a <http://www.w3.org/2002/07/owl#ObjectProperty> ; <http://www.w3.org/2000/01/rdf-schema#label> "has part"@en .`);
    const errors = async (g: OntologyGraph) => (await validate(g, { before, reasoner: 'structural' })).lint.filter((i) => i.severity === 'error');
    const good = apply(before, { op: 'addClass', localName: 'Notebook', label: 'notebook', definition: 'A collection of entries.' });
    expect((await validate(good, { reasoner: 'structural' })).lint.filter((i) => i.severity === 'error').length).toBeGreaterThan(0);
    expect(await errors(good)).toEqual([]);
    expect((await validate(good, { before, reasoner: 'structural' })).lint).toContainEqual(expect.objectContaining({ iri: `${E}has_part`, severity: 'warning', existing: true }));
    const bad = await OntologyGraph.fromTurtle((await good.toTurtle()) + `\n<${E}has_page> a <http://www.w3.org/2002/07/owl#ObjectProperty> .`);
    expect((await errors(bad)).every((i) => i.iri === `${E}has_page`)).toBe(true);
    expect((await errors(bad)).length).toBeGreaterThan(0);
  });

  it('fixing an error the ontology came with one step at a time is never held up by what is left of it', async () => {
    const file = `${await empty().toTurtle()}
@prefix sk: <http://www.w3.org/2004/02/skos/core#> . @prefix o: <http://www.w3.org/2002/07/owl#> . @prefix r: <http://www.w3.org/2000/01/rdf-schema#> .
<${E}A> a o:Class ; r:label "thing"@en ; sk:definition "One."@en ; r:subClassOf <https://ext.example/X> .
<${E}B> a o:Class ; r:label "thing"@en ; sk:definition "Two."@en ; r:subClassOf <https://ext.example/X> .
<${E}C> a o:Class ; r:label "thing"@en ; sk:definition "Three."@en .
<${E}a_b> a o:Class ; r:label "ab"@en .`;
    const before = await OntologyGraph.fromTurtle(file);
    const errors = async (...ops: ChangeOp[]) => (await validate(apply(before, ...ops), { before, reasoner: 'structural' })).lint.filter((i) => i.severity === 'error').map((i) => i.code);
    expect(await errors({ op: 'updateAnnotations', iri: `${E}C`, set: { label: 'third' } })).toEqual([]);
    expect(await errors({ op: 'updateAnnotations', iri: `${E}A`, set: { label: 'first' } })).toEqual([]);
    expect(await errors({ op: 'setSuperClasses', iri: `${E}A`, superClasses: [] })).toEqual([]);
    expect(await errors({ op: 'renameTerm', iri: `${E}a_b`, newLocalName: 'AB' })).toEqual([]);
    // Making one bigger still fails.
    expect(await errors({ op: 'addClass', localName: 'D', label: 'thing', definition: 'Four.' })).toEqual(['label-collision']);
  });

  it('a reused class called Thing does not take the name of the module’s own Thing', async () => {
    const ops: ChangeOp[] = [
      { op: 'reuseTerm', iri: 'schema:image', kind: 'objectProperty', label: 'image' },
      { op: 'addClass', localName: 'Entry', label: 'entry', definition: 'An entry.', restrictions: [{ property: 'schema:image', kind: 'only', filler: THING }] },
    ];
    const names = (g: OntologyGraph) => { const d = deriveShapes(g); const m = codeModel(d, d.propertyInfo); return [m.thingName, ...m.classes.map((c) => c.name)]; };
    expect(names(apply(empty(), ...ops))).toEqual(['Thing', 'Entry']);
    const more = apply(empty(), ...ops, { op: 'reuseTerm', iri: 'schema:Thing', kind: 'class', label: 'thing' }, { op: 'addRestriction', classIri: 'schema:Thing', restriction: { property: 'schema:image', kind: 'only', filler: THING } });
    expect(names(more).sort()).toEqual(['Entry', 'Thing', 'Thing2']);
    expect(names(more)[0]).toBe('Thing');
  });
});
