import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Parser, Store } from 'n3';
import { describe, expect, it } from 'vitest';
import {
  NS, OntologyGraph, applyChangeOps, canonicalTriples, checkData, classifyChange, compareGraphs, deriveShapes, diffOntologies, entailmentReasons, fromLinkML,
  importOntology, lint, migrationSparql, owlReasoner, prepareOntology, serialize, stampRelease, structuralReasoner, termDescription, toKGCL, toLinkML, toManchester,
  toShacl, toShaclc, toWrapperClasses, ShapesValidator,
} from '../src/index.js';
import type { ChangeOp, Restriction } from '../src/index.js';

/** docs/profiles.md: rules about borrowed classes that hold only for data that follows a profile, and rules that are advice. */

const E = 'https://example.org/visits#';
const S = 'https://schema.org/';
const start = () => OntologyGraph.empty({ iri: 'https://example.org/visits', namespace: E, prefix: 'v', title: 'Visits', description: 'Places people visited.', creators: ['A'] });
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, { date: '2026-01-01' }).graph;
const base = () => apply(start(),
  { op: 'reuseTerm', iri: 'schema:Place', kind: 'class', label: 'Place' },
  { op: 'reuseTerm', iri: 'schema:name', kind: 'datatypeProperty', label: 'name' },
  { op: 'reuseTerm', iri: 'schema:telephone', kind: 'datatypeProperty', label: 'telephone' },
  { op: 'reuseTerm', iri: 'schema:geo', kind: 'objectProperty', label: 'geo' },
  { op: 'addClass', localName: 'Visit', label: 'visit', definition: 'An occasion when a person went somewhere.' },
  { op: 'addDatatypeProperty', localName: 'note', label: 'note', definition: 'What a person wrote about a visit.', domain: [E + 'Visit'], range: [NS.xsd + 'string'] });
const rule = (classIri: string, restriction: Restriction): ChangeOp => ({ op: 'addRestriction', classIri, restriction });
const off = (classIri: string, restriction: Restriction): ChangeOp => ({ op: 'removeRestriction', classIri, restriction });
const oneName: Restriction = { property: 'schema:name', kind: 'exactly', cardinality: 1 };
const phone: Restriction = { property: 'schema:telephone', kind: 'min', cardinality: 1, strength: 'should' };
const PROFILE: ChangeOp = { op: 'setProfile', profile: true };
const UNPROFILE: ChangeOp = { op: 'setProfile', profile: false };
/** The rules written straight on a class: what the published file claims of everything in it. */
const claims = (g: OntologyGraph, iri: string) => g.store.getObjects(iri, NS.rdfs + 'subClassOf', null).filter((t) => t.termType === 'BlankNode').length;
const same = (a: OntologyGraph, b: OntologyGraph) => expect([...canonicalTriples(a.store)].sort()).toEqual([...canonicalTriples(b.store)].sort());
const rules = (g: OntologyGraph, iri: string) => g.classView(iri).restrictions;
const levels = (a: OntologyGraph, b: OntologyGraph) => classifyChange(diffOntologies(a, b), a, b);
const reload = async (g: OntologyGraph) => OntologyGraph.fromTurtle(await g.toTurtle());

describe('profiles', () => {
  it('claims nothing about the borrowed class, and says so in plain OWL', async () => {
    const g = apply(base(), PROFILE, rule('schema:Place', oneName), rule('v:Visit', { property: 'v:note', kind: 'max', cardinality: 1 }));
    expect(claims(g, S + 'Place')).toBe(0);
    expect(claims(g, E + 'Visit')).toBe(1); // its own class: a claim it is free to make
    const ttl = await g.toTurtle();
    expect(ttl).toContain('dcterms:type <http://www.w3.org/ns/dx/prof/Profile>');
    expect(ttl).toMatch(/v:Place-rules a owl:Class ;[^#]*?rdfs:subClassOf schema:Place ,\s+\[ a owl:Restriction/);
    expect(ttl).toMatch(/sh:targetClass schema:Place/);
    // People see the rule on schema:Place, and no extra class.
    expect(rules(g, S + 'Place')).toMatchObject([{ property: S + 'name', kind: 'exactly', cardinality: 1 }]);
    expect(g.view().classes.map((c) => c.iri)).toEqual([E + 'Visit', S + 'Place']);
    expect(g.metadata().profile).toBe(true);
  });

  it('marking and unmarking are exact opposites, and leave an unmarked file alone', () => {
    const plain = apply(base(), rule('schema:Place', oneName));
    expect(plain.metadata().profile).toBeUndefined();
    const marked = apply(plain, PROFILE);
    expect(claims(marked, S + 'Place')).toBe(0);
    same(apply(marked, UNPROFILE), plain);
    same(marked, apply(base(), PROFILE, rule('schema:Place', oneName)));
    expect(() => apply(marked, PROFILE)).toThrow(/already a profile/);
    expect(() => apply(plain, UNPROFILE)).toThrow(/not a profile/);
  });

  it('marking is major when there are rules to stop claiming, and minor when there are none', () => {
    const plain = apply(base(), rule('schema:Place', oneName));
    const d = levels(plain, apply(plain, PROFILE));
    expect(d.level).toBe('major');
    expect(d.reasons).toEqual([expect.objectContaining({ rule: 'profile-set', message: expect.stringContaining('schema:Place') })]);
    expect(levels(apply(plain, PROFILE), plain).reasons.map((r) => [r.rule, r.level])).toEqual([['profile-cleared', 'major']]);
    expect(levels(base(), apply(base(), PROFILE))).toMatchObject({ level: 'minor', reasons: [{ rule: 'profile-set' }] });
    // Only the ontology's own class has a rule, or the borrowed one has advice: nothing stops being claimed.
    const own = apply(base(), rule('v:Visit', { property: 'v:note', kind: 'max', cardinality: 1 }), rule('schema:Place', phone));
    expect(levels(own, apply(own, PROFILE)).level).toBe('minor');
    // What changed is the ontology, not the annotation properties Concord declares for its own use.
    expect(diffOntologies(plain, apply(plain, PROFILE)).terms.map((t) => t.kind)).toEqual(['ontology']);
    // A first rule in the same change is a new rule, not one that moved.
    expect(levels(base(), apply(base(), PROFILE, rule('schema:Place', oneName))).reasons.map((r) => [r.rule, r.level])).toEqual([['cardinality-added', 'major'], ['profile-set', 'minor']]);
  });

  it('keeps every rule kind, code lists included, and drops the rule class with its last rule', () => {
    const list: ChangeOp[] = [
      { op: 'addConceptScheme', localName: 'Kinds', label: 'kinds', definition: 'Kinds of place.' },
      { op: 'addConcept', scheme: 'v:Kinds', localName: 'cafe', label: 'cafe', definition: 'A place that serves coffee.' },
      { op: 'addConceptScheme', localName: 'Others', label: 'others', definition: 'Other kinds of place.' },
    ];
    const g = apply(base(), PROFILE, ...list);
    const set = apply(g, { op: 'setCodeList', property: 'schema:geo', scheme: 'v:Kinds', onClass: 'schema:Place' });
    expect(claims(set, S + 'Place')).toBe(0);
    expect(rules(set, S + 'Place')).toEqual([{ property: S + 'geo', kind: 'only', filler: E + 'Kinds' }]);
    const other = apply(set, { op: 'setCodeList', property: 'schema:geo', scheme: 'v:Others', onClass: 'schema:Place' });
    expect(rules(other, S + 'Place')).toEqual([{ property: S + 'geo', kind: 'only', filler: E + 'Others' }]);
    same(apply(set, { op: 'setCodeList', property: 'schema:geo', scheme: null, onClass: 'schema:Place' }), g);
    same(apply(apply(g, rule('schema:Place', oneName), rule('schema:Place', phone)), off('schema:Place', oneName), off('schema:Place', phone)), g);
  });

  it('goes with the class when it is removed or renamed', () => {
    const g = apply(base(), PROFILE, rule('schema:Place', oneName), rule('v:Visit', { property: 'v:note', kind: 'min', cardinality: 1, strength: 'should' }));
    expect(apply(g, { op: 'removeTerm', iri: 'schema:Place' }).ruleClasses().map((r) => r.target)).toEqual([E + 'Visit']);
    expect(apply(g, { op: 'removeTerm', iri: 'v:note' }).ruleClasses().map((r) => r.target)).toEqual([S + 'Place']);
    const renamed = apply(g, { op: 'renameTerm', iri: 'v:Visit', newLocalName: 'Trip' });
    expect(renamed.ruleClasses(E + 'Trip')).toEqual([{ iri: E + 'Trip-should', target: E + 'Trip', strength: 'should' }]);
    expect(renamed.ruleClasses(E + 'Visit')).toEqual([]);
  });

  it('will not let an edit use a rule class as a term', () => {
    const g = apply(base(), PROFILE, rule('schema:Place', oneName));
    expect(() => apply(g, { op: 'addClass', localName: 'Cafe', label: 'cafe', definition: 'A place.', subClassOf: ['v:Place-rules'] })).toThrow(/only holds rules about/);
    expect(() => apply(g, { op: 'updateAnnotations', iri: 'v:Place-rules', set: { label: 'x' } })).toThrow(/only holds rules about/);
    expect(() => apply(g, { op: 'removeTerm', iri: 'v:Place-rules' })).toThrow(/only holds rules about/);
  });

  it('gives two borrowed classes with one name a rule class each', () => {
    const g = apply(base(), { op: 'reuseTerm', iri: 'dcterms:Place', kind: 'class', label: 'other place' }, PROFILE, rule('schema:Place', oneName), rule('dcterms:Place', oneName));
    expect(g.ruleClasses()).toEqual([{ iri: E + 'Place-rules', target: S + 'Place' }, { iri: E + 'dcterms-Place-rules', target: NS.dcterms + 'Place' }]);
  });

  it('still finds rules that contradict each other, naming the borrowed class', async () => {
    const clash = apply(base(), PROFILE, rule('schema:Place', oneName), rule('schema:Place', { property: 'schema:name', kind: 'min', cardinality: 2 }));
    expect(await owlReasoner(clash)).toMatchObject({ available: true, consistent: true, unsatisfiable: [S + 'Place'] });
    const fine = await owlReasoner(apply(base(), PROFILE, rule('schema:Place', oneName)));
    expect(fine).toMatchObject({ available: true, checked: 'complete', unsatisfiable: [] });
    expect(fine.profile ?? []).toEqual([]);
    expect(fine.explanation).toMatch(/rules about schema:Place were taken as true/);
  });

  it('the published file itself is OWL 2 DL and leaves the borrowed class free', async () => {
    const { checkOwlDl } = (await import('@sparq-org/sparq')) as unknown as { checkOwlDl: (t: string, a: undefined, o: object) => Promise<{ consistent: boolean; unsatisfiable: string[]; profile: { dl: boolean; violations: { kind: string }[] } }> };
    // A profile whose rules no data could follow: the class everywhere else is unharmed.
    const g = apply(base(), PROFILE, rule('schema:Place', oneName), rule('schema:Place', { property: 'schema:name', kind: 'min', cardinality: 2 }));
    const r = await checkOwlDl(await serialize(g, 'ntriples'), undefined, { format: 'ntriples' });
    expect(r).toMatchObject({ consistent: true, unsatisfiable: [E + 'Place-rules'] });
    // xsd:date on the record dates is the one thing outside the profile, in every ontology Concord writes.
    expect(r.profile.violations.filter((v) => v.kind !== 'UnknownDatatype')).toEqual([]);
  });

  it('warns about other statements that a profile still makes about borrowed terms', () => {
    const g = apply(base(), PROFILE, { op: 'setDomainRange', iri: 'schema:name', domain: ['schema:Place'] }, { op: 'setDomainRange', iri: 'v:note', domain: ['v:Visit'] });
    expect(lint(g, { strict: true }).filter((i) => i.code === 'profile-claim')).toMatchObject([{ severity: 'warning', iri: S + 'name' }]);
    expect(lint(apply(g, UNPROFILE), { strict: true }).filter((i) => i.code === 'profile-claim')).toEqual([]);
    expect(lint(apply(base(), PROFILE, rule('schema:Place', oneName), rule('schema:Place', phone)), { strict: true }).filter((i) => i.severity === 'error')).toEqual([]);
  });

  it('starts from a file, as a profile if asked or if the file says it is', async () => {
    const file = await apply(base(), rule('schema:Place', oneName)).toTurtle();
    const opts = { title: 'x', description: 'x', prefix: 'v' };
    expect(claims((await importOntology(file, opts)).graph, S + 'Place')).toBe(1);
    const { graph } = await importOntology(file, { ...opts, profile: true });
    expect(claims(graph, S + 'Place')).toBe(0);
    same((await importOntology(await graph.toTurtle(), opts)).graph, graph);
  });
});

describe('a rule class', () => {
  const profile = () => apply(base(), PROFILE, rule('schema:Place', oneName));
  // Any of these used to make the class an ordinary one, so data that broke the rule passed.
  it.each<[string, ChangeOp]>([
    ['a source', { op: 'updateAnnotations', iri: 'v:Visit', set: { source: [E + 'Place-rules'] } }],
    ['a mapping', { op: 'updateAnnotations', iri: 'v:Visit', set: { mappings: { [NS.skos + 'closeMatch']: [E + 'Place-rules'] } } }],
  ])('cannot be switched off by %s that names it', (_, op) => {
    expect(() => apply(profile(), op)).toThrow(/only holds rules about/);
  });

  it('takes another name if its usual one is mentioned already', () => {
    const g = apply(base(), PROFILE, { op: 'updateAnnotations', iri: 'v:Visit', set: { source: [E + 'Place-rules'] } }, rule('schema:Place', oneName));
    expect(rules(g, S + 'Place')).toHaveLength(1);
    expect(g.ruleClasses(S + 'Place').map((r) => r.iri)).toEqual([E + 'schema-Place-rules']);
  });

  it('keeps its name when its only code list is replaced', () => {
    const list = (localName: string): ChangeOp => ({ op: 'addConceptScheme', localName, label: localName, definition: 'Kinds of place.' });
    const kind = (scheme: string): ChangeOp => ({ op: 'setCodeList', property: 'v:kind', scheme, onClass: 'schema:Place' });
    const g = apply(base(), PROFILE, { op: 'addObjectProperty', localName: 'kind', label: 'kind', definition: 'The kind of place.' }, list('Kinds'), list('Kinds2'), kind('v:Kinds'));
    const after = apply(g, kind('v:Kinds2'));
    expect(after.ruleClasses().map((r) => r.iri)).toEqual(g.ruleClasses().map((r) => r.iri));
    expect(rules(after, S + 'Place')).toMatchObject([{ kind: 'only', filler: E + 'Kinds2' }]);
  });
});

describe('a class in someone else’s file that has a sh:targetClass', () => {
  // These used to count as rule classes: the app hid them, and the next edit of anything deleted them.
  const file = (cafe: string, rest = '') => OntologyGraph.fromTurtle(`@prefix v: <${E}> . @prefix schema: <${S}> . @prefix owl: <${NS.owl}> . @prefix rdfs: <${NS.rdfs}> . @prefix sh: <${NS.sh}> . @prefix skos: <${NS.skos}> .
    <https://example.org/visits> a owl:Ontology . schema:Place a owl:Class . schema:name a owl:DatatypeProperty . v:Visit a owl:Class ; rdfs:label "visit" .
    ${cafe} ${rest}`);
  const says = 'a owl:Class ; rdfs:subClassOf schema:Place ; sh:targetClass schema:Place ; rdfs:label "cafe"';
  const one = 'rdfs:subClassOf [ a owl:Restriction ; owl:onProperty schema:name ; owl:maxCardinality 1 ]';
  it.each([
    ['has no rule', 'Cafe', `v:Cafe ${says} .`],
    ['has a rule but its own name', 'Cafe', `v:Cafe ${says} ; ${one} .`],
    ['has a definition', 'Place-rules', `v:Place-rules ${says} ; ${one} ; skos:definition "A cafe." .`],
    ['has a subclass', 'Place-rules', `v:Place-rules ${says} ; ${one} . v:Bar a owl:Class ; rdfs:subClassOf v:Place-rules .`],
    ['is a domain', 'Place-rules', `v:Place-rules ${says} ; ${one} . v:seats a owl:DatatypeProperty ; rdfs:domain v:Place-rules .`],
    ['has a member', 'Place-rules', `v:Place-rules ${says} ; ${one} . v:joe a owl:NamedIndividual , v:Place-rules .`],
  ])('stays an ordinary class when it %s', async (_, name, text) => {
    const g = await file(text);
    const about = (x: OntologyGraph) => x.store.countQuads(E + name, null, null, null);
    expect(g.view().classes.map((c) => c.iri)).toContain(E + name);
    const edited = apply(g, { op: 'updateAnnotations', iri: 'v:Visit', set: { comment: 'Changed.' } });
    expect(about(edited)).toBe(about(g));
    // Marking and unmarking the ontology leaves it alone too.
    expect(about(apply(apply(g, PROFILE), UNPROFILE))).toBe(about(g));
  });
});

describe('a profile that uses dcterms:type itself', () => {
  const type: ChangeOp = { op: 'reuseTerm', iri: NS.dcterms + 'type', kind: 'datatypeProperty', label: 'type' };
  // The mark used to be an address on a datatype property, which is malformed, so the change could not be merged.
  it('is marked in the form that property takes, whichever comes first', async () => {
    for (const g of [apply(base(), type, PROFILE), apply(base(), PROFILE, type)]) {
      expect(g.isProfile).toBe(true);
      expect((await owlReasoner(g)).error).toBeUndefined();
      expect((await reload(g)).isProfile).toBe(true);
      const off = apply(g, UNPROFILE);
      expect(off.isProfile).toBe(false);
      same(off, apply(base(), type));
    }
  });

  it('stays marked when that property is removed or renamed', () => {
    // The mark used to go with the property, leaving a profile that no longer said it was one.
    const g = apply(base(), type, PROFILE, rule('schema:Place', oneName));
    for (const op of [{ op: 'removeTerm', iri: NS.dcterms + 'type' }, { op: 'renameTerm', iri: NS.dcterms + 'type', newLocalName: 'kind' }] as ChangeOp[]) {
      const after = apply(g, op);
      expect(after.isProfile).toBe(true);
      expect(after.store.getQuads(after.ontologyIRI, null, null, null).filter((q) => q.object.value === NS.prof + 'Profile').map((q) => q.predicate.value)).toEqual([NS.dcterms + 'type']);
      expect(after.ruleClasses()).toHaveLength(1);
    }
  });
});

describe('advice', () => {
  const visit = (strength?: 'should' | 'may'): Restriction => ({ property: 'v:note', kind: 'min', cardinality: 1, ...(strength && { strength }) });
  const must = () => apply(base(), rule('v:Visit', visit()));
  const should = () => apply(base(), rule('v:Visit', visit('should')));

  it('makes no claim about the class, and round-trips through every RDF format', async () => {
    const g = apply(should(), rule('schema:Place', phone));
    expect([claims(g, E + 'Visit'), claims(g, S + 'Place')]).toEqual([0, 0]);
    for (const format of ['turtle', 'ntriples', 'rdfxml', 'jsonld'] as const) {
      const back = await OntologyGraph.parse(await serialize(g, format), format);
      expect(rules(back, E + 'Visit'), format).toEqual([{ property: E + 'note', kind: 'min', cardinality: 1, strength: 'should' }]);
      same(back, g);
    }
    expect(toManchester(g)).toMatch(/Class: v:Visit-should/);
    expect(deriveShapes(await reload(g)).shapes).toEqual(deriveShapes(g).shapes);
  });

  it('is a warning or a note in the shapes, in both syntaxes', async () => {
    const g = apply(must(), rule('v:Visit', { property: 'v:note', kind: 'max', cardinality: 3, strength: 'should' }), rule('v:Visit', { property: 'rdfs:comment', kind: 'only', filler: 'xsd:string', strength: 'may' }));
    const shacl = await toShacl(g);
    const s = new Store(new Parser().parse(shacl));
    const at = (severity: string) => s.getSubjects(NS.sh + 'severity', NS.sh + severity, null);
    expect(at('Warning').map((b) => s.getObjects(b, NS.sh + 'maxCount', null)[0].value)).toEqual(['3']);
    expect(at('Info').map((b) => s.getObjects(b, NS.sh + 'datatype', null)[0].value)).toEqual([NS.xsd + 'string']);
    expect(shacl).toMatch(/sh:minCount 1 ;\s+sh:path v:note\s*\]/); // the must has no severity: a violation
    expect(await toShaclc(g)).toMatch(/severity=/);
  });

  it('warns about data without failing it', async () => {
    const data = `@prefix v: <${E}> . <https://d.example/1> a v:Visit .`;
    const check = async (g: OntologyGraph) => checkData(await prepareOntology(g, await toShacl(g)), data, 'turtle', { baseIRI: 'https://d.example/', maxTriples: 100, turtle: true });
    const advised = await check(should());
    expect(advised).toMatchObject({ conforms: true, valid: true, summary: { violations: 0, warnings: 1, infos: 0 }, results: [{ severity: 'Warning', path: E + 'note' }] });
    // SHACL says a report with any result doesn't conform, and the SHACL report keeps to that.
    expect(advised.turtle).toMatch(/sh:conforms false/);
    expect(await check(apply(base(), rule('v:Visit', visit('may'))))).toMatchObject({ valid: true, summary: { warnings: 0, infos: 1 } });
    expect(await check(must())).toMatchObject({ conforms: false, valid: false, summary: { violations: 1, warnings: 0 } });
    // Advice next to a broken must changes nothing about the failure.
    expect(await check(apply(must(), rule('v:Visit', { property: 'v:note', kind: 'min', cardinality: 2, strength: 'should' })))).toMatchObject({ valid: false, summary: { violations: 1, warnings: 1 } });
  });

  it('comes back from LinkML when it names a class for a property that has no range', async () => {
    // The property used to come back as a datatype property, and the import failed.
    const g = apply(base(), { op: 'addObjectProperty', localName: 'guide', label: 'guide', definition: 'Who showed the visitor round.' }, rule('v:Visit', { property: 'v:guide', kind: 'some', filler: 'schema:Place', strength: 'should' }));
    const back = await fromLinkML(toLinkML(g));
    expect(back.kindsOf(E + 'guide').has('objectProperty')).toBe(true);
    expect(rules(back, E + 'Visit')).toEqual(rules(g, E + 'Visit'));
  });

  it('never crowds the real failure out of a limited report', async () => {
    // The first results used to be kept whatever their severity, so 1,000 warnings could hide the one failure.
    const g = apply(base(), rule('v:Visit', visit('should')), rule('v:Visit', { property: 'rdfs:label', kind: 'min', cardinality: 1 }));
    const visits = Array.from({ length: 30 }, (_, i) => `<https://d.example/${i}> a v:Visit${i < 29 ? ' ; rdfs:label "x"' : ''} .`).join('\n');
    const data = new Parser().parse(`@prefix v: <${E}> . @prefix rdfs: <${NS.rdfs}> . ${visits}`);
    const report = await ShapesValidator.fromTurtle(await toShacl(g)).validate(data, [], { limit: 5 });
    expect(report.counts).toEqual({ Violation: 1, Warning: 30, Info: 0 });
    expect(report.results.map((r) => r.severity)).toEqual(['Violation', 'Warning', 'Warning', 'Warning', 'Warning']);
  });

  it('classifies must to advice, and advice to must, as major, and advice itself as minor', () => {
    const found = (a: OntologyGraph, b: OntologyGraph) => { const c = levels(a, b); return [c.level, ...c.reasons.map((r) => r.rule)]; };
    expect(found(must(), apply(must(), off('v:Visit', visit()), rule('v:Visit', visit('should'))))).toEqual(['major', 'restriction-relaxed']);
    expect(found(should(), apply(should(), off('v:Visit', visit('should')), rule('v:Visit', visit())))).toEqual(['major', 'advice-made-required']);
    expect(found(base(), should())).toEqual(['minor', 'advice-changed']);
    expect(found(should(), base())).toEqual(['minor', 'advice-changed']);
    expect(found(should(), apply(base(), rule('v:Visit', visit('may'))))).toEqual(['minor', 'advice-changed']);
    // Not the same rule: the must is gone, whatever advice came with it.
    expect(found(must(), apply(base(), rule('v:Visit', { ...visit('should'), cardinality: 2 })))).toEqual(['major', 'restriction-removed', 'advice-changed']);
  });

  it('changes nothing the reasoner works out, except what the must itself entailed', async () => {
    const g = apply(base(), { op: 'addClass', localName: 'Guest', label: 'guest', definition: 'A person who stays.' }, { op: 'addObjectProperty', localName: 'host', label: 'host', definition: 'Who a guest stays with.', domain: [E + 'Guest'], range: [E + 'Visit'] });
    const need = (strength?: 'should'): Restriction => ({ property: 'v:host', kind: 'min', cardinality: 1, ...(strength && { strength }) });
    const advised = apply(g, rule('v:Visit', need('should')));
    expect(await entailmentReasons(g, advised)).toEqual([]);
    expect((await owlReasoner(advised)).inferredSubClassOf).toEqual([]);
    expect(structuralReasoner(advised).inferredSubClassOf).toEqual([]);
    // A must here also says every visit is a guest. Taking that away retracts an answer, which is worth a major.
    expect((await entailmentReasons(apply(g, rule('v:Visit', need())), advised)).map((r) => r.rule)).toEqual(['entailment-removed']);
  });

  it('that nobody can follow is pointed out but is not an error', async () => {
    const r = await owlReasoner(apply(must(), rule('v:Visit', { property: 'v:note', kind: 'max', cardinality: 0, strength: 'should' })));
    expect(r).toMatchObject({ consistent: true, unsatisfiable: [] });
    expect(r.explanation).toMatch(/advice about v:Visit can't all be followed/);
  });

  it('refuses the same rule twice and a strength it does not know', () => {
    expect(() => apply(must(), rule('v:Visit', visit('should')))).toThrow(/already has this restriction as a must/);
    expect(() => apply(should(), rule('v:Visit', visit()))).toThrow(/as advice \("should"\)/);
    expect(() => apply(should(), rule('v:Visit', visit('should')))).toThrow(/already has this restriction/);
    expect(() => apply(must(), off('v:Visit', visit('should')))).toThrow(/not found/);
    expect(() => apply(base(), rule('v:Visit', { ...visit(), strength: 'shall' as never }))).toThrow(/unknown strength/);
  });

  it('is an accessor in generated code, but never a promise about the data', async () => {
    const strict = apply(base(), rule('schema:Place', oneName));
    const loose = apply(base(), rule('schema:Place', { ...oneName, strength: 'should' }));
    const fields = async (g: OntologyGraph) => (await toWrapperClasses(g)).classes.find((c) => c.classIRI === S + 'Place')!.properties;
    expect(await fields(loose)).toEqual(await fields(strict));
    expect((await toWrapperClasses(strict)).dts).toMatch(/get name\(\): string;/);
    expect((await toWrapperClasses(loose)).dts).toMatch(/get name\(\): Set<string>;/);
  });

  it('is recommended in LinkML, and comes back whole', async () => {
    const g = apply(should(), PROFILE, rule('schema:Place', { ...oneName, strength: 'should' }), rule('schema:Place', phone), rule('schema:Place', { property: 'schema:geo', kind: 'max', cardinality: 1, strength: 'may' }));
    const yaml = toLinkML(g);
    expect(yaml).toMatch(/recommended: true/);
    expect(yaml).not.toMatch(/required: true/);
    const back = await fromLinkML(yaml);
    expect(back.isProfile).toBe(true);
    expect(rules(back, S + 'Place')).toEqual(rules(g, S + 'Place'));
    expect(rules(back, E + 'Visit')).toEqual(rules(g, E + 'Visit'));
  });

  it('is part of a term when versions, forks and federations are compared', async () => {
    expect(termDescription(should(), E + 'Visit')).not.toBe(termDescription(base(), E + 'Visit'));
    expect(termDescription(should(), E + 'Visit')).not.toBe(termDescription(must(), E + 'Visit'));
    const relation = async (a: OntologyGraph, b: OntologyGraph, iri: string) => (await compareGraphs(a, b)).terms.find((t) => t.iri === iri)!.relation;
    expect(await relation(base(), should(), E + 'Visit')).toBe('equivalent');
    expect(await relation(base(), must(), E + 'Visit')).toBe('tightened');
    const plain = apply(base(), rule('schema:Place', oneName));
    expect(await relation(plain, apply(plain, PROFILE), S + 'Place')).toBe('equivalent');
    expect(toKGCL([rule('v:Visit', { property: 'v:note', kind: 'some', filler: 'xsd:string', strength: 'should' }), PROFILE], should().prefixes)).toEqual([
      '# add axiom (no KGCL form): v:Visit SubClassOf v:note some xsd:string (advice: should)', '# mark the ontology as a profile']);
  });

  it('survives a release', async () => {
    const g = apply(should(), PROFILE, rule('schema:Place', oneName));
    const { graph } = { graph: await reload(stampRelease(g, { version: '1.0.0' } as never) as never) };
    expect(rules(graph, E + 'Visit')).toEqual(rules(g, E + 'Visit'));
    expect(migrationSparql(base(), graph, diffOntologies(base(), graph))).toMatch(/Nothing to migrate/);
  });
});

/** Three published ontologies whose rules are all about borrowed classes. Copied from solid-sdk; downstream code pins their shapes. */
describe.each(['money', 'photos', 'music'])('the %s ontology', (name) => {
  const text = readFileSync(fileURLToPath(new URL(`../fixtures/profiles/${name}.ttl`, import.meta.url)), 'utf8');
  const shapes = (ttl: string) => [...canonicalTriples(new Store(new Parser().parse(ttl)))].sort();

  it('has the same shapes, code and rules as a profile, and claims no rule of a borrowed class', async () => {
    const plain = await OntologyGraph.fromTurtle(text);
    const marked = apply(plain, PROFILE);
    expect(shapes(await toShacl(marked))).toEqual(shapes(await toShacl(plain)));
    expect(await toShaclc(marked)).toBe(await toShaclc(plain));
    expect((await toWrapperClasses(marked)).ts).toBe((await toWrapperClasses(plain)).ts);
    expect(toLinkML(marked).replace('annotations:\n  owl_profile: true\n', '')).toBe(toLinkML(plain));
    const { metadata: a, tripleCount: _a, annotationProperties: _p, ...before } = plain.view();
    const { metadata: b, tripleCount: _b, annotationProperties: _q, ...after } = marked.view();
    expect(after).toEqual(before);
    expect({ ...b, profile: undefined }).toEqual({ ...a, profile: undefined });
    expect(marked.view().classes.filter((c) => !c.iri.startsWith(marked.namespace)).reduce((n, c) => n + claims(marked, c.iri), 0)).toBe(0);
    expect(levels(plain, marked)).toMatchObject({ level: 'major', reasons: [{ rule: 'profile-set' }] });
    same(await reload(marked), marked);
    same(apply(marked, UNPROFILE), plain);
  }, 60_000);

  it('differs only in severity when every rule is advice', async () => {
    const plain = await OntologyGraph.fromTurtle(text);
    const musts = plain.view().classes.flatMap((c) => c.restrictions.map((r) => [c.iri, r] as const));
    const advised = apply(plain, ...musts.flatMap(([c, r]) => [off(c, r), rule(c, { ...r, strength: 'should' })]));
    const bare = (ttl: string) => { const s = new Store(new Parser().parse(ttl)); s.removeQuads(s.getQuads(null, NS.sh + 'severity', null, null)); return [...canonicalTriples(s)].sort(); };
    expect(bare(await toShacl(advised))).toEqual(shapes(await toShacl(plain)));
    const s = new Store(new Parser().parse(await toShacl(advised)));
    expect(s.countQuads(null, NS.sh + 'severity', NS.sh + 'Warning', null)).toBe(s.countQuads(null, NS.sh + 'property', null, null));
    await toShaclc(advised); // checks itself against the shapes
  }, 60_000);

  it('reasons as it did', async () => {
    const plain = await OntologyGraph.fromTurtle(text);
    const [a, b] = [await owlReasoner(plain), await owlReasoner(apply(plain, PROFILE))];
    expect([b.available, b.consistent, b.unsatisfiable, b.inferredSubClassOf]).toEqual([a.available, a.consistent, a.unsatisfiable, a.inferredSubClassOf]);
  }, 60_000);
});
