import { describe, expect, it } from 'vitest';
import {
  OntologyGraph, applyChangeOps, checkData, classifyChange, deriveShapes, diffOntologies, fromLinkML, owlReasoner, prepareOntology, serialize, toKGCL, toLinkML, toShacl, toShaclc,
} from '../src/index.js';
import { addressPatternProblem, addressPatternText, startProblem, startsOf, startsWithPattern } from '../src/addressPatterns.js';
import type { ChangeOp, ClassView, Restriction } from '../src/types.js';

/** What a rule asks of the values themselves: how an address looks, one exact value, how many come from a code list, and codes that are properties. */

const ns = 'https://example.org/loans#';
const I = (local: string) => ns + local;
const HTTP = '^https?://';
const add = (restriction: Restriction, cls = 'Loan'): ChangeOp => ({ op: 'addRestriction', classIri: I(cls), restriction });
const remove = (restriction: Restriction, cls = 'Loan'): ChangeOp => ({ op: 'removeRestriction', classIri: I(cls), restriction });
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops).graph;
const rules = (g: OntologyGraph, cls = 'Loan') => (g.term(I(cls)) as ClassView).restrictions;
const change = (g: OntologyGraph, ...ops: ChangeOp[]) => {
  const after = apply(g, ...ops);
  const diff = diffOntologies(g, after);
  const c = classifyChange(diff, g, after);
  return { diff, level: c.level, text: c.reasons.map((r) => r.message).join('\n') };
};
const code = (localName: string, scheme: string): ChangeOp => ({ op: 'addConcept', scheme: I(scheme), localName, label: localName, definition: `The code ${localName}.` });

const loans = () => apply(OntologyGraph.empty({ iri: 'https://example.org/loans', namespace: ns, prefix: 'l', title: 'Loans', description: 'Loans and what they are for' }),
  ...['Purpose', 'Occupancy'].map((localName): ChangeOp => ({ op: 'addConceptScheme', localName, label: localName, definition: `The list ${localName}.` })),
  code('buy', 'Purpose'), code('refinance', 'Purpose'), code('home', 'Occupancy'), code('let', 'Occupancy'),
  { op: 'addClass', localName: 'Loan', label: 'loan', definition: 'Money lent.' },
  { op: 'addObjectProperty', localName: 'type', label: 'type', definition: 'What the loan is for and how the home is used.' },
  { op: 'addObjectProperty', localName: 'proof', label: 'proof', definition: 'A page that shows it.' },
  { op: 'addObjectProperty', localName: 'checked', label: 'checked', definition: 'Which property was checked.' },
  { op: 'addEitherProperty', localName: 'source', label: 'source', definition: 'Where it came from.', range: ['owl:Thing', 'xsd:string'] },
  ...([['demo', 'boolean'], ['term', 'integer'], ['started', 'date'], ['note', 'string'], ['rate', 'decimal']] as const).map(([localName, d]): ChangeOp => ({ op: 'addDatatypeProperty', localName, label: localName, definition: `The ${localName}.`, range: [`xsd:${d}`] })));

const verdict = async (g: OntologyGraph, turtle: string) => {
  const prepared = await prepareOntology(g, await toShacl(g));
  return (await checkData(prepared, `@prefix l: <${ns}> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . <https://data.example/1> a l:Loan ; ${turtle} .`, 'turtle', { baseIRI: 'https://data.example/', maxTriples: 100 })).valid;
};
const roundTrips = async (g: OntologyGraph) => {
  for (const format of ['turtle', 'rdfxml', 'jsonld', 'ntriples'] as const) {
    const back = await OntologyGraph.parse(await serialize(g, format), format);
    expect(diffOntologies(g, back).terms, format).toEqual([]);
    expect(rules(back), format).toEqual(rules(g));
    expect(await toShacl(back), format).toBe(await toShacl(g));
  }
  expect(rules(await fromLinkML(await toLinkML(g))), 'linkml').toEqual(rules(g));
};

describe('how a web address has to look', () => {
  const rule: Restriction = { property: I('proof'), kind: 'max', cardinality: 1, addressPattern: HTTP };
  const g = apply(loans(), add(rule));

  it('writes starts as patterns and reads them back as starts', () => {
    expect(startsWithPattern(['https://a.example/?x'])).toBe('^https://a\\.example/\\?x');
    for (const starts of [['https://'], ['https://a.example/', 'urn:x:'], ['https://a.example/?q=(1)']]) expect(startsOf(startsWithPattern(starts))).toEqual(starts);
    expect(addressPatternText(HTTP)).toBe('start with “http://” or “https://”');
    for (const p of ['https://', '^https://.*', '^https://[ab]', '^(a|)', '^a\\d', '^a$']) expect(startsOf(p), p).toBeUndefined();
    expect(addressPatternText('^https://.*#it$')).toBe('match the pattern ^https://.*#it$');
  });

  it('says what is wrong with a start or a pattern', () => {
    expect(startProblem('https://')).toBeUndefined();
    expect(startProblem(' ')).toMatch(/Write how/);
    expect(startProblem('https://a b')).toMatch(/spaces/);
    expect(startProblem('//a.example')).toMatch(/whole address/);
    expect(startProblem(`https://${'a'.repeat(300)}`)).toMatch(/200/);
    for (const p of [HTTP, '^https://[a-z]+\\.example/', '#it$', '^(https://a/|https://b/)$']) expect(addressPatternProblem(p), p).toBeUndefined();
    expect(addressPatternProblem('^a|b$')).toMatch(/brackets/);
    expect(addressPatternProblem('a^b')).toMatch(/only at the very start/);
    expect(addressPatternProblem('(a')).toBeTruthy();
  });

  it('is kept beside the rule, needs an address, and round trips', async () => {
    expect(rules(g)).toEqual([{ ...rule, nodeKind: 'iri' }]);
    expect((await g.toTurtle()).replace(/\s+/g, ' ')).toContain('sh:pattern "^https?://"');
    await roundTrips(g);
    expect(await toShaclc(g)).toContain('pattern="^https?://"');
    expect(await serialize(g, 'manchester')).toContain('sh:pattern "^https?://"');
    expect(toKGCL([add(rule)], g.prefixes).join()).toContain("https");
    expect(await apply(g, remove({ property: I('proof'), kind: 'max', cardinality: 1 })).toTurtle()).toBe(await loans().toTurtle());
  });

  it('holds data to it, nameless things included', async () => {
    expect(await verdict(g, 'l:proof <https://a.example/x>')).toBe(true);
    expect(await verdict(g, 'l:demo true')).toBe(true);
    expect(await verdict(g, 'l:proof <urn:x:1>')).toBe(false);
    expect(await verdict(g, 'l:proof [ l:note "x" ]')).toBe(false);
    const advice = apply(loans(), add({ ...rule, strength: 'should' }));
    expect(await toShacl(advice)).toMatch(/sh:pattern/);
    expect(await verdict(advice, 'l:proof <urn:x:1>')).toBe(true);
  });

  it('is refused where there is no address, or where text would be held to it', () => {
    const on = (property: string, extra: Partial<Restriction> = {}) => () => apply(loans(), add({ ...rule, property: I(property), ...extra }));
    expect(on('note')).toThrow(/plain values/);
    expect(on('source')).toThrow(/links or text/);
    expect(on('proof', { addressPattern: '(' })).toThrow(/can't use the pattern/);
    expect(on('proof', { addressPattern: '' })).toThrow(/Write a pattern/);
  });

  it('is changed and cleared on its own, and notices that someone else changed it', () => {
    const bare = { property: I('proof'), kind: 'max' as const, cardinality: 1 };
    const set = (from: OntologyGraph, s: Extract<ChangeOp, { op: 'updateRestriction' }>['set'], expected?: Extract<ChangeOp, { op: 'updateRestriction' }>['expect']) => apply(from, { op: 'updateRestriction', classIri: I('Loan'), restriction: bare, set: s, ...(expected && { expect: expected }) });
    expect(rules(set(apply(loans(), add(bare)), { addressPattern: '^https://' }))).toEqual([{ ...bare, nodeKind: 'iri', addressPattern: '^https://' }]);
    expect(rules(set(g, { addressPattern: null }))).toEqual([{ ...bare, nodeKind: 'iri' }]);
    expect(rules(set(g, { nodeKind: null }))).toEqual([bare]);
    expect(rules(set(g, { messages: [{ text: 'Use a web page.' }] }))[0].addressPattern).toBe(HTTP);
    expect(() => set(g, { nodeKind: null, addressPattern: HTTP })).toThrow(/needs nodeKind/);
    expect(() => set(g, { addressPattern: '^https://' }, { addressPattern: '^ftp://' })).toThrow(/has changed since/);
    expect(() => set(g, { addressPattern: '^https://' }, { addressPattern: null })).toThrow(/has changed since/);
    expect(rules(set(g, { addressPattern: '^https://' }, { addressPattern: HTTP }))[0].addressPattern).toBe('^https://');
  });

  it('is a major change to ask for as a must, and says so in words', () => {
    const bare = apply(loans(), add({ property: I('proof'), kind: 'max', cardinality: 1, nodeKind: 'iri' }));
    const c = change(bare, { op: 'updateRestriction', classIri: I('Loan'), restriction: { property: I('proof'), kind: 'max', cardinality: 1 }, set: { addressPattern: HTTP } });
    expect(c.level).toBe('major');
    expect(c.text).toContain('start with “http://” or “https://”');
  });

  it('leaves a pattern it does not know the meaning of in the file', async () => {
    const text = (await g.toTurtle()).replace(/sh:nodeKind sh:IRI\s*;?/, '');
    const back = await OntologyGraph.fromTurtle(text);
    expect(rules(back)[0].addressPattern).toBeUndefined();
    expect(await back.toTurtle()).toContain('^https?://');
  });
});

describe('one exact value', () => {
  // The value was written as text whatever the property holds, which no true, 5 or date ever equals.
  it.each([['demo', 'yes', 'true', 'true'], ['demo', '0', 'false', 'false'], ['term', '30', '30', '30'], ['started', '2026-01-31', '2026-01-31', '"2026-01-31"^^xsd:date'], ['note', 'yes', 'yes', '"yes"']])('of %s is written with its datatype', async (property, given, value, turtle) => {
    const g = apply(loans(), add({ property: I(property), kind: 'value', literal: given }));
    expect(rules(g)).toEqual([{ property: I(property), kind: 'value', literal: value }]);
    expect((await g.toTurtle()).replace(/\s+/g, ' ')).toContain(`owl:hasValue ${turtle} `);
    await roundTrips(g);
    expect(await apply(g, remove({ property: I(property), kind: 'value', literal: value })).toTurtle()).toBe(await loans().toTurtle());
  });

  it('is one that the property can have', () => {
    const bad = (property: string, literal: string | undefined) => () => apply(loans(), add({ property: I(property), kind: 'value', literal }));
    expect(bad('demo', 'maybe')).toThrow(/can't be a value/);
    expect(bad('term', 'many')).toThrow(/can't be a value/);
    expect(bad('started', '2026-02-30')).toThrow(/must be a date/);
    expect(bad('note', '')).toThrow(/empty/);
    expect(bad('note', 'x'.repeat(5000))).toThrow(/at most/);
    expect(bad('proof', 'yes')).toThrow(/links to things/);
  });

  it('can still be removed when an older version wrote it as text', async () => {
    const g = apply(loans(), add({ property: I('demo'), kind: 'value', literal: 'true' }));
    const old = await OntologyGraph.fromTurtle((await g.toTurtle()).replace('owl:hasValue true', 'owl:hasValue "true"'));
    expect(rules(old)).toEqual([{ property: I('demo'), kind: 'value', literal: 'true' }]);
    expect(rules(apply(old, remove({ property: I('demo'), kind: 'value', literal: 'true' })))).toEqual([]);
  });

  it('follows the range when that changes', async () => {
    const g = apply(loans(), add({ property: I('note'), kind: 'value', literal: 'true' }));
    const { graph, warnings } = applyChangeOps(g, [{ op: 'setDomainRange', iri: I('note'), range: ['xsd:boolean'] }]);
    expect((await graph.toTurtle()).replace(/\s+/g, ' ')).toContain('owl:hasValue true ');
    expect(warnings.join()).not.toMatch(/no longer/);
    expect(applyChangeOps(g, [{ op: 'setDomainRange', iri: I('note'), range: ['xsd:date'] }]).warnings.join()).toMatch(/can no longer be met/);
  });

  it('leaves the class possible for the reasoner', async () => {
    const r = await owlReasoner(apply(loans(), add({ property: I('demo'), kind: 'value', literal: 'true' }), add({ property: I('demo'), kind: 'exactly', cardinality: 1 })));
    expect(r).toMatchObject({ available: true, consistent: true, unsatisfiable: [] });
    expect(r.profile ?? []).toEqual([]);
  }, 60000);
});

describe('how many values come from one code list', () => {
  const purpose: Restriction = { property: I('type'), kind: 'exactly', cardinality: 1, filler: I('Purpose') };
  const use: Restriction = { property: I('type'), kind: 'max', cardinality: 1, oneOf: [I('home'), I('let')] };
  const g = apply(loans(), add(purpose), add(use));

  it('is a count in OWL, and round trips', async () => {
    expect((await g.toTurtle()).replace(/\s+/g, ' ')).toContain('owl:maxQualifiedCardinality "1"^^xsd:nonNegativeInteger ; owl:onClass [ a owl:Class ; owl:oneOf ( l:home l:let ) ]');
    expect(rules(g).map(({ fillerExpression: _, ...r }) => r)).toEqual([purpose, use]);
    await roundTrips(g);
    expect(await toLinkML(g)).toContain('has_member');
    expect(await toShaclc(g)).toContain('qualifiedValueShape=');
    expect(await apply(g, remove(purpose), remove(use)).toTurtle()).toBe(await loans().toTurtle());
  });

  it.each([
    ['l:buy', true], ['l:buy, l:home', true], ['l:buy, <https://other.example/x>', true],
    ['l:home', false], ['l:buy, l:refinance', false], ['l:buy, l:home, l:let', false], ['<https://other.example/x>', false],
  ])('checks data: %s is valid, %s', async (values, valid) => {
    expect(await verdict(g, `l:type ${values}`)).toBe(valid);
  });

  it('works for at least, and for some', async () => {
    const some = apply(loans(), add({ property: I('type'), kind: 'some', oneOf: [I('home'), I('let')] }), add({ property: I('type'), kind: 'min', cardinality: 1, filler: I('Purpose') }));
    expect(await verdict(some, 'l:type l:buy, l:refinance, l:let')).toBe(true);
    expect(await verdict(some, 'l:type l:buy')).toBe(false);
    await roundTrips(some);
  });

  it('follows the code list, while a set of codes stays as it is', async () => {
    const more = apply(g, code('build', 'Purpose'), code('holiday', 'Occupancy'));
    const sets = deriveShapes(more).shapes.find((s) => s.targetClass === I('Loan'))!.properties.flatMap((p) => p.in ?? []);
    expect(sets).toEqual([]);
    const text = (await toShacl(more)).replace(/\s+/g, ' ');
    expect(text).toContain('sh:in ( l:build l:buy l:refinance )');
    expect(text).toContain('sh:in ( l:home l:let )');
  });

  it('is refused where the property takes text as well, or for datatypes', () => {
    expect(() => apply(loans(), add({ ...use, property: I('source') }))).toThrow(/links or text|only/);
    expect(() => apply(loans(), add({ ...purpose, property: I('source') }))).toThrow(/code list/);
    expect(() => apply(loans(), add({ ...use, oneOf: ['xsd:date'] }))).toThrow(/can list datatypes/);
    expect(() => apply(loans(), add({ ...use, oneOf: [] }))).toThrow(/at least one code/);
    expect(() => apply(loans(), add({ ...use, filler: I('Purpose') }))).toThrow(/not both/);
  });

  it('is a major change, consistent for the reasoner, and inside OWL 2 DL', async () => {
    expect(change(loans(), add(purpose)).level).toBe('major');
    const r = await owlReasoner(g);
    expect(r).toMatchObject({ available: true, consistent: true, unsatisfiable: [] });
    expect(r.profile ?? []).toEqual([]);
  }, 60000);
});

describe('properties as the values a rule allows', () => {
  const rule: Restriction = { property: I('checked'), kind: 'only', oneOf: [I('note'), I('term')] };
  const g = apply(loans(), add(rule));

  it('lists them without making them codes, and round trips', async () => {
    expect(rules(g)[0].oneOf).toEqual(rule.oneOf);
    expect(g.kindsOf(I('note')).has('concept')).toBe(false);
    expect((await toShacl(g)).replace(/\s+/g, ' ')).toContain('sh:in ( l:note l:term )');
    await roundTrips(g);
    expect(await verdict(g, 'l:checked l:note')).toBe(true);
    expect(await verdict(g, 'l:checked l:started')).toBe(false);
  });

  it('stays inside OWL 2 DL', async () => {
    const r = await owlReasoner(g);
    expect(r).toMatchObject({ available: true, consistent: true, unsatisfiable: [] });
    expect(r.profile ?? []).toEqual([]);
  }, 60000);

  it('is refused for a class or a built-in property, and points here from a code list', () => {
    expect(() => apply(loans(), add({ ...rule, oneOf: [I('Loan')] }))).toThrow(/not a code/);
    expect(() => apply(loans(), add({ ...rule, oneOf: ['owl:topObjectProperty'] }))).toThrow(/not a code/);
    const reused = apply(loans(), { op: 'reuseTerm', iri: 'https://schema.org/name', kind: 'datatypeProperty', label: 'name' });
    expect(() => apply(reused, { op: 'reuseConcept', iri: 'https://schema.org/name', label: 'name', scheme: I('Purpose') })).toThrow(/a rule on a class can list properties/);
    expect(rules(apply(reused, add({ ...rule, oneOf: ['https://schema.org/name'] })))[0].oneOf).toEqual(['https://schema.org/name']);
  });

  it('keeps a listed property that is borrowed, and one that is renamed', async () => {
    const name = 'https://schema.org/name';
    const reused = apply(loans(), { op: 'reuseTerm', iri: name, kind: 'datatypeProperty', label: 'name' }, add({ ...rule, oneOf: [name] }));
    expect(() => apply(reused, { op: 'stopReusingTerm', iri: name } as unknown as ChangeOp)).toThrow();
    const renamed = apply(g, { op: 'renameTerm', iri: I('note'), newLocalName: 'remark' } as unknown as ChangeOp);
    expect(rules(renamed)[0].oneOf).toContain(I('remark'));
  });
});
