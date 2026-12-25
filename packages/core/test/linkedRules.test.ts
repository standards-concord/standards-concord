import { Parser } from 'n3';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import {
  NS, OntologyGraph, applyChangeOps, canonicalTriples, checkData, classifyChange, compareGraphs, diffOntologies, fromLinkML, importOntology, lint, owlReasoner, prepareOntology, serialize,
  toKGCL, toLinkML, toShacl, toShaclc, usedBy, allTerms, fieldRuleText, fieldRuleWords,
} from '../src/index.js';
import type { ChangeOp, FieldRule } from '../src/index.js';
import { ShapesValidator } from '../src/validation.js';

/** docs/rules-between-fields.md, "A value of a linked record" */

const E = 'https://example.org/homes#';
const X = NS.xsd;
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, { date: '2026-01-01' }).graph;
const cls = (localName: string): ChangeOp => ({ op: 'addClass', localName, label: localName.toLowerCase(), definition: `A ${localName}.` });
const field = (localName: string, label: string, on: string, range: string): ChangeOp => ({ op: 'addDatatypeProperty', localName, label, definition: `The ${label} of it.`, domain: [E + on], range: [X + range] });
const link = (localName: string, on: string, range: string): ChangeOp => ({ op: 'addObjectProperty', localName, label: localName, definition: `The ${localName} of it.`, domain: [E + on], range: [E + range] });
const base = () => apply(OntologyGraph.empty({ iri: 'https://example.org/homes', namespace: E, prefix: 'v', title: 'Homes', description: 'Buying a home.', license: 'https://creativecommons.org/licenses/by/4.0/', creators: ['A'] }),
  ...['Purchase', 'Appraisal', 'Application', 'Person'].map(cls),
  field('completedOn', 'completion date', 'Appraisal', 'date'), field('value', 'value', 'Appraisal', 'decimal'), field('reference', 'reference', 'Appraisal', 'string'), field('grade', 'grade', 'Application', 'integer'),
  field('closingOn', 'closing date', 'Purchase', 'date'), field('price', 'price', 'Purchase', 'decimal'), field('caseNumber', 'case number', 'Purchase', 'string'),
  { op: 'addConceptScheme', localName: 'Status', label: 'status', definition: 'How far it has come.' },
  ...['approved', 'waived', 'refused'].map((c): ChangeOp => ({ op: 'addConcept', scheme: E + 'Status', localName: c, label: c, definition: `It is ${c}.` })),
  { op: 'addObjectProperty', localName: 'status', label: 'status', definition: 'How far it has come.', domain: [E + 'Application'], codeList: E + 'Status' },
  link('appraisal', 'Purchase', 'Appraisal'), link('application', 'Purchase', 'Application'), link('buyer', 'Purchase', 'Person'), link('appraiser', 'Appraisal', 'Person'));
const P = E + 'Purchase';
const add = (rule: FieldRule, classIri = P): ChangeOp => ({ op: 'addFieldRule', classIri, rule });
const compare = (property: string, how: 'lessThan' | 'lessThanOrEquals' | 'equals' | 'disjoint', other: string, over = 'v:appraisal'): FieldRule => ({ kind: 'compare', property, compare: how, other, link: over });
const inTime = compare('v:completedOn', 'lessThan', 'v:closingOn');
const enough = compare('v:value', 'lessThanOrEquals', 'v:price');
const sameCase = compare('v:reference', 'equals', 'v:caseNumber');
const notBuyer = compare('v:appraiser', 'disjoint', 'v:buyer');
const approved: FieldRule = { kind: 'linked', link: 'v:application', property: 'v:status', values: ['v:approved'] };
const graded: FieldRule = { kind: 'linked', link: 'v:application', property: 'v:grade', values: ['1', '2'], datatype: X + 'integer' };
const ALL: [string, FieldRule, string][] = [
  ['before', inTime, 'The appraisal’s completion date must be before closing date'],
  ['not more than', enough, 'The appraisal’s value must not be more than price'],
  ['the same as', sameCase, 'The appraisal’s reference must be the same as case number'],
  ['different from', notBuyer, 'The appraisal’s appraiser must be different from buyer'],
  ['a code', approved, 'The application’s status must be approved'],
  ['one of some numbers', graded, 'The application’s grade must be 1 or 2'],
];
const rules = (g: OntologyGraph) => g.classView(P).fieldRules ?? [];
const triples = (g: OntologyGraph) => [...canonicalTriples(g.store)].sort();
const reload = async (g: OntologyGraph) => OntologyGraph.fromTurtle(await g.toTurtle());
const said = (g: OntologyGraph) => rules(g).map((r) => fieldRuleText(r, fieldRuleWords(g.view(), (iri) => g.term(iri)?.label ?? iri)));
const levels = (a: OntologyGraph, b: OntologyGraph) => classifyChange(diffOntologies(a, b), a, b);
const PREFIX = `@prefix v: <${E}> . @prefix xsd: <${X}> . @prefix : <https://data.example/> .\n`;
/** Which rules data breaks, by Concord's check, and by one run of its engine over all the data, which have to agree. (rdf-validate-shacl 0.6.5 gave the same answers when these were written.) */
const broken = async (g: OntologyGraph, data: string): Promise<string[]> => {
  const shapes = await toShacl(g);
  const mine = (await checkData(await prepareOntology(g, shapes), PREFIX + data, 'turtle', { baseIRI: 'https://data.example/', maxTriples: 1000, turtle: true })).results.map((r) => r.message ?? '').sort();
  const quads = new Parser().parse(PREFIX + data);
  const whole = (await ShapesValidator.fromTurtle(shapes).validate(quads, [], { batched: false })).results.map((r) => r.message ?? '').sort();
  expect(whole).toEqual(mine);
  return [...new Set(mine)];
};

describe('rules about a linked record', () => {
  it.each(ALL)('keeps "%s" through Turtle, says it in words, and takes it away without a trace', async (_, rule, text) => {
    const g0 = base();
    for (const strength of [undefined, 'should'] as const) {
      const r: FieldRule = { ...rule, ...(strength && { strength }), messages: [{ text: 'Please check this.', language: 'en' }] };
      const g = apply(g0, add(r));
      expect(rules(g)).toHaveLength(1);
      expect(rules(g)[0]).toMatchObject({ kind: rule.kind, link: `${E}${rule.kind === 'linked' ? 'application' : 'appraisal'}`, messages: r.messages });
      expect(g.classView(P).restrictions).toEqual([]);
      expect(g.classView(P).superClassExpressions ?? []).toEqual([]);
      if (!strength) expect(said(g)).toEqual([text]);
      const back = await reload(g);
      expect(rules(back)).toEqual(rules(g));
      expect(triples(back)).toEqual(triples(g));
      const logic = await owlReasoner(g);
      expect(logic).toMatchObject({ consistent: true, unsatisfiable: [], checked: 'complete' });
      expect(logic.profile ?? []).toEqual([]);
      const messages = { ...rules(g)[0] };
      expect(rules(apply(g, { op: 'updateFieldRule', classIri: P, rule: messages, set: { messages: [] } }))[0].messages).toBeUndefined();
      expect(triples(apply(g, { op: 'removeFieldRule', classIri: P, rule: rules(g)[0] }))).toEqual(triples(g0));
    }
  }, 60_000);

  it('checks data that has the linked record, and says nothing of one that is not there', async () => {
    const g = apply(base(), ...ALL.map(([, r]) => add(r)));
    const purchase = (more: string) => `:p a v:Purchase ; v:closingOn "2026-03-01"^^xsd:date ; v:price 100.0 ; v:caseNumber "A1" ; v:buyer :ann ${more} .\n:ann a v:Person . :bob a v:Person .\n`;
    const appraisal = (id: string, day: string, value: string, reference: string, by: string) => `:${id} a v:Appraisal ; v:completedOn "${day}"^^xsd:date ; v:value ${value} ; v:reference "${reference}" ; v:appraiser :${by} .\n`;
    const good = appraisal('a', '2026-02-01', '90.0', 'A1', 'bob');
    expect(await broken(g, purchase('; v:appraisal :a ; v:application :b') + good + ':b a v:Application ; v:status v:approved ; v:grade 2 .')).toEqual([]);
    expect(await broken(g, purchase('; v:appraisal :a ; v:application :b') + appraisal('a', '2026-03-01', '100.5', 'B2', 'ann') + ':b a v:Application ; v:status v:refused ; v:grade 3 .')).toEqual(ALL.map(([, , text]) => text).sort());
    // No link at all, and a linked record that has none of the values.
    expect(await broken(g, purchase(''))).toEqual([]);
    expect(await broken(g, purchase('; v:appraisal :a ; v:application :b') + ':a a v:Appraisal . :b a v:Application .')).toEqual([]);
    // Every one of several linked records is looked at.
    expect(await broken(g, purchase('; v:appraisal :a, :c') + good + appraisal('c', '2026-04-01', '90.0', 'A1', 'bob'))).toEqual(['The appraisal’s completion date must be before closing date']);
    // The appraisal that another purchase links to is no concern of this one.
    expect(await broken(g, purchase('; v:appraisal :a') + good + ':q a v:Purchase ; v:closingOn "2026-01-01"^^xsd:date ; v:price 95.0 ; v:caseNumber "A1" ; v:appraisal :a .')).toEqual(['The appraisal’s completion date must be before closing date']);
  }, 60_000);

  it('passes a linked record that is only an address in the data', async () => {
    const g = apply(base(), ...ALL.map(([, r]) => add(r)));
    const report = await checkData(await prepareOntology(g, await toShacl(g)), `${PREFIX}:p a v:Purchase ; v:closingOn "2026-03-01"^^xsd:date ; v:caseNumber "A1" ; v:appraisal :a ; v:application :b .`, 'turtle', { baseIRI: 'https://data.example/', maxTriples: 1000, turtle: true });
    expect(report.results.filter((r) => ALL.some(([, , text]) => text === r.message))).toEqual([]);
  });

  // Each batch of data had all the values of the records its own records link to, and was cut off by its size with them. So
  // when thousands linked to one record with thousands of values, each was checked alone with all of those: 20 seconds for 12,000 triples.
  it('does not repeat a record that many others link to for each of them', async () => {
    const g = apply(base(), add(notBuyer));
    const quads = new Parser().parse(`${PREFIX}:hub a v:Appraisal . :none a v:Person .\n${Array.from({ length: 1500 }, (_, i) => `:p${i} a v:Purchase ; v:appraisal :hub ; v:buyer :b${i} . :hub v:appraiser :a${i} . :b${i} a v:Person . :a${i} a v:Person .`).join('\n')}\n:hub v:appraiser :b7, :b1499 .`);
    const validator = ShapesValidator.fromTurtle(await toShacl(g));
    type Batches = { batches(data: unknown[], context: unknown[], prefix: string, chars: number): Iterable<{ data: string }> };
    const sizes = [...(validator as unknown as Batches).batches(quads, [], 'urn:blank:', 16 * 1024)].map((b) => b.data.length);
    expect(sizes.length).toBeGreaterThan(1);
    expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThan(5 * quads.map((q) => `<${q.subject.value}> <${q.predicate.value}> <${q.object.value}> .\n`.length).reduce((a, b) => a + b, 0));
    const found = (await validator.validate(quads, [], { batchChars: 16 * 1024 })).results.filter((r) => r.message?.includes('must be different')).map((r) => r.focusNode);
    expect(found.sort()).toEqual(['https://data.example/p1499', 'https://data.example/p7']);
  });

  it('refuses what can not be followed or compared', () => {
    const g = apply(base(), { op: 'addEitherProperty', localName: 'place', label: 'place', definition: 'Where it is.', domain: [P], range: [E + 'Person', X + 'string'] });
    const no = (rule: unknown, message: RegExp) => expect(() => apply(g, add(rule as FieldRule))).toThrow(message);
    no({ ...inTime, link: 'v:price' }, /doesn’t link to other records/);
    no({ ...inTime, link: 'v:place' }, /can hold text as well as links/);
    no({ ...inTime, link: 'v:nowhere' }, /nowhere/);
    no({ ...inTime, link: '' }, /required/);
    no({ ...inTime, other: 'v:price' }, /different kinds of value/);
    no({ ...inTime, property: 'v:reference' }, /holds none of these/);
    no({ ...approved, values: [] }, /at least one value/);
    no({ ...approved, values: ['v:gone'] }, /not a code/);
    no({ ...approved, property: 'v:place' }, /own class/);
    no({ ...graded, values: ['one'] }, /plain number/);
    no({ ...approved, link: 'v:price' }, /doesn’t link/);
    expect(() => apply(g, add(inTime), add(inTime))).toThrow(/already has this rule/);
    // The same two properties compared in one record are another rule.
    expect(rules(apply(g, add(compare('v:closingOn', 'lessThanOrEquals', 'v:closingOn', 'v:buyer'))))).toHaveLength(1);
  });

  it('follows renames and removals of each term', () => {
    const g = apply(base(), add(inTime), add(approved));
    const rename = (from: string, to: string) => apply(g, { op: 'renameTerm', iri: E + from, newLocalName: to });
    for (const [from, to] of [['appraisal', 'valuation'], ['completedOn', 'doneOn'], ['closingOn', 'closesOn'], ['application', 'request'], ['status', 'state']]) {
      const after = rename(from, to);
      expect(rules(after)).toEqual(JSON.parse(JSON.stringify(rules(g)).replaceAll(`${E}${from}"`, `${E}${to}"`)));
      expect(levels(g, after).level).toBe('minor');
    }
    expect(rules(rename('approved', 'agreed')).find((r) => r.kind === 'linked')).toMatchObject({ values: expect.arrayContaining([E + 'agreed', E + 'approved']) });
    const left = (iri: string) => rules(apply(g, { op: 'removeTerm', iri: E + iri })).map((r) => r.kind);
    for (const iri of ['appraisal', 'completedOn', 'closingOn']) expect(left(iri), iri).toEqual(['linked']);
    for (const iri of ['application', 'status']) expect(left(iri), iri).toEqual(['compare']);
    expect(() => apply(g, { op: 'removeTerm', iri: E + 'approved' })).toThrow(/only value a rule/);
    const two = apply(base(), add({ ...approved, values: ['v:approved', 'v:waived'] }));
    expect(rules(apply(two, { op: 'removeTerm', iri: E + 'approved' }))[0]).toMatchObject({ values: [E + 'waived'] });
    for (const iri of ['appraisal', 'completedOn', 'closingOn', 'application', 'status', 'approved']) expect(usedBy(allTerms(g.view()), E + iri, (i) => i).some((u) => u.iri === P), iri).toBe(true);
  });

  it('is major to add, remove or change, and minor as advice', () => {
    const [g, h] = [base(), apply(base(), add(inTime))];
    for (const rule of [inTime, approved]) {
      const after = apply(g, add(rule));
      expect(levels(g, after).level).toBe('major');
      expect(levels(after, g).level).toBe('major');
      expect(levels(g, apply(g, add({ ...rule, strength: 'should' }))).level).toBe('minor');
      expect(levels(after, apply(after, { op: 'removeFieldRule', classIri: P, rule }, add({ ...rule, strength: 'should' }))).level).toBe('major');
    }
    expect(levels(g, h).reasons.map((r) => r.message).join()).toContain('The v:appraisal’s v:completedOn must be before v:closingOn');
  });

  it('leaves the property of the linked record out of the class, and says in each format what it can', async () => {
    const g = apply(base(), add(inTime), add(approved), add(sameCase));
    const linkml = await toLinkML(g);
    expect(rules(await fromLinkML(linkml))).toEqual(rules(g));
    expect(/^ {2}Purchase:\n(?: {4}.*\n)*/m.exec(linkml)![0]).not.toMatch(/- completedOn|- status/);
    const compact = await toShaclc(g);
    expect(compact).toContain('is only in the Turtle shapes');
    expect(await serialize(g, 'typescript')).toContain('The appraisal’s completion date must be before closing date.');
    expect(toKGCL([add(inTime)], { v: E }).join('\n')).toContain('’s');
    const schema = JSON.parse(await serialize(g, 'jsonschema'));
    expect(schema.$comment).toContain('only SHACL checks that “The appraisal’s completion date must be before closing date”');
    expect(schema.$defs.Purchase.description).toContain('Not checked here: The appraisal’s completion date');
    const ajv = new Ajv2020({ strict: false });
    addFormats.default(ajv);
    const valid = ajv.compile(schema);
    const purchase = (application: unknown) => valid({ '@type': 'Purchase', application: [application] });
    expect(purchase('https://data.example/b')).toBe(true);
    expect(purchase({ '@type': 'Application' })).toBe(true);
    expect(purchase({ '@type': 'Application', status: [E + 'approved'] })).toBe(true);
    expect(purchase({ '@type': 'Application', status: [E + 'refused'] })).toBe(false);
  });

  // The other spelling of yes ("1") was written as the number 1, so the whole SHACLC file of such an ontology failed.
  it('writes a rule about a yes or no in SHACL compact syntax', async () => {
    const g = apply(base(), field('firm', 'firm', 'Application', 'boolean'), add({ kind: 'linked', link: 'v:application', property: 'v:firm', values: ['true'], datatype: X + 'boolean' }));
    expect(await toShaclc(g)).toContain('v:application/v:firm in=[true "1"^^<http://www.w3.org/2001/XMLSchema#boolean>]');
  });

  // LinkML has no way to say "links to anything", so a link with no range was read back as text, and the rule about codes as one about their names.
  it('keeps a link that has no range, and codes at its end, through LinkML', async () => {
    const open = (localName: string): ChangeOp => ({ op: 'addObjectProperty', localName, label: localName, definition: `The ${localName} of it.` });
    const g = apply(base(), open('about'), open('outcome'), open('seller'), add({ kind: 'linked', link: 'v:about', property: 'v:outcome', values: ['v:approved'] }), add({ ...inTime, link: 'v:seller' } as FieldRule));
    const back = await fromLinkML(await toLinkML(g));
    expect(rules(back)).toEqual(rules(g));
    for (const p of ['about', 'outcome', 'seller']) expect([...back.kindsOf(E + p)], p).toEqual(['objectProperty']);
  });

  it('reads the pattern from Turtle by anyone, and leaves other expressions alone', async () => {
    const { graph } = await importOntology(`${await base().toTurtle()}
      v:Purchase rdfs:subClassOf [ a owl:Restriction ; owl:onProperty v:application ; owl:allValuesFrom [ a owl:Restriction ; owl:onProperty v:status ; owl:allValuesFrom [ a owl:Class ; owl:oneOf ( v:approved v:waived ) ] ] ] ,
        [ a owl:Restriction ; owl:onProperty v:application ; owl:allValuesFrom [ a owl:Restriction ; owl:onProperty v:status ; owl:someValuesFrom v:Person ] ] , _:held .
      _:held a owl:Restriction ; owl:onProperty v:appraisal ; owl:allValuesFrom owl:Thing .
      [] a owl:Axiom ; owl:annotatedSource v:Purchase ; owl:annotatedProperty rdfs:subClassOf ; owl:annotatedTarget _:held ; <${NS.sh}path> v:completedOn ; <${NS.sh}lessThan> v:closingOn .`, { format: 'turtle' } as never);
    expect(said(graph).sort()).toEqual(['The application’s status must be approved or waived', 'The appraisal’s completion date must be before closing date']);
    expect(graph.classView(P).restrictions).toHaveLength(1);
  });

  it('counts as a use of a reused property, as a link and at the end of one', () => {
    const S = 'https://schema.org/';
    const reuse = (n: string, kind: 'objectProperty' | 'datatypeProperty'): ChangeOp => ({ op: 'reuseTerm', iri: S + n, kind, label: n });
    const g = apply(base(), reuse('about', 'objectProperty'), reuse('dateCreated', 'datatypeProperty'), reuse('endDate', 'datatypeProperty'), add({ kind: 'compare', link: S + 'about', property: S + 'dateCreated', compare: 'lessThan', other: S + 'endDate' }));
    for (const n of ['about', 'dateCreated', 'endDate']) expect(() => apply(g, { op: 'stopReusingTerm', iri: S + n } as ChangeOp), n).toThrow(/a rule/);
    const without = apply(g, { op: 'removeFieldRule', classIri: P, rule: rules(g)[0] });
    expect(() => apply(without, { op: 'stopReusingTerm', iri: S + 'dateCreated' } as ChangeOp)).not.toThrow();
  });

  it('refuses to let a followed link hold text, and moves with a property that comes to take links or text', () => {
    const g = apply(base(), add(sameCase), add(approved));
    const mixed = (iri: string, range: string[]): ChangeOp => ({ op: 'setPropertyKind', iri: E + iri, kind: 'eitherProperty', range });
    expect(() => apply(g, mixed('appraisal', [E + 'Appraisal', X + 'string']))).toThrow(/can hold text as well as links/);
    expect(() => apply(g, mixed('application', [E + 'Application', X + 'string']))).toThrow(/can hold text as well as links/);
    expect(() => apply(g, mixed('status', [E + 'Person', X + 'string']))).toThrow(/own class/);
    expect(rules(apply(g, mixed('reference', [E + 'Person', X + 'string'])))).toEqual(rules(g));
  });

  it('holds only for data of a profile when the class is borrowed, and survives RDF/XML', async () => {
    const S = 'https://schema.org/';
    const g = apply(base(), { op: 'reuseTerm', iri: S + 'Offer', kind: 'class', label: 'offer' }, { op: 'setProfile', profile: true } as ChangeOp, add(inTime, S + 'Offer'), add(approved, S + 'Offer'));
    const held = g.classView(S + 'Offer').fieldRules;
    expect(held).toHaveLength(2);
    expect(await g.toTurtle()).not.toMatch(/^schema:Offer.*subClassOf/m);
    const { graph } = await importOntology(await serialize(g, 'rdfxml'), { format: 'rdfxml' } as never);
    expect(graph.classView(S + 'Offer').fieldRules).toEqual(held);
  });

  it('lint says when a rule names a code that the list of its property does not have', () => {
    // Said only for conditions before.
    const g = apply(base(), { op: 'addConceptScheme', localName: 'Colour', label: 'colour', definition: 'A colour.' }, { op: 'addConcept', scheme: E + 'Colour', localName: 'red', label: 'red', definition: 'Red.' }, add({ ...approved, values: ['v:approved', 'v:red'] }));
    expect(lint(g).filter((i) => i.code === 'rule-code-not-allowed').map((i) => i.message)).toEqual([expect.stringContaining('names v:red, but it isn')]);
  });

  it('is a difference when versions of a term are compared, and nothing for lint to say', async () => {
    const [g, h] = [base(), apply(base(), add(inTime))];
    expect(JSON.stringify(await compareGraphs(g, h))).toContain('Purchase');
    const news = (x: OntologyGraph) => lint(x).map((i) => `${i.code} ${i.iri}`);
    expect(news(apply(h, add(approved)))).toEqual(news(g));
  });
});

/** docs/ordered-lists.md: a rule that follows a link would see the list, not the values in it. */
describe('a rule about a linked record and a list whose order matters', () => {
  const ordered = (p: string): ChangeOp => ({ op: 'setOrdered', iri: E + p, ordered: true });
  it('are refused together, whichever comes first', () => {
    for (const p of ['application', 'status']) {
      expect(() => apply(base(), ordered(p), add(approved)), p).toThrow(/kept in order, in a list, so a rule can’t/);
      expect(() => apply(base(), add(approved), ordered(p)), p).toThrow(/looks? at a linked record, which can't be done with a list/);
    }
    for (const p of ['appraisal', 'completedOn', 'closingOn']) {
      expect(() => apply(base(), ordered(p), add(inTime)), p).toThrow(/kept in order/);
      expect(() => apply(base(), add(inTime), ordered(p)), p).toThrow(/remove that rule first/);
    }
  });

  it('are reported when a file has both', async () => {
    const file = `${await apply(base(), add(approved)).toTurtle()}\n<${E}application> <https://w3id.org/linkml/list_elements_ordered> true .`;
    expect(lint(await OntologyGraph.fromTurtle(file)).map((f) => f.code)).toContain('rule-cannot-compare');
  });
});
