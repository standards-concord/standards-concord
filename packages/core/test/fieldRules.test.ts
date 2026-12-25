import { Store } from 'n3';
import { describe, expect, it, vi } from 'vitest';
import {
  NS, OntologyGraph, applyChangeOps, canonicalTriples, checkData, classifyChange, compareGraphs, diffOntologies, fromLinkML, importOntology, lint,
  prepareOntology, serialize, structuralReasoner, owlReasoner, toKGCL, toLinkML, toManchester, toShacl, toShaclc, toWrapperClasses, usedBy, allTerms, fieldRuleText, fieldRuleWords,
} from '../src/index.js';
import type { ChangeOp, FieldRule, RuleMessage } from '../src/index.js';

/** docs/rules-between-fields.md */

const E = 'https://example.org/loans#';
const X = NS.xsd;
const start = () => OntologyGraph.empty({ iri: 'https://example.org/loans', namespace: E, prefix: 'v', title: 'Loans', description: 'Money lent to people.', license: 'https://creativecommons.org/licenses/by/4.0/', creators: ['A'] });
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, { date: '2026-01-01' }).graph;
const field = (localName: string, range: string): ChangeOp => ({ op: 'addDatatypeProperty', localName, label: localName.replace(/([A-Z])/g, (x) => ` ${x.toLowerCase()}`), definition: `The ${localName} of a loan.`, domain: [E + 'Loan'], range: [range] });
const base = () => apply(start(),
  { op: 'addClass', localName: 'Loan', label: 'loan', definition: 'Money lent to a person.' },
  { op: 'addClass', localName: 'Person', label: 'person', definition: 'A human being.' },
  field('startDate', X + 'date'), field('endDate', X + 'date'), field('signedAt', X + 'dateTime'), field('amount', X + 'decimal'), field('limit', X + 'decimal'),
  field('email', X + 'string'), field('phone', X + 'string'), field('post', X + 'string'), field('open', X + 'boolean'), field('count', X + 'integer'), field('closedOn', X + 'date'),
  { op: 'addConceptScheme', localName: 'Status', label: 'status', definition: 'How far a loan has come.' },
  { op: 'addConcept', scheme: E + 'Status', localName: 'closed', label: 'closed', definition: 'Paid back.' },
  { op: 'addConcept', scheme: E + 'Status', localName: 'lapsed', label: 'lapsed', definition: 'Never paid back.' },
  { op: 'addConcept', scheme: E + 'Status', localName: 'active', label: 'active', definition: 'Being paid back.' },
  { op: 'addObjectProperty', localName: 'status', label: 'status', definition: 'How far a loan has come.', domain: [E + 'Loan'], codeList: E + 'Status' },
  { op: 'addObjectProperty', localName: 'borrower', label: 'borrower', definition: 'Who borrows.', domain: [E + 'Loan'], range: [E + 'Person'] },
  { op: 'addObjectProperty', localName: 'guarantor', label: 'guarantor', definition: 'Who pays if the borrower does not.', domain: [E + 'Loan'], range: [E + 'Person'] });
const add = (rule: FieldRule, classIri = 'v:Loan'): ChangeOp => ({ op: 'addFieldRule', classIri, rule });
const off = (rule: FieldRule, classIri = 'v:Loan'): ChangeOp => ({ op: 'removeFieldRule', classIri, rule });
const en = (text: string): RuleMessage => ({ text, language: 'en' });

const before: FieldRule = { kind: 'compare', property: 'v:startDate', compare: 'lessThan', other: 'v:endDate' };
const notOver: FieldRule = { kind: 'compare', property: 'v:amount', compare: 'lessThanOrEquals', other: 'v:limit' };
const same: FieldRule = { kind: 'compare', property: 'v:email', compare: 'equals', other: 'v:post' };
const others: FieldRule = { kind: 'compare', property: 'v:borrower', compare: 'disjoint', other: 'v:guarantor' };
const reach: FieldRule = { kind: 'group', count: 'atLeastOne', properties: ['v:email', 'v:phone', 'v:post'] };
const single: FieldRule = { kind: 'group', count: 'exactlyOne', properties: ['v:email', 'v:phone', 'v:post'] };
const most: FieldRule = { kind: 'group', count: 'atMostOne', properties: ['v:email', 'v:phone', 'v:post'] };
const closed: FieldRule = { kind: 'condition', when: { property: 'v:status', is: 'oneOf', values: ['v:closed', 'v:lapsed'] }, then: { property: 'v:closedOn', is: 'given' } };
const notOpen: FieldRule = { kind: 'condition', when: { property: 'v:open', is: 'oneOf', values: ['true'] }, then: { property: 'v:closedOn', is: 'notGiven' } };
const large: FieldRule = { kind: 'condition', when: { property: 'v:count', is: 'oneOf', values: ['5'] }, then: { property: 'v:status', is: 'oneOf', values: ['v:active'] } };
const either: FieldRule = { kind: 'condition', when: { property: 'v:signedAt', is: 'given' }, then: { property: 'v:email', is: 'oneOf', values: ['a b', 'c'] } };
const unsigned: FieldRule = { kind: 'condition', when: { property: 'v:signedAt', is: 'notGiven' }, then: { property: 'v:open', is: 'oneOf', values: ['false'] } };
const ALL: [string, FieldRule, string][] = [
  ['before', before, 'Start date must be before end date'],
  ['not more than', notOver, 'Amount must not be more than limit'],
  ['the same as', same, 'Email must be the same as post'],
  ['different from', others, 'Borrower must be different from guarantor'],
  ['at least one', reach, 'At least one of email, phone and post must be given'],
  ['exactly one', single, 'Exactly one of email, phone and post must be given'],
  ['at most one', most, 'No more than one of email, phone and post may be given'],
  ['when a code, given', closed, 'When status is closed or lapsed, closed on must be given'],
  ['when yes, not given', notOpen, 'When open is yes, closed on must not be given'],
  ['when a number, a code', large, 'When count is 5, status must be active'],
  ['when given, text', either, 'When signed at is given, email must be “a b” or “c”'],
  ['when a date, not given', { kind: 'condition', when: { property: 'v:startDate', is: 'oneOf', values: ['2026-01-01', '2026-01-02'] }, then: { property: 'v:email', is: 'notGiven' } }, 'When start date is 2026-01-01 or 2026-01-02, email must not be given'],
  ['when not given, no', unsigned, 'When signed at is not given, open must be no'],
];
const rules = (g: OntologyGraph, iri = E + 'Loan') => g.classView(iri).fieldRules ?? [];
const reload = async (g: OntologyGraph) => OntologyGraph.fromTurtle(await g.toTurtle());
const triples = (g: OntologyGraph) => [...canonicalTriples(g.store)].sort();
const levels = (a: OntologyGraph, b: OntologyGraph) => classifyChange(diffOntologies(a, b), a, b);
const said = (g: OntologyGraph) => { const v = g.view(); const words = fieldRuleWords(v, (iri) => { const t = g.term(iri); return t?.label ?? iri; }); return rules(g).map((r) => fieldRuleText(r, words)); };
const check = async (g: OntologyGraph, data: string) => {
  const prepared = await prepareOntology(g, await toShacl(g));
  return checkData(prepared, `@prefix v: <${E}> . @prefix xsd: <${X}> .\n${data}`, 'turtle', { baseIRI: 'https://data.example/', maxTriples: 1000, turtle: true });
};
const results = async (g: OntologyGraph, data: string) => (await check(g, data)).results;
const d = (day: number) => `"2026-01-0${day}"^^xsd:date`;

describe('rules between fields', () => {
  it.each(ALL)('keeps "%s" through Turtle, says it in words, and takes it away without a trace', async (_, rule, text) => {
    const g0 = base();
    for (const strength of [undefined, 'should', 'may'] as const) {
      const r: FieldRule = { ...rule, ...(strength && { strength }), messages: [en('Please check this.'), { text: 'Bitte prüfen.', language: 'de' }] };
      const g = apply(g0, add(r));
      expect(rules(g)).toHaveLength(1);
      expect(rules(g)[0]).toMatchObject({ kind: rule.kind, messages: r.messages, ...(strength && { strength }) });
      expect(g.classView(E + 'Loan').restrictions).toEqual([]);
      expect(g.classView(E + 'Loan').superClassExpressions ?? []).toEqual([]);
      if (!strength) expect(said(g)).toEqual([text]);
      else expect(said(g)[0]).toMatch(strength === 'may' ? /should.*\(a suggestion\)$/ : /should/);
      const back = await reload(g);
      expect(rules(back)).toEqual(rules(g));
      expect(triples(back)).toEqual(triples(g));
      expect(await owlReasoner(g)).toMatchObject({ consistent: true, unsatisfiable: [], checked: 'complete' });
      expect((await owlReasoner(g)).profile ?? []).toEqual([]);
      expect(triples(apply(g, off(rules(g)[0])))).toEqual(triples(g0));
    }
  }, 60_000);

  it('says the same thing one way', () => {
    const g = base();
    const pair = (when: 'given' | 'notGiven', then: 'given' | 'notGiven'): FieldRule => ({ kind: 'condition', when: { property: 'v:phone', is: when }, then: { property: 'v:email', is: then } });
    expect(rules(apply(g, add(pair('given', 'notGiven'))))[0]).toEqual({ kind: 'group', count: 'atMostOne', properties: [E + 'email', E + 'phone'] });
    expect(rules(apply(g, add(pair('notGiven', 'given'))))[0]).toEqual({ kind: 'group', count: 'atLeastOne', properties: [E + 'email', E + 'phone'] });
    expect(rules(apply(g, add(pair('notGiven', 'notGiven'))))[0]).toEqual({ kind: 'condition', when: { property: E + 'email', is: 'given' }, then: { property: E + 'phone', is: 'given' } });
    expect(rules(apply(g, add(pair('given', 'given'))))[0]).toEqual({ kind: 'condition', when: { property: E + 'phone', is: 'given' }, then: { property: E + 'email', is: 'given' } });
    expect(() => apply(g, add(same), add({ kind: 'compare', property: 'v:post', compare: 'equals', other: 'v:email' }))).toThrow(/already has this rule/);
  });

  it('reads the same rules as others may write them', async () => {
    const g = await OntologyGraph.fromTurtle(`${await base().toTurtle()}
      v:Loan rdfs:subClassOf [ a owl:Class ; owl:unionOf (
        [ a owl:Restriction ; owl:onProperty v:phone ; owl:minCardinality "1"^^xsd:nonNegativeInteger ]
        [ a owl:Restriction ; owl:onProperty v:email ; owl:someValuesFrom rdfs:Literal ] ) ] ,
      [ a owl:Class ; owl:unionOf (
        [ a owl:Restriction ; owl:onProperty v:closedOn ; owl:maxCardinality "0"^^xsd:nonNegativeInteger ]
        [ a owl:Class ; owl:complementOf [ a owl:Restriction ; owl:onProperty v:status ; owl:hasValue v:active ] ] ) ] ,
      [ a owl:Class ; owl:unionOf ( v:Person [ a owl:Restriction ; owl:onProperty v:email ; owl:someValuesFrom rdfs:Literal ] ) ] .`);
    expect(said(g).sort()).toEqual(['At least one of email and phone must be given', 'When status is active, closed on must not be given']);
    expect(g.classView(E + 'Loan').superClassExpressions).toHaveLength(1);
  });

  it('refuses rules that no data could follow, or that name what is not there', () => {
    const g = base();
    const no = (rule: unknown, message: RegExp, classIri?: string) => expect(() => apply(g, add(rule as FieldRule, classIri))).toThrow(message);
    no({ ...before, other: 'v:signedAt' }, /different kinds of value/);
    no({ ...before, other: 'v:email' }, /holds none of these/);
    no({ ...before, other: 'v:borrower' }, /links to things/);
    no({ ...same, other: 'v:borrower' }, /links to things and the other holds plain values/);
    no({ ...before, other: 'v:startDate' }, /two different properties/);
    no({ ...before, other: 'v:nowhere' }, /nowhere/);
    no({ ...before, compare: 'greaterThan' }, /unknown comparison/);
    no({ ...reach, properties: ['v:email', 'v:email'] }, /at least two/);
    no({ ...reach, properties: Array.from({ length: 11 }, (_, i) => `v:${['email', 'phone', 'post', 'open', 'count', 'closedOn', 'limit', 'amount', 'startDate', 'endDate', 'status'][i]}`) }, /at most 10/);
    no({ ...reach, count: 'two' }, /unknown count/);
    no({ ...closed, when: { property: 'v:closedOn', is: 'given' } }, /different properties/);
    no({ ...closed, when: { property: 'v:status', is: 'oneOf', values: [] } }, /at least one value/);
    no({ ...closed, when: { property: 'v:status', is: 'oneOf', values: ['v:gone'] } }, /not a code/);
    no({ ...notOpen, when: { property: 'v:open', is: 'oneOf', values: ['maybe'] } }, /"true" or "false"/);
    no({ ...large, when: { property: 'v:count', is: 'oneOf', values: ['4.5'] } }, /whole number/);
    no({ ...closed, when: { property: 'v:startDate', is: 'oneOf', values: ['2026-13-01'] } }, /date such as/);
    no({ ...before, strength: 'must' }, /unknown strength/);
    no({ kind: 'other' }, /unknown kind/);
    no(before, /not a class/, 'v:email');
    expect(() => apply(g, add(before), add({ ...before, strength: 'should' }))).toThrow(/already has this rule as a must/);
    expect(() => apply(g, off(before))).toThrow(/no such rule/);
    expect(() => apply(g, add(before), off({ ...before, strength: 'should' }))).toThrow(/no such rule/);
  });

  it('changes a message, unless it changed since', () => {
    const g = apply(base(), add({ ...before, messages: [en('One.')] }));
    const set = (messages: RuleMessage[], expected?: RuleMessage[]): ChangeOp => ({ op: 'updateFieldRule', classIri: 'v:Loan', rule: before, set: { messages }, ...(expected && { expect: { messages: expected } }) });
    const g2 = apply(g, set([en('Two.')], [en('One.')]));
    expect(rules(g2)[0].messages).toEqual([en('Two.')]);
    expect(levels(g, g2).level).toBe('patch');
    expect(() => apply(g2, set([en('Three.')], [en('One.')]))).toThrow(/has changed since/);
    expect(triples(apply(g2, set([])))).toEqual(triples(apply(base(), add(before))));
  });

  it('holds only for data that follows a profile, and can be about a borrowed class', async () => {
    const g = apply(start(), { op: 'reuseTerm', iri: 'schema:Event', kind: 'class', label: 'Event' }, { op: 'reuseTerm', iri: 'schema:startDate', kind: 'datatypeProperty', label: 'start date' }, { op: 'reuseTerm', iri: 'schema:endDate', kind: 'datatypeProperty', label: 'end date' },
      { op: 'setProfile', profile: true }, add({ kind: 'compare', property: 'schema:startDate', compare: 'lessThanOrEquals', other: 'schema:endDate' }, 'schema:Event'), add({ kind: 'group', count: 'atLeastOne', properties: ['schema:startDate', 'schema:endDate'] }, 'schema:Event'));
    expect(rules(g, NS.schema + 'Event')).toHaveLength(2);
    expect(g.store.countQuads(NS.schema + 'Event', NS.rdfs + 'subClassOf', null, null)).toBe(0);
    const plain = setProfileOf(g, false);
    expect(rules(plain, NS.schema + 'Event')).toEqual(rules(g, NS.schema + 'Event'));
    expect(plain.store.countQuads(NS.schema + 'Event', NS.rdfs + 'subClassOf', null, null)).toBe(2);
    expect(triples(setProfileOf(plain, true))).toEqual(triples(g));
    expect((await results(g, `[] a <${NS.schema}Event> .`)).length).toBe(1);
  });

  it('follows a renamed property and a renamed code, and goes when a property goes', async () => {
    const g = apply(base(), add(before), add(closed), add(reach), add({ ...others, strength: 'should' }));
    const renamed = apply(g, { op: 'renameTerm', iri: E + 'endDate', newLocalName: 'finishDate' }, { op: 'renameTerm', iri: E + 'phone', newLocalName: 'telephone' }, { op: 'renameTerm', iri: E + 'closed', newLocalName: 'done' });
    expect(rules(renamed)).toContainEqual({ kind: 'compare', property: E + 'startDate', compare: 'lessThan', other: E + 'finishDate' });
    expect(rules(renamed)).toContainEqual({ kind: 'group', count: 'atLeastOne', properties: [E + 'email', E + 'post', E + 'telephone'] });
    expect(rules(renamed)).toContainEqual({ ...closed, when: { property: E + 'status', is: 'oneOf', values: [E + 'closed', E + 'done', E + 'lapsed'] }, then: { property: E + 'closedOn', is: 'given' } });
    expect(levels(g, renamed).reasons.filter((r) => /field-rule/.test(r.rule))).toEqual([]);
    const fewer = apply(g, { op: 'removeTerm', iri: E + 'lapsed' }, { op: 'removeTerm', iri: E + 'endDate' }, { op: 'removeTerm', iri: E + 'guarantor' }, { op: 'removeTerm', iri: E + 'post' });
    expect(said(fewer)).toEqual(['When status is closed, closed on must be given']);
    expect(rules(await reload(fewer))).toEqual(rules(fewer));
    for (const p of ['lessThan', 'disjoint']) expect(fewer.store.countQuads(NS.sh + p, null, null, null)).toBe(0);
    expect(() => apply(fewer, { op: 'removeTerm', iri: E + 'closed' })).toThrow(/only value a rule/);
  });

  it('grades changes, and shows them', () => {
    const g = base();
    const must = apply(g, add(before), add(closed));
    const reasons = (a: OntologyGraph, b: OntologyGraph) => levels(a, b).reasons.map((r) => r.rule);
    expect(levels(g, must)).toMatchObject({ level: 'major' });
    expect(reasons(g, must)).toEqual(['field-rule-added', 'field-rule-added']);
    expect(reasons(must, g)).toEqual(['field-rule-removed', 'field-rule-removed']);
    const advice = apply(g, add({ ...before, strength: 'should' }), add(closed));
    expect(levels(g, apply(g, add({ ...before, strength: 'may' }))).level).toBe('minor');
    expect(reasons(must, advice)).toEqual(['restriction-relaxed']);
    expect(reasons(advice, must)).toEqual(['advice-made-required']);
    const fields = diffOntologies(g, must).terms[0].fields.find((f) => f.field === 'fieldRules')!;
    expect(fields.added).toContain(`<${E}startDate> must be before <${E}endDate>`);
    expect(levels(g, must).reasons[0].message).toBe('rule added to v:Loan "loan": v:startDate must be before v:endDate');
    expect(levels(g, apply(g, { op: 'addClass', localName: 'Gift', label: 'gift', definition: 'Money given.', fieldRules: [before] })).level).toBe('minor');
    expect(toKGCL([add(before), off(closed)], { v: E }).join('\n')).toContain('v:startDate must be before (or less than) v:endDate');
  });

  it('is seen by comparisons, used-by, Manchester syntax, lint and generated code', async () => {
    const g = apply(base(), add(before), add(closed), add({ ...notOver, strength: 'should' }));
    const loan = (await compareGraphs(base(), g)).terms.find((t) => t.iri === E + 'Loan')!;
    expect(loan.relation).toBe('tightened');
    expect(loan.onlyInB).toContain('startDate must be before (or less than) endDate');
    expect(usedBy(allTerms(g.view()), E + 'endDate').map((u) => u.iri)).toContain(E + 'Loan');
    expect(usedBy(allTerms(g.view()), E + 'closed').map((u) => u.iri)).toContain(E + 'Loan');
    expect(toManchester(g)).toMatch(/lessThan/);
    expect(lint(g).filter((i) => i.severity === 'error')).toEqual([]);
    expect(JSON.stringify(await toWrapperClasses(g))).toContain('Start date must be before end date');
    const odd = await OntologyGraph.fromTurtle((await apply(base(), add(before)).toTurtle()).replace(/sh:lessThan v:endDate/, 'sh:lessThan v:email'));
    expect(lint(odd).map((i) => i.code)).toContain('rule-cannot-compare');
    const gone = await OntologyGraph.fromTurtle((await apply(base(), add(before)).toTurtle()).replace(/sh:lessThan v:endDate/, 'sh:lessThan v:nowhere'));
    expect(lint(gone).filter((i) => i.code === 'undeclared-term').map((i) => i.iri)).toEqual([E + 'nowhere']);
    const stray = apply(base(), { op: 'addConceptScheme', localName: 'Colour', label: 'colour', definition: 'Colours.' }, { op: 'addConcept', scheme: E + 'Colour', localName: 'red', label: 'red', definition: 'Red.' },
      add({ ...closed, when: { property: 'v:status', is: 'oneOf', values: ['v:red'] } }));
    expect(lint(stray).map((i) => i.code)).toContain('rule-code-not-allowed');
  });

  it('lets the reasoner find rules that contradict each other', async () => {
    const some = (property: string): ChangeOp => ({ op: 'addRestriction', classIri: 'v:Loan', restriction: { property, kind: 'min', cardinality: 1 } });
    const g = apply(base(), add({ kind: 'group', count: 'atMostOne', properties: ['v:borrower', 'v:guarantor'] }), some('v:borrower'), some('v:guarantor'));
    expect((await owlReasoner(g)).unsatisfiable).toEqual([E + 'Loan']);
    expect(structuralReasoner(base())).toMatchObject({ consistent: true });
  });
});

function setProfileOf(g: OntologyGraph, profile: boolean) { return apply(g, { op: 'setProfile', profile }); }

describe('checking data against rules between fields', () => {
  const cases: [string, FieldRule, string[], string[]][] = [
    ['before', before, [`v:startDate ${d(1)} ; v:endDate ${d(2)}`, `v:startDate ${d(1)}`], [`v:startDate ${d(2)} ; v:endDate ${d(2)}`, `v:startDate ${d(3)} ; v:endDate ${d(2)}`]],
    ['not more than', notOver, ['v:amount 5.0 ; v:limit 5.00'], ['v:amount 6.0 ; v:limit 5.0']],
    ['the same', same, ['v:email "a" ; v:post "a"', 'v:phone "1"'], ['v:email "a" ; v:post "b"', 'v:email "a"']],
    ['different', others, ['v:borrower v:a ; v:guarantor v:b'], ['v:borrower v:a ; v:guarantor v:a']],
    ['at least one', reach, ['v:email "a"', 'v:email "a" ; v:phone "b"'], ['v:count 1']],
    ['exactly one', single, ['v:email "a"'], ['v:count 1', 'v:email "a" ; v:phone "b"', 'v:email "a" ; v:phone "b" ; v:post "c"']],
    ['at most one', most, ['v:count 1', 'v:post "a"'], ['v:email "a" ; v:phone "b"', 'v:email "a" ; v:phone "b" ; v:post "c"']],
    ['a code', closed, [`v:status v:closed ; v:closedOn ${d(1)}`, 'v:status v:active', 'v:count 1'], ['v:status v:closed', 'v:status v:active , v:lapsed']],
    ['yes', notOpen, ['v:open true', `v:open false ; v:closedOn ${d(1)}`], [`v:open true ; v:closedOn ${d(1)}`, `v:open "1"^^xsd:boolean ; v:closedOn ${d(1)}`]],
    ['a number', large, ['v:count 5 ; v:status v:active', 'v:count 4'], ['v:count 5', 'v:count "05"^^xsd:integer ; v:status v:closed']],
    ['text', either, ['v:signedAt "2026-01-01T10:00:00Z"^^xsd:dateTime ; v:email "a b"', 'v:email "z"'], ['v:signedAt "2026-01-01T10:00:00Z"^^xsd:dateTime ; v:email "z"', 'v:signedAt "2026-01-01T10:00:00Z"^^xsd:dateTime']],
    ['not given', unsigned, ['v:open false', 'v:signedAt "2026-01-01T10:00:00Z"^^xsd:dateTime'], ['v:open true', 'v:count 1']],
  ];
  it.each(cases)('%s', async (_, rule, good, bad) => {
    const g = apply(base(), add(rule));
    const people = 'v:a a v:Person . v:b a v:Person .';
    for (const x of good) expect(await results(g, `${people} v:x a v:Loan ; ${x} .`), x).toEqual([]);
    for (const x of bad) {
      const found = await results(g, `${people} v:x a v:Loan ; ${x} .`);
      expect(found.length, x).toBeGreaterThan(0);
      expect(new Set(found.map((f) => f.focusNode)), x).toEqual(new Set([E + 'x']));
      expect(found[0].message, x).toBe(said(g)[0]);
    }
    const mild = await check(apply(base(), add({ ...rule, strength: 'should', messages: [en('Look again.')] })), `${people} v:x a v:Loan ; ${bad[0]} .`);
    expect(mild.results[0]).toMatchObject({ message: 'Look again.', severity: expect.stringMatching(/Warning/) });
  }, 60_000);

  it('gives the same answer for many records checked in parts, and for a subclass', async () => {
    const g = apply(base(), { op: 'addClass', localName: 'Mortgage', label: 'mortgage', definition: 'A loan for a home.', subClassOf: [E + 'Loan'] }, add(before), add(reach));
    const data = Array.from({ length: 40 }, (_, i) => `v:x${i} a v:${i % 2 ? 'Mortgage' : 'Loan'} ; v:startDate ${d(i % 4 === 0 ? 5 : 1)} ; v:endDate ${d(3)} ${i % 5 ? '; v:email "a"' : ''} .`).join('\n');
    const found = await results(g, `v:Mortgage <${NS.rdfs}subClassOf> v:Loan .\n${data}`);
    expect(found.filter((f) => f.message === 'Start date must be before end date')).toHaveLength(10);
    expect(found.filter((f) => /At least one/.test(f.message ?? ''))).toHaveLength(8);
  });

  it('writes comparisons in compact syntax, and says what it leaves out', async () => {
    const g = apply(base(), add(before), add(notOver), add(closed));
    const text = await toShaclc(g);
    expect(text).toMatch(/lessThan=v:endDate/);
    expect(text).toMatch(/lessThanOrEquals=v:limit/);
    expect(text).toContain('# ');
    expect(text).toContain('When status is closed or lapsed, closed on must be given');
  });
});

describe('rules between fields in LinkML', () => {
  it('round trips every kind, and says in LinkML what LinkML can say', async () => {
    let g = base();
    for (const [i, [, rule]] of ALL.entries()) g = apply(g, add({ ...rule, ...(i % 3 === 1 && { strength: 'should' as const }), ...(i % 2 && { messages: [en(`Message ${i}`)] }) }));
    const text = toLinkML(g);
    expect(text).toContain('value_presence: PRESENT');
    expect(text).toContain('exactly_one_of');
    const graph = await fromLinkML(text);
    expect(rules(graph)).toHaveLength(ALL.length);
    const key = (r: FieldRule) => JSON.stringify(r);
    expect(rules(graph).map(key).sort()).toEqual(rules(g).map(key).sort());
  });
});

describe('importing', () => {
  it('keeps the rules of an imported file', async () => {
    const g = apply(base(), add({ ...before, messages: [en('End after the start.')] }), add({ ...closed, strength: 'should' }));
    for (const format of ['turtle', 'rdfxml'] as const) {
      const text = await serialize(g, format as never);
      const back = (await importOntology(text, { format } as never)).graph;
      expect(rules(back), format).toEqual(rules(g));
    }
  });
});

describe('many rules at once', () => {
  // Every rule added used to read all those before it again, so a request of 1,000 held the server up for minutes.
  it.each(['v:post', 'v:venue'])('does not read the rules that are there again for each one added (with %s)', (last) => {
    // A rule that names a property that takes links or text is kept another way.
    const g = apply(base(), { op: 'addEitherProperty', localName: 'venue', label: 'venue', definition: 'Where it was signed.', range: [`${NS.owl}Thing`, `${X}string`] });
    const props = ['startDate', 'endDate', 'signedAt', 'amount', 'limit', 'email', 'phone'].map((p) => `v:${p}`);
    const rules = Array.from({ length: 128 }, (_, m) => props.filter((_, i) => (m >> i) & 1)).filter((ps) => ps.length > 1).map((ps) => [...ps, last]).map((properties) => add({ kind: 'group', count: 'atMostOne', properties }));
    const reads = (n: number) => {
      const spies = (['getQuads', 'getObjects', 'countQuads'] as const).map((m) => vi.spyOn(Store.prototype, m));
      applyChangeOps(g, rules.slice(-n));
      const calls = spies.reduce((sum, x) => sum + x.mock.calls.length, 0);
      for (const x of spies) x.mockRestore();
      return calls;
    };
    expect(reads(100) / reads(25)).toBeLessThan(6);
  });

  it('still finds a rule that was added, changed or removed earlier in the same request', () => {
    const g = base();
    expect(() => apply(g, add(reach), add(before), add(reach))).toThrow('already has this rule');
    expect(() => apply(g, add(reach), off(reach), off(reach))).toThrow('no such rule');
    expect(() => apply(g, add(reach), off(reach), add(reach))).not.toThrow();
    expect(() => apply(g, add(closed), { op: 'removeTerm', iri: 'v:lapsed' }, off(closed))).toThrow('no such rule');
  });

  it('keeps a value with several lines on the one KGCL line of its rule', () => {
    const [line, ...more] = toKGCL([add({ kind: 'condition', when: { property: 'v:email', is: 'oneOf', values: ['a\ncreate class v:Other'] }, then: { property: 'v:phone', is: 'given' } })], g0prefixes);
    expect(more).toEqual([]);
    expect(line).not.toContain('\n');
  });

  // Used to read "Valid from must be before (or less than) valid until", though the class rules say that both are dates.
  it('words a comparison of borrowed properties by the datatypes that class rules give them, when those agree', async () => {
    const S = 'https://schema.org/';
    const only = (property: string, filler: string, classIri = 'v:Pass'): ChangeOp => ({ op: 'addRestriction', classIri, restriction: { property, kind: 'only', filler } });
    const g = apply(start(), { op: 'addClass', localName: 'Pass', label: 'pass', definition: 'Lets someone in.' }, { op: 'addClass', localName: 'Offer', label: 'offer', definition: 'What is for sale.' },
      { op: 'addDatatype', localName: 'Day', label: 'day', definition: 'A day this century.', base: X + 'date', facets: { pattern: '20.*' } } as never,
      ...['validFrom', 'validThrough'].map((n): ChangeOp => ({ op: 'reuseTerm', iri: S + n, kind: 'datatypeProperty', label: n === 'validFrom' ? 'valid from' : 'valid until' })),
      add({ kind: 'compare', property: S + 'validFrom', compare: 'lessThan', other: S + 'validThrough' }, 'v:Pass'));
    const words = async (h: OntologyGraph) => {
      const [text] = (h.classView(E + 'Pass').fieldRules ?? []).map((r) => fieldRuleText(r, fieldRuleWords(h.view(), (iri) => h.term(iri)?.label ?? iri)));
      expect(await toShacl(h)).toContain(`"${text}"`);
      return text;
    };
    expect(await words(g)).toBe('Valid from must be before (or less than) valid until');
    expect(await words(apply(g, only(S + 'validFrom', X + 'dateTime')))).toBe('Valid from must be before valid until');
    expect(await words(apply(g, only(S + 'validThrough', 'v:Day')))).toBe('Valid from must be before valid until');
    expect(await words(apply(g, only(S + 'validFrom', X + 'decimal')))).toBe('Valid from must be less than valid until');
    expect(await words(apply(g, only(S + 'validFrom', X + 'date'), only(S + 'validFrom', X + 'integer', 'v:Offer')))).toBe('Valid from must be before (or less than) valid until');
  });
});
const g0prefixes = { v: E };
