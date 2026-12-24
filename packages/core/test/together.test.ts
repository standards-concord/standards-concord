import { describe, expect, it } from 'vitest';
import {
  NS, OntologyGraph, allTerms, applyChangeOps, canonicalTriples, checkData, checkTerms, classifyChange, compareGraphs, diffOntologies, fieldRuleText, fieldRuleWords, fromLinkML, importOntology, lint,
  owlReasoner, parseData, prepareOntology, serialize, toLinkML, toShacl, toShaclc, toWrapperClasses, usedBy, usesOfReused,
} from '../src/index.js';
import type { ChangeOp, FieldRule, Restriction, RuleMessage } from '../src/index.js';

/** Rules between fields, properties that take links or text, datatypes as values, ordered code lists, credits and reuse, in one ontology. */

const E = 'https://example.org/visits#';
const S = 'https://schema.org/';
const D = NS.dcterms;
const X = NS.xsd;
const run = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, { date: '2026-01-01', author: 'An Author' });
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => run(g, ...ops).graph;
const start = () => OntologyGraph.empty({ iri: 'https://example.org/visits', namespace: E, prefix: 'v', title: 'Visits', description: 'Visits to places.', license: 'https://creativecommons.org/licenses/by/4.0/', creators: ['A'] });
const code = (localName: string): ChangeOp => ({ op: 'addConcept', scheme: E + 'Status', localName, label: localName, definition: `The visit is ${localName}.` });
const base = () => apply(start(),
  { op: 'addClass', localName: 'Visit', label: 'visit', definition: 'Somebody going somewhere.' },
  { op: 'addClass', localName: 'Place', label: 'place', definition: 'Somewhere to go.' },
  { op: 'addConceptScheme', localName: 'Status', label: 'status', definition: 'How far a visit has come.' }, code('planned'), code('done'), code('cancelled'),
  { op: 'setCodeOrder', scheme: E + 'Status', order: [E + 'planned', E + 'done', E + 'cancelled'] },
  { op: 'addObjectProperty', localName: 'status', label: 'status', definition: 'How far it has come.', domain: [E + 'Visit'], codeList: E + 'Status' },
  { op: 'addDatatypeProperty', localName: 'phone', label: 'phone', definition: 'A phone number.', domain: [E + 'Visit'], range: [X + 'string'] },
  { op: 'addDatatypeProperty', localName: 'day', label: 'day', definition: 'When it is.', domain: [E + 'Visit'], range: [X + 'date'] },
  { op: 'addEitherProperty', localName: 'place', label: 'location', definition: 'Where it is.', domain: [E + 'Visit'], range: [E + 'Place', X + 'string'] },
  { op: 'addEitherProperty', localName: 'start', label: 'start', definition: 'Where it starts.', domain: [E + 'Visit'], range: [E + 'Place', X + 'string'] },
  { op: 'addEitherProperty', localName: 'stage', label: 'stage', definition: 'How far it has come, as a code or in words.', domain: [E + 'Visit'], range: [NS.owl + 'Thing', X + 'string'] });
const add = (rule: FieldRule, classIri = 'v:Visit'): ChangeOp => ({ op: 'addFieldRule', classIri, rule });
const off = (rule: FieldRule, classIri = 'v:Visit'): ChangeOp => ({ op: 'removeFieldRule', classIri, rule });
const restrict = (restriction: Restriction, classIri = 'v:Visit'): ChangeOp => ({ op: 'addRestriction', classIri, restriction });
const rules = (g: OntologyGraph, iri = E + 'Visit') => g.classView(iri).fieldRules ?? [];
const triples = (g: OntologyGraph) => [...canonicalTriples(g.store)].sort();
const reload = async (g: OntologyGraph) => OntologyGraph.fromTurtle(await g.toTurtle());
const en = (text: string): RuleMessage => ({ text, language: 'en' });
const said = (g: OntologyGraph) => { const words = fieldRuleWords(g.view(), (iri) => g.term(iri)?.label ?? iri); return rules(g).map((r) => fieldRuleText(r, words)); };
const results = async (g: OntologyGraph, data: string) =>
  (await checkData(await prepareOntology(g, await toShacl(g)), `@prefix v: <${E}> . @prefix xsd: <${X}> .\n${data}`, 'turtle', { baseIRI: 'https://data.example/', maxTriples: 1000, turtle: true })).results;

const anyOne: FieldRule = { kind: 'group', count: 'atLeastOne', properties: ['v:place', 'v:phone'] };
const one: FieldRule = { kind: 'group', count: 'exactlyOne', properties: ['v:place', 'v:start', 'v:phone'] };
const most: FieldRule = { kind: 'group', count: 'atMostOne', properties: ['v:place', 'v:phone'] };
const most3: FieldRule = { kind: 'group', count: 'atMostOne', properties: ['v:place', 'v:start', 'v:phone'] };
const done: FieldRule = { kind: 'condition', when: { property: 'v:status', is: 'oneOf', values: ['v:done', 'v:planned'] }, then: { property: 'v:place', is: 'given' } };
const moved: FieldRule = { kind: 'compare', property: 'v:place', compare: 'disjoint', other: 'v:start' };
const same: FieldRule = { kind: 'compare', property: 'v:place', compare: 'equals', other: 'v:start' };
const online: FieldRule = { kind: 'condition', when: { property: 'v:place', is: 'oneOf', values: ['online', 'by phone'], datatype: X + 'string' }, then: { property: 'v:phone', is: 'given' } };
const stage: FieldRule = { kind: 'condition', when: { property: 'v:phone', is: 'given' }, then: { property: 'v:stage', is: 'oneOf', values: ['v:done', 'v:planned'] } };
const never: FieldRule = { kind: 'condition', when: { property: 'v:place', is: 'notGiven' }, then: { property: 'v:stage', is: 'oneOf', values: ['v:cancelled'] } };
const not: FieldRule = { kind: 'condition', when: { property: 'v:stage', is: 'oneOf', values: ['v:cancelled'] }, then: { property: 'v:place', is: 'notGiven' } };

const CASES: [string, FieldRule, string, string[], string[]][] = [
  ['at least one', anyOne, 'At least one of phone and location must be given', ['v:place "here"', 'v:place v:p', 'v:phone "1"'], ['v:day "2026-01-01"^^xsd:date']],
  ['exactly one', one, 'Exactly one of phone, location and start must be given', ['v:place v:p', 'v:start "here"'], ['v:place v:p ; v:start "here"', 'v:status v:done']],
  ['at most one', most, 'No more than one of phone and location may be given', ['v:place v:p', 'v:status v:done'], ['v:place v:p ; v:phone "1"']],
  ['at most one of three', most3, 'No more than one of phone, location and start may be given', ['v:start "a"', 'v:status v:done'], ['v:place v:p ; v:start "1"', 'v:place v:p ; v:start "1" ; v:phone "1"']],
  ['when a code', done, 'When status is planned or done, location must be given', ['v:status v:done ; v:place "here"', 'v:status v:cancelled'], ['v:status v:done']],
  ['different from', moved, 'Location must be different from start', ['v:place v:p ; v:start "here"', 'v:place v:p'], ['v:place v:p ; v:start v:p', 'v:place "a" ; v:start "a"']],
  ['the same as', same, 'Location must be the same as start', ['v:place v:p ; v:start v:p'], ['v:place v:p ; v:start "p"', 'v:place v:p']],
  ['when text', online, 'When location is “by phone” or “online”, phone must be given', ['v:place "online" ; v:phone "1"', 'v:place v:p', 'v:place "here"'], ['v:place "online"', 'v:place v:p , "by phone"']],
  ['then codes', stage, 'When phone is given, stage must be planned or done', ['v:phone "1" ; v:stage v:done', 'v:stage "late"'], ['v:phone "1" ; v:stage "late"', 'v:phone "1"', 'v:phone "1" ; v:stage v:done , v:cancelled']],
  ['when not given', never, 'When location is not given, stage must be cancelled', ['v:place "x"', 'v:stage v:cancelled'], ['v:stage v:done', 'v:phone "1"']],
  ['then not given', not, 'When stage is cancelled, location must not be given', ['v:stage v:cancelled', 'v:stage v:done ; v:place v:p'], ['v:stage v:cancelled ; v:place "x"']],
];

describe('rules between fields about a property that takes links or text', () => {
  it.each(CASES)('%s: is kept, said, checked, and leaves no trace', async (_, rule, text, good, bad) => {
    const g0 = base();
    for (const strength of [undefined, 'should', 'may'] as const) {
      const g = apply(g0, add({ ...rule, ...(strength && { strength }), messages: [en('Look again.'), { text: 'Bitte prüfen.', language: 'de' }] }));
      expect(rules(g)).toHaveLength(1);
      expect(rules(g)[0]).toMatchObject({ kind: rule.kind, messages: [en('Look again.'), { text: 'Bitte prüfen.', language: 'de' }], ...(strength && { strength }) });
      if (!strength) expect(said(g)).toEqual([text]);
      const back = await reload(g);
      expect(rules(back)).toEqual(rules(g));
      expect(triples(back)).toEqual(triples(g));
      const logic = await owlReasoner(g);
      expect(logic).toMatchObject({ consistent: true, unsatisfiable: [] });
      expect(logic.profile ?? []).toEqual([]);
      expect(triples(apply(g, off({ ...rule, ...(strength && { strength }) })))).toEqual(triples(g0));
    }
    const g = apply(g0, add(rule));
    const world = 'v:p a v:Place .';
    for (const x of good) expect((await results(g, `${world} v:x a v:Visit ; ${x} .`)).map((r) => r.message), x).toEqual([]);
    for (const x of bad) expect((await results(g, `${world} v:x a v:Visit ; ${x} .`)).map((r) => r.message), x).toContain(text);
    const mild = await results(apply(g0, add({ ...rule, strength: 'should', messages: [en('Look again.')] })), `${world} v:x a v:Visit ; ${bad[0]} .`);
    expect(mild).toContainEqual(expect.objectContaining({ message: 'Look again.', severity: expect.stringMatching(/Warning/) }));
  }, 90_000);

  it('refuses what no data could follow', () => {
    const no = (rule: FieldRule, message: RegExp) => expect(() => apply(base(), add(rule))).toThrow(message);
    no({ kind: 'compare', property: 'v:place', compare: 'lessThan', other: 'v:day' }, /can hold a link or text, which can't be before or after/);
    no({ kind: 'compare', property: 'v:day', compare: 'lessThanOrEquals', other: 'v:place' }, /can hold a link or text/);
    no({ ...online, when: { property: 'v:place', is: 'oneOf', values: ['online'] } }, /or give a datatype such as xsd:string/);
    no({ ...online, when: { property: 'v:place', is: 'oneOf', values: ['5'], datatype: 'xsd:integer' } }, /can't hold a value of the datatype/);
    expect(() => apply(base(), add(anyOne), add({ ...anyOne, strength: 'should' }))).toThrow(/already has this rule as a must/);
  });

  it('changes a message, unless it changed since', () => {
    const g = apply(base(), add({ ...anyOne, messages: [en('One.')] }));
    const set = (messages: RuleMessage[], old: RuleMessage[]): ChangeOp => ({ op: 'updateFieldRule', classIri: 'v:Visit', rule: anyOne, set: { messages }, expect: { messages: old } });
    const g2 = apply(g, set([en('Two.')], [en('One.')]));
    expect(rules(g2)[0].messages).toEqual([en('Two.')]);
    expect(classifyChange(diffOntologies(g, g2), g, g2).level).toBe('patch');
    expect(() => apply(g2, set([en('Three.')], [en('One.')]))).toThrow(/has changed since/);
    expect(triples(apply(g2, set([], [en('Two.')])))).toEqual(triples(apply(base(), add(anyOne))));
  });

  it('follows renames and removals', async () => {
    const g = apply(base(), add(anyOne), add(moved), add(stage));
    const renamed = apply(g, { op: 'renameTerm', iri: E + 'place', newLocalName: 'venue' }, { op: 'renameTerm', iri: E + 'done', newLocalName: 'finished' });
    expect(rules(renamed)).toContainEqual({ kind: 'group', count: 'atLeastOne', properties: [E + 'phone', E + 'venue'] });
    expect(rules(renamed)).toContainEqual({ kind: 'compare', property: E + 'venue', compare: 'disjoint', other: E + 'start' });
    const then = (h: OntologyGraph) => rules(h).flatMap((r) => (r.kind === 'condition' ? r.then.values ?? [] : [])).sort();
    expect(then(renamed)).toEqual([E + 'done', E + 'finished', E + 'planned']);
    const fewer = apply(g, { op: 'removeTerm', iri: E + 'done' }, { op: 'removeTerm', iri: E + 'start' });
    expect(then(fewer)).toEqual([E + 'planned']);
    expect(rules(fewer)).toHaveLength(2);
    expect(() => apply(fewer, { op: 'removeTerm', iri: E + 'planned' })).toThrow(/only value a rule/);
    expect(triples(await reload(apply(fewer, { op: 'removeTerm', iri: E + 'phone' })))).toEqual(triples(apply(fewer, { op: 'removeTerm', iri: E + 'phone' })));
    expect(rules(apply(fewer, { op: 'removeTerm', iri: E + 'phone' }))).toEqual([]);
  });

  it('moves with a property that changes its kind, both ways', () => {
    const link = (iri: string): ChangeOp => ({ op: 'setPropertyKind', iri, kind: 'eitherProperty' });
    const list: FieldRule[] = [{ kind: 'group', count: 'atLeastOne', properties: ['v:phone', 'v:day'] }, { ...done, strength: 'should', messages: [en('Where?')] }, { kind: 'compare', property: 'v:phone', compare: 'disjoint', other: 'v:extra' }];
    const g = apply(base(), { op: 'addDatatypeProperty', localName: 'extra', label: 'extra', definition: 'Another number.', range: [X + 'string'] }, ...list.map((r) => add(r)));
    const both = apply(g, link('v:phone'), link('v:status'));
    expect(rules(both)).toEqual(rules(g));
    // Rules that name it are checks on data now, in one place each.
    expect(both.store.countQuads(null, NS.sh + 'node', null, null)).toBe(3);
    const back = apply(both, { op: 'setPropertyKind', iri: 'v:phone', kind: 'datatypeProperty' }, { op: 'setPropertyKind', iri: 'v:status', kind: 'objectProperty' });
    expect(rules(back)).toEqual(rules(g));
    expect(back.store.countQuads(null, NS.sh + 'node', null, null)).toBe(1);
    const ordered = apply(base(), { op: 'addDatatypeProperty', localName: 'end', label: 'end', definition: 'When it ends.', range: [X + 'date'] }, add({ kind: 'compare', property: 'v:day', compare: 'lessThan', other: 'v:end' }));
    // The property a comparison names second counts too.
    for (const p of ['v:day', 'v:end']) expect(() => apply(ordered, link(p))).toThrow(/a rule on <.*Visit> \(“.*”\) can't be about what .*Change or remove that rule first/);
    expect(() => apply(base(), add(online), { op: 'setPropertyKind', iri: 'v:place', kind: 'objectProperty' })).toThrow(/Change or remove that rule first/);
  });

  it('is graded, compared and found like any other', async () => {
    const g0 = base();
    const g = apply(g0, add(anyOne), add(stage));
    const reasons = (a: OntologyGraph, b: OntologyGraph) => classifyChange(diffOntologies(a, b), a, b).reasons.map((r) => r.rule);
    expect(reasons(g0, g)).toEqual(['field-rule-added', 'field-rule-added']);
    expect(reasons(g, g0)).toEqual(['field-rule-removed', 'field-rule-removed']);
    const advised = apply(g0, add({ ...anyOne, strength: 'may' }));
    expect(classifyChange(diffOntologies(g0, advised), g0, advised).level).toBe('minor');
    const visit = async (h: OntologyGraph) => (await compareGraphs(g0, h)).terms.find((t) => t.iri === E + 'Visit')?.relation;
    expect(await visit(g)).toBe('tightened');
    expect(await visit(apply(g0, add({ ...anyOne, strength: 'should' })))).not.toBe('tightened');
    expect(usedBy(allTerms(g.view()), E + 'place').map((u) => u.iri)).toContain(E + 'Visit');
    expect(lint(g).filter((i) => i.severity === 'error')).toEqual([]);
    expect(JSON.stringify(await toWrapperClasses(g))).toContain('At least one of phone and location must be given');
    expect(await toShaclc(g)).toContain('At least one of phone and location must be given');
  });

  it('can be about a borrowed class and property in a profile, and stays through marking and unmarking it', async () => {
    const g = apply(start(), { op: 'reuseTerm', iri: 'schema:Event', kind: 'class', label: 'Event' }, { op: 'reuseTerm', iri: 'schema:location', kind: 'eitherProperty', label: 'location' }, { op: 'reuseTerm', iri: 'schema:startDate', kind: 'datatypeProperty', label: 'start date' },
      { op: 'setProfile', profile: true }, add({ kind: 'group', count: 'atLeastOne', properties: ['schema:location', 'schema:startDate'] }, 'schema:Event'));
    expect(rules(g, S + 'Event')).toHaveLength(1);
    expect(triples(apply(g, { op: 'setProfile', profile: false }, { op: 'setProfile', profile: true }))).toEqual(triples(g));
    expect(await results(g, `[] a <${S}Event> .`)).toHaveLength(1);
  });
});

describe('datatypes as values of a property that takes links or text', () => {
  const kinds: Restriction = { property: 'v:holds', kind: 'only', oneOf: ['xsd:date', 'xsd:string'] };
  const withHolds = () => apply(base(), { op: 'addEitherProperty', localName: 'holds', label: 'holds', definition: 'What the field holds.', domain: [E + 'Visit'], range: [NS.owl + 'Thing', X + 'string'] });
  it('are kept, checked and taken away without a trace', async () => {
    const g = apply(withHolds(), restrict({ ...kinds, messages: [en('A datatype.')] }));
    const [r] = g.classView(E + 'Visit').restrictions.filter((x) => x.property === E + 'holds');
    expect(r).toMatchObject({ kind: 'only', oneOf: [X + 'date', X + 'string'], messages: [en('A datatype.')] });
    expect(g.store.countQuads(null, D + 'references', null, null)).toBe(0);
    expect(triples(await reload(g))).toEqual(triples(g));
    expect(await owlReasoner(g)).toMatchObject({ consistent: true });
    expect((await owlReasoner(g)).profile ?? []).toEqual([]);
    expect(await results(g, 'v:x a v:Visit ; v:holds xsd:date .')).toEqual([]);
    expect((await results(g, 'v:x a v:Visit ; v:holds xsd:time .')).map((x) => x.message)).toEqual(['A datatype.']);
    expect((await results(g, 'v:x a v:Visit ; v:holds "date" .')).length).toBe(1);
    expect(triples(apply(g, { op: 'removeRestriction', classIri: 'v:Visit', restriction: kinds }))).toEqual(triples(withHolds()));
    expect(() => apply(withHolds(), restrict({ ...kinds, oneOf: ['xsd:dat'] }))).toThrow(/not a datatype that exists/);
    expect(() => apply(withHolds(), restrict({ ...kinds, oneOf: ['xsd:date', 'v:done'] }))).toThrow(/codes or datatypes, not both/);
  });

  it('move with the property when its kind changes', () => {
    const g = apply(base(), { op: 'addObjectProperty', localName: 'holds', label: 'holds', definition: 'What the field holds.', domain: [E + 'Visit'] }, restrict(kinds));
    const both = apply(g, { op: 'setPropertyKind', iri: 'v:holds', kind: 'eitherProperty' });
    const of = (h: OntologyGraph) => h.classView(E + 'Visit').restrictions.filter((x) => x.property === E + 'holds');
    expect(of(both)).toEqual(of(g));
    expect(triples(apply(both, { op: 'setPropertyKind', iri: 'v:holds', kind: 'objectProperty' }))).toEqual(triples(g));
  });
});

describe('the order of a code list in rules', () => {
  it('is the order of the codes a condition or an allowed list names, and changing it changes no rule', async () => {
    const g = apply(base(), add(done), add(stage), restrict({ property: 'v:stage', kind: 'only', oneOf: ['v:cancelled', 'v:done', 'v:planned'] }));
    expect(said(g)).toEqual(expect.arrayContaining(['When status is planned or done, location must be given', 'When phone is given, stage must be planned or done']));
    expect(g.classView(E + 'Visit').restrictions.find((r) => r.oneOf)?.oneOf).toEqual(['planned', 'done', 'cancelled'].map((x) => E + x));
    const turned = apply(g, { op: 'setCodeOrder', scheme: E + 'Status', order: [E + 'done', E + 'planned', E + 'cancelled'] });
    expect(said(turned)).toContain('When status is done or planned, location must be given');
    expect(diffOntologies(g, turned).terms.map((t) => t.iri)).not.toContain(E + 'Visit');
    expect((await compareGraphs(g, turned)).terms.find((t) => t.iri === E + 'Visit')?.relation ?? 'same').toBe('same');
  });
});

describe('a reused term that something here depends on', () => {
  const stop = (iri: string): ChangeOp => ({ op: 'stopReusingTerm', iri });
  const reuse = (iri: string, kind: 'class' | 'objectProperty' | 'datatypeProperty' | 'eitherProperty', range?: string[]): ChangeOp => ({ op: 'reuseTerm', iri, kind, label: iri.split(':')[1], ...(range && { range }) });
  it('is kept while a rule between fields names it, wherever in the rule', () => {
    const g = apply(base(), reuse('schema:startDate', 'datatypeProperty'), reuse('schema:endDate', 'datatypeProperty'), reuse('schema:location', 'eitherProperty'), reuse('schema:email', 'datatypeProperty'));
    const cases: [FieldRule, string[]][] = [
      [{ kind: 'compare', property: 'schema:startDate', compare: 'lessThan', other: 'schema:endDate' }, ['schema:startDate', 'schema:endDate']],
      [{ kind: 'compare', property: 'schema:location', compare: 'disjoint', other: 'schema:email' }, ['schema:location', 'schema:email']],
      [{ kind: 'group', count: 'atLeastOne', properties: ['schema:location', 'schema:email'] }, ['schema:location', 'schema:email']],
      [{ kind: 'group', count: 'exactlyOne', properties: ['schema:startDate', 'schema:email'] }, ['schema:startDate', 'schema:email']],
      [{ kind: 'condition', when: { property: 'schema:email', is: 'given' }, then: { property: 'schema:location', is: 'given' } }, ['schema:email', 'schema:location']],
    ];
    for (const [rule, named] of cases) for (const strength of [undefined, 'should'] as const) {
      const r = { ...rule, ...(strength && { strength }) };
      const ruled = apply(g, add(r));
      for (const iri of named) {
        expect(usesOfReused(ruled, iri.replace('schema:', S)), `${iri} ${JSON.stringify(rule)}`).toEqual([{ iri: E + 'Visit', label: 'visit', via: 'a rule' }]);
        expect(() => apply(ruled, stop(iri))).toThrow(/still used here: “visit” <.*Visit> \(a rule\)\. Change those first/);
      }
      expect(triples(apply(ruled, off(r), ...named.map(stop)))).toEqual(triples(apply(g, ...named.map(stop))));
    }
  });

  it('is kept while a rule or a property that takes links or text needs it', () => {
    const g = apply(base(), reuse('schema:Place', 'class'), reuse('schema:location', 'eitherProperty', ['schema:Place', 'xsd:string']));
    expect(usesOfReused(g, S + 'Place')).toEqual([{ iri: S + 'location', label: 'location', via: 'what its values can be' }]);
    expect(usesOfReused(g, S + 'location')).toEqual([]);
    expect(() => apply(g, stop('schema:Place'))).toThrow(/“location” .*\(what its values can be\)/);
    const ruled = apply(g, restrict({ property: 'schema:location', kind: 'only', anyOf: ['schema:Place', 'xsd:string'] }));
    for (const iri of ['schema:location', 'schema:Place']) expect(() => apply(ruled, stop(iri))).toThrow(/“visit” <.*Visit> \(a rule\)/);
    const back = apply(g, stop('schema:location'), stop('schema:Place'));
    expect(triples(back)).toEqual(triples(base()));
    const placed = apply(g, restrict({ property: 'v:phone', kind: 'min', cardinality: 1 }, 'schema:Place'), stop('schema:location'));
    expect(() => apply(placed, stop('schema:Place'))).toThrow(/what is said about it here \(a rule\)/);
  });
});

describe('who contributed, as a link or a name', () => {
  it('can be data of a class while the credits of terms stay', async () => {
    const g0 = base();
    const g = apply(g0, { op: 'reuseTerm', iri: 'dcterms:contributor', kind: 'eitherProperty', label: 'contributor', range: [NS.owl + 'Thing', 'xsd:string'] },
      restrict({ property: 'dcterms:contributor', kind: 'min', cardinality: 1 }), add({ kind: 'group', count: 'atLeastOne', properties: ['dcterms:contributor', 'v:phone'] }));
    expect(g.view().eitherProperties?.map((p) => p.iri)).toContain(D + 'contributor');
    expect(rules(g)).toHaveLength(1);
    expect(triples(await reload(g))).toEqual(triples(g));
    expect(await owlReasoner(g)).toMatchObject({ consistent: true });
    expect(await results(g, 'v:x a v:Visit ; <http://purl.org/dc/terms/contributor> "Sam" .')).toEqual([]);
    expect(await results(g, 'v:x a v:Visit ; <http://purl.org/dc/terms/contributor> v:sam .')).toEqual([]);
    expect((await results(g, 'v:x a v:Visit .')).length).toBeGreaterThan(0);
    expect(() => apply(g, { op: 'stopReusingTerm', iri: 'dcterms:contributor' })).toThrow(/“visit”/);
    expect(triples(apply(g, off({ kind: 'group', count: 'atLeastOne', properties: ['dcterms:contributor', 'v:phone'] }), { op: 'removeRestriction', classIri: 'v:Visit', restriction: { property: 'dcterms:contributor', kind: 'min', cardinality: 1 } }, { op: 'stopReusingTerm', iri: 'dcterms:contributor' }))).toEqual(triples(g0));
  });

  it('can be a link in a rule between fields', () => {
    const g = apply(base(), { op: 'reuseTerm', iri: 'dcterms:contributor', kind: 'objectProperty', label: 'contributor' }, { op: 'reuseTerm', iri: 'schema:author', kind: 'objectProperty', label: 'author' },
      add({ kind: 'compare', property: 'schema:author', compare: 'disjoint', other: 'dcterms:contributor' }));
    expect(() => apply(g, { op: 'stopReusingTerm', iri: 'dcterms:contributor' })).toThrow(/“visit” .*\(a rule\)/);
    expect(rules(g)).toHaveLength(1);
  });
});

/** One ontology with all of them. */
const everything = () => apply(base(),
  { op: 'reuseTerm', iri: 'dcterms:contributor', kind: 'objectProperty', label: 'contributor' },
  { op: 'reuseTerm', iri: 'schema:location', kind: 'eitherProperty', label: 'venue', range: ['v:Place', 'xsd:string'] },
  { op: 'addObjectProperty', localName: 'holds', label: 'holds', definition: 'The kind of value.', domain: [E + 'Visit'] },
  ...CASES.map(([, rule], i) => add({ ...rule, ...(i % 3 === 1 && { strength: 'should' as const }), ...(i % 2 && { messages: [en(`Message ${i}`)] }) }, 'v:Place')),
  add({ kind: 'compare', property: 'dcterms:contributor', compare: 'disjoint', other: 'v:status' }),
  add({ ...done, strength: 'should' }),
  restrict({ property: 'v:holds', kind: 'only', oneOf: ['xsd:date', 'xsd:string'] }),
  restrict({ property: 'schema:location', kind: 'only', anyOf: ['v:Place', 'xsd:string'], messages: [en('A place.')] }),
  restrict({ property: 'v:status', kind: 'only', oneOf: ['v:cancelled', 'v:planned'], messages: [en('Not done.')] }),
  { op: 'setMetadata', set: { licenseStatus: 'unknown' } });

describe('all of them in one ontology', () => {
  it('comes back the same from every format that is read, and stays inside OWL 2 DL', async () => {
    const g = everything();
    const logic = await owlReasoner(g);
    expect(logic).toMatchObject({ consistent: true, unsatisfiable: [] });
    expect(logic.profile ?? []).toEqual([]);
    for (const format of ['turtle', 'rdfxml'] as const) {
      const back = (await importOntology(await serialize(g, format as never), { format } as never)).graph;
      for (const c of ['Visit', 'Place']) expect(back.classView(E + c), format).toEqual(g.classView(E + c));
      expect(back.conceptSchemeView(E + 'Status').codeOrder).toEqual(g.conceptSchemeView(E + 'Status').codeOrder);
    }
    expect(lint(g).filter((i) => i.severity === 'error')).toEqual([]);
  }, 60_000);

  it('comes back from LinkML with every rule', async () => {
    const g = everything();
    const back = await fromLinkML(toLinkML(g));
    for (const c of ['Visit', 'Place']) {
      // LinkML's enumerations come back as classes of individuals, which have no order.
      const plain = (x: unknown): unknown => (Array.isArray(x) ? x.map(plain).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).sort().map(([k, v]) => [k, plain(v)])) : x);
      expect(plain(rules(back, E + c))).toEqual(plain(rules(g, E + c)));
      const key = (r: Restriction) => JSON.stringify(plain(r));
      expect(back.classView(E + c).restrictions.map(key).sort()).toEqual(expect.arrayContaining(g.classView(E + c).restrictions.map(key)));
    }
    expect(back.metadata()).toMatchObject({ licenseStatus: 'unknown' });
    expect(back.view().eitherProperties?.map((p) => p.iri)).toEqual(g.view().eitherProperties?.map((p) => p.iri));
  });

  it('says that a schema without a licence has none', async () => {
    // Used to go wrong: such a schema was read as CC BY 4.0, a licence that nobody had given it.
    const none = await fromLinkML('id: https://example.org/plain\nname: plain\nclasses:\n  Thing:\n    description: Anything.\n');
    expect(none.metadata().license).toBeUndefined();
    expect(none.metadata().licenseStatus).toBe('none');
    const cc0 = await fromLinkML('id: https://example.org/plain\nname: plain\nlicense: https://creativecommons.org/publicdomain/zero/1.0/\nclasses:\n  Thing:\n    description: Anything.\n');
    expect(cc0.metadata()).toMatchObject({ license: 'https://creativecommons.org/publicdomain/zero/1.0/' });
    expect(cc0.metadata().licenseStatus).toBeUndefined();
  });
});

describe('a name in data that is spelt wrong', () => {
  // Used to go wrong: v:Plcae used as a class was met with "Did you mean v:place?", a property.
  it('is met with a class where a class is needed, and a property where a property is', async () => {
    const g = base();
    const say = async (data: string) => checkTerms(g, await parseData(`@prefix v: <${E}> .\n${data}`, 'turtle')).map((i) => i.message);
    expect(await say('v:x a v:Plcae .')).toEqual([expect.stringMatching(/used as a class .*Did you mean v:Place\?$/)]);
    expect(await say('v:x v:plcae "x" .')).toEqual([expect.stringMatching(/used as a property .*Did you mean v:place\?$/)]);
    expect((await say('v:x a v:phon .'))[0]).not.toMatch(/Did you mean/);
  });
});
