import { DataFactory } from 'n3';
import { describe, expect, it } from 'vitest';
import { OntologyGraph, applyChangeOps, importOntology, owlReasoner, toLinkML, toShacl, toShaclc, validate } from '../src/index.js';

const opts = { title: 'Journal', description: 'Entries a person writes.', prefix: 'journal', license: 'https://creativecommons.org/licenses/by/4.0/' };
const head = `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix dcterms: <http://purl.org/dc/terms/> .
@prefix schema: <https://schema.org/> . @prefix j: <https://example.org/journal#> .\n`;
const bare = `${head}j:Entry a owl:Class ; rdfs:label "Entry"@en . j:mood a owl:DatatypeProperty ; rdfs:label "mood"@en .
schema:Place a owl:Class . schema:name a owl:DatatypeProperty . schema:text a owl:DatatypeProperty . schema:image a owl:ObjectProperty .`;

describe('starting from an ontology file', () => {
  it('adds the header a file leaves out, in the namespace of its own terms, not the vocabulary it reuses most', async () => {
    const { graph: g, version } = await importOntology(bare, opts);
    expect(version).toBeUndefined();
    expect(g.ontologyIRI).toBe('https://example.org/journal');
    expect(g.namespace).toBe('https://example.org/journal#');
    expect(g.metadata()).toMatchObject({ title: 'Journal', description: 'Entries a person writes.', versionInfo: '0.1.0', preferredPrefix: 'journal' });
    expect(g.metadata().license).toBe(opts.license);
    const again = await OntologyGraph.fromTurtle(await g.toTurtle());
    expect(again.namespace).toBe(g.namespace);
    expect(again.view().classes.map((c) => c.iri).sort()).toEqual(['https://example.org/journal#Entry', 'https://schema.org/Place']);
  });

  it('keeps the header, licence and IRIs the file has', async () => {
    const { graph: g, version } = await importOntology(
      `${head}<https://example.org/journal> a owl:Ontology ; dcterms:title "Their title"@en ; dcterms:description "Theirs."@en ; owl:versionInfo "2.3.0" ; dcterms:license <https://example.org/licence> .
j:Entry a owl:Class .`, opts);
    expect(version).toBe('2.3.0');
    expect(g.metadata()).toMatchObject({ title: 'Their title', description: 'Theirs.', versionInfo: '2.3.0', license: 'https://example.org/licence' });
  });

  it.each([
    ['owl:versionInfo "Version 2.3"', '2.3.0', undefined],
    ['owl:versionInfo "1.2.3.4"', '1.2.3', undefined],
    ['owl:versionIRI <https://example.org/journal/2.3.0>', '2.3.0', 'https://example.org/journal/2.3.0'],
    ['owl:versionInfo "2020-01-01"', undefined, undefined],
    ['owl:versionInfo "20200101"', undefined, undefined],
    [`owl:versionInfo "${'9'.repeat(400)}.1"`, undefined, undefined],
    // This one used to take minutes, on the server's one thread.
    [`owl:versionInfo "${' '.repeat(500_000)}x"`, undefined, undefined],
    ['owl:versionInfo "1.0 of 2020"', '1.0.0', undefined],
  ])('reads the version from %s, and never makes up a version IRI for it', async (said, version, versionIRI) => {
    const read = await importOntology(`${head}<https://example.org/journal> a owl:Ontology ; ${said} . j:Entry a owl:Class .`, opts);
    expect(read).toMatchObject({ version, versionIRI });
    expect(read.graph.metadata().versionIRI).toBe(versionIRI);
    if (versionIRI) expect(read.graph.metadata().versionInfo).toBe(version);
  });

  it('gives a graph that changes apply to', async () => {
    const { graph } = applyChangeOps((await importOntology(bare, opts)).graph, [{ op: 'addClass', localName: 'Notebook', label: 'notebook', definition: 'A collection of entries.' }]);
    expect(graph.term('https://example.org/journal#Notebook')?.kind).toBe('class');
    expect((await validate(graph)).lint.filter((l) => l.severity === 'error' && l.code.startsWith('header'))).toEqual([]);
  });

  // Concord releases profiles like this (one started empty, with only rules for reused terms), and used to refuse them as a file.
  it('takes a profile that defines no terms of its own, when its header gives the namespace', async () => {
    const profile = `${head}@prefix vann: <http://purl.org/vocab/vann/> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
<https://example.org/profile> a owl:Ontology ; vann:preferredNamespaceUri "https://example.org/profile#"^^xsd:anyURI . schema:Place a owl:Class .`;
    expect((await importOntology(profile, { ...opts, prefix: 'profile' })).graph.namespace).toBe('https://example.org/profile#');
    await expect(importOntology(profile, { ...opts, prefix: 'profile', namespace: 'https://other.org/x#' })).rejects.toThrow(/None of the file’s terms/);
    // A header that misspells the namespace of the file's own terms, or claims a well-known one, is still refused.
    for (const [own, stated] of [['https://example.org/profile#', 'http://example.org/profile#'], ['https://example.org/profile/', 'https://example.org/profile#'], ['https://example.org/profile#', 'https://elsewhere.org/p#'], ['https://example.org/a#', 'https://schema.org/']])
      await expect(importOntology(profile.replace('https://example.org/profile#', stated).replace('schema:Place a', `<${own}Place> a`), { ...opts, prefix: 'profile' }), stated).rejects.toThrow(/None of the file’s terms/);
  });

  it('refuses what it cannot start from, and says why', async () => {
    const refuse = async (text: string, message: RegExp, extra = {}) => expect(importOntology(text, { ...opts, ...extra })).rejects.toThrow(message);
    await refuse('this is not turtle', /couldn't be read/);
    await refuse(`${head}j:a j:b j:c .`, /no classes, properties/);
    await refuse(`${bare} <https://example.org/s> a <http://www.w3.org/ns/shacl#NodeShape> .`, /SHACL shapes/);
    await refuse(`${head}<https://a.org/> a owl:Ontology . <https://b.org/> a owl:Ontology . j:Entry a owl:Class .`, /2 ontologies/);
    await refuse(`${head}schema:Place a owl:Class .`, /Give the namespace/);
    await refuse(bare, /None of the file’s terms/, { namespace: 'https://other.org/x#' });
    // A licence is a person's to give: never assumed.
    await refuse(bare, /what licence/, { license: undefined });
    await refuse(bare, /licence must be/, { license: 'MIT' });
    await refuse(bare, /full address/, { namespace: 'x' });
    await refuse(bare, /Choose another prefix/, { prefix: 'schema' });
  });
});

// sparq refuses a graph with a class typed only rdfs:Class or a property typed only rdf:Property, so nothing in such an ontology could be checked or merged.
it('an ontology with classes and properties typed only in RDFS is reasoned over, and one contradiction among them is found', async () => {
  const file = (more: string) => `@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix x: <https://example.org/x#> .
x:A a rdfs:Class . x:B a owl:Class ; rdfs:subClassOf x:A . x:T a rdfs:Class, rdfs:Datatype .
x:p a rdf:Property ; rdfs:range x:A . x:q a rdf:Property, owl:ObjectProperty .
x:t a rdf:Property, owl:TransitiveProperty . x:i a rdf:Property, owl:InverseFunctionalProperty . x:f a rdf:Property, owl:FunctionalProperty . x:s a rdf:Property, owl:SymmetricProperty . x:old a rdf:Property, owl:DeprecatedProperty . x:a a x:A ; x:f x:b . x:b a x:A . ${more}`;
  const ok = await owlReasoner(await OntologyGraph.fromTurtle(file('')));
  expect(ok).toMatchObject({ engine: 'sparq', checked: 'complete', consistent: true, unsatisfiable: [] });
  expect(ok.explanation).toMatch(/rdf:Property .*: x:old, x:p\.$/);
  const bad = await owlReasoner(await OntologyGraph.fromTurtle(file('x:B owl:disjointWith x:A .')));
  expect(bad.unsatisfiable).toEqual(['https://example.org/x#B']);
  // Only the reasoner's copy says owl:Class.
  const g = await OntologyGraph.fromTurtle(file(''));
  await owlReasoner(g);
  expect(await g.toTurtle()).toMatch(/x:A a rdfs:Class/);
});

// shaclc-write dropped the "sh:", and "NodeShape" alone couldn't be read back.
it('shapes for a property whose values are SHACL terms can be written in compact syntax', async () => {
  const g = await OntologyGraph.fromTurtle(`@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix sh: <http://www.w3.org/ns/shacl#> . @prefix x: <https://example.org/x#> .
<https://example.org/x> a owl:Ontology . x:App a owl:Class . sh:NodeShape a owl:Class .
x:shape a owl:ObjectProperty ; rdfs:domain x:App ; rdfs:range sh:NodeShape . x:any a owl:ObjectProperty ; rdfs:domain x:App .`);
  expect(await toShaclc(g)).toContain('<http://www.w3.org/ns/shacl#NodeShape>');
});

// The scheme used to be read as a class, so every value had to be of type <scheme>, or as an empty list that nothing is in.
it('a class rule that names a code list whose codes are not in the file is noted, not turned into a check nothing passes', async () => {
  const file = (more: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix x: <https://example.org/x#> .
<https://example.org/x> a owl:Ontology . x:p a owl:ObjectProperty . skos:Concept a owl:Class .
x:E a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty x:p ; owl:allValuesFrom [ a owl:Class ; owl:intersectionOf ( skos:Concept [ a owl:Restriction ; owl:onProperty skos:inScheme ; owl:hasValue <https://other.example/S> ] ) ] ] . ${more}`;
  const g0 = await OntologyGraph.fromTurtle(file('')), rule = { property: 'https://example.org/x#p', kind: 'only' as const, filler: 'https://other.example/S' };
  g0.store.addQuad(DataFactory.quad(DataFactory.namedNode(rule.filler), DataFactory.namedNode('http://www.w3.org/2000/01/rdf-schema#label'), DataFactory.literal('S')) as never);
  expect(applyChangeOps(g0, [{ op: 'removeRestriction', classIri: 'https://example.org/x#E', restriction: rule }]).graph.view().classes.find((c) => c.iri.endsWith('#E'))?.restrictions).toEqual([]);
  expect(applyChangeOps(g0, [{ op: 'setCodeList', property: rule.property, scheme: null, onClass: 'https://example.org/x#E' }]).graph.view().classes.find((c) => c.iri.endsWith('#E'))?.restrictions).toEqual([]);
  for (const more of ['', '<https://other.example/S> a skos:ConceptScheme .']) {
    const g = await OntologyGraph.fromTurtle(file(more));
    const shapes = await toShacl(g);
    expect(shapes).not.toMatch(/sh:class|sh:in /);
    expect(shapes).toMatch(/sh:nodeKind sh:BlankNodeOrIRI/);
    expect(toLinkML(g)).not.toMatch(/^ {2}S:/m);
  }
  expect((await toShacl(await OntologyGraph.fromTurtle(file('<https://other.example/S> a skos:ConceptScheme .'))))).toMatch(/has no codes in this ontology/);
});

// The view leaves out SKOS's own properties, so a rule on skos:broader used to say nothing about what its values are.
it('a rule on a SKOS link asks for a link, as it does for any other link', async () => {
  const start = OntologyGraph.empty({ iri: 'https://example.org/x', namespace: 'https://example.org/x#', prefix: 'x', title: 'X', description: 'X', license: 'https://creativecommons.org/licenses/by/4.0/' });
  const category = 'https://example.org/x#Category', property = 'http://www.w3.org/2004/02/skos/core#broader';
  const { graph } = applyChangeOps(start, [
    { op: 'addClass', localName: 'Category', label: 'category', definition: 'A category.' },
    { op: 'reuseTerm', iri: property, kind: 'objectProperty', label: 'broader' },
    { op: 'addRestriction', classIri: category, restriction: { property, kind: 'max', cardinality: 1 } },
  ]);
  expect(await toShacl(graph)).toMatch(/sh:nodeKind sh:BlankNodeOrIRI/);
});
