import { describe, expect, it } from 'vitest';
import { OntologyGraph, importOntology, lint, validate } from '../src/index.js';

// Vocabularies written in RDFS and SKOS, such as the W3C Data Privacy Vocabulary (DPV), make each term an rdfs:Class
// (or rdf:Property) and a skos:Concept, name it with skos:prefLabel, place it with skos:broader, and say what a property
// is used with by dcam:domainIncludes and dcam:rangeIncludes. Concord read DPV 2.3 as 973 unlabelled classes in a flat
// list, no properties, and 1,098 errors, and the strict quality check threw on it (graph.term() gives a concept's view
// for a term that is also a class, which has no disjointWith). This is a small file in DPV's shape.
const DPV_LIKE = `@prefix dcam: <http://purl.org/dc/dcam/> . @prefix dct: <http://purl.org/dc/terms/> .
@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> .
@prefix sw: <http://www.w3.org/2003/06/sw-vocab-status/ns#> . @prefix vann: <http://purl.org/vocab/vann/> .
@prefix ex: <https://example.org/privacy#> .
<https://example.org/privacy> a owl:Ontology ; dct:title "Privacy terms"@en ; dct:description "Terms about processing."@en ;
  dct:license <https://www.w3.org/copyright/document-license-2023/> ; owl:versionInfo "2.3" ;
  vann:preferredNamespacePrefix "ex" ; vann:preferredNamespaceUri "https://example.org/privacy#" .
ex:measures-classes a skos:ConceptScheme ; skos:prefLabel "Measures"@en .
ex:organisational-measures-classes a skos:ConceptScheme ; skos:prefLabel "Organisational measures"@en .
ex:entities-properties a skos:ConceptScheme ; skos:prefLabel "Entity properties"@en .
ex:Measure a rdfs:Class, skos:Concept ; skos:prefLabel "Measure"@en ; skos:inScheme ex:measures-classes ;
  skos:definition "A safeguard used in connection with data"@en ; sw:term_status "accepted"@en .
ex:OrganisationalMeasure a rdfs:Class, skos:Concept ; skos:prefLabel "Organisational Measure"@en ; skos:inScheme ex:measures-classes ;
  skos:broader ex:Measure ; skos:definition "A measure that an organisation takes"@en .
ex:GovernanceProcedures a rdfs:Class, skos:Concept, ex:OrganisationalMeasure ; skos:prefLabel "Governance Procedures"@en ;
  skos:inScheme ex:organisational-measures-classes ; skos:broader ex:OrganisationalMeasure ; skos:definition "An organisational measure for governance"@en .
ex:AIGovernance a rdfs:Class, skos:Concept, ex:OrganisationalMeasure ; skos:prefLabel "AI Governance"@en ;
  skos:inScheme ex:organisational-measures-classes ; skos:broader ex:GovernanceProcedures ; skos:definition "Governance procedures for AI"@en .
ex:Entity a rdfs:Class, skos:Concept ; skos:prefLabel "Entity"@en ; skos:inScheme ex:measures-classes ; skos:definition "A person or organisation"@en .
ex:hasEntity a rdf:Property, skos:Concept ; skos:prefLabel "has entity"@en ; skos:inScheme ex:entities-properties ;
  dcam:domainIncludes ex:Measure ; dcam:rangeIncludes ex:Entity ; skos:definition "Indicates an entity"@en .
ex:hasName a rdf:Property, skos:Concept ; skos:prefLabel "has name"@en ; skos:inScheme ex:entities-properties ;
  skos:broader ex:hasEntity ; dcam:domainIncludes ex:Entity ; dcam:rangeIncludes rdfs:Literal ; skos:definition "Indicates a name"@en .
`;
const opts = { title: 'x', description: 'x', prefix: 'ex' };
const ex = (n: string) => `https://example.org/privacy#${n}`;
const codes = (issues: { code: string }[]) => [...new Set(issues.map((i) => i.code))].sort();

describe('vocabularies written in RDFS and SKOS (DPV)', () => {
  it('shows rdf:Property terms as properties, of the kind their range suggests', async () => {
    const v = (await OntologyGraph.fromTurtle(DPV_LIKE)).view();
    expect(v.objectProperties.map((p) => p.iri)).toEqual([ex('hasEntity')]);
    expect(v.datatypeProperties.map((p) => p.iri)).toEqual([ex('hasName')]);
    expect(v.objectProperties[0].label).toBe('has entity');
  });

  it('keeps an rdf:Property that OWL also types as it was', async () => {
    const g = await OntologyGraph.fromTurtle(`@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix ex: <https://example.org/x#> . ex:p a rdf:Property, owl:AnnotationProperty . ex:q a rdf:Property, owl:FunctionalProperty .`);
    const v = g.view();
    expect(v.annotationProperties.map((p) => p.iri)).toEqual(['https://example.org/x#p']);
    expect(v.objectProperties.map((p) => p.iri)).toEqual(['https://example.org/x#q']);
    expect([...g.kindsOf('https://example.org/x#p')]).toEqual(['annotationProperty']);
  });

  it('gives a class its skos:broader terms, which place it in the hierarchy', async () => {
    const v = (await OntologyGraph.fromTurtle(DPV_LIKE)).view();
    const ai = v.classes.find((c) => c.iri === ex('AIGovernance'))!;
    expect(ai.label).toBe('AI Governance');
    expect(ai.superClasses).toEqual([]);
    expect(ai.broader).toEqual([ex('GovernanceProcedures')]);
    expect(v.classes.find((c) => c.iri === ex('Measure'))!.broader).toBeUndefined();
  });

  it('runs the strict quality checks without throwing, and finds no errors in that style', async () => {
    const { graph } = await importOntology(DPV_LIKE, opts);
    const issues = lint(graph, { strict: true });
    expect(issues.filter((i) => i.severity === 'error')).toEqual([]);
    // Placed by broader, so not top-level; domain and range are given by domainIncludes and rangeIncludes.
    expect(issues.filter((i) => i.code === 'missing-superclass').map((i) => i.iri).sort()).toEqual([ex('Entity'), ex('Measure')]);
    expect(codes(issues)).not.toContain('missing-domain');
    expect(codes(issues)).not.toContain('missing-range');
  });

  it('passes validation, with the OWL reasoner', async () => {
    const { graph } = await importOntology(DPV_LIKE, opts);
    const r = await validate(graph, { reasoner: 'owl' });
    expect(r.reasoner.engine).toBe('sparq');
    expect(r.reasoner.consistent).toBe(true);
    expect(r.passed).toBe(true);
  });

  it('still asks a code in a governed code list for a broader code in the same list', async () => {
    const g = await OntologyGraph.fromTurtle(`@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> .
@prefix ex: <https://example.org/codes#> .
ex:a a skos:ConceptScheme ; skos:prefLabel "A"@en . ex:b a skos:ConceptScheme ; skos:prefLabel "B"@en .
ex:x a owl:NamedIndividual, skos:Concept ; skos:prefLabel "X"@en ; skos:inScheme ex:a .
ex:y a owl:NamedIndividual, skos:Concept ; skos:prefLabel "Y"@en ; skos:inScheme ex:b ; skos:broader ex:x .`);
    expect(lint(g).filter((i) => i.code === 'code-invalid-broader').map((i) => i.iri)).toEqual(['https://example.org/codes#y']);
  });

  it('still reports a class or property with no label at all, naming both kinds of label', async () => {
    const g = await OntologyGraph.fromTurtle(`@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> .
@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix ex: <https://example.org/x#> .
<https://example.org/x> a owl:Ontology . ex:A a rdfs:Class, skos:Concept ; skos:definition "An a"@en .`);
    expect(lint(g, { strict: true }).find((i) => i.code === 'missing-label')?.message).toBe('ex:A has no rdfs:label or skos:prefLabel');
  });
});
