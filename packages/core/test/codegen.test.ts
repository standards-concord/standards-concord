import { describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { DataFactory, Parser, Store } from 'n3';
import * as wrapper from '@rdfjs/wrapper';
import { NS, OntologyGraph, ShapesValidator, applyChangeOps, npmPackage, serialize, toShacl, toShaclc, toWrapperClasses, withWrapperImport, WRAPPER_CDN } from '../src/index.js';
import { canonical } from '../src/rdf.js';
import { parseShaclc } from '../src/shacl.js';
import { RESERVED_CLASSES } from '../src/codemodel.js';
import { X, baseOntology, loadFixture } from './helpers.js';

const VOL = 'https://w3id.org/odi/volunteering#';
const here = path.dirname(new URL(import.meta.url).pathname);
/** Generated code is written inside the package so it resolves @rdfjs/wrapper and n3 from node_modules. */
const GEN = path.join(here, '..', '.gen', 'test');

/** Blank-node-insensitive set of triples, for comparing graphs. */
function triples(store: Store, drop: string[] = []): string[] {
  for (const p of drop) for (const q of store.getQuads(null, DataFactory.namedNode(p), null, null)) store.removeQuad(q);
  return store
    .getQuads(null, null, null, null)
    .filter((q) => q.subject.termType !== 'BlankNode')
    .map((q) => `${canonical(store, q.subject as any)} <${q.predicate.value}> ${canonical(store, q.object as any)}`)
    .sort();
}
const turtleShapes = async (g: OntologyGraph) => new Store(new Parser().parse(await toShacl(g)));
/** Turtle shapes with blank qualified value shapes named the way SHACLC names them, for comparison. */
const SH = NS.sh;
const STANDARD_DROPPED = [SH + 'codeIdentifier', SH + 'name', NS.rdfs + 'label', NS.dcterms + 'source'];

/** Edge cases from review: unsafe local names, quoted datatype names, colliding names, odd hierarchies. */
const EDGE = `
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix vann: <http://purl.org/vocab/vann/> .
@prefix dcterms: <http://purl.org/dc/terms/> .
@prefix e: <https://example.org/e#> .
@prefix o: <https://example.org/o#> .
<https://example.org/e> a owl:Ontology ; dcterms:title "*/ globalThis.__reviewMarker = 42; /*" ;
  vann:preferredNamespacePrefix "e" ; vann:preferredNamespaceUri "https://example.org/e#" ; owl:versionInfo "1.0.0" .
e:A a owl:Class ; rdfs:label "a */ globalThis.__labelMarker = 1; /*" ;
  rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:note ; owl:hasValue "use xsd:anyURI here" ] ,
                  [ a owl:Restriction ; owl:onProperty e:p ; owl:someValuesFrom e:BShape ] .
e:A-p-B a owl:Class .
e:BShape a owl:Class .
e:C a owl:Class .
<https://example.org/e#star*> a owl:DatatypeProperty ; rdfs:domain e:A ; rdfs:range xsd:string .
e:link a owl:DatatypeProperty ; rdfs:domain e:A ; rdfs:range xsd:anyURI .
e:note a owl:DatatypeProperty ; rdfs:range xsd:string .
e:p a owl:ObjectProperty ; rdfs:range e:C .
e:LiteralAs a owl:Class .
e:label a owl:DatatypeProperty ; rdfs:domain e:LiteralAs ; rdfs:range xsd:string .
e:Parent a owl:Class .
e:Child a owl:Class ; rdfs:subClassOf e:Parent .
e:name a owl:DatatypeProperty ; rdfs:domain e:Parent ; rdfs:range xsd:string .
o:name a owl:DatatypeProperty ; rdfs:domain e:Child ; rdfs:range xsd:integer .
e:tag a owl:DatatypeProperty ; rdfs:domain e:Parent ; rdfs:range xsd:string .
e:Narrow a owl:Class ; rdfs:subClassOf e:Parent , [ a owl:Restriction ; owl:onProperty e:tag ; owl:cardinality "1"^^xsd:nonNegativeInteger ] .
e:Left a owl:Class . e:Right a owl:Class .
e:Both a owl:Class ; rdfs:subClassOf e:Left , e:Right .
e:left a owl:DatatypeProperty ; rdfs:domain e:Left ; rdfs:range xsd:string .
e:right a owl:DatatypeProperty ; rdfs:domain e:Right ; rdfs:range xsd:string .
e:X a owl:Class ; rdfs:subClassOf e:Y .
e:Y a owl:Class ; rdfs:subClassOf e:X .
e:y a owl:DatatypeProperty ; rdfs:domain e:Y ; rdfs:range xsd:string .
<http://www.w3.org/1999/02/22-rdf-syntax-ns#p*> a owl:DatatypeProperty ; rdfs:domain e:C ; rdfs:range xsd:string .
e:C rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:note ; owl:hasValue "line\\nnext \\"quoted\\"\\ttab \\\\ back" ] .
<https://outside.example/O'Reilly> a owl:DatatypeProperty ; rdfs:domain e:C ; rdfs:range xsd:anyURI .
e:Animal a owl:Class . e:Dog a owl:Class ; rdfs:subClassOf e:Animal .
e:pet a owl:ObjectProperty ; rdfs:range e:Animal .
e:Owner a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:pet ; owl:allValuesFrom e:Dog ] .
e:OneDogOwner a owl:Class ; rdfs:subClassOf e:Owner , [ a owl:Restriction ; owl:onProperty e:pet ; owl:cardinality "1"^^xsd:nonNegativeInteger ] .
e:SA a owl:Class . e:SB a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:sp ; owl:cardinality "1"^^xsd:nonNegativeInteger ] .
e:SC a owl:Class ; rdfs:subClassOf e:SA , e:SB .
e:sp a owl:DatatypeProperty ; rdfs:domain e:SA ; rdfs:range xsd:string .
e:emoji a owl:DatatypeProperty ; rdfs:range xsd:string .
e:C rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:emoji ; owl:hasValue "😀 café \\\\u0041" ] .
<https://outside.example/p?key=value> a owl:DatatypeProperty ; rdfs:domain e:C ; rdfs:range xsd:string .
e:count a owl:DatatypeProperty ; rdfs:domain e:C ; rdfs:range xsd:unsignedInt .
e:odd a owl:DatatypeProperty ; rdfs:domain e:C ; rdfs:range <https://example.org/e#DT$&> .
e:odd2 a owl:DatatypeProperty ; rdfs:domain e:C ; rdfs:range <https://example.org/e#DT$1> .
e:DA a owl:Class . e:DB a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:dp ; owl:allValuesFrom xsd:positiveInteger ] .
e:DC a owl:Class ; rdfs:subClassOf e:DA , e:DB .
e:dp a owl:DatatypeProperty ; rdfs:domain e:DA ; rdfs:range xsd:integer .
e:DParent a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:dq ; owl:allValuesFrom xsd:positiveInteger ] .
e:DChild a owl:Class ; rdfs:subClassOf e:DParent , [ a owl:Restriction ; owl:onProperty e:dq ; owl:cardinality "1"^^xsd:nonNegativeInteger ] .
e:dq a owl:DatatypeProperty ; rdfs:domain e:DChild ; rdfs:range xsd:integer .
e:MyToken a rdfs:Datatype ; owl:equivalentClass [ a rdfs:Datatype ; owl:onDatatype xsd:string ; owl:withRestrictions ( [ xsd:pattern "^[A-Z]+$" ] ) ] .
e:TA a owl:Class . e:TB a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:tp ; owl:allValuesFrom e:MyToken ] .
e:TC a owl:Class ; rdfs:subClassOf e:TA , e:TB .
e:tp a owl:DatatypeProperty ; rdfs:domain e:TA ; rdfs:range xsd:string .
e:TParent a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:tq ; owl:allValuesFrom e:MyToken ] .
e:TChild a owl:Class ; rdfs:subClassOf e:TParent , [ a owl:Restriction ; owl:onProperty e:tq ; owl:cardinality "1"^^xsd:nonNegativeInteger ] .
e:tq a owl:DatatypeProperty ; rdfs:domain e:TChild ; rdfs:range xsd:string .
e:UA a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:up ; owl:allValuesFrom xsd:string ] .
e:UB a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:up ; owl:allValuesFrom xsd:integer ] .
e:UC a owl:Class ; rdfs:subClassOf e:UA , e:UB .
e:up a owl:DatatypeProperty .
e:MyToken2 a rdfs:Datatype ; owl:equivalentClass xsd:string , [ a rdfs:Datatype ; owl:onDatatype xsd:string ; owl:withRestrictions ( [ xsd:minLength 1 ] ) ] .
e:VA a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:vp ; owl:allValuesFrom e:MyToken2 ] .
e:vp a owl:DatatypeProperty ; rdfs:domain e:VA ; rdfs:range xsd:string .
e:WC a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:wp ; owl:allValuesFrom xsd:byte ] , [ a owl:Restriction ; owl:onProperty e:wp ; owl:allValuesFrom xsd:integer ] .
e:wp a owl:DatatypeProperty ; rdfs:range xsd:integer .
e:WD a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:wq ; owl:allValuesFrom xsd:string ] , [ a owl:Restriction ; owl:onProperty e:wq ; owl:allValuesFrom xsd:integer ] .
e:wq a owl:DatatypeProperty .
e:SA1 a rdfs:Datatype ; owl:equivalentClass [ a rdfs:Datatype ; owl:onDatatype xsd:string ; owl:withRestrictions ( [ xsd:minLength 1 ] ) ] .
e:SB3 a rdfs:Datatype ; owl:equivalentClass [ a rdfs:Datatype ; owl:onDatatype xsd:string ; owl:withRestrictions ( [ xsd:maxLength 3 ] ) ] .
e:SZ a rdfs:Datatype ; owl:equivalentClass [ a rdfs:Datatype ; owl:onDatatype e:SA1 ; owl:withRestrictions ( [ xsd:maxLength 3 ] ) ] ,
  [ a rdfs:Datatype ; owl:onDatatype e:SB3 ; owl:withRestrictions ( [ xsd:minLength 1 ] ) ] .
e:XC a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:xs ; owl:allValuesFrom e:SA1 ] ,
  [ a owl:Restriction ; owl:onProperty e:xs ; owl:allValuesFrom e:SB3 ] , [ a owl:Restriction ; owl:onProperty e:xs ; owl:allValuesFrom e:SZ ] .
e:xs a owl:DatatypeProperty .
e:XN a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:xn ; owl:allValuesFrom xsd:nonNegativeInteger ] ,
  [ a owl:Restriction ; owl:onProperty e:xn ; owl:allValuesFrom xsd:nonPositiveInteger ] .
e:xn a owl:DatatypeProperty .
`;
const edge = () => OntologyGraph.fromTurtle(EDGE);

describe('SHACL compact syntax', () => {
  it('writes the same shapes in standard SHACLC', async () => {
    const text = await toShaclc(await loadFixture());
    expect(text).toMatch(/^# SHACL shapes for Volunteering Ontology, in SHACL compact syntax\.\n/);
    expect(text).toContain('BASE <https://w3id.org/odi/volunteering/shapes>');
    expect(text).toContain('PREFIX vol: <https://w3id.org/odi/volunteering#>');
    expect(text).toMatch(/shape volsh:ApplicationShape -> vol:Application \{[\s\S]*?vol:submittedBy vol:Person \[1\.\.1\] \./);
    // A built-in datatype takes the built-ins derived from it too (#27).
    expect(text).toContain('vol:submittedAt [0..1] xsd:dateTime|datatype=xsd:dateTimeStamp .');
    // Text stays one exact check.
    expect(text).toContain('vol:title xsd:string .');
    // Datatypes outside the short-form list are written explicitly, so they don't read back as classes.
    expect(text).toContain('vol:joiningUrl datatype=xsd:anyURI .');
    expect(text).not.toContain('codeIdentifier');
    expect(text).not.toContain('sh:name');
  });

  it('parses with a strict SHACLC parser to exactly the Turtle shapes, less what SHACLC has no place for', async () => {
    const g = await loadFixture();
    const { parse } = await import('shaclc-parse');
    const fromC = new Store(parse(await toShaclc(g)) as any); // no extended syntax
    expect(triples(fromC)).toEqual(triples(await turtleShapes(g), STANDARD_DROPPED));
  });

  it('keeps shape names and the label in the extended dialect', async () => {
    const g = await loadFixture();
    const text = await toShaclc(g, { extended: true });
    expect(text).toContain('sh:name "application"@en');
    const { parse } = await import('shaclc-parse');
    const fromC = new Store(parse(text, { extendedSyntax: true }) as any);
    expect(triples(fromC)).toEqual(triples(await turtleShapes(g), [SH + 'codeIdentifier']));
  });

  it('names qualified value shapes so SHACLC can refer to them', async () => {
    const g = applyChangeOps(baseOntology(), [
      { op: 'addClass', localName: 'Charity', label: 'charity', definition: 'An organisation with charitable purposes.', subClassOf: [X('Organisation')] },
      { op: 'addRestriction', classIri: X('Employee'), restriction: { property: X('worksFor'), kind: 'some', filler: X('Charity') } },
    ]).graph;
    const text = await toShaclc(g);
    expect(text).toContain('ex:worksFor qualifiedValueShape=exsh:Employee-worksFor-Charity qualifiedMinCount=1 .');
    expect(text).toMatch(/shape exsh:Employee-worksFor-Charity \{\s+class=ex:Charity \.\s+\}/);
  });

  it('keeps meaning with unsafe local names, datatype names inside strings and colliding shape names', async () => {
    const g = await edge();
    for (const extended of [false, true]) {
      const text = await toShaclc(g, { extended }); // throws if the output would parse to different shapes
      // e:star* and rdf:p* would read as paths, so those IRIs are written in full, even under a built-in prefix.
      expect(text).toContain('<https://example.org/e#star*>');
      expect(text).toContain('<http://www.w3.org/1999/02/22-rdf-syntax-ns#p*>');
      expect(text).not.toMatch(/e:star\*|rdf:p\*/);
      // Other IRIs in the namespace still use the prefix.
      expect(text).toContain('e:link datatype=xsd:anyURI .');
      expect(text).toContain('hasValue="use xsd:anyURI here"');
      // An apostrophe inside an IRI isn't the start of a string.
      expect(text).toContain("<https://outside.example/O'Reilly> datatype=xsd:anyURI");
      // The qualified shape for A / p / BShape doesn't take the name of the shape for class A-p-B.
      expect(text).toContain('qualifiedValueShape=esh:A-p-BShape2');
      expect(text).toMatch(/shape esh:A-p-BShape -> e:A-p-B \{\s*\}/);
      // Characters outside ASCII are written as themselves (SHACLC strings have no \u escapes); a literal backslash-u stays escaped.
      expect(text).toContain('hasValue="😀 café \\\\u0041"');
      // An IRI with `=` in it, and xsd:unsignedInt, which shaclc-parse doesn't take in the short form.
      expect(text).toContain('<https://outside.example/p?key=value> xsd:string');
      expect(text).toContain('e:count datatype=xsd:unsignedInt');
    }
    // Literals with escapes (newline, quotes, tab, backslash) round-trip.
    const fromC = new Store((await parseShaclc(await toShaclc(g), false)) as any);
    const paths = fromC.getObjects(null, DataFactory.namedNode(SH + 'path'), null);
    expect(paths.filter((t) => t.termType === 'NamedNode').map((t) => t.value)).toEqual(expect.arrayContaining([
      'http://www.w3.org/1999/02/22-rdf-syntax-ns#p*', 'https://example.org/e#star*', "https://outside.example/O'Reilly", 'https://outside.example/p?key=value',
    ]));
    expect(fromC.getObjects(null, DataFactory.namedNode(SH + 'hasValue'), null).map((o) => o.value)).toContain('line\nnext "quoted"\ttab \\ back');
    expect(fromC.getObjects(null, DataFactory.namedNode(SH + 'hasValue'), null).map((o) => o.value)).toContain('😀 café \\u0041');
  });

  it('writes IRIs with = in them, in full or under a prefix, past the header comment', async () => {
    const g = await OntologyGraph.fromTurtle(`
      @prefix owl: <http://www.w3.org/2002/07/owl#> .
      @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
      @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
      @prefix q: <https://example.org/?key=value#> .
      @prefix k: <https://example.org/k#> .
      <https://example.org/k> a owl:Ontology .
      k:K a owl:Class .
      <https://outside.example/p=x> a owl:DatatypeProperty ; rdfs:domain k:K ; rdfs:range xsd:string .
      <https://outside.example/p?key=value> a owl:DatatypeProperty ; rdfs:domain k:K ; rdfs:range xsd:string .
      q:prop a owl:DatatypeProperty ; rdfs:domain k:K ; rdfs:range xsd:anyURI .
    `);
    for (const extended of [false, true]) {
      const text = await toShaclc(g, { extended }); // throws if the output would parse to different shapes
      expect(text).toMatch(/^# .*'/m); // the header has an apostrophe, which isn't the start of a string
      expect(text).toContain('<https://outside.example/p=x> xsd:string');
      expect(text).toContain('PREFIX q: <https://example.org/?key=value#>');
      expect(text).toContain('q:prop datatype=xsd:anyURI');
    }
  });

  it('checks several datatypes on one property by value, in Turtle and SHACLC', async () => {
    const shapes = await turtleShapes(await edge());
    const on = (p: string) => shapes.getSubjects(DataFactory.namedNode(SH + 'path'), DataFactory.namedNode(`https://example.org/e#${p}`), null);
    const objs = (p: string, pred: string) => on(p).flatMap((b) => shapes.getObjects(b, DataFactory.namedNode(SH + pred), null)).map((o) => o.value);
    // A narrower datatype makes the other redundant: one exact check.
    expect(objs('wp', 'datatype')).toEqual([NS.xsd + 'byte']);
    // Three types that reduce to one (SZ) give one shape. SZ is the ontology's own datatype, which no literal is
    // written as (#27): it is checked as the xsd:string it restricts, with its facets.
    expect(objs('xs', 'datatype')).toEqual([NS.xsd + 'string']);
    expect(objs('xs', 'minLength')).toEqual(['1']);
    expect(objs('xs', 'maxLength')).toEqual(['3']);
    // xsd:nonNegativeInteger and xsd:nonPositiveInteger overlap only in 0: checked by value, not by two exact
    // datatype checks that no literal can pass.
    expect(objs('xn', 'datatype')).toEqual([]);
    expect(objs('xn', 'minInclusive')).toEqual(['0']);
    expect(objs('xn', 'maxInclusive')).toEqual(['0']);
    expect(objs('xn', 'or')).toHaveLength(1);
    // xsd:string and xsd:integer have no values in common: the property can have none.
    expect(objs('wq', 'datatype')).toEqual([]);
    expect(objs('wq', 'maxCount')).toEqual(['0']);
    const ttl = await toShacl(await edge());
    expect(ttl).toMatch(/^# Note: <https:\/\/example\.org\/e#WD> <https:\/\/example\.org\/e#wq>: values must be all of <[^>]+>, <[^>]+>, which have no values in common, so it can have none\./m);
    expect(ttl).not.toMatch(/^# Note: <https:\/\/example\.org\/e#XN>/m);
    const shaclc = await toShaclc(await edge()); // and SHACLC says the same
    expect(shaclc).toMatch(/^# Note: <https:\/\/example\.org\/e#WD>/m);
    expect(shaclc).toMatch(/e:xn xsd:decimal\|xsd:integer\|[^\n]*datatype=xsd:unsignedInt[^\n]*minInclusive=0 maxInclusive=0/);
  });

  it('combines many restrictions on one property quickly', async () => {
    const lines = ['@prefix owl: <http://www.w3.org/2002/07/owl#> .', '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .', '@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .',
      '@prefix m: <https://example.org/m#> .', '<https://example.org/m> a owl:Ontology .', 'm:p a owl:DatatypeProperty .'];
    const restrictions: string[] = [];
    for (let i = 0; i < 400; i++) {
      lines.push(`m:S${i} a rdfs:Datatype ; owl:equivalentClass [ a rdfs:Datatype ; owl:onDatatype xsd:string ; owl:withRestrictions ( [ xsd:maxLength ${i + 1} ] ) ] .`);
      restrictions.push(`[ a owl:Restriction ; owl:onProperty m:p ; owl:allValuesFrom m:S${i} ]`);
    }
    lines.push(`m:C a owl:Class ; rdfs:subClassOf ${restrictions.join(' , ')} .`);
    const g = await OntologyGraph.fromTurtle(lines.join('\n'));
    const started = Date.now();
    const ttl = await toShacl(g);
    expect(Date.now() - started).toBeLessThan(5000);
    // Strings of at most 1 to at most 400 characters: at most 1, checked by value.
    expect(ttl).not.toMatch(/sh:datatype m:S/);
    expect(ttl).toMatch(/sh:maxLength 1 ;/);
  }, 30_000);

  it('adds sh:codeIdentifier to the Turtle shapes', async () => {
    const ttl = await toShacl(await loadFixture());
    expect(ttl).toMatch(/volsh:VolunteeringOpportunityShape a sh:NodeShape ;[\s\S]*?sh:codeIdentifier "VolunteeringOpportunity"/);
    expect(ttl).toMatch(/sh:codeIdentifier "minimumAge" ;\s+sh:maxCount 1 ;\s+sh:or \(\s+\[ sh:datatype xsd:nonNegativeInteger \]/);
  });
});

describe('Generated JavaScript classes', () => {
  it('makes one class per node shape, with inheritance and a dataset wrapper', async () => {
    const mod = await toWrapperClasses(await loadFixture(), { name: 'volunteering' });
    const names = mod.classes.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['Volunteer', 'Person', 'VolunteeringOpportunity', 'Role', 'Session']));
    expect(mod.datasetClass).toBe('VolunteeringDataset');
    expect(mod.classes.find((c) => c.name === 'Volunteer')!.extends).toBe('Person');
    // Parents come first in the module, so `extends` works at load time.
    expect(mod.js.indexOf('class Person extends')).toBeLessThan(mod.js.indexOf('class Volunteer extends Person'));
    expect(mod.js).toContain('from "@rdfjs/wrapper"');
    expect(mod.ts).toContain('export class VolunteeringDataset extends DatasetWrapper');
    expect(mod.ts).toContain('get minimumAge(): number | undefined');
    expect(mod.dts).toContain('export declare class VolunteeringOpportunity extends TermWrapper');
    expect(mod.dts).not.toMatch(/return /);
    expect(mod.ontology).toMatchObject({ iri: 'https://w3id.org/odi/volunteering', namespace: VOL });
    expect(withWrapperImport(mod.js)).toContain(`from "${WRAPPER_CDN}"`);
  });

  it('reads and writes RDF with exact datatypes', async () => {
    const mod = await toWrapperClasses(await loadFixture(), { name: 'volunteering' });
    mkdirSync(GEN, { recursive: true });
    const file = path.join(GEN, `vol-${process.pid}.mjs`);
    writeFileSync(file, mod.js);
    try {
      const { VolunteeringDataset, Session, Volunteer, Person } = await import(file);
      const store = new Store(new Parser().parse(readFileSync(path.join(here, '..', 'fixtures', 'volunteering-example-data.ttl'), 'utf8')));
      const data = new VolunteeringDataset(store, DataFactory);
      const opps = [...data.volunteeringOpportunity];
      expect(opps.map((o: any) => [...o.title][0]).sort()).toEqual(['Saturday park clean-up', 'Telephone befriending']);
      const park = opps.find((o: any) => o.value.endsWith('parkCleanUp'));
      expect(park.minimumAge).toBe(16);
      expect([...park.hasRole].length).toBe(2);
      const session = new Session('https://example.org/s', store, DataFactory);
      session.placesAvailable = 7;
      session.endDateTime = new Date('2026-01-01T10:00:00Z');
      const obj = (p: string) => store.getObjects(DataFactory.namedNode('https://example.org/s'), DataFactory.namedNode(VOL + p), null)[0] as any;
      expect(obj('placesAvailable').datatype.value).toBe(NS.xsd + 'nonNegativeInteger');
      expect(obj('endDateTime').datatype.value).toBe(NS.xsd + 'dateTime');
      expect(obj('endDateTime').value).toBe('2026-01-01T10:00:00.000Z');
      expect(new Volunteer('https://example.org/v', store, DataFactory)).toBeInstanceOf(Person);
    } finally {
      rmSync(file, { force: true });
    }
  });

  it('writes a listed literal with its exact datatype and spelling, as sh:in requires', async () => {
    const graph = await OntologyGraph.fromTurtle(`
      @prefix owl: <http://www.w3.org/2002/07/owl#> .
      @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
      @prefix e: <https://example.org/e#> .
      <https://example.org/e> a owl:Ontology .
      e:Entry a owl:Class .
      e:Score a rdfs:Datatype ; owl:equivalentClass [ a rdfs:Datatype ; owl:oneOf ( 4.50 5.00 ) ] .
      e:score a owl:DatatypeProperty, owl:FunctionalProperty ; rdfs:domain e:Entry ; rdfs:range e:Score .
      e:ratings a owl:DatatypeProperty ; rdfs:domain e:Entry ; rdfs:range e:Score .
      e:choice a owl:AnnotationProperty ; rdfs:domain e:Entry ; <http://purl.org/dc/dcam/rangeIncludes> e:Score, e:Entry .`);
    const mod = await toWrapperClasses(graph);
    mkdirSync(GEN, { recursive: true });
    const file = path.join(GEN, `listed-${process.pid}.mjs`);
    writeFileSync(file, mod.js);
    try {
      const { Entry } = await import(file);
      const store = new Store(new Parser().parse('<https://example.org/a> a <https://example.org/e#Entry> .'));
      const entry = new Entry('https://example.org/a', store, DataFactory);
      entry.score = '4.50';
      // The writer used e:Score instead of xsd:decimal, so even an allowed score failed its own shape.
      const validator = ShapesValidator.fromTurtle(await toShacl(graph));
      expect((await validator.validate(store.getQuads(null, null, null, null))).conforms).toBe(true);
      expect(entry.score).toBe('4.50');
      // The set looks up values with its writer, which must still find the old spelling.
      store.addQuads(new Parser().parse(`<https://example.org/a> <https://example.org/e#ratings>
        "5.00"^^<https://example.org/e#Score>, 4.50 .`));
      const ratings = entry.ratings;
      expect(ratings.has('5.00')).toBe(true);
      expect(ratings.has('4.50')).toBe(true);
      expect(ratings.add('5.00').size).toBe(2);
      expect(ratings.delete('5.00')).toBe(true);
      expect(ratings.delete('5.00')).toBe(false);
      expect([...ratings]).toEqual(['4.50']);
      ratings.add('5.00');
      expect((await validator.validate(store.getQuads(null, null, null, null))).conforms).toBe(true);
      expect(mod.dts).toContain('get ratings(): Set<string>');
      expect(mod.dts).not.toContain('listedSet');
      entry.score = '4.75';
      expect((await validator.validate(store.getQuads(null, null, null, null))).conforms).toBe(false);
      // The same lookup applies when a value can also be a link.
      store.addQuads(new Parser().parse(`<https://example.org/a> <https://example.org/e#choice>
        "5.00"^^<https://example.org/e#Score>, 5.00, <https://example.org/b> .`));
      expect(entry.choice.delete('5.00')).toBe(true);
      expect([...entry.choice].map((value) => value.value)).toEqual(['https://example.org/b']);
      entry.choice.add('4.50');
      expect(entry.choice.has('4.50')).toBe(true);
      expect(store.countQuads(null, 'https://example.org/e#choice', DataFactory.literal('4.50', DataFactory.namedNode(NS.xsd + 'decimal')), null)).toBe(1);
    } finally {
      rmSync(file, { force: true });
    }
  });

  it('type-checks: the TypeScript source and the declarations', async () => {
    const mod = await toWrapperClasses(await loadFixture(), { name: 'volunteering' });
    const dir = path.join(GEN, `tsc-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
      writeFileSync(path.join(dir, 'source.ts'), mod.ts);
      writeFileSync(path.join(dir, 'index.js'), mod.js);
      writeFileSync(path.join(dir, 'index.d.ts'), mod.dts);
      writeFileSync(path.join(dir, 'use.ts'), [
        `import { VolunteeringDataset, Volunteer, Person, ontology } from './index.js';`,
        `import { DataFactory, Store } from 'n3';`,
        `const data = new VolunteeringDataset(new Store(), DataFactory);`,
        `for (const o of data.volunteeringOpportunity) { const titles: Set<string> = o.title; const age: number | undefined = o.minimumAge; void titles; void age; }`,
        `const p: Person = new Volunteer('https://example.org/v', new Store(), DataFactory);`,
        `const v: string = ontology.namespace;`,
        `void p; void v;`,
      ].join('\n'));
      writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, module: 'nodenext', moduleResolution: 'nodenext', target: 'es2022', noEmit: true, types: [] }, files: ['source.ts', 'use.ts'] }));
      execFileSync(path.join(here, '..', 'node_modules', '.bin', 'tsc'), ['-p', dir], { stdio: 'pipe' });
    } catch (err: any) {
      throw new Error(`tsc failed:\n${err.stdout?.toString() ?? ''}${err.stderr?.toString() ?? err.message}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('handles names that clash with wrapper members, external ranges and multiple namespaces', async () => {
    const g = applyChangeOps(baseOntology(), [
      { op: 'addObjectProperty', localName: 'value', label: 'value', definition: 'A value.', domain: [X('Person')], range: ['http://xmlns.com/foaf/0.1/Document'] },
    ]).graph;
    const mod = await toWrapperClasses(g, { name: 'example' });
    expect(mod.ts).toContain('get value_(): Set<Thing>');
    expect(mod.ts).toContain('export class Thing extends TermWrapper');
    expect(mod.datasetClass).toBe('ExampleDataset');
  });

  it('never lets ontology text out of a code comment', async () => {
    const mod = await toWrapperClasses(await edge(), { name: 'edge', sourceUrl: 'https://example.org/*/x' });
    expect(mod.js).not.toContain('*/ globalThis');
    mkdirSync(GEN, { recursive: true });
    const file = path.join(GEN, `edge-inject-${process.pid}.mjs`);
    writeFileSync(file, mod.js);
    try {
      const m = await import(file);
      expect(m.EdgeDataset).toBeTypeOf('function');
      expect((globalThis as any).__reviewMarker).toBeUndefined();
      expect((globalThis as any).__labelMarker).toBeUndefined();
    } finally {
      rmSync(file, { force: true });
    }
  });

  it('keeps class names clear of everything the module imports', () => {
    for (const name of Object.keys(wrapper)) expect(RESERVED_CLASSES.has(name), name).toBe(true);
  });

  it('handles awkward hierarchies: clashing names, narrower subclasses, two superclasses and cycles', async () => {
    const mod = await toWrapperClasses(await edge(), { name: 'edge' });
    const cls = (n: string) => mod.classes.find((c) => c.name === n)!;
    // A class called LiteralAs can't shadow the helper.
    expect(cls('LiteralAs_')).toBeTruthy();
    expect(mod.ts).toMatch(/export class LiteralAs_ extends TermWrapper/);
    // Child inherits e:name as `name`, so o:name gets another name.
    expect(cls('Child').extends).toBe('Parent');
    expect(cls('Child').properties).toEqual(expect.arrayContaining([{ name: 'name', path: 'https://example.org/e#name' }, { name: 'name2', path: 'https://example.org/o#name' }]));
    // Narrow restricts tag to exactly one, which can't override Parent's Set: it stands alone with a single-valued tag.
    expect(cls('Narrow').extends).toBeUndefined();
    expect(mod.ts).toMatch(/export class Narrow extends TermWrapper[\s\S]*?get tag\(\): string \{/);
    // Both keeps the second superclass's property.
    expect(cls('Both').properties.map((p) => p.name).sort()).toEqual(['left', 'right']);
    // A child that only adds a cardinality keeps the inherited value type: Owner's pets are Dogs, so OneDogOwner's one pet is a Dog.
    expect(mod.ts).toMatch(/export class Owner extends TermWrapper[\s\S]*?get pet\(\): Set<Dog>/);
    expect(cls('OneDogOwner').extends).toBeUndefined();
    expect(mod.ts).toMatch(/export class OneDogOwner extends TermWrapper[\s\S]*?get pet\(\): Dog \{/);
    // Constraints on one path from two superclasses both apply: SA allows many sp, SB exactly one, so SC has one.
    expect(cls('SC').extends).toBeUndefined();
    expect(mod.ts).toMatch(/export class SC extends TermWrapper[\s\S]*?get sp\(\): string \{/);
    // Datatype constraints from two superclasses: xsd:positiveInteger from DB narrows xsd:integer from DA.
    expect(cls('DC').extends).toBeUndefined();
    expect(mod.ts).toMatch(/export class DC extends TermWrapper[\s\S]*?literalWriter\("http:\/\/www\.w3\.org\/2001\/XMLSchema#positiveInteger"\)/);
    // The ontology's own datatypes count too: e:MyToken restricts xsd:string, so it narrows TA's xsd:string.
    expect(cls('TC').extends).toBeUndefined();
    // No literal is written as e:MyToken, MyToken2 or SZ (#27): the shapes check them as the xsd:string they
    // restrict, so values are written as that.
    expect(mod.ts).toMatch(/export class TC extends TermWrapper[\s\S]*?literalWriter\("http:\/\/www\.w3\.org\/2001\/XMLSchema#string"\)/);
    expect(mod.ts).not.toContain('literalWriter("https://example.org/e#');
    // Types neither of which is narrower can't both be expressed: the first is used, and the module says so.
    expect(mod.notes).toEqual(expect.arrayContaining([
      expect.stringMatching(/^UC <https:\/\/example\.org\/e#up>: values must be both <http:\/\/www\.w3\.org\/2001\/XMLSchema#string> and <http:\/\/www\.w3\.org\/2001\/XMLSchema#integer>/),
      // Two restrictions on the same class whose datatypes share no values: what the shapes say.
      expect.stringMatching(/^<https:\/\/example\.org\/e#WD> <https:\/\/example\.org\/e#wq>: values must be all of .*, which have no values in common/),
    ]));
    expect(mod.notes).toHaveLength(2);
    // Values both non-negative and non-positive: whole numbers, checked by value.
    expect(mod.ts).toMatch(/export class XN extends TermWrapper \{\s+get xn\(\): Set<number> \{[^}]*LiteralFrom\.integer\)/);
    // Three restrictions, one narrower than both others (SZ derives from SA1 and SB3), reduce to it, with no note.
    expect(mod.ts).toMatch(/export class XC extends TermWrapper[\s\S]*?get xs\(\): Set<string>/);
    // Two restrictions on the same class narrow too: xsd:byte within xsd:integer.
    expect(mod.ts).toMatch(/export class WC extends TermWrapper[\s\S]*?literalWriter\("http:\/\/www\.w3\.org\/2001\/XMLSchema#byte"\)/);
    // A datatype with several definitions (an alias and a restriction) derives from each: e:MyToken2 narrows xsd:string.
    expect(mod.ts).toMatch(/export class VA extends TermWrapper[\s\S]*?get vp\(\): Set<string>/);
    expect(mod.ts).toMatch(/^ \* Note: UC <https:\/\/example\.org\/e#up>: values must be both/m);
    // Every class has the dataset getter it advertises.
    for (const c of mod.classes.filter((c) => c.datasetGetter)) expect(mod.ts).toContain(`get ${c.datasetGetter}(): Iterable<${c.name}>`);
    // The X/Y cycle still gives a loadable order.
    expect(mod.ts.indexOf('export class Y ')).toBeLessThan(mod.ts.indexOf('export class X extends Y'));

    mkdirSync(GEN, { recursive: true });
    const dir = path.join(GEN, `edge-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
      writeFileSync(path.join(dir, 'index.js'), mod.js);
      writeFileSync(path.join(dir, 'index.d.ts'), mod.dts);
      writeFileSync(path.join(dir, 'source.ts'), mod.ts);
      const m = await import(path.join(dir, 'index.js'));
      const store = new Store(new Parser().parse('<https://x/l> <https://example.org/e#label> "hello" . <https://x/c> <https://example.org/e#name> "n" ; <https://example.org/o#name> 3 .'));
      expect([...new m.LiteralAs_('https://x/l', store, DataFactory).label]).toEqual(['hello']);
      const child = new m.Child('https://x/c', store, DataFactory);
      expect([...child.name]).toEqual(['n']);
      expect([...child.name2]).toEqual([3]);
      expect(new m.X('https://x/x', store, DataFactory)).toBeInstanceOf(m.Y);
      const owner = new m.OneDogOwner('https://x/o', store, DataFactory);
      owner.pet = new m.Dog('https://x/rex', store, DataFactory);
      expect(owner.pet).toBeInstanceOf(m.Dog);
      expect(owner.pet.value).toBe('https://x/rex');
      const sc = new m.SC('https://x/sc', store, DataFactory);
      sc.sp = 'one';
      expect(sc.sp).toBe('one');
      // A count-only child keeps the parent's narrower datatype rather than the global range's.
      const XSD = 'http://www.w3.org/2001/XMLSchema#';
      const dtOf = (s: string, p: string) => store.getQuads(DataFactory.namedNode(s), DataFactory.namedNode(p), null, null)[0].object as any;
      const dchild = new m.DChild('https://x/dchild', store, DataFactory);
      dchild.dq = 4;
      expect(dtOf('https://x/dchild', 'https://example.org/e#dq').datatype.value).toBe(XSD + 'positiveInteger');
      const tchild = new m.TChild('https://x/tchild', store, DataFactory);
      tchild.tq = 'ABC';
      expect(dtOf('https://x/tchild', 'https://example.org/e#tq').datatype.value).toBe(XSD + 'string');
      const dc = new m.DC('https://x/dc', store, DataFactory);
      dc.dp.add(5);
      expect(dtOf('https://x/dc', 'https://example.org/e#dp').datatype.value).toBe(XSD + 'positiveInteger');
      writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, module: 'nodenext', moduleResolution: 'nodenext', target: 'es2022', noEmit: true, types: [] }, files: ['source.ts', 'index.d.ts'] }));
      execFileSync(path.join(here, '..', 'node_modules', '.bin', 'tsc'), ['-p', dir], { stdio: 'pipe' });
    } catch (err: any) {
      throw new Error(`${err.message}\n${err.stdout?.toString() ?? ''}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // #27 review: checking an ontology's own integer datatype by value made its accessors numbers, so a value past
  // 2^53 was rounded. The accessor keeps the declared type; only the datatype values are written as changes.
  it('keeps an ontology’s own datatype as a string accessor, written as the built-in it restricts', async () => {
    const g = await OntologyGraph.fromTurtle(`@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix e: <https://example.org/e#> .
<https://example.org/e> a owl:Ontology .
e:Big a rdfs:Datatype ; owl:equivalentClass [ a rdfs:Datatype ; owl:onDatatype xsd:integer ; owl:withRestrictions ( [ xsd:minInclusive 0 ] ) ] .
e:Account a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:balance ; owl:allValuesFrom e:Big ] , [ a owl:Restriction ; owl:onProperty e:balance ; owl:maxCardinality 1 ] .
e:balance a owl:DatatypeProperty .
e:Code a rdfs:Datatype ; owl:equivalentClass xsd:token .
e:Account rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:code ; owl:allValuesFrom e:Code ] , [ a owl:Restriction ; owl:onProperty e:code ; owl:maxCardinality 1 ] .
e:code a owl:DatatypeProperty .`);
    const mod = await toWrapperClasses(g, { name: 'big' });
    // Review r2: text the ontology defines on xsd:token is checked as xsd:string, so it is written as that, not as a token.
    expect(await toShacl(g)).toMatch(/sh:datatype xsd:string ;\s+sh:maxCount 1 ;\s+sh:path e:code/);
    expect(mod.ts).toMatch(/export class Account extends TermWrapper[\s\S]*?get balance\(\): string \| undefined/);
    mkdirSync(GEN, { recursive: true });
    const dir = path.join(GEN, `big-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
      writeFileSync(path.join(dir, 'index.js'), mod.js);
      const m = await import(path.join(dir, 'index.js'));
      const store = new Store();
      const account = new m.Account('https://x/a', store, DataFactory);
      account.balance = '9007199254740993';
      const [q] = store.getQuads(null, DataFactory.namedNode('https://example.org/e#balance'), null, null);
      expect(q.object.value).toBe('9007199254740993');
      expect((q.object as any).datatype.value).toBe(NS.xsd + 'integer');
      expect(account.balance).toBe('9007199254740993');
      account.code = 'GB';
      const [c] = store.getQuads(null, DataFactory.namedNode('https://example.org/e#code'), null, null);
      expect((c.object as any).datatype.value).toBe(NS.xsd + 'string');
      expect(account.code).toBe('GB');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('works out shared ancestors once, so diamond hierarchies stay fast', async () => {
    // 30 layers of two classes, each a subclass of both classes in the layer above: 2^30 paths to the top.
    const lines = ['@prefix owl: <http://www.w3.org/2002/07/owl#> .', '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .', '@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .',
      '@prefix d: <https://example.org/d#> .', '<https://example.org/d> a owl:Ontology .', 'd:A0 a owl:Class . d:B0 a owl:Class .',
      'd:top a owl:DatatypeProperty ; rdfs:domain d:A0 ; rdfs:range xsd:string .'];
    // Named so the deepest layers come first, before their ancestors have been looked at.
    const a = (i: number) => `d:A${String(99 - i)}`;
    const b = (i: number) => `d:B${String(99 - i)}`;
    lines[5] = `${a(0)} a owl:Class . ${b(0)} a owl:Class .`;
    lines[6] = `d:top a owl:DatatypeProperty ; rdfs:domain ${a(0)} ; rdfs:range xsd:string .`;
    for (let i = 1; i <= 30; i++) lines.push(`${a(i)} a owl:Class ; rdfs:subClassOf ${a(i - 1)} , ${b(i - 1)} .`, `${b(i)} a owl:Class ; rdfs:subClassOf ${a(i - 1)} , ${b(i - 1)} .`);
    const g = await OntologyGraph.fromTurtle(lines.join('\n'));
    const started = Date.now();
    const mod = await toWrapperClasses(g, { name: 'diamond' });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(mod.classes.find((c) => c.name === 'A69')!.extends).toBe('A70');
  }, 20_000);

  it('stays fast with a superclass cycle above a diamond hierarchy', async () => {
    const lines = ['@prefix owl: <http://www.w3.org/2002/07/owl#> .', '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .', '@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .',
      '@prefix d: <https://example.org/d#> .', '<https://example.org/d> a owl:Ontology .',
      'd:Z1 a owl:Class ; rdfs:subClassOf d:Z2 . d:Z2 a owl:Class ; rdfs:subClassOf d:Z1 .',
      'd:top a owl:DatatypeProperty ; rdfs:domain d:Z1 ; rdfs:range xsd:string .'];
    const a = (i: number) => (i === 0 ? 'd:Z1' : `d:A${String(99 - i)}`);
    const b = (i: number) => (i === 0 ? 'd:Z2' : `d:B${String(99 - i)}`);
    for (let i = 1; i <= 30; i++) lines.push(`${a(i)} a owl:Class ; rdfs:subClassOf ${a(i - 1)} , ${b(i - 1)} .`, `${b(i)} a owl:Class ; rdfs:subClassOf ${a(i - 1)} , ${b(i - 1)} .`);
    const started = Date.now();
    const mod = await toWrapperClasses(await OntologyGraph.fromTurtle(lines.join('\n')), { name: 'cyclic' });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(mod.classes.find((c) => c.name === 'A69')!.properties.map((p) => p.name)).toEqual(['top']);
  }, 20_000);

  it('handles a hierarchy thousands of classes deep', async () => {
    const lines = ['@prefix owl: <http://www.w3.org/2002/07/owl#> .', '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .', '@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .',
      '@prefix d: <https://example.org/d#> .', '<https://example.org/d> a owl:Ontology .', 'd:C2000 a owl:Class .',
      'd:top a owl:DatatypeProperty ; rdfs:domain d:C2000 ; rdfs:range xsd:string .'];
    // The deepest class (C0) is looked at first.
    for (let i = 1999; i >= 0; i--) lines.push(`d:C${i} a owl:Class ; rdfs:subClassOf d:C${i + 1} .`);
    const g = await OntologyGraph.fromTurtle(lines.join('\n'));
    const mod = await toWrapperClasses(g, { name: 'deep' });
    expect(mod.classes.find((c) => c.name === 'C0')!.extends).toBe('C1');
    expect(await toShacl(g)).toContain('C0Shape');
  }, 60_000);

  it('names the dataset class the same way for the app and the public module', async () => {
    const g = await loadFixture();
    expect(await serialize(g, 'typescript', { name: 'foo' })).toContain('export class FooDataset extends DatasetWrapper');
  });

  it('gives the public page an example getter that exists', async () => {
    const g = await OntologyGraph.fromTurtle(`
      @prefix owl: <http://www.w3.org/2002/07/owl#> .
      @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
      @prefix s: <https://example.org/s#> .
      <https://example.org/s> a owl:Ontology .
      s:Size a owl:Class .
      s:of a owl:ObjectProperty ; rdfs:domain s:Size ; rdfs:range <https://elsewhere.example/Thing> .
    `);
    const mod = await toWrapperClasses(g, { name: 's' });
    // The Thing wrapper has no getter; Size's is size_, as size is taken by the dataset.
    expect(mod.classes.map((c) => [c.name, c.datasetGetter])).toEqual(expect.arrayContaining([['Size', 'size_'], ['Thing', undefined]]));
  });

  it('packages the classes as an npm tarball', async () => {
    const g = await loadFixture();
    const mod = await toWrapperClasses(g, { name: 'volunteering' });
    const tgz = npmPackage(mod, { name: 'volunteering-ontology', version: '1.1.0-fork.activity.2', shapes: await toShacl(g) });
    const tar = gunzipSync(tgz);
    const names: string[] = [];
    for (let off = 0; off + 512 <= tar.length; ) {
      const name = tar.subarray(off, off + 100).toString('utf8').replace(/\0.*$/s, '');
      if (!name) break;
      const size = parseInt(tar.subarray(off + 124, off + 136).toString('ascii'), 8);
      names.push(name);
      if (name === 'package/package.json') {
        const pkg = JSON.parse(tar.subarray(off + 512, off + 512 + size).toString('utf8'));
        expect(pkg).toMatchObject({ name: 'volunteering-ontology', version: '1.1.0-fork.activity.2', type: 'module', dependencies: { '@rdfjs/wrapper': expect.stringMatching(/^\^0\./) } });
      }
      off += 512 + Math.ceil(size / 512) * 512;
    }
    expect(names).toEqual(['package/package.json', 'package/README.md', 'package/index.js', 'package/index.d.ts', 'package/index.ts', 'package/shapes.ttl']);
    // Reproducible bytes for the same input.
    expect(npmPackage(mod, { name: 'volunteering-ontology', version: '1.1.0-fork.activity.2', shapes: await toShacl(g) }).equals(tgz)).toBe(true);
  });
});
