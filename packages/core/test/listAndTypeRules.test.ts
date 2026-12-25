import { describe, expect, it } from 'vitest';
import {
  NS, OntologyGraph, allTerms, applyChangeOps, canonicalTriples, checkData, classifyChange, compareGraphs, diffOntologies, fieldRuleText, fieldRuleWords, fromLinkML, importOntology, keptAs, lint,
  owlReasoner, prepareOntology, serialize, toLinkML, toShacl, toShaclc, toWrapperClasses, usedBy, usesOfReused,
} from '../src/index.js';
import type { ChangeOp, ClassView, FieldRule, FieldTest } from '../src/index.js';
import { typeRuleClashes } from '../src/typeRuleClashes.js';
import { checkOwlDl } from '@sparq-org/sparq';
import { checksOf } from './jsonData.js';

/** Two values of one list, and the types a record states (docs/rules-between-fields.md). */

const E = 'https://example.org/loans#';
const X = NS.xsd;
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, { date: '2026-01-01' }).graph;
const cls = (localName: string, more = {}): ChangeOp => ({ op: 'addClass', localName, label: localName.replace(/(?!^)([A-Z])/g, (x) => ` ${x.toLowerCase()}`).toLowerCase(), definition: `A ${localName}.`, ...more });
const code = (localName: string): ChangeOp => ({ op: 'addConcept', scheme: E + 'Facet', localName, label: localName, definition: `${localName}.` });
const base = () => apply(
  OntologyGraph.empty({ iri: 'https://example.org/loans', namespace: E, prefix: 'v', title: 'Loans', description: 'Money lent to people.', license: 'https://creativecommons.org/licenses/by/4.0/', creators: ['A'] }),
  cls('Application'), cls('Credential'), cls('IncomeCredential', { subClassOf: [E + 'Credential'] }), cls('Draft'),
  { op: 'addConceptScheme', localName: 'Facet', label: 'facet', definition: 'What an application is for, and how.' },
  ...['purchase', 'refinance', 'cashOut', 'limited', 'fixed'].map(code),
  { op: 'addObjectProperty', localName: 'type', label: 'type', definition: 'Each facet.', domain: [E + 'Application'], codeList: E + 'Facet' },
  { op: 'addDatatypeProperty', localName: 'tag', label: 'tag', definition: 'A word.', domain: [E + 'Application'], range: [X + 'string'] },
  { op: 'addDatatypeProperty', localName: 'size', label: 'size', definition: 'A size.', domain: [E + 'Application'], range: [X + 'integer'] },
  { op: 'addEitherProperty', localName: 'place', label: 'place', definition: 'Where.', domain: [E + 'Application'], range: [`${NS.owl}Thing`, `${X}string`] },
);
const add = (rule: FieldRule, classIri = 'v:Application'): ChangeOp => ({ op: 'addFieldRule', classIri, rule });
const off = (rule: FieldRule, classIri = 'v:Application'): ChangeOp => ({ op: 'removeFieldRule', classIri, rule });
const test = (is: FieldTest['is'], property: string, ...values: string[]): FieldTest => ({ property, is, ...(values.length && { values }) });
const when = (first: FieldTest, then: FieldTest): FieldRule => ({ kind: 'condition', when: first, then });
const rules = (g: OntologyGraph, name = 'Application') => g.classView(E + name).fieldRules ?? [];
const said = (g: OntologyGraph, name?: string) => rules(g, name).map((r) => fieldRuleText(r, fieldRuleWords(g.view(), (iri) => g.term(iri)?.label ?? iri)));
const triples = (g: OntologyGraph) => [...canonicalTriples(g.store)].sort();
const reload = async (g: OntologyGraph) => OntologyGraph.fromTurtle(await g.toTurtle());
const results = async (g: OntologyGraph, data: string) =>
  (await checkData(await prepareOntology(g, await toShacl(g)), `@prefix v: <${E}> . @prefix xsd: <${X}> .\n${data}`, 'turtle', { baseIRI: 'https://data.example/', maxTriples: 1000, turtle: true })).results;

const text: Partial<FieldTest> = { datatype: `${X}string` };
const together = when(test('oneOf', 'v:type', 'v:refinance'), test('includes', 'v:type', 'v:cashOut', 'v:limited'));
const apart = when(test('oneOf', 'v:type', 'v:purchase'), test('excludes', 'v:type', 'v:cashOut'));
const needsBoth: FieldRule = { kind: 'types', is: 'includes', types: ['v:Credential'] };
const RULES: [string, FieldRule, string, string[], string[]][] = [
  ['includes', together, 'When type includes refinance, it must also include cashOut or limited', ['v:type v:refinance, v:cashOut, v:fixed', 'v:type v:fixed', 'v:tag "a"'], ['v:type v:refinance', 'v:type v:refinance, v:fixed']],
  ['excludes', apart, 'Type must not include both cashOut and purchase', ['v:type v:purchase, v:fixed', 'v:type v:cashOut', 'v:tag "a"'], ['v:type v:purchase, v:cashOut', 'v:type v:purchase, v:fixed, v:cashOut']],
  ['excludes any', when(test('oneOf', 'v:tag', 'a'), test('excludes', 'v:tag', 'b', 'c')), 'When tag includes “a”, it must not include “b” or “c”', ['v:tag "a", "d"', 'v:tag "b", "c"'], ['v:tag "a", "c"']],
  ['numbers', when(test('oneOf', 'v:size', '5'), test('includes', 'v:size', '6')), 'When size includes 5, it must also include 6', ['v:size 5, "06"^^xsd:integer', 'v:size 7'], ['v:size "05"^^xsd:integer']],
  ['another list includes', when(test('oneOf', 'v:type', 'v:fixed'), test('includes', 'v:tag', 'a')), 'When type is fixed, tag must include “a”', ['v:type v:fixed ; v:tag "a", "b"', 'v:tag "b"'], ['v:type v:fixed ; v:tag "b"', 'v:type v:fixed']],
  ['another list excludes', when(test('oneOf', 'v:tag', 'a'), test('excludes', 'v:type', 'v:fixed')), 'When tag is “a”, type must not include fixed', ['v:type v:purchase ; v:tag "a"', 'v:type v:fixed'], ['v:type v:fixed, v:purchase ; v:tag "a"']],
  ['not given, includes', when(test('notGiven', 'v:tag'), test('includes', 'v:type', 'v:fixed')), 'When tag is not given, type must include fixed', ['v:tag "a"', 'v:type v:fixed, v:purchase'], ['v:type v:purchase']],
  ['links or text, includes', when({ ...test('oneOf', 'v:place', 'online'), ...text }, { ...test('includes', 'v:place', 'recorded', 'live'), ...text }), 'When place includes “online”, it must also include “live” or “recorded”', ['v:place "online", "live", v:fixed', 'v:place v:fixed'], ['v:place "online"', 'v:place "online", v:fixed']],
  ['links or text, excludes', when(test('oneOf', 'v:place', 'v:fixed'), { ...test('excludes', 'v:place', 'online'), ...text }), 'Place must not include both fixed and “online”', ['v:place v:fixed, "here"', 'v:place "online"'], ['v:place v:fixed, "online"']],
  ['states a type', { kind: 'types', is: 'includes', types: ['v:Credential', 'v:Draft'] }, 'A record must also state the types credential and draft', ['a v:Credential, v:Draft'], ['a v:Credential', 'v:tag "a"', 'a v:IncomeCredential, v:Draft']],
  ['states no type', { kind: 'types', is: 'excludes', types: ['v:Credential', 'v:Draft'] }, 'A record must not state the type credential or draft', ['v:tag "a"', 'a v:IncomeCredential'], ['a v:Draft', 'a v:Draft, v:Credential, v:IncomeCredential']],
];

describe('values that go together in one list, and stated types', () => {
  it.each(RULES)('%s: the same through Turtle, LinkML and the reasoner, and checked in data', async (_, rule, words, good, bad) => {
    const g0 = base();
    const g = apply(g0, add({ ...rule, messages: [{ text: 'Look again.', language: 'en' }] }));
    expect(said(g)).toEqual([words]);
    expect(g.classView(E + 'Application').superClassExpressions ?? []).toEqual([]);
    const back = await reload(g);
    expect(rules(back)).toEqual(rules(g));
    expect(triples(back)).toEqual(triples(g));
    expect(rules((await importOntology(await serialize(g, 'rdfxml'), { format: 'rdfxml' } as never)).graph)).toEqual(rules(g));
    expect(rules(await fromLinkML(toLinkML(g)))).toEqual(rules(g));
    expect(lint(g).filter((i) => i.severity === 'error')).toEqual([]);
    const logic = await owlReasoner(g);
    expect(logic).toMatchObject({ consistent: true, unsatisfiable: [] });
    expect(logic.profile ?? []).toEqual([]);
    expect(triples(apply(g, off(rules(g)[0])))).toEqual(triples(g0));
    expect(() => apply(g, add(rule))).toThrow(/already has this rule/);
    expect(classifyChange(diffOntologies(g0, g), g0, g)).toMatchObject({ level: 'major', reasons: [{ rule: 'field-rule-added' }, { rule: 'rule-message-changed' }] });
    expect((await compareGraphs(g0, g)).terms.find((t) => t.iri === E + 'Application')?.relation).toBe('tightened');
    expect(JSON.stringify(await toWrapperClasses(g))).toContain(words.split(' “')[0]);
    for (const x of good) expect(await results(g, `v:x a v:Application ; ${x} .`), x).toEqual([]);
    for (const x of bad) {
      const found = await results(g, `v:x a v:Application ; ${x} .`);
      expect(found.length, x).toBeGreaterThan(0);
      expect(new Set(found.map((f) => `${f.focusNode} ${f.message}`)), x).toEqual(new Set([`${E}x Look again.`]));
    }
    const advice = await results(apply(g0, add({ ...rule, strength: 'should' })), `v:x a v:Application ; ${bad[0]} .`);
    expect(advice[0].severity).toMatch(/Warning/);
    // The JSON Schema refuses the same records.
    const c = await checksOf(g);
    for (const x of [...good, ...bad]) {
      const doc = (await c.document(`@prefix v: <${E}> . @prefix xsd: <${X}> . <https://d.example/x> a v:Application ; ${x} .`));
      // Written as 05, a number of JSON's own is no longer 5.
      if (!/"0\d"/.test(x)) expect(c.json(doc).length > 0, `${x} ${JSON.stringify(doc)} ${JSON.stringify(c.json(doc))}`).toBe(bad.includes(x));
    }
  }, 60_000);

  it('says an application to refinance needs one cash-out status, and any other has none', async () => {
    // As solid-mortgage asks of a loan application's dcterms:type, which holds its purpose and its cash-out status together.
    const g = apply(base(), add(together), add(when(test('oneOf', 'v:type', 'v:cashOut', 'v:limited'), test('includes', 'v:type', 'v:refinance'))), add(when(test('oneOf', 'v:type', 'v:cashOut'), test('excludes', 'v:type', 'v:limited'))));
    const ok = async (types: string) => (await results(g, `v:x a v:Application ; v:type ${types} .`)).length === 0;
    expect(await Promise.all(['v:refinance, v:cashOut', 'v:refinance, v:limited, v:fixed', 'v:purchase', 'v:purchase, v:fixed'].map(ok))).toEqual([true, true, true, true]);
    expect(await Promise.all(['v:refinance', 'v:refinance, v:cashOut, v:limited', 'v:purchase, v:cashOut', 'v:limited'].map(ok))).toEqual([false, false, false, false]);
  });

  it('writes a rule one way, whichever part comes first', () => {
    const g = apply(base(), add(apart));
    expect(() => apply(g, add(when(test('oneOf', 'v:type', 'v:cashOut'), test('excludes', 'v:type', 'v:purchase'))))).toThrow(/already has this rule/);
    const flip = (is: 'given' | 'notGiven') => rules(apply(base(), add(when(test(is, 'v:tag'), test('excludes', 'v:type', 'v:fixed')))))[0];
    expect(flip('given')).toEqual({ kind: 'condition', when: { property: E + 'type', is: 'oneOf', values: [E + 'fixed'] }, then: { property: E + 'tag', is: 'notGiven' } });
    expect(flip('notGiven')).toMatchObject({ then: { property: E + 'tag', is: 'given' } });
  });

  // Nothing said that a rule would come back with its parts swapped, so it looked like a different rule from the one asked for.
  it('can say what other form a rule is listed in', () => {
    const other = (r: FieldRule) => { const k = keptAs(r); return k && fieldRuleText(k, { label: (i) => i.slice(2), isTime: () => undefined }); };
    expect(other(when(test('oneOf', 'v:type', 'v:fixed'), test('excludes', 'v:tag', 'v:b', 'v:a')))).toBe('When tag is b or a, type must not include fixed');
    expect(other(when(test('given', 'v:tag'), test('excludes', 'v:type', 'v:fixed')))).toBe('When type is fixed, tag must not be given');
    expect(other(when(test('given', 'v:tag'), test('notGiven', 'v:type')))).toBe('No more than one of tag and type may be given');
    for (const r of [together, apart, when(apart.kind === 'condition' ? { ...apart.then, is: 'oneOf' } : test('given', 'v:tag'), test('excludes', 'v:type', 'v:purchase')), needsBoth, when(test('oneOf', 'v:tag', 'b', 'a'), test('given', 'v:type'))]) expect(other(r)).toBeUndefined();
  });

  it('lets the reasoner see values that contradict each other', async () => {
    const value = (filler: string): ChangeOp => ({ op: 'addRestriction', classIri: 'v:Application', restriction: { property: 'v:type', kind: 'value', filler } });
    expect((await owlReasoner(apply(base(), add(apart), value('v:purchase'), value('v:cashOut')))).unsatisfiable).toEqual([E + 'Application']);
  });

  it('refuses what no record could follow', () => {
    const no = (rule: unknown, message: RegExp, on?: string, g = base()) => expect(() => apply(g, add(rule as FieldRule, on))).toThrow(message);
    no(when(test('oneOf', 'v:type', 'v:fixed'), test('excludes', 'v:type', 'v:fixed')), /in both parts/);
    no(when(test('oneOf', 'v:size', '5'), test('includes', 'v:size', '+05')), /in both parts/);
    no(when(test('oneOf', 'v:type', 'v:fixed'), test('oneOf', 'v:type', 'v:purchase')), /different properties, unless/);
    no(when(test('given', 'v:type'), test('includes', 'v:type', 'v:purchase')), /different properties, unless/);
    no(when(test('includes', 'v:type', 'v:fixed'), test('given', 'v:tag')), /"when" needs is/);
    no(when(test('oneOf', 'v:type', 'v:fixed'), test('includes', 'v:tag')), /at least one value/);
    no({ ...needsBoth, types: [] }, /at least one type/);
    no({ ...needsBoth, types: ['v:tag'] }, /not a class/);
    no({ ...needsBoth, types: ['schema:Thing'] }, /not a class/);
    no({ ...needsBoth, is: 'only' }, /includes or excludes/);
    no({ ...needsBoth, is: 'excludes' }, /can't forbid it/, 'v:Credential');
    no(needsBoth, /disjoint/, undefined, apply(base(), { op: 'addDisjointness', classes: [E + 'Credential', E + 'Application'] } as ChangeOp));
    const { warnings } = applyChangeOps(apply(base(), { op: 'setCharacteristics', iri: E + 'type', characteristics: ['functional'] }), [add(together)]);
    expect(warnings.join()).toMatch(/at most one value/);
  });
});

describe('the types a record states', () => {
  it('claims nothing in OWL, and a type that only follows from a narrower class does not count', async () => {
    const g = apply(base(), add(needsBoth, 'v:IncomeCredential'));
    const before = base();
    expect(g.classView(E + 'IncomeCredential').superClasses).toEqual(before.classView(E + 'IncomeCredential').superClasses);
    expect(g.store.countQuads(E + 'IncomeCredential', NS.rdfs + 'subClassOf', null, null)).toBe(1);
    expect(g.store.countQuads(NS.rdf + 'type', null, null, null)).toBe(0);
    const facts = `v:IncomeCredential <${NS.rdfs}subClassOf> v:Credential .`;
    expect(await results(g, `${facts} v:x a v:IncomeCredential .`)).toMatchObject([{ message: 'A record must also state the type credential' }]);
    expect(await results(g, `${facts} v:x a v:IncomeCredential, v:Credential .`)).toEqual([]);
  });

  it('stays OWL 2 DL with the rule in it, with every annotation property declared, wherever it came from', async () => {
    const g = apply(base(), add(needsBoth, 'v:IncomeCredential'), add({ kind: 'types', is: 'excludes', types: ['v:Draft'] }, 'v:IncomeCredential'));
    const bare = (await g.toTurtle()).replace(/^sh:\w+ a owl:AnnotationProperty \.\n/gm, '');
    expect(bare).not.toMatch(/sh:path a /);
    const files = [g, (await importOntology(bare, {} as never)).graph, await fromLinkML(toLinkML(g))];
    for (const x of files) {
      for (const p of ['node', 'property', 'path', 'hasValue', 'not']) expect(x.store.countQuads(NS.sh + p, NS.rdf + 'type', `${NS.owl}AnnotationProperty`, null), p).toBe(1);
      // The whole ontology, not the copy without these rules that the logic check reads.
      const { profile, consistent } = await checkOwlDl(await serialize(x, 'ntriples'), undefined, { format: 'ntriples' });
      // Concord dates each term with xsd:date, which OWL 2 leaves out of its datatypes. Nothing else is wrong.
      expect(profile.violations.filter((v) => !v.detail.includes('XMLSchema#date is not'))).toEqual([]);
      expect(consistent).not.toBe(false);
    }
    expect(JSON.stringify(await owlReasoner(g))).toMatch(/Class rules about rdf:type were left out/);
  });

  it('follows a renamed class, and keeps a class that a rule needs', async () => {
    const both: FieldRule = { kind: 'types', is: 'includes', types: ['v:Credential', 'v:Draft'] };
    const g = apply(base(), add(both), add({ kind: 'types', is: 'excludes', types: ['v:IncomeCredential'] }));
    expect(usedBy(allTerms(g.view()), E + 'Draft').map((u) => u.iri)).toEqual([E + 'Application']);
    const renamed = apply(g, { op: 'renameTerm', iri: E + 'Draft', newLocalName: 'Sketch' });
    expect(said(renamed)).toContain('A record must also state the types credential and draft');
    expect(rules(renamed)).toContainEqual({ kind: 'types', is: 'includes', types: [E + 'Credential', E + 'Sketch'] });
    expect(classifyChange(diffOntologies(g, renamed), g, renamed).reasons.filter((r) => /field-rule/.test(r.rule))).toEqual([]);
    const fewer = apply(g, { op: 'removeTerm', iri: E + 'Draft' });
    expect(rules(fewer)).toContainEqual({ kind: 'types', is: 'includes', types: [E + 'Credential'] });
    expect(() => apply(g, { op: 'removeTerm', iri: E + 'IncomeCredential' })).toThrow(/only type a rule/);
    expect(triples(apply(g, { op: 'removeTerm', iri: E + 'Application' })).join('\n')).not.toMatch(/shacl#hasValue/);
  });

  it('can be asked of a borrowed class in a profile, which then stays reused', async () => {
    const VC = 'https://www.w3.org/2018/credentials#VerifiableCredential';
    const g = apply(base(), { op: 'reuseTerm', iri: VC, kind: 'class', label: 'verifiable credential' }, { op: 'setProfile', profile: true }, add({ kind: 'types', is: 'includes', types: [VC] }, 'v:IncomeCredential'));
    expect(usesOfReused(g, VC)).toMatchObject([{ iri: E + 'IncomeCredential', via: 'a rule' }]);
    const back = await fromLinkML(toLinkML(g));
    expect(rules(back, 'IncomeCredential')).toEqual(rules(g, 'IncomeCredential'));
    expect(back.isClassIri(VC)).toBe(true);
    const c = await checksOf(g);
    expect(c.json({ '@type': 'IncomeCredential' })).not.toEqual([]);
    expect(c.json({ '@type': ['IncomeCredential', VC] })).toEqual([]);
    expect(await c.shacl({ '@type': ['IncomeCredential', VC] })).toEqual([]);
  });

  it('is in SHACL compact syntax where that can say it', async () => {
    const g = apply(base(), add(needsBoth, 'v:IncomeCredential'), add({ ...needsBoth, is: 'excludes' }, 'v:Draft'));
    const text = await toShaclc(g);
    expect(text).toMatch(/hasValue=v:Credential/);
    expect(text).toMatch(/not/i);
  });
});

describe('rules that came with a file', () => {
  const file = (expression: string) => `@prefix v: <${E}> . @prefix owl: <${NS.owl}> . @prefix rdfs: <${NS.rdfs}> . @prefix xsd: <${X}> .
<https://example.org/loans> a owl:Ontology ; <${NS.dcterms}license> <https://creativecommons.org/licenses/by/4.0/> . v:Application a owl:Class ; rdfs:subClassOf ${expression} .
v:size a owl:DatatypeProperty ; rdfs:range xsd:decimal . v:type a owl:ObjectProperty . v:a a owl:NamedIndividual . v:b a owl:NamedIndividual .`;
  const either = (...parts: string[]) => `[ a owl:Class ; owl:unionOf ( ${parts.join(' ')} ) ]`;
  const has = (p: string, v: string) => `[ a owl:Restriction ; owl:onProperty v:${p} ; owl:hasValue ${v} ]`;
  const not = (x: string) => `[ a owl:Class ; owl:complementOf ${x} ]`;
  const read = async (expression: string) => (await importOntology(file(expression), {} as never)).graph;

  // An expression about one number written two ways used to read as a rule between two values, which nobody could then change or take off.
  it.each([['5', '"05"^^xsd:integer'], ['5', '5.0'], ['"+5.0"^^xsd:decimal', '5.0']])('keeps an expression about one number written as %s and %s as it is', async (a, b) => {
    for (const x of [either(not(has('size', a)), has('size', b)), either(not(has('size', a)), not(has('size', b)))]) {
      const g = await read(x);
      expect(rules(g)).toEqual([]);
      expect(g.classView(E + 'Application').superClassExpressions).toHaveLength(1);
      expect(triples(await reload(g))).toEqual(triples(g));
    }
  });

  it('can be given a message and taken off, whichever way round their parts are', async () => {
    for (const x of [either(has('type', 'v:b'), not(has('type', 'v:a'))), either(not(has('type', 'v:b')), not(has('type', 'v:a'))), either(not(has('size', '5')), has('size', '6.0'))]) {
      const g = await read(x);
      const [rule] = rules(g);
      expect(rule).toBeDefined();
      const told = apply(g, { op: 'updateFieldRule', classIri: 'v:Application', rule, set: { messages: [{ text: 'No.', language: 'en' }] } });
      expect(rules(told)).toEqual([{ ...rule, messages: [{ text: 'No.', language: 'en' }] }]);
      expect(classifyChange(diffOntologies(g, told), g, told).level).toBe('patch');
      expect(rules(apply(told, off(rule)))).toEqual([]);
    }
  });

  // Both could be added, and then no record of the class could ever pass.
  it('refuses to ask for a type and forbid it', () => {
    const g = apply(base(), add(needsBoth));
    expect(() => apply(g, add({ kind: 'types', is: 'excludes', types: ['v:Draft', 'v:Credential'] }))).toThrow(/already .* so no record could follow both/);
    expect(() => apply(apply(base(), add({ ...needsBoth, is: 'excludes' })), add(needsBoth))).toThrow(/no record could follow both/);
    expect(rules(apply(g, off(needsBoth), add({ ...needsBoth, is: 'excludes' })))).toHaveLength(1);
    expect(rules(apply(g, add({ ...needsBoth, is: 'excludes', strength: 'may' })))).toHaveLength(2);
  });

  // Used to pass without a word: only two rules on one class were refused, so no record of the narrower class could be right.
  it('tells of a rule about types that contradicts one from a broader class', () => {
    const asks: FieldRule = { kind: 'types', is: 'includes', types: ['v:Draft', 'v:Application'] };
    const forbids: FieldRule = { kind: 'types', is: 'excludes', types: ['v:Draft'] };
    const told = (g: OntologyGraph) => lint(g).filter((i) => i.code === 'rule-types-contradict').map((i) => `${i.iri!.slice(E.length)}: ${i.message}`);
    const g = apply(base(), cls('Payslip', { subClassOf: [E + 'IncomeCredential'] }));
    for (const [above, below] of [[asks, forbids], [forbids, asks]]) {
      const both = apply(g, add(above, 'v:Credential'), add(below, 'v:IncomeCredential'));
      expect(told(both)).toEqual([expect.stringMatching(/^IncomeCredential: no record of v:IncomeCredential can follow all its rules: (its own rule asks .*v:Draft, and the rule of v:Credential forbids it|the rule of v:Credential asks .*v:Draft, and its own rule forbids it)$/)]);
      expect(told(apply(g, add(above, 'v:Credential'), add({ ...below, strength: 'should' }, 'v:IncomeCredential')))).toEqual([]);
      expect(told(apply(g, add(above, 'v:Credential'), add(below, 'v:Application')))).toEqual([]);
    }
    // Two broader classes that don't know of each other.
    const two = apply(g, cls('Mixed', { subClassOf: [E + 'Application', E + 'Credential'] }), cls('Narrow', { subClassOf: [E + 'Mixed'] }), add(asks, 'v:Credential'), add(forbids));
    expect(told(two)).toEqual([expect.stringMatching(/^Mixed: .*the rule of v:Credential asks.*the rule of v:Application forbids/)]);
  });

  // Every class was checked against all those above it, and each of them against all above that: a file with 500 classes in a row took lint 3 seconds, and 2,000 took minutes.
  it('compares the types rules of a long row of classes in little time', () => {
    const row = Array.from({ length: 1500 }, (_, i) => ({ iri: `c${i}`, superClasses: i ? [`c${i - 1}`] : [], fieldRules: i === 0 ? [{ kind: 'types', is: 'excludes', types: ['t'] }] : i === 5 ? [{ kind: 'types', is: 'includes', types: ['t'] }] : [] })) as unknown as ClassView[];
    expect(typeRuleClashes(row)).toEqual([{ cls: 'c5', type: 't', asks: 'c5', forbids: 'c0' }]);
  });

  it('counts a renamed class as a small change in a rule about types, as in every other rule that names a class', () => {
    const g = apply(base(), add({ kind: 'types', is: 'includes', types: ['v:Draft'] }), { op: 'addObjectProperty', localName: 'draft', label: 'draft', definition: 'A draft of it.', domain: [E + 'Credential'], range: [E + 'Draft'] },
      { op: 'addRestriction', classIri: 'v:Credential', restriction: { property: 'v:draft', kind: 'only', filler: 'v:Draft' } });
    const h = apply(g, { op: 'renameTerm', iri: 'v:Draft', newLocalName: 'Sketch' });
    expect(rules(h)).toEqual([{ kind: 'types', is: 'includes', types: [E + 'Sketch'] }]);
    expect(classifyChange(diffOntologies(g, h), g, h)).toMatchObject({ level: 'minor', reasons: [{ rule: 'term-renamed' }, { rule: 'annotation-changed' }] });
  });
});
