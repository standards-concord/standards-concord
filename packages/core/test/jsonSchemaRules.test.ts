import { describe, expect, it } from 'vitest';
import { applyChangeOps, NS, OntologyGraph, serialize, XSD, type ChangeOp, type FieldRule, type Restriction } from '../src/index.js';
import { baseOntology, X } from './helpers.js';
import { checksOf, type Checks, type Json } from './jsonData.js';

/**
 * The JSON Schema and the shapes, given the same random records: for each kind of rule about several properties, and for
 * properties that take links or text, they have to refuse the same ones.
 */
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, { date: '2026-01-01', author: 'Test Author' }).graph;
const AT = 'https://example.org/data/';
const CODES = ['open', 'closed', 'lost'];

function records(): OntologyGraph {
  const named = (localName: string) => ({ localName, label: localName, definition: `The ${localName} of a thing.` });
  const text = (localName: string, range: string, functional = true): ChangeOp => ({ op: 'addDatatypeProperty', ...named(localName), domain: [X('Rec')], range: [range], functional });
  const link = (localName: string, functional = true): ChangeOp => ({ op: 'addObjectProperty', ...named(localName), domain: [X('Rec')], range: [X('Person')], ...(functional && { characteristics: ['functional'] }) });
  return apply(
    baseOntology(),
    { op: 'addClass', ...named('Rec') },
    { op: 'addClass', ...named('SubRec'), subClassOf: [X('Rec')] },
    { op: 'addConceptScheme', ...named('Status') },
    ...CODES.map((c): ChangeOp => ({ op: 'addConcept', localName: c, label: c, definition: `It is ${c}.`, scheme: X('Status') })),
    text('note', XSD.string), text('count', XSD.integer), text('price', XSD.decimal), text('day', XSD.date), text('done', XSD.boolean), text('weight', NS.xsd + 'double'),
    text('tags', XSD.string, false), text('sizes', XSD.integer, false),
    link('friend'), link('helpers', false),
    { op: 'addObjectProperty', ...named('status'), domain: [X('Rec')], range: [NS.skos + 'Concept'], characteristics: ['functional'] },
    { op: 'setCodeList', property: X('status'), scheme: X('Status') },
    { op: 'addObjectProperty', ...named('steps'), domain: [X('Rec')], range: [NS.skos + 'Concept'] },
    { op: 'setCodeList', property: X('steps'), scheme: X('Status') },
    { op: 'addEitherProperty', ...named('place'), domain: [X('Rec')], range: [X('Place'), XSD.string, XSD.date] },
  );
}

/** Numbers from 0 to 1, the same ones each time. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rand = <T>(xs: readonly T[]) => T;

const place = (type: string, n: number) => ({ '@id': `${AT}place${n}`, '@type': type });
const VALUES: Record<string, readonly unknown[]> = {
  note: ['a', 'b', '', 'closed'], count: [3, 4, 5], price: ['4', '4.0', '4.5', '04.50', '5'], day: ['2026-01-01', '2026-01-02'], done: [true, false], weight: [1.5, 2, 2.5],
  status: CODES.map(X), friend: [{ '@id': `${AT}ann`, '@type': 'Person' }, { '@type': 'Person' }],
  tags: ['a', 'b', 'c'], sizes: [3, 4, 5], steps: CODES.map(X), helpers: [{ '@id': `${AT}bob`, '@type': 'Person' }, { '@id': `${AT}cat`, '@type': 'Employee' }],
  place: ['online', 'online', 'online', 'Leeds', '2026-01-01', { '@value': '2026-01-01', '@type': XSD.date }, { '@value': '2026-01-02', '@type': XSD.date }, place('Place', 1), place('Place', 2)],
};
const LISTS = new Set(['tags', 'sizes', 'steps', 'helpers', 'place']);

/** A record with some of these properties, none of them breaking a rule about it alone. */
function record(names: string[], pick: Rand): Json {
  const out: Json = { '@type': pick(['Rec', 'SubRec']) };
  for (const n of names) {
    if (LISTS.has(n)) {
      const how = pick([0, 0, 1, 1, 2, -1]);
      // An empty list says as little as no list.
      if (how >= 0) out[n] = [...new Set(Array.from({ length: how }, () => pick(VALUES[n])))];
    } else if (pick([true, true, false])) out[n] = pick(VALUES[n]);
  }
  return out;
}

/** Checks that both refuse the same of these records, and that there are some to refuse and some to take. */
async function agree(c: Checks, docs: Json[]): Promise<void> {
  const named = docs.map((doc, i): Json => ({ ...doc, '@id': `${AT}rec${i}` }));
  const refused = await c.refused(named);
  let no = 0;
  for (const doc of named) {
    const json = c.json(doc);
    if (json.length) no++;
    if (json.length > 0 !== refused.has(doc['@id'] as string)) {
      expect.fail(`${JSON.stringify(doc)}\nJSON Schema: ${json.join(', ') || 'fine'}\nSHACL: ${(await c.shacl(doc)).join(', ') || 'fine'}`);
    }
  }
  expect(no).toBeGreaterThan(2);
  expect(docs.length - no).toBeGreaterThan(2);
}
/** Random records with these properties. */
function some(names: string[], count = 200): Json[] {
  const next = random(7);
  return Array.from({ length: count }, () => record(names, (xs) => xs[Math.floor(next() * xs.length)]));
}

const P = (n: string) => X(n);
const group = (count: 'atLeastOne' | 'exactlyOne' | 'atMostOne', ...names: string[]): FieldRule => ({ kind: 'group', count, properties: names.map(P) });
const given = (n: string) => ({ property: P(n), is: 'given' as const });
const notGiven = (n: string) => ({ property: P(n), is: 'notGiven' as const });
const one = (n: string, ...values: string[]) => ({ property: P(n), is: 'oneOf' as const, values });
const text = (...values: string[]) => ({ ...one('place', ...values), datatype: XSD.string });
const when = (a: ReturnType<typeof given> | ReturnType<typeof notGiven> | ReturnType<typeof one>, b: typeof a): FieldRule => ({ kind: 'condition', when: a, then: b });

const RULES: [string, FieldRule, string[]][] = [
  ['at least one', group('atLeastOne', 'note', 'tags', 'friend'), ['note', 'tags', 'friend']],
  ['exactly one', group('exactlyOne', 'note', 'tags', 'helpers'), ['note', 'tags', 'helpers']],
  ['at most one of two', group('atMostOne', 'note', 'tags'), ['note', 'tags']],
  ['at most one of four', group('atMostOne', 'note', 'tags', 'status', 'place'), ['note', 'tags', 'status', 'place']],
  ['given, then given', when(given('note'), given('count')), ['note', 'count']],
  ['given, then given, with lists', when(given('tags'), given('sizes')), ['tags', 'sizes']],
  ['a value given, then a list', when(given('note'), given('tags')), ['note', 'tags']],
  ['a list given, then a value', when(given('tags'), given('note')), ['note', 'tags']],
  ['one of some codes, then given', when(one('status', X('closed'), X('lost')), given('day')), ['status', 'day']],
  ['one of some codes in a list, then given', when(one('steps', X('closed')), given('tags')), ['steps', 'tags']],
  ['one of some codes, then not given', when(one('status', X('open')), notGiven('tags')), ['status', 'tags']],
  ['given, then one of some codes', when(given('note'), one('steps', X('open'), X('closed'))), ['note', 'steps']],
  ['not given, then a value', when(notGiven('note'), one('status', X('open'))), ['note', 'status']],
  ['some text, then whole numbers', when(one('tags', 'a'), one('sizes', '3', '4')), ['tags', 'sizes']],
  ['a decimal however it is written, then yes', when(one('price', '4', '4.50'), one('done', 'true')), ['price', 'done']],
  ['yes, then a decimal', when(one('done', 'true'), one('price', '4.5')), ['price', 'done']],
  ['a floating point number, then a date', when(one('weight', '2', '2.5'), one('day', '2026-01-01')), ['weight', 'day']],
  ['some text of a property of links or text', when(text('online'), notGiven('note')), ['place', 'note']],
  ['given, then some text of one', when(given('note'), text('online', 'Leeds')), ['place', 'note']],
  ['a date of one', when({ ...one('place', '2026-01-01'), datatype: XSD.date } as never, given('note')), ['place', 'note']],
  ['a group with one', group('atLeastOne', 'place', 'note'), ['place', 'note']],
];

describe('rules between the properties of a record', () => {
  it.each(RULES)('%s: the schema and the shapes refuse the same records', async (_what, rule, names) => {
    const c = await checksOf(apply(records(), { op: 'addFieldRule', classIri: X('Rec'), rule }));
    await agree(c, some(names));
  });

  it('all hold at once, those of the class above included', async () => {
    const c = await checksOf(apply(
      records(),
      { op: 'addFieldRule', classIri: X('Rec'), rule: group('atLeastOne', 'note', 'tags') },
      { op: 'addFieldRule', classIri: X('Rec'), rule: when(given('note'), given('count')) },
      { op: 'addFieldRule', classIri: X('SubRec'), rule: group('atMostOne', 'count', 'tags') },
    ));
    await agree(c, some(['note', 'tags', 'count']));
    expect(c.json({ '@type': 'SubRec' })).not.toEqual([]);
    expect(c.json({ '@type': 'Rec', tags: ['a'], count: 1 })).toEqual([]);
    expect(c.json({ '@type': 'SubRec', tags: ['a'], count: 1 })).not.toEqual([]);
  });

  it('are written with the plainest keyword, and say what they ask', async () => {
    const rules = [group('atLeastOne', 'note', 'tags'), group('exactlyOne', 'note', 'friend'), group('atMostOne', 'note', 'count', 'day'), when(given('note'), given('count')), when(one('status', X('lost')), given('note'))];
    const said = { messages: [{ text: 'Say why it is lost.', language: 'en' }] };
    const c = await checksOf(apply(records(), ...rules.map((rule, i): ChangeOp => ({ op: 'addFieldRule', classIri: X('Rec'), rule: i === 4 ? { ...rule, ...said } : rule }))));
    const { allOf } = (c.schema.$defs as Record<string, { allOf: Json[] }>).Rec;
    const by = (key: string) => allOf.find((x) => key in x);
    expect(by('anyOf')).toEqual({ description: 'At least one of note and tags must be given.', anyOf: [{ required: ['note'] }, { required: ['tags'], properties: { tags: { type: 'array', minItems: 1 } } }] });
    expect(by('oneOf')).toMatchObject({ oneOf: [{ required: ['friend'] }, { required: ['note'] }] });
    expect(by('allOf')).toMatchObject({ allOf: [['count', 'day'], ['count', 'note'], ['day', 'note']].map((required) => ({ not: { required } })) });
    expect(by('dependentRequired')).toMatchObject({ dependentRequired: { note: ['count'] } });
    expect(by('if')).toEqual({ description: 'Say why it is lost.', if: { required: ['status'], properties: { status: { enum: [X('lost')] } } }, then: { required: ['note'] } });
  });

  it('that compare two values, and advice, are said in words and never fail', async () => {
    const compare: FieldRule = { kind: 'compare', property: X('count'), compare: 'lessThan', other: X('sizes') };
    const c = await checksOf(apply(
      records(),
      { op: 'addFieldRule', classIri: X('Rec'), rule: compare },
      { op: 'addFieldRule', classIri: X('Rec'), rule: { ...group('atLeastOne', 'note', 'tags'), strength: 'should' } },
    ));
    const doc = { '@type': 'Rec', count: 5, sizes: [4] };
    expect(c.json(doc)).toEqual([]);
    expect(await c.shacl(doc)).toContain('count LessThan');
    const rec = (c.schema.$defs as Record<string, Json>).Rec;
    expect(rec.allOf).toBeUndefined();
    expect(rec.description).toContain('Not checked here: Count must be less than sizes.');
    expect(rec.description).toContain('Advice, not checked here: At least one of note and tags should be given.');
    expect(c.schema.$comment).toContain('Rec: only SHACL checks that “Count must be less than sizes”.');
  });

  it('can name a property that nothing else says the class has', async () => {
    const c = await checksOf(apply(records(), { op: 'addFieldRule', classIri: X('Place'), rule: group('atLeastOne', 'tags', 'worksFor') }));
    expect(c.json({ '@type': 'Place' })).not.toEqual([]);
    expect(await c.shacl({ '@type': 'Place' })).not.toEqual([]);
    for (const doc of [{ '@type': 'Place', tags: ['a'] }, { '@type': 'Place', worksFor: [{ '@id': `${AT}o`, '@type': 'Organisation' }] }]) {
      expect(c.json(doc)).toEqual([]);
      expect(await c.shacl(doc)).toEqual([]);
    }
  });
});

describe('a property that takes links or text', () => {
  const values = [...VALUES.place, 4, true, { '@value': 'Leeds', '@language': 'en' }, { '@value': '4.5', '@type': XSD.decimal }, place('Person', 3), { '@type': 'Place' }, { '@id': X('open'), '@type': NS.skos + 'Concept' }];
  const rule = (restriction: Omit<Restriction, 'property'>): ChangeOp => ({ op: 'addRestriction', classIri: X('Rec'), restriction: { property: X('place'), ...restriction } });
  it.each<[string, ChangeOp[]]>([
    ['with the kinds of the property', []],
    ['required', [rule({ kind: 'min', cardinality: 1 })]],
    ['at most one', [rule({ kind: 'max', cardinality: 1 })]],
    ['only links here', [rule({ kind: 'only', filler: X('Place') })]],
    ['only text here', [rule({ kind: 'only', filler: XSD.string })]],
    ['only dates here', [rule({ kind: 'only', filler: XSD.date })]],
    ['any link or a date', [rule({ kind: 'only', anyOf: [NS.owl + 'Thing', XSD.date] })]],
    ['a code or text', [rule({ kind: 'only', anyOf: [X('Status'), XSD.string] })]],
    ['only these codes', [rule({ kind: 'only', oneOf: [X('open'), X('closed')] })]],
    ['with an address', [rule({ kind: 'only', filler: NS.owl + 'Thing', nodeKind: 'iri' })]],
    ['the text it asks for', [rule({ kind: 'value', literal: 'online' })]],
    ['the date it asks for', [rule({ kind: 'value', literal: '2026-01-01', datatype: XSD.date })]],
    ['the code it asks for', [rule({ kind: 'only', anyOf: [X('Status'), XSD.string] }), rule({ kind: 'value', filler: X('open') })]],
    ['at least one place', [rule({ kind: 'min', cardinality: 1, filler: X('Place') })]],
    ['at most one text', [rule({ kind: 'max', cardinality: 1, filler: XSD.string })]],
    ['at most one date', [rule({ kind: 'max', cardinality: 1, filler: XSD.date })]],
    ['at least one link', [rule({ kind: 'min', cardinality: 1, filler: NS.owl + 'Thing' })]],
  ])('%s: the schema and the shapes refuse the same values', async (what, ops) => {
    const c = await checksOf(apply(records(), ...ops));
    const one = what === 'at most one' || (c.schema.$defs as any).Rec.properties.place.type !== 'array';
    // Where the rules leave one kind of value, it is written as that kind always is.
    const plain = (v: unknown) => {
      const term = ((c.context.Rec as any)['@context']?.place ?? c.context.place) as Json;
      const o = v as Json;
      if (what === 'only these codes') return o['@id'];
      if (term['@type'] === '@id') return typeof v === 'object' && !('@value' in o) ? v : undefined;
      return term['@type'] ? (typeof v === 'object' && !('@value' in o) ? v : typeof v === 'object' && '@language' in o ? v : typeof v === 'object' && o['@type'] === term['@type'] ? o['@value'] : undefined) : v;
    };
    const next = random(11);
    const sets = [[], ...values.map((v) => [v]), ...Array.from({ length: 200 }, () => [0, 1].map(() => values[Math.floor(next() * values.length)]))];
    await agree(c, sets.map((set): Json => {
      const place = [...new Set(set.map(plain))].filter((v) => v !== undefined);
      return { '@type': 'Rec', ...(one ? place.length && { place: place[0] } : { place }) };
    }));
  });

  it('takes an address as { "@id": … }, as plain text is text', async () => {
    const c = await checksOf(apply(records(), rule({ kind: 'only', filler: X('Place') }), { op: 'addClass', localName: 'Other', label: 'Other', definition: 'Another.' }, { op: 'addRestriction', classIri: X('Other'), restriction: { property: X('place'), kind: 'only', anyOf: [X('Place'), XSD.date] } }));
    const term = (cls: string) => (c.context[cls] as { '@context'?: Json })['@context']?.place ?? c.context.place;
    expect(term('Other')).toEqual({ '@id': X('place'), '@container': '@set' });
    expect(term('Rec')).toEqual({ '@id': X('place'), '@type': '@id', '@container': '@set' });
    expect(c.json({ '@type': 'Rec', place: [`${AT}place1`] })).toEqual([]);
    expect(c.json({ '@type': 'Other', place: [`${AT}place1`] })).not.toEqual([]);
    expect(c.json({ '@type': 'Other', place: [{ '@id': `${AT}place1` }] })).toEqual([]);
    const doc = [{ '@type': 'Other', place: [{ '@id': `${AT}place1` }] }, place('Place', 1)];
    expect(c.json(doc)).toEqual([]);
    expect(await c.shacl(doc)).toEqual([]);
  });
});

describe('codes and datatypes that a rule lists', () => {
  it('come in the order their editors chose', async () => {
    const order = [X('open'), X('lost'), X('closed')];
    const g = apply(records(), { op: 'setCodeOrder', scheme: X('Status'), order }, { op: 'addRestriction', classIri: X('SubRec'), restriction: { property: X('steps'), kind: 'only', oneOf: [X('closed'), X('lost')] } });
    const { $defs } = JSON.parse(await serialize(g, 'jsonschema')) as { $defs: Record<string, any> };
    expect($defs.Status.oneOf.map((x: Json) => x.const)).toEqual(order);
    expect($defs.SubRec.properties.steps.items.oneOf.map((x: Json) => x.const)).toEqual([X('lost'), X('closed')]);
  });

  it('can be datatypes, by their addresses', async () => {
    const g = apply(
      records(),
      { op: 'addObjectProperty', localName: 'holds', label: 'holds', definition: 'What a column holds.', domain: [X('Rec')] },
      { op: 'addRestriction', classIri: X('Rec'), restriction: { property: X('holds'), kind: 'only', oneOf: [XSD.date, XSD.string] } },
    );
    const c = await checksOf(g);
    for (const [value, ok] of [[XSD.date, true], [XSD.string, true], [XSD.integer, false]] as const) {
      expect(c.json({ '@type': 'Rec', holds: [value] }).length === 0, value).toBe(ok);
      expect((await c.shacl({ '@type': 'Rec', holds: [value] })).length === 0, value).toBe(ok);
    }
  });
});
