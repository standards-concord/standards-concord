import { describe, expect, it } from 'vitest';
import { applyChangeOps, namedContext, NS, OntologyGraph, serialize, toWrapperClasses, writeOutContext, XSD, type ChangeOp } from '../src/index.js';
import { compare } from '../src/valuespace.js';
import { datatypeSchema } from '../src/jsonSchema.js';
import { DATE_TIME_IN_CALENDAR, decimalBound, ecmaPattern, LEXICAL } from '../src/jsonPatterns.js';
import { baseOntology, fixtureText, loadFixture, X } from './helpers.js';
import { checksOf, type Checks, type Json } from './jsonData.js';

const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, { date: '2026-01-01', author: 'Test Author' }).graph;
const AT = 'https://example.org/data/';

/** One of every kind of rule. */
function orders(): OntologyGraph {
  const named = (localName: string) => ({ localName, label: localName, definition: `The ${localName} of a thing.` });
  const property = (localName: string, on: string, range: string, functional = true): ChangeOp => ({ op: 'addDatatypeProperty', ...named(localName), domain: [X(on)], range: [range], functional });
  const rule = (on: string, restriction: Extract<ChangeOp, { op: 'addRestriction' }>['restriction']): ChangeOp => ({ op: 'addRestriction', classIri: X(on), restriction });
  return apply(
    baseOntology(),
    { op: 'addClass', ...named('Order') },
    { op: 'addClass', ...named('GiftOrder'), subClassOf: [X('Order')] },
    { op: 'addConceptScheme', ...named('Status') },
    ...['open', 'sent', 'returned'].map((c): ChangeOp => ({ op: 'addConcept', localName: c, label: c, definition: `An order that is ${c}.`, notation: c.toUpperCase(), scheme: X('Status') })),
    { op: 'addDatatype', ...named('Reference'), base: XSD.string, facets: { pattern: 'AB\\-[0-9]{3}' } } as never,
    { op: 'addDatatype', ...named('Note'), base: XSD.string, facets: { minLength: 2, maxLength: 5 } } as never,
    { op: 'addDatatype', ...named('Price'), base: XSD.decimal, facets: { minInclusive: '0.5', maxExclusive: '100' } } as never,
    { op: 'addDatatype', ...named('Rating'), base: XSD.integer, facets: { minInclusive: '1', maxInclusive: '5' } } as never,
    { op: 'addDatatype', ...named('Size'), values: ['S', 'M'], base: XSD.string } as never,
    property('reference', 'Order', X('Reference')), property('note', 'Order', X('Note')), property('price', 'Order', X('Price')),
    property('rating', 'Order', X('Rating')), property('size', 'Order', X('Size')), property('placed', 'Order', XSD.date),
    property('sentAt', 'Order', XSD.dateTime), property('urgent', 'Order', XSD.boolean), property('weight', 'Order', NS.xsd + 'double'),
    property('items', 'Order', NS.xsd + 'positiveInteger'), property('tag', 'Order', XSD.string, false),
    { op: 'addObjectProperty', ...named('status'), domain: [X('Order')], range: [NS.skos + 'Concept'], characteristics: ['functional'] },
    { op: 'setCodeList', property: X('status'), scheme: X('Status') },
    { op: 'addObjectProperty', ...named('buyer'), domain: [X('Order')], range: [X('Agent')], characteristics: ['functional'] },
    { op: 'addObjectProperty', ...named('helper'), domain: [X('Order')], range: [X('Person')] },
    rule('Order', { property: X('reference'), kind: 'exactly', cardinality: 1, messages: [{ text: 'Every order has a reference.', language: 'en' }] }),
    rule('Order', { property: X('tag'), kind: 'max', cardinality: 3 }),
    rule('Order', { property: X('helper'), kind: 'only', filler: X('Person'), nodeKind: 'iri' }),
    rule('Order', { property: X('note'), kind: 'min', cardinality: 1, strength: 'should' }),
    rule('GiftOrder', { property: X('tag'), kind: 'min', cardinality: 2 }),
    rule('GiftOrder', { property: X('status'), kind: 'only', oneOf: [X('open'), X('sent')] }),
  );
}

let made: Promise<Checks> | undefined;
const orderChecks = () => (made ??= checksOf(orders()));

const good: Json = {
  '@id': `${AT}1`, '@type': 'Order', reference: 'AB-123', note: 'Hello', price: '12.50', rating: 5, size: 'M', placed: '2026-12-24',
  sentAt: '2026-12-24T10:00:00', urgent: true, weight: 1.5, items: 3, tag: ['a', 'b'], status: X('sent'),
  buyer: { '@id': `${AT}ann`, '@type': 'Employee', name: ['Ann'] }, helper: [{ '@id': `${AT}bob`, '@type': 'Person' }],
};

describe('the JSON Schema and the SHACL shapes', () => {
  it('both take data with one of everything', async () => {
    const c = await orderChecks();
    expect(c.json(good)).toEqual([]);
    expect(await c.shacl(good)).toEqual([]);
  });

  const without = (...keys: string[]) => Object.fromEntries(Object.entries(good).filter(([k]) => !keys.includes(k)));
  const gift = { ...good, '@type': 'GiftOrder' };
  it.each<[string, Json, string, string]>([
    ['a missing value', without('reference'), ' required', 'reference MinCount'],
    ['a value too many', { ...good, tag: ['a', 'b', 'c', 'd'] }, '/tag maxItems', 'tag MaxCount'],
    ['a value too few', { ...gift, tag: ['a'] }, '/tag minItems', 'tag MinCount'],
    ['the wrong datatype', { ...good, urgent: 'yes' }, '/urgent type', 'urgent Datatype'],
    ['text for a number', { ...good, rating: 'five' }, '/rating type', 'rating Or'],
    ['a date that is not one', { ...good, placed: '24 December' }, '/placed format', 'placed Datatype'],
    ['a time that is not one', { ...good, sentAt: '2026-12-24' }, '/sentAt pattern', 'sentAt Or'],
    ['a pattern', { ...good, reference: 'AB123' }, '/reference pattern', 'reference Pattern'],
    ['text too short', { ...good, note: 'x' }, '/note minLength', 'note MinLength'],
    ['text too long', { ...good, note: 'Hello again' }, '/note maxLength', 'note MaxLength'],
    ['a decimal too low', { ...good, price: '0.49' }, '/price pattern', 'price MinInclusive'],
    ['a decimal too high', { ...good, price: '100.0' }, '/price pattern', 'price MaxExclusive'],
    ['a whole number too high', { ...good, rating: 6 }, '/rating maximum', 'rating MaxInclusive'],
    ['a number outside its datatype', { ...good, items: 0 }, '/items minimum', 'items Datatype'],
    ['a value not in a datatype’s list', { ...good, size: 'XL' }, '/size enum', 'size In'],
    ['a code not in the list', { ...good, status: X('lost') }, '/status oneOf', 'status In'],
    ['a code this class does not allow', { ...gift, status: X('returned') }, '/status oneOf', 'status In'],
    ['a linked record of the wrong type', { ...good, buyer: { '@id': `${AT}london`, '@type': 'Place' } }, '/buyer anyOf', 'buyer Class'],
    ['a linked record with no address', { ...good, helper: [{ '@type': 'Person' }] }, '/helper/0/@id required', 'helper NodeKind'],
  ])('both refuse %s', async (_what, doc, inJson, inShacl) => {
    const c = await orderChecks();
    const said = c.json(doc);
    // A record left out of a union says so at the record.
    expect(said.map((x) => x.replace('/helper/0 required', '/helper/0/@id required'))).toContain(inJson);
    expect(await c.shacl(doc)).toContain(inShacl);
  });

  it('checks a record by the most particular of its types, and by every type it has', async () => {
    const c = await orderChecks();
    expect(c.json({ ...gift, '@type': ['Order', 'GiftOrder'], tag: ['a'] })).toContain('/tag minItems');
    expect(c.json([{ '@type': ['Place', 'Order'] }])).toContain('/@graph/0 required');
    expect(c.json({ '@type': ['Order', 'GiftOrder'], reference: 'AB-123', tag: ['a', 'b'] })).toEqual([]);
  });

  it('never fails data for not following advice, and says what the advice is', async () => {
    const c = await orderChecks();
    const doc = without('note');
    expect(c.json(doc)).toEqual([]);
    expect(await c.shacl(doc)).toEqual([]);
    expect(((c.schema.$defs as any).Order.properties.note as Json).description).toBe('The note of a thing.\n\nAdvice, not checked here: should have at least 1 value.');
  });

  it('refuses names that JSON-LD would silently drop, and full addresses that would hide a value from the rules', async () => {
    const c = await orderChecks();
    expect(c.json({ ...good, refrence: 'AB-123' })).toContain(' propertyNames');
    expect(c.json({ ...good, [X('rating')]: 99 })).toContain(' propertyNames');
    expect(c.json({ ...good, '@type': 'Ordr' })).toContain('/@type anyOf');
    expect(c.json({ ...good, '@type': X('Order') })).toContain('/@type anyOf');
    expect(c.json({ ...good, 'https://example.org/other#colour': 'red' })).toEqual([]);
    expect(c.json({ '@id': `${AT}x`, '@type': 'https://example.org/other#Thing' })).toEqual([]);
  });

  it('names, describes and marks the codes', async () => {
    const { $defs } = (await orderChecks()).schema as { $defs: Record<string, any> };
    expect($defs.Order.properties.status).toEqual({ title: 'status', description: 'The status of a thing.', $ref: '#/$defs/Status' });
    expect($defs.Status.oneOf[0]).toEqual({ const: X('open'), title: 'open (OPEN)', description: 'An order that is open.' });
    expect($defs.GiftOrder.properties.status.oneOf.map((x: Json) => x.const)).toEqual([X('open'), X('sent')]);
    expect($defs.Order.properties.reference.description).toContain('Every order has a reference.');
  });

  it('has the names, and one value or a list, that the TypeScript classes have', async () => {
    const g = orders();
    const { schema, context } = await orderChecks();
    const { ts, classes } = await toWrapperClasses(g);
    const defs = schema.$defs as Record<string, any>;
    for (const c of classes.filter((k) => k.datasetGetter)) {
      expect(Object.keys(defs[c.name].properties).filter((k) => !k.startsWith('@')).sort()).toEqual(c.properties.map((p) => p.name).sort());
      expect((context[c.name] as Json)['@id']).toBe(c.classIRI);
      for (const p of c.properties) {
        const term = ((context[c.name] as any)['@context'] ?? {})[p.name] ?? context[p.name];
        expect(term['@id']).toBe(p.path);
        expect(term['@container'] === '@set', `${c.name}.${p.name}`).toBe(defs[c.name].properties[p.name].type === 'array');
      }
    }
    expect(ts).toMatch(/get tag\(\): Set<string>/);
    expect(ts).toMatch(/get reference\(\): string \{/);
  });

  it('is stable, and says what it cannot check', async () => {
    const g = orders();
    expect(await serialize(g, 'jsonschema')).toBe(await serialize(orders(), 'jsonschema'));
    const at = JSON.parse(await serialize(g, 'jsonschema', { url: 'https://hub.example/def/orders/1.0.0' })) as Json;
    expect(at.$id).toBe('https://hub.example/def/orders/1.0.0.schema.json');
    expect(at.$comment).toContain('https://hub.example/def/orders/1.0.0.context.jsonld');
    expect(at.$comment).toContain('cannot check');
  });
});

describe('rules about some of the values', () => {
  const rule = (on: string, restriction: Extract<ChangeOp, { op: 'addRestriction' }>['restriction']): ChangeOp => ({ op: 'addRestriction', classIri: on, restriction });
  const team = async () => {
    const g = apply(
    baseOntology(),
    { op: 'addClass', localName: 'Team', label: 'team', definition: 'A group of agents.' },
    { op: 'addObjectProperty', localName: 'member', label: 'member', definition: 'Who is in it.', domain: [X('Team')], range: [X('Agent')] },
    { op: 'addObjectProperty', localName: 'city', label: 'city', definition: 'Where it is.', domain: [X('Team')], range: [X('Place')], characteristics: ['functional'] },
    { op: 'addDatatypeProperty', localName: 'motto', label: 'motto', definition: 'What it says.', domain: [X('Team')], range: [NS.rdf + 'langString'] },
    rule(X('Team'), { property: X('member'), kind: 'some', filler: X('Employee') }),
    rule(X('Team'), { property: X('member'), kind: 'max', cardinality: 1, filler: X('Organisation') }),
    );
    const turtle = await serialize(g, 'turtle');
    return checksOf(await OntologyGraph.fromTurtle(`${turtle}\n<${X('Team')}> <${NS.rdfs}subClassOf> [ a <${NS.owl}Restriction> ; <${NS.owl}onProperty> <${X('city')}> ; <${NS.owl}hasValue> <${AT}leeds> ] .`));
  };
  const member = (id: string, type: string) => ({ '@id': AT + id, '@type': type });
  const ok = { '@type': 'Team', city: { '@id': `${AT}leeds`, '@type': 'Place' }, member: [member('a', 'Employee'), member('b', 'Organisation')], motto: [{ '@value': 'Go', '@language': 'en' }] };

  it.each<[string, Json, string, string]>([
    ['none of the kind asked for', { ...ok, member: [member('b', 'Organisation')] }, '/member contains', 'member QualifiedMinCount'],
    ['too many of one kind', { ...ok, member: [...ok.member, member('c', 'Organisation')] }, '/member contains', 'member QualifiedMaxCount'],
    ['a value other than the one asked for', { ...ok, city: { '@id': `${AT}york`, '@type': 'Place' } }, '/city anyOf', 'city HasValue'],
    ['text with no language', { ...ok, motto: ['Go'] }, '/motto/0 type', 'motto Datatype'],
  ])('are checked by both: %s', async (_what, doc, inJson, inShacl) => {
    const c = await team();
    expect(c.json(ok)).toEqual([]);
    expect(await c.shacl(ok)).toEqual([]);
    expect(c.json(doc)).toContain(inJson);
    expect(await c.shacl(doc)).toContain(inShacl);
  });

  it('take an address for what it might be, which only the shapes can look up', async () => {
    const c = await team();
    const doc = { ...ok, city: `${AT}leeds`, member: [`${AT}a`, `${AT}b`] };
    expect(c.json(doc)).toEqual([]);
    expect(await c.shacl(doc)).toContain('member Class');
    expect(c.schema.$comment).toContain('a record given by its address exists or is of the right type');
  });

  it('hold for two classes that are each a kind of the other', async () => {
    const g = await OntologyGraph.fromTurtle(`@prefix e: <${X('')}> . @prefix owl: <${NS.owl}> . @prefix rdfs: <${NS.rdfs}> . @prefix xsd: <${NS.xsd}> .
      <https://example.org/test> a owl:Ontology . e:n a owl:DatatypeProperty ; rdfs:domain e:A ; rdfs:range xsd:string .
      e:A a owl:Class ; rdfs:subClassOf e:B , [ a owl:Restriction ; owl:onProperty e:n ; owl:minCardinality 1 ] . e:B a owl:Class ; rdfs:subClassOf e:A .`);
    const c = await checksOf(g);
    for (const type of ['A', 'B', ['A', 'B']]) expect(c.json({ '@type': type }), String(type)).toContain(' required');
  });
});

describe('Concord’s own example data', () => {
  it('conforms for volunteering, as it does to the shapes', async () => {
    const c = await checksOf(await loadFixture());
    const doc = await c.document(fixtureText('volunteering-example-data.ttl'));
    expect(doc['@graph'].length).toBeGreaterThan(15);
    expect(c.json(doc)).toEqual([]);
    expect(await c.shacl(doc)).toEqual([]);
    const opportunity = doc['@graph'].find((x) => x['@type'] === 'VolunteeringOpportunity')!;
    expect(opportunity).toMatchObject({ minimumAge: 16, supportsCause: ['https://example.org/volunteering-data/environment'] });
    // And the same data stops conforming to both when a rule is broken.
    for (const x of doc['@graph']) delete x.startDateTime;
    expect(c.json(doc).join()).toContain('required');
    expect(await c.shacl(doc)).toContain('startDateTime MinCount');
  });

  const P = `@prefix xsd: <${NS.xsd}> . @prefix dcterms: <${NS.dcterms}> . @prefix schema: <https://schema.org/> . @prefix skos: <${NS.skos}> . @prefix foaf: <http://xmlns.com/foaf/0.1/> . @prefix media: <https://jeswr.org/ns/sectors/media#> . @prefix fin: <https://jeswr.org/ns/sectors/finance#> . @prefix money: <https://jeswr.org/ns/pod-money#> . @prefix e: <${AT}> .\n`;
  const PHOTO = `e:g a schema:ImageGallery ; schema:hasPart e:p . e:p a schema:Photograph ; dcterms:created "2026-05-01T12:00:00"^^xsd:dateTime ; schema:height 3000 ; schema:keywords "sea", "sun" ; schema:contentUrl e:file ; schema:duration "PT2S"^^xsd:duration .
    e:q a <http://www.w3.org/2003/01/geo/wgs84_pos#Point> ; <http://www.w3.org/2003/01/geo/wgs84_pos#lat> 5.15E1 ; <http://www.w3.org/2003/01/geo/wgs84_pos#long> "-3"^^xsd:double .`;
  it.each<[string, string, string]>([
    ['profiles/music.ttl', `e:t a media:Track ; dcterms:title "Song" ; media:durationSeconds 201.5 ; media:loved true ; schema:byArtist e:a . e:a a media:Artist ; foaf:name "Ann" ; schema:name "Ann B" .`, 'e:t a media:Track ; dcterms:title " " .'],
    ['profiles/photos.ttl', PHOTO, PHOTO.replace(/"[^"]*"\^\^xsd:dateTime/, '"yesterday"^^xsd:dateTime')],
    ['profiles/money.ttl', `e:b a fin:Balance ; money:ofAccount e:acc . e:acc a fin:FinancialAccount ; skos:prefLabel "Current" . e:m a fin:MonetaryAmount ; schema:currency "GBP" .`, 'e:acc a fin:FinancialAccount ; skos:prefLabel "One", "Two" .'],
  ])('conforms for %s, where two classes use one name for different things', async (file, ok, bad) => {
    const c = await checksOf(await OntologyGraph.fromTurtle(fixtureText(file)));
    const doc = await c.document(P + ok);
    expect(c.json(doc)).toEqual([]);
    expect(await c.shacl(doc)).toEqual([]);
    const broken = await c.document(P + bad);
    expect(c.json(broken)).not.toEqual([]);
    expect(await c.shacl(broken)).not.toEqual([]);
  });
});

describe('patterns', () => {
  it('compare decimals with a bound as numbers, however they are written', () => {
    const bounds = ['0', '1', '-1', '0.5', '-0.5', '100', '10.05', '-10.05', '99.9', '1000', '007.10'];
    const values = [...bounds, '+0', '-0', '.5', '5.', '-.5', '0.49', '0.51', '00.50', '9', '10', '10.0', '10.04', '10.050', '10.06', '11', '99.89', '99.90', '99.91', '101', '-100', '7.1', '7.09', '7.11', '0.05', '-10.1', '-11', '999.999', '1000.0001'];
    for (const b of bounds) for (const side of ['min', 'max'] as const) for (const inclusive of [true, false]) {
      const re = new RegExp(decimalBound(b, side, inclusive)!, 'u');
      for (const v of values) {
        const c = compare(v, b);
        expect(re.test(v), `${v} ${side} ${b} ${inclusive}`).toBe(c === 0 ? inclusive : side === 'min' ? c > 0 : c < 0);
      }
      for (const v of ['', '.', '-', '1e3', 'x', '1 ']) expect(re.test(v), v).toBe(false);
    }
  });

  it('take no longer than the value is long', () => {
    // A value just above the bound with a long tail used to take time that grew with the square of its length.
    const start = performance.now();
    expect(new RegExp(decimalBound('0.0005', 'min', false)!, 'u').test(`0.0005${'1'.repeat(40_000)}x`)).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('take a date with a time only on a day that the calendar has', () => {
    // The schema took 2025-02-29T10:00:00, which the shapes refuse.
    const has = (v: string) => new RegExp(DATE_TIME_IN_CALENDAR, 'u').test(v);
    const two = (n: number) => String(n).padStart(2, '0');
    for (const year of [0, 4, 100, 400, 1900, 1999, 2000, 2024, 2025, 2100, 9999, 10_000, 10_004, 12_100, 12_345, 202_400]) for (let month = 0; month <= 13; month++) for (let day = 0; day <= 32; day++) {
      const date = new Date(0);
      date.setUTCFullYear(year, month - 1, day);
      const real = month >= 1 && month <= 12 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
      const text = `${String(year).padStart(4, '0')}-${two(month)}-${two(day)}T10:00:00`;
      expect(has(text), text).toBe(real);
      expect(has(`-${text}Z`), text).toBe(real);
    }
    for (const bad of ['02024-02-29T10:00:00', '024-02-28T10:00:00', '2024-02-29', '2024-02-29T25:00:00', 'x2024-02-29T10:00:00', '2024-02-29T10:00:00x']) expect(has(bad), bad).toBe(false);
    expect(datatypeSchema(XSD.dateTime).pattern).toBe(DATE_TIME_IN_CALENDAR);
  });

  it('know how XML Schema writes dates, times and durations', () => {
    const is = (k: string, v: string) => new RegExp(LEXICAL[k], 'u').test(v);
    for (const v of ['P1Y', 'P1Y2M3DT4H5M6.7S', 'PT1.5S', '-P3D', 'P2M', 'P1DT2H']) expect(is('duration', v), v).toBe(true);
    for (const v of ['P', 'PT', 'P1YT', '1Y', 'P1S']) expect(is('duration', v), v).toBe(false);
    expect([is('dateTime', '2026-01-01T10:00:00'), is('dateTimeStamp', '2026-01-01T10:00:00'), is('dateTimeStamp', '2026-01-01T10:00:00+01:00')]).toEqual([true, false, true]);
  });

  it('are JavaScript’s, or left out', () => {
    expect(ecmaPattern('^(AB\\-[0-9]\\-[a\\-z])$')).toBe('^(AB-[0-9]-[a\\-z])$');
    expect(new RegExp(ecmaPattern('^(\\w+)$')!, 'u').test('café')).toBe(true);
    // Digits of every script, and a dot for any character of a line, as in the shapes. JavaScript's own read fewer, so the schema refused good data.
    for (const [pattern, value] of [['^(\\d+)$', '\u0663\u0664'], ['^(.)$', '\u2028'], ['^([\\d.]+)$', '1.\u0663']]) expect(new RegExp(ecmaPattern(pattern)!, 'u').test(value), pattern).toBe(true);
    for (const [pattern, value] of [['^([^\\d])$', '\u0663'], ['^(\\D)$', '\u0663'], ['^(.)$', '\n'], ['^([.])$', 'a']]) expect(new RegExp(ecmaPattern(pattern)!, 'u').test(value), pattern).toBe(false);
    expect(ecmaPattern('^(\\i\\c*)$')).toBeUndefined();
    expect(ecmaPattern('^([a-z-[aeiou]])$')).toBeUndefined();
  });
});

describe('the TypeScript, the context and the schema of an ontology with awkward names', () => {
  it('has names of its own for properties called what every JavaScript object has', async () => {
    // With "hasOwnProperty" in the context no JSON-LD reader could read the data, and without a value it was still taken as given.
    const names = ['hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', 'toString', 'valueOf'];
    const g = apply(baseOntology(), ...names.map((localName): ChangeOp => ({ op: 'addDatatypeProperty', localName, label: localName, definition: 'A thing.', domain: [X('Place')], range: [XSD.integer], functional: true })));
    const c = await checksOf(g);
    expect(Object.keys(c.context).filter((k) => k in {})).toEqual([]);
    for (const [doc, ok] of [[{ '@type': 'Place' }, true], [{ '@type': 'Place', hasOwnProperty_: 1, valueOf_: 2 }, true], [{ '@type': 'Place', hasOwnProperty_: 'x' }, false]] as [Json, boolean][]) {
      expect(c.json(doc).length === 0, JSON.stringify(doc)).toBe(ok);
      expect((await c.shacl(doc)).length === 0, JSON.stringify(doc)).toBe(ok);
    }
  });

  it('compile, whatever the ontology calls its classes and properties', async () => {
    const g = apply(
      baseOntology(),
      ...['Thing', 'Address', 'AnyAgent', 'TypeName'].map((localName): ChangeOp => ({ op: 'addClass', localName, label: localName, definition: 'A thing.' })),
      ...['constructor', 'value'].map((localName): ChangeOp => ({ op: 'addDatatypeProperty', localName, label: localName, definition: 'A thing.', domain: [X('Thing')], range: [XSD.string] })),
      { op: 'addObjectProperty', localName: 'at', label: 'at', definition: 'Where.', domain: [X('Person')], range: [X('Agent')] },
    );
    const c = await checksOf(g);
    expect(c.json({ '@type': 'Thing', constructor_: ['x'], value_: ['y'] })).toEqual([]);
    expect(c.json({ '@type': 'Person', at: [{ '@type': 'Organisation' }] })).toEqual([]);
    expect(c.json({ '@type': 'Person', at: [{ '@type': 'Place' }] })).not.toEqual([]);
  });
});

describe('an ontology with very many classes', () => {
  it('has no definition about all of them at once, and still checks a record of each', async () => {
    // One definition about 2,000 classes made a function too big for a JavaScript validator to run.
    const turtle = Array.from({ length: 401 }, (_, i) => `<${X(`C${i}`)}> a owl:Class . <${X(`p${i}`)}> a owl:DatatypeProperty, owl:FunctionalProperty ; rdfs:domain <${X(`C${i}`)}> ; rdfs:range xsd:integer .`).join('\n');
    const c = await checksOf(await OntologyGraph.fromTurtle(`@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . <https://example.org/test> a owl:Ontology .\n${turtle}`));
    for (const d of Object.values(c.schema.$defs as Record<string, Json>)) expect((d.allOf as unknown[] | undefined)?.length ?? 0).toBeLessThanOrEqual(200);
    for (const i of [0, 199, 200, 400]) {
      expect(c.json({ '@type': `C${i}`, [`p${i}`]: 1 }), `C${i}`).toEqual([]);
      expect(c.json({ '@type': `C${i}`, [`p${i}`]: 'x' }), `C${i}`).not.toEqual([]);
    }
  }, 60000);
});

describe('a document that names its context by address', () => {
  it('has it written in place, once, wherever the first one is', () => {
    const own = 'https://example.org/def/test/1.0.0.context.jsonld';
    const doc = { '@context': own, '@type': 'Note', text: `about ${own} and $& too` };
    expect(namedContext(JSON.stringify(doc))).toBe(own);
    const written = writeOutContext(JSON.stringify(doc, null, 2), '{"@context":{"cost":"https://example.org/$1"}}');
    expect(JSON.parse(written)).toEqual({ ...doc, '@context': { cost: 'https://example.org/$1' } });
    expect(namedContext(written)).toBeUndefined();
    expect(namedContext('{"@context":{"a":"https://example.org/a"}}')).toBeUndefined();
  });

  // Anyone can post data, and this runs before the check's own time limit: 80 KB of spaces once took 8 seconds, and 2 MB would take hours.
  it('finds a context by its address quickly, whatever the text', () => {
    const spaces = ' '.repeat(1_000_000);
    const started = performance.now();
    expect(namedContext(`{"@context":${spaces}1}`)).toBeUndefined();
    expect(namedContext(`{"@context":[${spaces}1]}`)).toBeUndefined();
    expect(namedContext(`{"@context" : [ "https://example.org/c" ]}`)).toBe('https://example.org/c');
    expect(performance.now() - started).toBeLessThan(2_000);
  }, 20_000);
});
