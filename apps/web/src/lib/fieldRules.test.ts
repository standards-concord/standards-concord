import { describe, expect, it } from 'vitest';
import type { FieldRule, OntologyView } from '@concord/core/types';
import { cannotCompare, holdsOne, isComplete, kindOf, linkGroups, linkedGroups, propertyGroups, typeChoices, valueChoices, writtenProblem } from './fieldRuleChoices';
import { describeOp, makeLabeler } from './ontology';
import { ShapesIndex, describeFindings, displayPrefixes } from './shaclFindings';
import { parseTurtle } from './turtleDoc';

/** Rules between properties (docs/rules-between-fields.md) in the form, in change requests and in data checks. */

const E = 'https://example.org/loans#';
const X = 'http://www.w3.org/2001/XMLSchema#';
const property = (name: string, range: string[], domain = [E + 'Loan'], more = {}) => ({ iri: E + name, label: name, kind: 'datatypeProperty', domain, range, superProperties: [], characteristics: [], ...more });
const cls = (name: string, superClasses: string[] = []) => ({ iri: E + name, label: name, kind: 'class', superClasses, restrictions: [], equivalentClasses: [], disjointWith: [] });
const view = {
  prefixes: { v: E }, metadata: {}, annotationProperties: [], individuals: [{ iri: E + 'home', label: 'home', kind: 'individual', types: [], facts: {} }],
  classes: [cls('Agreement'), cls('Loan', [E + 'Agreement']), cls('Shop')],
  datatypeProperties: [property('start date', [X + 'date']), property('ends', [X + 'date']), property('age', [E + 'Age']), property('size', [E + 'Size']), property('open', [X + 'boolean']), property('name', [], [E + 'Agreement']), property('sign', [X + 'string'], [E + 'Shop']), property('old', [X + 'string'], undefined, { deprecated: true })],
  objectProperties: [{ ...property('status', []), kind: 'objectProperty', codeList: E + 'Status' }, { ...property('about', []), kind: 'objectProperty' }],
  datatypes: [{ iri: E + 'Age', kind: 'datatype', base: X + 'integer' }, { iri: E + 'Size', kind: 'datatype', base: X + 'string', values: ['S', 'M'] }],
  conceptSchemes: [{ iri: E + 'Status', label: 'status', kind: 'conceptScheme' }],
  concepts: [['closed', 'Status'], ['lapsed', 'Status'], ['red', 'Colour']].map(([n, list]) => ({ iri: E + n, label: n, kind: 'concept', inScheme: [E + list], broader: [], deprecated: n === 'lapsed' })),
} as unknown as OntologyView;
const label = makeLabeler(view);

describe('what the form offers', () => {
  it('puts the properties of the class and of broader ones first, and leaves out deprecated ones', () => {
    const { own, other } = propertyGroups(view, E + 'Loan', label);
    expect(own).toContain(E + 'name');
    expect(own).not.toContain(E + 'old');
    expect(other).toEqual([E + 'sign']);
  });
  it('offers the links that lead to records, and the properties of the record at the other end first', () => {
    const v = { ...view, objectProperties: [...view.objectProperties, { ...property('shop', [E + 'Shop']), kind: 'objectProperty' }] } as OntologyView;
    // A property with a code list leads to codes.
    expect(linkGroups(v, E + 'Loan', label)).toEqual({ own: [E + 'about', E + 'shop'], other: [] });
    const loan = v.classes[1];
    expect(linkedGroups(v, loan, E + 'shop', label).own).toEqual([E + 'sign']);
    expect(linkedGroups(v, loan, E + 'shop', label).other).toContain(E + 'ends');
    // Nothing says where this one leads, unless a rule of the class does.
    expect(linkedGroups(v, loan, E + 'about', label).own).toEqual([]);
    const ruled = { ...loan, restrictions: [{ property: E + 'about', kind: 'only', filler: E + 'Shop' }] } as typeof loan;
    expect(linkedGroups(v, ruled, E + 'about', label).own).toEqual([E + 'sign']);
    const compare = { kind: 'compare', property: E + 'ends', compare: 'lessThan', other: E + 'ends' } as const;
    expect([isComplete(compare), isComplete({ ...compare, link: E + 'about' })]).toEqual([false, true]);
    expect([[], ['a']].map((values) => isComplete({ kind: 'linked', link: E + 'shop', property: E + 'sign', values }))).toEqual([false, true]);
  });
  it('knows what can be compared', () => {
    expect(kindOf(view, E + 'age')).toEqual({ iri: E + 'age', link: false, datatype: X + 'integer' });
    expect(cannotCompare(view, 'lessThan', E + 'start date', E + 'ends')).toBe(false);
    expect(cannotCompare(view, 'lessThan', E + 'start date', E + 'age')).toBe(true);
    expect(cannotCompare(view, 'equals', E + 'status', E + 'about')).toBe(false);
  });
  it('gives values to tick where the ontology lists them, and keeps those a rule has already', () => {
    const values = (p: string, kept?: string[]) => valueChoices(view, E + p, label, kept)?.map((c) => c.value);
    expect(values('status')).toEqual([E + 'closed']);
    expect(values('status', [E + 'lapsed'])).toEqual([E + 'closed', E + 'lapsed']);
    expect(values('about')).toEqual([E + 'closed', E + 'home', E + 'red']);
    expect(values('size')).toEqual(['S', 'M']);
    expect(values('open')).toEqual(['true', 'false']);
    expect(values('ends')).toBeUndefined();
    expect(writtenProblem('soon', X + 'date')).toMatch(/isn’t a date such as/);
    expect(writtenProblem('4.5', X + 'integer')).toMatch(/whole number/);
    expect(writtenProblem('2026-02-28', X + 'date')).toBeUndefined();
  });
  it('offers properties that take links or text, with codes in the order of their list or text to write', () => {
    const code = (n: string, order: number) => ({ iri: E + n, label: n, kind: 'concept', inScheme: [E + 'Stage'], broader: [], order });
    const both = {
      ...view, individuals: [], concepts: [code('early', 2), code('late', 1)],
      objectProperties: [{ ...property('stage', []), kind: 'objectProperty', codeList: E + 'Stage' }],
      eitherProperties: [{ ...property('place', ['http://www.w3.org/2002/07/owl#Thing', X + 'string']), kind: 'eitherProperty' }, { ...property('from', [E + 'Shop', X + 'date'], [E + 'Shop']), kind: 'eitherProperty' }],
    } as unknown as OntologyView;
    expect(propertyGroups(both, E + 'Loan', label)).toMatchObject({ own: expect.arrayContaining([E + 'place']), other: expect.arrayContaining([E + 'from']) });
    expect(kindOf(both, E + 'place')).toMatchObject({ link: true, either: [X + 'string'] });
    expect(kindOf(both, E + 'place', X + 'string')).toMatchObject({ link: false, datatype: X + 'string' });
    expect(cannotCompare(both, 'lessThan', E + 'from', E + 'ends')).toBe(true);
    expect(cannotCompare(both, 'disjoint', E + 'place', E + 'from')).toBe(false);
    expect(cannotCompare(both, 'disjoint', E + 'place', E + 'stage')).toBe(false);
    expect(valueChoices(both, E + 'place', label)?.map((c) => c.value).sort()).toEqual([E + 'early', E + 'late']);
    expect(valueChoices(both, E + 'place', label, [], X + 'string')).toBeUndefined();
    expect(valueChoices(both, E + 'stage', label)?.map((c) => c.value)).toEqual([E + 'late', E + 'early']);
  });
  it('knows when a rule is filled in', () => {
    expect(isComplete({ kind: 'compare', property: E + 'a', compare: 'lessThan', other: E + 'a' })).toBe(false);
    expect(isComplete({ kind: 'group', count: 'atLeastOne', properties: [E + 'a'] })).toBe(false);
    expect(isComplete({ kind: 'condition', when: { property: E + 'a', is: 'oneOf', values: [] }, then: { property: E + 'b', is: 'given' } })).toBe(false);
    expect(isComplete({ kind: 'condition', when: { property: E + 'a', is: 'given' }, then: { property: E + 'b', is: 'given' } })).toBe(true);
    const pair = (is: 'oneOf' | 'includes' | 'excludes', ...values: string[]): FieldRule => ({ kind: 'condition', when: { property: E + 'a', is: 'oneOf', values: ['x'] }, then: { property: E + 'a', is, values } });
    expect([pair('includes', 'y'), pair('excludes', 'y'), pair('oneOf', 'y'), pair('includes', 'x', 'y'), pair('includes')].map(isComplete)).toEqual([true, true, false, false, false]);
    // One number written in two ways is one value.
    const size = (is: 'oneOf' | 'includes', v: string) => ({ property: E + 'n', is, values: [v], datatype: 'http://www.w3.org/2001/XMLSchema#integer' });
    expect(isComplete({ kind: 'condition', when: size('oneOf', '5'), then: size('includes', '05') })).toBe(false);
    expect([['a'], []].map((types) => isComplete({ kind: 'types', is: 'includes', types }))).toEqual([true, false]);
  });
  it('offers other classes as types, and knows which properties hold only one value', () => {
    expect(typeChoices(view, E + 'Loan', label, [E + 'Gone']).map((c) => c.value).sort()).toEqual([E + 'Agreement', E + 'Gone', E + 'Shop']);
    const loan = view.classes[1];
    const once = { ...loan, restrictions: [{ property: E + 'status', kind: 'max' as const, cardinality: 1 }] };
    expect([holdsOne(view, loan, E + 'status'), holdsOne(view, once, E + 'status'), holdsOne(view, once, E + 'about')]).toEqual([false, true, false]);
  });
});

it('says a rule in words in a change request, by the kind of values its properties have', () => {
  const rule: FieldRule = { kind: 'compare', property: E + 'start date', compare: 'lessThan', other: E + 'ends', messages: [{ text: 'End later.', language: 'en' }] };
  expect(describeOp({ op: 'addFieldRule', classIri: E + 'Loan', rule }, label)).toEqual({ verb: 'Add rule to', tone: 'add', title: 'Loan', lines: ['Start date must be before ends', 'Message: “End later.”'] });
  expect(describeOp({ op: 'updateFieldRule', classIri: E + 'Loan', rule, set: { messages: [] } }, label).lines).toEqual(['Start date must be before ends', 'No message of its own']);
  expect(describeOp({ op: 'addFieldRule', classIri: E + 'Loan', rule }, (iri) => iri.slice(E.length)).lines[0]).toBe('Start date must be before (or less than) ends');
});

it('explains a broken rule with its own message and what the rule says', () => {
  const shapes = `@prefix sh: <http://www.w3.org/ns/shacl#> . @prefix v: <${E}> .
v:LoanShape a sh:NodeShape ; sh:property [ sh:path v:start ; sh:lessThan v:end ; sh:message "End later."@en ; sh:description "Start must be before end"@en ] .
v:Reach a sh:NodeShape ; sh:or ( [ sh:path v:a ; sh:minCount 1 ] ) ; sh:message "At least one of a and b must be given"@en ; sh:description "At least one of a and b must be given"@en .`;
  const text = `@prefix v: <${E}> .\nv:x v:start 5 ; v:end 4 .`;
  const doc = parseTurtle(text);
  const raw = (kind: string, message: string, more = {}) => ({ focusNode: `<${E}x>`, path: null, value: `<${E}x>`, severity: 'http://www.w3.org/ns/shacl#Violation', sourceConstraintComponent: `http://www.w3.org/ns/shacl#${kind}ConstraintComponent`, message, ...more });
  const [reach, order] = describeFindings([raw('LessThan', 'End later.', { path: `<${E}start>`, value: '"5"^^<http://www.w3.org/2001/XMLSchema#integer>' }), raw('Or', 'At least one of a and b must be given')],
    { doc, text, prefixes: displayPrefixes(doc), shapes: new ShapesIndex(shapes) });
  expect(order).toMatchObject({ parts: ['Start must be before end'], message: 'End later.', at: { line: 2 } });
  expect(reach).toMatchObject({ focus: 'v:x', parts: ['At least one of a and b must be given'], at: { line: 2 } });
  expect(reach.message).toBeUndefined();
});

describe('a rule that an agent wrote with prefixed names', () => {
  // It used to read "Start must be before (or less than) end", as only whole addresses were looked up.
  it('has the names and the words that the ontology gives its terms', () => {
    const terms = { ...view, datatypeProperties: [{ ...property('start', [X + 'date']), label: 'start date' }, { ...property('end', [X + 'date']), label: 'end date' }] } as unknown as OntologyView;
    const said = (rule: FieldRule, classIri = 'v:Loan') => describeOp({ op: 'addFieldRule', classIri, rule }, makeLabeler(terms)).lines[0];
    expect(said({ kind: 'compare', property: 'v:start', compare: 'lessThan', other: 'v:end' })).toBe('Start date must be before end date');
    expect(said({ kind: 'group', count: 'atLeastOne', properties: ['rdfs:label', 'v:start'] })).toBe('At least one of label and start date must be given');
    expect(makeLabeler(terms)('xsd:string')).toBe('String');
  });
});

describe('a finding about a linked record', () => {
  it('is placed at the value of that record, and names the link and the property', () => {
    const text = '@prefix v: <urn:v#> .\nv:a a v:Purchase ; v:appraisal v:b .\nv:b v:done "late" .\nv:c v:done "late" .';
    const [found] = describeFindings([{ focusNode: '<urn:v#a>', path: '( <urn:v#appraisal> <urn:v#done> )', value: '"late"', severity: 'Violation', sourceConstraintComponent: 'http://www.w3.org/ns/shacl#InConstraintComponent', message: 'Do it in time.' } as never], { doc: parseTurtle(text), text, prefixes: [['v', 'urn:v#']] });
    expect(found.path).toBe('v:appraisal → v:done');
    expect(found.ranges.map((r) => [text.slice(r.from, r.to), text.slice(0, r.from).split('\n').length])).toEqual([['"late"', 3]]);
    expect(found.text).toContain('Do it in time.');
  });
});
