import { describe, expect, it } from 'vitest';
import { OntologyGraph, applyChangeOps, classifyChange, deriveShapes, diffOntologies, importOntology, lint, validate } from '../src/index.js';
import type { ChangeOp } from '../src/types.js';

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

  // Review of #54: the first version guessed "object property" for any rdf:Property its range didn't settle, and that
  // guess reached the checks and the published shapes (a rule on ex:note demanded IRI values).
  const PLAIN = `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix schema: <https://schema.org/> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix ex: <https://example.org/x#> . <https://example.org/x> a owl:Ontology .
ex:A a owl:Class ; rdfs:label "A"@en ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty ex:note ; owl:minCardinality 1 ] .
ex:note a rdf:Property ; rdfs:label "note"@en .
ex:dp a owl:DatatypeProperty ; rdfs:label "dp"@en ; rdfs:range xsd:string .
ex:sub a rdf:Property ; rdfs:label "sub"@en ; rdfs:subPropertyOf ex:dp .
ex:remark a rdf:Property ; rdfs:label "remark"@en ; rdfs:subPropertyOf rdfs:comment .
ex:mixed a rdf:Property ; rdfs:label "mixed"@en ; rdfs:range xsd:string ; schema:rangeIncludes ex:A .
ex:loop1 a rdf:Property ; rdfs:subPropertyOf ex:loop2 . ex:loop2 a rdf:Property ; rdfs:subPropertyOf ex:loop1 .`;
  const x = (n: string) => `https://example.org/x#${n}`;

  it('lists an rdf:Property nothing settles with the object properties, but gives it no kind for checks and shapes', async () => {
    const g = await OntologyGraph.fromTurtle(PLAIN);
    expect(g.view().objectProperties.map((p) => p.iri)).toContain(x('note'));
    expect([...g.kindsOf(x('note'))]).toEqual([]);
    const shape = deriveShapes(g).shapes.find((s) => s.targetClass === x('A'))!;
    const note = shape.properties.find((p) => p.path === x('note'))!;
    expect(note.minCount).toBe(1);
    expect(note.resource).toBeFalsy();
  });

  // Review of #54, round 2: with no kind, such a property was listed but couldn't be opened (term() gave nothing, so its
  // page, edits and public report form answered "not found") or given the range that would settle it.
  it('can open every property it lists, and give an unsettled one the range that settles it', async () => {
    const g = await OntologyGraph.fromTurtle(PLAIN);
    const v = g.view();
    for (const p of [...v.objectProperties, ...v.datatypeProperties, ...v.annotationProperties]) expect(g.term(p.iri)?.iri, p.iri).toBe(p.iri);
    const after = applyChangeOps(g, [{ op: 'setDomainRange', iri: x('note'), range: ['http://www.w3.org/2001/XMLSchema#string'] }]).graph;
    expect([...after.kindsOf(x('note'))]).toEqual(['datatypeProperty']);
  });

  it('treats a property-and-concept as a taxonomy term whatever its range, so its broader term may be in another list', async () => {
    const g = await OntologyGraph.fromTurtle(`@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> .
@prefix ex: <https://example.org/x#> . ex:s1 a skos:ConceptScheme . ex:s2 a skos:ConceptScheme .
ex:hasRel a rdf:Property, skos:Concept ; skos:prefLabel "has rel"@en ; skos:inScheme ex:s1 .
ex:hasSub a rdf:Property, skos:Concept ; skos:prefLabel "has sub"@en ; skos:inScheme ex:s2 ; skos:broader ex:hasRel .`);
    expect(lint(g).filter((i) => i.code === 'code-invalid-broader')).toEqual([]);
  });

  it('takes an rdf:Property’s kind from its super-property, then its rdfs:range, then range includes', async () => {
    const g = await OntologyGraph.fromTurtle(PLAIN);
    const v = g.view();
    expect(v.datatypeProperties.map((p) => p.iri)).toEqual([x('dp'), x('mixed'), x('sub')]);
    expect(v.annotationProperties.map((p) => p.iri)).toEqual([x('remark')]);
    expect([...g.kindsOf(x('sub'))]).toEqual(['datatypeProperty']);
    // A cycle of super-properties settles nothing, and doesn't loop.
    expect([...g.kindsOf(x('loop1'))]).toEqual([]);
    const issues = lint(g);
    expect(issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(issues.filter((i) => i.iri === x('remark')).map((i) => i.code)).not.toContain('missing-domain');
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

  it('still asks it of a code that is also a code list or a datatype: only classes and properties are taxonomy terms', async () => {
    const g = await OntologyGraph.fromTurtle(`@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> .
@prefix ex: <https://example.org/codes#> .
ex:a a skos:ConceptScheme ; skos:prefLabel "A"@en . ex:b a skos:ConceptScheme ; skos:prefLabel "B"@en .
ex:x a skos:Concept ; skos:prefLabel "X"@en ; skos:inScheme ex:a .
ex:y a skos:Concept, skos:ConceptScheme ; skos:prefLabel "Y"@en ; skos:inScheme ex:b ; skos:broader ex:x .
ex:z a skos:Concept, rdfs:Datatype ; skos:prefLabel "Z"@en ; skos:inScheme ex:b ; skos:broader ex:x .`);
    expect(lint(g).filter((i) => i.code === 'code-invalid-broader').map((i) => i.iri).sort()).toEqual(['https://example.org/codes#y', 'https://example.org/codes#z']);
  });

  it('still reports a class or property with no label at all, naming both kinds of label', async () => {
    const g = await OntologyGraph.fromTurtle(`@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> .
@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix ex: <https://example.org/x#> .
<https://example.org/x> a owl:Ontology . ex:A a rdfs:Class, skos:Concept ; skos:definition "An a"@en .`);
    expect(lint(g, { strict: true }).find((i) => i.code === 'missing-label')?.message).toBe('ex:A has no rdfs:label or skos:prefLabel');
  });

  // What used to go wrong: a term added to such a vocabulary was written as OWL (owl:Class, rdfs:label, rdfs:subClassOf;
  // owl:ObjectProperty with rdfs:domain and rdfs:range), unlike every other term in it, so a group like DPV's would have
  // had to rewrite each change before accepting it.
  it('writes a new class in the vocabulary’s own style: rdfs:Class and skos:Concept, prefLabel, and broader', async () => {
    const g = await OntologyGraph.fromTurtle(DPV_LIKE);
    expect(g.termStyle().kind).toBe('rdfs-skos');
    const after = applyChangeOps(g, [{ op: 'addClass', localName: 'DataAccessRequest', label: 'Data access request', definition: 'A request to see the data held about someone', subClassOf: [ex('Measure')] }]).graph;
    const about = (p: string) => after.store.getQuads(ex('DataAccessRequest'), p, null, null).map((q) => q.object.value).sort();
    expect(about('http://www.w3.org/1999/02/22-rdf-syntax-ns#type')).toEqual(['http://www.w3.org/2000/01/rdf-schema#Class', 'http://www.w3.org/2004/02/skos/core#Concept']);
    expect(about('http://www.w3.org/2004/02/skos/core#prefLabel')).toEqual(['Data access request']);
    expect(about('http://www.w3.org/2000/01/rdf-schema#label')).toEqual([]);
    expect(about('http://www.w3.org/2004/02/skos/core#broader')).toEqual([ex('Measure')]);
    expect(about('http://www.w3.org/2000/01/rdf-schema#subClassOf')).toEqual([ex('Measure')]);
    expect(after.term(ex('DataAccessRequest'))?.kind).toBe('concept');
    expect(codes(lint(after, { strict: true }).filter((i) => i.severity === 'error'))).toEqual([]);
  });

  it('writes a new property as rdf:Property, its OWL type and skos:Concept, with domains and ranges given as the vocabulary gives them', async () => {
    const g = await OntologyGraph.fromTurtle(DPV_LIKE);
    expect(g.termStyle()).toMatchObject({ domainBy: ['http://purl.org/dc/dcam/domainIncludes'], rangeBy: ['http://purl.org/dc/dcam/rangeIncludes'] });
    const after = applyChangeOps(g, [{ op: 'addObjectProperty', localName: 'hasMeasure', label: 'has measure', definition: 'Indicates a measure', domain: [ex('Entity')], range: [ex('Measure')], subPropertyOf: [ex('hasEntity')] }]).graph;
    const about = (p: string) => after.store.getQuads(ex('hasMeasure'), p, null, null).map((q) => q.object.value).sort();
    expect(about('http://www.w3.org/1999/02/22-rdf-syntax-ns#type')).toEqual(['http://www.w3.org/1999/02/22-rdf-syntax-ns#Property', 'http://www.w3.org/2002/07/owl#ObjectProperty', 'http://www.w3.org/2004/02/skos/core#Concept']);
    expect(about('http://purl.org/dc/dcam/domainIncludes')).toEqual([ex('Entity')]);
    expect(about('http://purl.org/dc/dcam/rangeIncludes')).toEqual([ex('Measure')]);
    expect(about('http://www.w3.org/2000/01/rdf-schema#domain')).toEqual([]);
    expect(about('http://www.w3.org/2000/01/rdf-schema#range')).toEqual([]);
    expect(about('http://www.w3.org/2004/02/skos/core#broader')).toEqual([ex('hasEntity')]);
    expect(about('http://www.w3.org/2004/02/skos/core#prefLabel')).toEqual(['has measure']);
    expect(about('http://www.w3.org/2004/02/skos/core#inScheme')).toEqual([ex('entities-properties')]);
    expect([...after.kindsOf(ex('hasMeasure'))]).toContain('objectProperty');
    // And its domain and range show, as hints (review of the first version: they showed nowhere).
    const view = after.view().objectProperties.find((x) => x.iri === ex('hasMeasure'))!;
    expect(view).toMatchObject({ domain: [], range: [], domainIncludes: [ex('Entity')], rangeIncludes: [ex('Measure')] });
    expect(after.termStyle().kind).toBe('rdfs-skos');
  });

  // Review of the first version: properties written as bare rdf:Property (no OWL type) couldn't be read by the reasoner
  // once anything OWL needs a kind for was said of them, so validation failed closed and the change couldn't be merged.
  // Each of these passed before Concord wrote the vocabulary's style, and failed with it.
  const prop = (localName: string, more: Partial<ChangeOp> = {}) => ({ op: 'addObjectProperty', localName, label: localName, definition: `Indicates ${localName}`, domain: [ex('Entity')], range: [ex('Measure')], ...more }) as ChangeOp;
  it.each<[string, ChangeOp[]]>([
    ['a functional datatype property', [{ op: 'addDatatypeProperty', localName: 'hasCode', label: 'has code', definition: 'Indicates a code', domain: [ex('Entity')], range: ['http://www.w3.org/2001/XMLSchema#string'], functional: true }]],
    ['a functional object property', [prop('hasMainMeasure', { characteristics: ['functional'] } as Partial<ChangeOp>)]],
    ['a property with an inverse', [prop('hasMeasure'), { op: 'addObjectProperty', localName: 'isMeasureOf', label: 'is measure of', definition: 'The other way', domain: [ex('Measure')], range: [ex('Entity')], inverseOf: ex('hasMeasure') }]],
    ['a property whose values come from a code list', [prop('hasLevel', { range: undefined, codeList: ex('measures-classes') } as Partial<ChangeOp>)]],
    // Review round 2: a new property under one of the vocabulary's own plain ones, the usual way to add one to DPV.
    ['an object property under a plain one', [prop('hasMeasure', { subPropertyOf: [ex('hasEntity')] } as Partial<ChangeOp>)]],
    ['a datatype property under a plain one', [{ op: 'addDatatypeProperty', localName: 'hasNickname', label: 'has nickname', definition: 'A nickname', domain: [ex('Entity')], range: ['http://www.w3.org/2001/XMLSchema#string'], subPropertyOf: [ex('hasName')] }]],
    // And a rule on, or an inverse of, one of its own plain properties: left out of the reasoning, which says so, rather
    // than the reasoner refusing the whole graph.
    ['a class with an "at most 1" rule on one of its plain properties', [{ op: 'addClass', localName: 'Audit', label: 'Audit', definition: 'An audit', subClassOf: [ex('Measure')], restrictions: [{ property: ex('hasEntity'), kind: 'max', cardinality: 1 }] }]],
    ['an inverse of one of its plain properties', [{ op: 'addObjectProperty', localName: 'isEntityOf', label: 'is entity of', definition: 'The other way', domain: [ex('Entity')], range: [ex('Measure')], inverseOf: ex('hasEntity') }]],
    ['a property, then a class with an "at most 1" rule on it', [prop('hasMeasure'), { op: 'addClass', localName: 'Audit', label: 'Audit', definition: 'An audit', subClassOf: [ex('Measure')], restrictions: [{ property: ex('hasMeasure'), kind: 'max', cardinality: 1 }] }]],
  ])('a change that adds %s still passes validation', async (_, ops) => {
    const { graph } = await importOntology(DPV_LIKE, opts);
    const r = await validate(applyChangeOps(graph, ops).graph, { reasoner: 'owl' });
    expect(r.reasoner.available).toBe(true);
    expect(r.passed).toBe(true);
  });

  it('gives a datatype property with no range its kind, rather than listing it as an object property', async () => {
    const g = await OntologyGraph.fromTurtle(DPV_LIKE);
    const after = applyChangeOps(g, [{ op: 'addDatatypeProperty', localName: 'hasNote', label: 'has note', definition: 'A note', domain: [ex('Entity')] }]).graph;
    expect(after.view().datatypeProperties.map((x) => x.iri)).toContain(ex('hasNote'));
    expect(after.view().objectProperties.map((x) => x.iri)).not.toContain(ex('hasNote'));
  });

  // Review of the first version: skos:broader went to every parent, so a class under schema:Thing or under a class that
  // isn't a concept failed validation (code-invalid-broader).
  it('gives skos:broader only to a parent that is a concept', async () => {
    const g = await OntologyGraph.fromTurtle(DPV_LIKE + `@prefix schema: <https://schema.org/> .
ex:Plain a rdfs:Class ; skos:prefLabel "Plain"@en ; skos:definition "Not a concept"@en .`);
    const ops: ChangeOp[] = [
      { op: 'addClass', localName: 'UnderPlain', label: 'Under plain', definition: 'Under a class that is not a concept', subClassOf: [ex('Plain')] },
      { op: 'addClass', localName: 'UnderBoth', label: 'Under both', definition: 'Under a concept and a class that is not one', subClassOf: [ex('Plain'), ex('Measure')] },
    ];
    const after = applyChangeOps(g, ops).graph;
    const broader = (n: string) => after.store.getQuads(ex(n), 'http://www.w3.org/2004/02/skos/core#broader', null, null).map((q) => q.object.value);
    expect(broader('UnderPlain')).toEqual([]);
    expect(broader('UnderBoth')).toEqual([ex('Measure')]);
    expect(lint(after).filter((i) => i.code === 'code-invalid-broader')).toEqual([]);
  });

  // Review of the first version: moving such a class to another parent left skos:broader on the old one, after which the
  // old parent couldn't be removed ("has narrower codes").
  it('keeps skos:broader in step when a class gets new parents', async () => {
    const g = await OntologyGraph.fromTurtle(DPV_LIKE);
    const after = applyChangeOps(g, [
      { op: 'addClass', localName: 'Dar', label: 'Dar', definition: 'A d', subClassOf: [ex('Measure')] },
      { op: 'setSuperClasses', iri: ex('Dar'), superClasses: [ex('Entity')] },
    ]).graph;
    const broader = after.store.getQuads(ex('Dar'), 'http://www.w3.org/2004/02/skos/core#broader', null, null).map((q) => q.object.value);
    expect(broader).toEqual([ex('Entity')]);
    // Review round 2: one added with no parent and given one later got neither broader nor a scheme.
    const later = applyChangeOps(g, [
      { op: 'addClass', localName: 'Orphan', label: 'Orphan', definition: 'An o' },
      { op: 'setSuperClasses', iri: ex('Orphan'), superClasses: [ex('Measure')] },
    ]).graph;
    expect(later.store.getQuads(ex('Orphan'), 'http://www.w3.org/2004/02/skos/core#broader', null, null).map((q) => q.object.value)).toEqual([ex('Measure')]);
    expect(later.store.getQuads(ex('Orphan'), 'http://www.w3.org/2004/02/skos/core#inScheme', null, null).map((q) => q.object.value)).toEqual([ex('measures-classes')]);
  });

  // Review of the first version: giving such a property a new domain wrote rdfs:domain beside the old domainIncludes,
  // which nothing in the app could then remove.
  it('changes a domain or range the way the property gives it, replacing the old one', async () => {
    const g = await OntologyGraph.fromTurtle(DPV_LIKE);
    const after = applyChangeOps(g, [{ op: 'setDomainRange', iri: ex('hasEntity'), domain: [ex('OrganisationalMeasure')], range: [ex('Measure')] }]).graph;
    const about = (p: string) => after.store.getQuads(ex('hasEntity'), p, null, null).map((q) => q.object.value).sort();
    expect(about('http://purl.org/dc/dcam/domainIncludes')).toEqual([ex('OrganisationalMeasure')]);
    expect(about('http://purl.org/dc/dcam/rangeIncludes')).toEqual([ex('Measure')]);
    expect(about('http://www.w3.org/2000/01/rdf-schema#domain')).toEqual([]);
    expect(about('http://www.w3.org/2000/01/rdf-schema#range')).toEqual([]);
    // Review round 2: one that gave neither got rdfs:domain, which then turned the style of every later new property.
    const none = applyChangeOps(g, [
      { op: 'addObjectProperty', localName: 'hasThing', label: 'has thing', definition: 'Indicates a thing' },
      { op: 'setDomainRange', iri: ex('hasThing'), domain: [ex('Entity')] },
    ]).graph;
    expect(none.store.getQuads(ex('hasThing'), 'http://purl.org/dc/dcam/domainIncludes', null, null).map((q) => q.object.value)).toEqual([ex('Entity')]);
    expect(none.store.getQuads(ex('hasThing'), 'http://www.w3.org/2000/01/rdf-schema#domain', null, null)).toEqual([]);
    expect(none.termStyle().domainBy).toEqual(['http://purl.org/dc/dcam/domainIncludes']);
  });

  // Review of the first version: such a property's domain and range were read from the concept's view, which has none,
  // so a narrowed domain counted as no change; and a new class was reported twice, as a class and as a code.
  it('works out the version size of a change to such a term as for an OWL one', async () => {
    const g = await OntologyGraph.fromTurtle(DPV_LIKE);
    const gave = applyChangeOps(g, [{ op: 'addObjectProperty', localName: 'hasMeasure', label: 'has measure', definition: 'Indicates a measure', domain: [ex('Measure')], range: [ex('Measure')] }]).graph;
    const narrowed = applyChangeOps(gave, [{ op: 'setDomainRange', iri: ex('hasMeasure'), domain: [ex('OrganisationalMeasure')] }]).graph;
    // Review round 2: hints constrain no data, so other hints are a minor change, not "domain narrowed" (major), whether
    // a hint is added, removed or replaced.
    const hinted = classifyChange(diffOntologies(gave, narrowed), gave, narrowed);
    expect(hinted.level).toBe('minor');
    expect(hinted.reasons.map((r) => r.rule)).toEqual(['domain-range-hint-changed']);
    const more = applyChangeOps(gave, [{ op: 'setDomainRange', iri: ex('hasMeasure'), domain: [ex('Measure'), ex('Entity')] }]).graph;
    expect(classifyChange(diffOntologies(gave, more), gave, more).level).toBe('minor');
    // A real rdfs:domain is still versioned as one.
    const owl = await OntologyGraph.fromTurtle(DPV_LIKE + 'ex:owlProp a owl:ObjectProperty ; skos:prefLabel "o"@en ; skos:definition "o"@en ; rdfs:domain ex:Measure .\n');
    const owlNarrowed = applyChangeOps(owl, [{ op: 'setDomainRange', iri: ex('owlProp'), domain: [ex('OrganisationalMeasure')] }]).graph;
    expect(classifyChange(diffOntologies(owl, owlNarrowed), owl, owlNarrowed).level).toBe('major');
    const added = applyChangeOps(g, [{ op: 'addClass', localName: 'Dar', label: 'Dar', definition: 'A d', subClassOf: [ex('Measure')] }]).graph;
    const reasons = classifyChange(diffOntologies(g, added), g, added).reasons.filter((r) => r.iri === ex('Dar'));
    expect(reasons.map((r) => r.rule)).toEqual(['term-added']);
  });

  it('only warns, and does not fail, when a class that is also a concept is in no concept scheme', async () => {
    const g = await OntologyGraph.fromTurtle(DPV_LIKE + 'ex:Loose a rdfs:Class, skos:Concept ; skos:prefLabel "Loose"@en ; skos:definition "In no scheme"@en .\n');
    const issue = lint(g).find((i) => i.code === 'code-missing-scheme' && i.iri === ex('Loose'));
    expect(issue?.severity).toBe('warning');
  });

  it('keeps writing OWL in an OWL ontology', async () => {
    const g = await OntologyGraph.fromTurtle(`@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix ex: <https://example.org/x#> . <https://example.org/x> a owl:Ontology .
ex:A a owl:Class ; rdfs:label "A"@en ; skos:definition "An a"@en .`);
    expect(g.termStyle().kind).toBe('owl');
    const after = applyChangeOps(g, [{ op: 'addClass', localName: 'B', label: 'B', definition: 'A b', subClassOf: ['https://example.org/x#A'] }]).graph;
    const about = (p: string) => after.store.getQuads('https://example.org/x#B', p, null, null).map((q) => q.object.value).sort();
    expect(about('http://www.w3.org/1999/02/22-rdf-syntax-ns#type')).toEqual(['http://www.w3.org/2002/07/owl#Class']);
    expect(about('http://www.w3.org/2004/02/skos/core#broader')).toEqual([]);
  });
});
