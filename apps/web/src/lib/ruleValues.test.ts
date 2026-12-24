import { describe, expect, it } from 'vitest';
import type { OntologyView, Restriction } from '@concord/core/types';
import { canChange } from '../components/ClassRules';
import { datatypeOf, exactProblem, listsProperties, lookOf, patternOf } from '../components/RuleValues';
import { describeOp, restrictionText, ruleNotes } from './ontology';
import { adviceText } from './ontologyModel';
import { ShapesIndex, describeFindings, displayPrefixes } from './shaclFindings';
import { parseTurtle } from './turtleDoc';

const I = (x: string) => `https://e.org/#${x}`;
const label = (iri: string) => iri.replace(/^.*[#/]/, '');
const count: Restriction = { property: I('type'), kind: 'max', cardinality: 1, oneOf: [I('home'), I('let')] };

describe('rules about the values themselves, in words', () => {
  it('says how addresses look, and what a number counts', () => {
    expect(ruleNotes({ nodeKind: 'iri', addressPattern: '^https?://' })).toEqual(['Each web address must start with “http://” or “https://”']);
    expect(restrictionText(count, label)).toBe('type max 1 of home, let');
    expect(restrictionText({ property: I('type'), kind: 'exactly', cardinality: 1, filler: I('Purpose') }, label)).toBe('type exactly 1 Purpose');
    expect(adviceText({ ...count, strength: 'should' }, label)).toBe('Should: at most 1 of home, let');
    expect(adviceText({ property: I('proof'), kind: 'max', cardinality: 1, strength: 'should', nodeKind: 'iri', addressPattern: '^https://' }, label)).toMatch(/each web address has to start with “https:\/\/”$/);
    const op = (set: Parameters<typeof ruleNotes>[0]) => describeOp({ op: 'updateRestriction', classIri: I('Loan'), restriction: count, set }, label).lines.join(' | ');
    expect(op({ addressPattern: '^https://' })).toContain('start with “https://”');
    expect(op({ addressPattern: null })).toMatch(/no longer have to look/);
  });

  it('keeps a pattern as it was written while it says the same', () => {
    const look = lookOf('^https?://');
    expect(look).toMatchObject({ how: 'starts', text: 'http://\nhttps://' });
    expect(patternOf(look)).toEqual({ pattern: '^https?://' });
    expect(patternOf({ ...look, text: 'https://' })).toEqual({ pattern: '^https://' });
    expect(patternOf({ how: 'starts', text: 'nothing here' }).problem).toBeTruthy();
    // Without its https://, no address would start this way, so the rule would refuse all data.
    for (const text of ['example.org', 'www.example.org/', 'example']) expect(patternOf({ how: 'starts', text }).problem, text).toMatch(/very beginning/);
    for (const text of ['http', 'https:', 'urn:isbn:']) expect(patternOf({ how: 'starts', text }).problem, text).toBeUndefined();
    expect(patternOf({ how: 'starts', text: '' }).problem).toMatch(/Write how/);
    expect(patternOf(lookOf('#it$'))).toEqual({ pattern: '#it$' });
    expect(patternOf(lookOf())).toEqual({});
  });

  it('knows which rules name codes or properties, and what a property holds', () => {
    const v = {
      conceptSchemes: [{ iri: I('Use') }], concepts: ['home', 'let'].map((c) => ({ iri: I(c), inScheme: [I('Use')] })), objectProperties: [{ iri: I('type') }],
      datatypeProperties: [{ iri: I('demo'), range: [I('YesNo')] }], datatypes: [{ iri: I('YesNo'), base: 'http://www.w3.org/2001/XMLSchema#boolean' }],
    } as unknown as OntologyView;
    expect(canChange(count, v)).toBe(true);
    const props: Restriction = { property: I('type'), kind: 'only', oneOf: [I('demo'), I('type')] };
    expect([listsProperties(props, v), listsProperties(count, v), canChange(props, v)]).toEqual([true, false, true]);
    expect(datatypeOf(I('demo'), v)).toBe('http://www.w3.org/2001/XMLSchema#boolean');
  });
});

describe('one exact value', () => {
  it('is refused in the form when the property can’t hold it', () => {
    const holds = (type: string, more: object = {}) => ({ datatypeProperties: [{ iri: I('p'), range: [`http://www.w3.org/2001/XMLSchema#${type}`] }], ...more }) as unknown as OntologyView;
    const problem = (type: string, value: string) => exactProblem(I('p'), holds(type), value);
    expect(problem('date', 'soon')).toMatch(/date such as 2026-01-31/);
    expect(problem('date', '2026-02-30')).toMatch(/date such as/);
    expect(problem('dateTime', '2026-01-31')).toMatch(/date and time such as/);
    expect(problem('integer', '4.5')).toBe('The value must be a whole number.');
    expect(problem('decimal', 'four')).toMatch(/plain number/);
    for (const [type, value] of [['date', '2024-02-29'], ['dateTime', '2026-01-31T09:30:00Z'], ['integer', ' 4 '], ['string', 'soon'], ['date', '']]) expect(problem(type, value), value).toBeUndefined();
  });
});

describe('what is wrong with data, in words', () => {
  const SH = 'http://www.w3.org/ns/shacl#';
  const text = '@prefix e: <https://e.org/#> .\n<https://d.example/1> a e:Loan ; e:type e:home, e:let ; e:proof <urn:x:1> .';
  const doc = parseTurtle(text);
  const find = (component: string, path: string, value: string | null, shapes: string, message: string | null = null) => describeFindings(
    [{ focusNode: '<https://d.example/1>', path: `<${I(path)}>`, value, severity: `${SH}Violation`, sourceConstraintComponent: `${SH}${component}ConstraintComponent`, message }],
    { doc, text, prefixes: displayPrefixes(doc, {}), shapes: new ShapesIndex(`@prefix sh: <${SH}> . @prefix e: <https://e.org/#> . e:S a sh:NodeShape ; sh:targetClass e:Loan ; sh:property ${shapes} .`) } as never)[0].text;
  it('says it for an address, an exact value and a count', () => {
    expect(find('Pattern', 'proof', '<urn:x:1>', '[ sh:path e:proof ; sh:pattern "^https://" ]')).toBe('The web address <urn:x:1> has to start with “https://”');
    expect(find('HasValue', 'demo', null, '[ sh:path e:demo ; sh:hasValue true ]')).toMatch(/must have the value true for e:demo$/);
    const counts = '[ sh:path e:type ; sh:qualifiedMaxCount 1 ; sh:qualifiedValueShape [ sh:in ( e:home e:let ) ] ]';
    expect(find('QualifiedMaxCount', 'type', null, counts)).toMatch(/allows at most 1 e:type from e:home and e:let$/);
    const two = `${counts}, [ sh:path e:type ; sh:qualifiedMaxCount 1 ; sh:message "One purpose." ; sh:qualifiedValueShape [ sh:in ( e:buy ) ] ]`;
    expect(find('QualifiedMaxCount', 'type', null, two)).toMatch(/too many values of one kind for e:type$/);
    expect(find('QualifiedMaxCount', 'type', null, two, 'One purpose.')).toMatch(/from e:buy. “One purpose.”$/);
  });
});
