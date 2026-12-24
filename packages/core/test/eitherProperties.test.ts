import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataFactory, Parser, Store } from 'n3';
import { describe, expect, it } from 'vitest';
import {
  NS, OntologyGraph, applyChangeOps, canonicalTriples, checkData, classifyChange, compareGraphs, diffOntologies, fromLinkML, importOntology, lint, owlReasoner, prepareOntology,
  structuralReasoner, termDetail, toKGCL, toLinkML, toManchester, toShacl, toShaclc, toWrapperClasses, upstreamOps,
} from '../src/index.js';
import type { ChangeOp, Restriction } from '../src/index.js';

/** docs/either-properties.md: a property whose value is a link in one place and text in another. */

const E = 'https://example.org/events#';
const S = 'https://schema.org/';
const XSD = NS.xsd;
const THING = NS.owl + 'Thing';
const LIT = NS.rdfs + 'Literal';
const RANGE = 'http://purl.org/dc/dcam/rangeIncludes';
const start = () => OntologyGraph.empty({ iri: 'https://example.org/events', namespace: E, prefix: 'ev', title: 'Events', description: 'Events and where they are.', license: 'https://creativecommons.org/licenses/by/4.0/', creators: ['A'] });
const run = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, { date: '2026-01-01' });
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => run(g, ...ops).graph;
const base = () => apply(start(),
  { op: 'addClass', localName: 'Event', label: 'event', definition: 'Something that happens at a time.' },
  { op: 'addClass', localName: 'Concert', label: 'concert', definition: 'An event with music.' },
  { op: 'addClass', localName: 'Place', label: 'place', definition: 'Somewhere people can go.' },
  { op: 'addClass', localName: 'Hall', label: 'hall', definition: 'A large room.' });
const LOCATION: ChangeOp = { op: 'addEitherProperty', localName: 'location', label: 'location', definition: 'Where something is.', domain: ['ev:Event'], range: ['ev:Place', 'xsd:string'] };
const withLocation = () => apply(base(), LOCATION);
const P = E + 'location';
const rule = (classIri: string, restriction: Restriction): ChangeOp => ({ op: 'addRestriction', classIri, restriction });
const off = (classIri: string, restriction: Restriction): ChangeOp => ({ op: 'removeRestriction', classIri, restriction });
const rules = (g: OntologyGraph, iri: string) => g.classView(iri).restrictions;
const reload = async (g: OntologyGraph) => OntologyGraph.fromTurtle(await g.toTurtle());
const triples = (g: OntologyGraph) => [...canonicalTriples(g.store)].sort();
const prop = (g: OntologyGraph, iri = P) => g.view().eitherProperties?.find((p) => p.iri === iri);

const CODES: ChangeOp[] = [
  { op: 'addConceptScheme', localName: 'Rooms', label: 'rooms', definition: 'Rooms that events are in.' } as ChangeOp,
  { op: 'addConcept', localName: 'red', label: 'red room', definition: 'The red room.', scheme: 'ev:Rooms' } as ChangeOp,
  { op: 'addConcept', localName: 'blue', label: 'blue room', definition: 'The blue room.', scheme: 'ev:Rooms' } as ChangeOp,
];

describe('a property that takes links or text', () => {
  it('is declared once, as an annotation property, with the kinds of value it takes', async () => {
    const g = withLocation();
    expect([...g.kindsOf(P)]).toEqual(['eitherProperty']);
    expect(prop(g)).toMatchObject({ kind: 'eitherProperty', domain: [E + 'Event'], range: [XSD + 'string', E + 'Place'].sort() });
    expect(g.view().annotationProperties.some((p) => p.iri === P)).toBe(false);
    const back = await reload(g);
    expect(triples(back)).toEqual(triples(g));
    expect(await back.toTurtle()).toBe(await g.toTurtle());
  });

  it('needs both a link and a text kind, and known ones', () => {
    const add = (range: string[]) => () => apply(base(), { ...LOCATION, range } as ChangeOp);
    expect(add(['ev:Place'])).toThrow(/needs both/);
    expect(add(['xsd:string'])).toThrow(/needs both/);
    expect(add([])).toThrow(/needs both/);
    expect(add(['ev:Nowhere', 'xsd:string'])).toThrow(/ev|Nowhere/);
    expect(prop(apply(base(), { ...LOCATION, range: ['ev:Place', 'owl:Thing', 'xsd:string', 'rdfs:Literal'] } as ChangeOp))!.range).toEqual([LIT, THING].sort());
  });

  const EACH: Restriction[] = [
    { property: P, kind: 'min', cardinality: 1 },
    { property: P, kind: 'max', cardinality: 2 },
    { property: P, kind: 'exactly', cardinality: 1 },
    { property: P, kind: 'min', cardinality: 1, filler: E + 'Place' },
    { property: P, kind: 'max', cardinality: 1, filler: XSD + 'string' },
    { property: P, kind: 'max', cardinality: 1, filler: LIT },
    { property: P, kind: 'min', cardinality: 1, filler: THING },
    { property: P, kind: 'only', filler: E + 'Place' },
    { property: P, kind: 'only', filler: XSD + 'string' },
    { property: P, kind: 'only', filler: THING },
    { property: P, kind: 'only', filler: LIT },
    { property: P, kind: 'only', filler: E + 'Rooms' },
    { property: P, kind: 'only', anyOf: [E + 'Place', XSD + 'string'].sort() },
    { property: P, kind: 'only', anyOf: [E + 'Rooms', XSD + 'date', XSD + 'string'].sort() },
    { property: P, kind: 'only', oneOf: [E + 'blue', E + 'red'] },
    { property: P, kind: 'value', filler: E + 'red' },
    { property: P, kind: 'value', literal: 'Online' },
  ];
  it.each(EACH.map((r) => [JSON.stringify({ ...r, property: undefined }), r] as const))('keeps the rule %s through a file, and takes it off cleanly', async (_, r) => {
    const g = apply(withLocation(), ...CODES);
    for (const extra of [{}, { strength: 'should' as const }, { messages: [{ text: 'Say where it is.', language: 'en' }] }]) {
      const ruled = apply(g, rule('ev:Event', { ...r, ...extra }));
      expect(rules(ruled, E + 'Event')).toEqual([{ ...r, ...extra }]);
      expect(rules(await reload(ruled), E + 'Event')).toEqual([{ ...r, ...extra }]);
      expect(() => apply(ruled, rule('ev:Event', r))).toThrow(/already/);
      expect(triples(apply(ruled, off('ev:Event', { ...r, ...('strength' in extra && { strength: extra.strength }) })))).toEqual(triples(g));
    }
  });

  it('can ask for real addresses, except where the value is always text', async () => {
    const only: Restriction = { property: P, kind: 'only', anyOf: [E + 'Place', XSD + 'string'].sort(), nodeKind: 'iri' };
    expect(rules(await reload(apply(withLocation(), rule('ev:Event', only))), E + 'Event')).toEqual([only]);
    const any: Restriction = { property: P, kind: 'only', filler: THING, nodeKind: 'iri' };
    const g = apply(withLocation(), rule('ev:Event', any));
    expect(rules(await reload(g), E + 'Event')).toEqual([any]);
    const { nodeKind: _, ...plain } = any;
    const unset = apply(g, { op: 'updateRestriction', classIri: 'ev:Event', restriction: plain, set: { nodeKind: null } });
    expect(rules(unset, E + 'Event')).toEqual([plain]);
    expect(() => apply(withLocation(), rule('ev:Event', { property: P, kind: 'only', filler: LIT, nodeKind: 'iri' }))).toThrow(/address/);
  });

  it('writes "some" as "at least 1", and one kind as that kind', () => {
    const g = apply(withLocation(), rule('ev:Event', { property: P, kind: 'some', filler: 'ev:Place' }), rule('ev:Concert', { property: P, kind: 'only', anyOf: ['ev:Place'] }));
    expect(rules(g, E + 'Event')).toEqual([{ property: P, kind: 'min', cardinality: 1, filler: E + 'Place' }]);
    expect(rules(g, E + 'Concert')).toEqual([{ property: P, kind: 'only', filler: E + 'Place' }]);
  });

  it('refuses several kinds on a property that has one', () => {
    const g = apply(base(), { op: 'addObjectProperty', localName: 'at', label: 'at', definition: 'Where it is.' });
    expect(() => apply(g, rule('ev:Event', { property: 'ev:at', kind: 'only', anyOf: ['ev:Place', 'ev:Hall'] }))).toThrow(/links or text/);
    expect(() => apply(withLocation(), rule('ev:Event', { property: P, kind: 'min', cardinality: 1, anyOf: ['ev:Place', 'xsd:string'] }))).toThrow(/only/);
  });

  it('is refused where OWL would need one kind', () => {
    const g = withLocation();
    expect(() => apply(g, { op: 'setCharacteristics', iri: P, characteristics: ['functional'] })).toThrow(/at most 1/);
    expect(() => apply(g, { op: 'addObjectProperty', localName: 'venue', label: 'venue', definition: 'Where an event is held.', subPropertyOf: [P] })).toThrow(/super-property/);
  });

  it('follows a rename, a deleted code and a deleted kind of value', () => {
    let g = apply(withLocation(), ...CODES, rule('ev:Event', { property: P, kind: 'only', oneOf: ['ev:red', 'ev:blue'] }), rule('ev:Concert', { property: P, kind: 'min', cardinality: 1, filler: 'ev:Place' }));
    g = apply(g, { op: 'removeTerm', iri: 'ev:red' } as ChangeOp);
    expect(rules(g, E + 'Event')).toEqual([{ property: P, kind: 'only', oneOf: [E + 'blue'] }]);
    expect(() => apply(g, { op: 'removeTerm', iri: 'ev:blue' } as ChangeOp)).toThrow(/only code/);
    g = apply(g, { op: 'renameTerm', iri: P, newLocalName: 'whereabouts' } as ChangeOp);
    expect(rules(g, E + 'Concert')[0].property).toBe(E + 'whereabouts');
    const gone = apply(g, { op: 'removeTerm', iri: 'ev:Place' } as ChangeOp);
    expect(prop(gone, E + 'whereabouts')!.range).toEqual([XSD + 'string', THING].sort());
    expect(rules(gone, E + 'Concert')).toEqual([]);
  });

  it('is reused from another vocabulary', () => {
    const g = apply(base(), { op: 'reuseTerm', iri: 'schema:location', kind: 'eitherProperty', label: 'location' });
    expect(prop(g, S + 'location')!.range).toEqual([XSD + 'string', THING].sort());
    const own = apply(base(), { op: 'reuseTerm', iri: 'dcterms:creator', kind: 'eitherProperty', label: 'creator' });
    expect(prop(own, NS.dcterms + 'creator')).toBeTruthy();
    expect(own.metadata().creators).toEqual(base().metadata().creators);
  });
});

describe('changing a property to and from this kind', () => {
  const before = () => apply(base(), ...CODES,
    { op: 'addObjectProperty', localName: 'at', label: 'at', definition: 'Where an event is.', domain: ['ev:Event'], range: ['ev:Place'], characteristics: ['functional'] },
    rule('ev:Event', { property: 'ev:at', kind: 'some', filler: 'ev:Place', messages: [{ text: 'Say where.', language: 'en' }] }),
    rule('ev:Concert', { property: 'ev:at', kind: 'only', filler: 'ev:Hall', strength: 'should' }));
  const AT = E + 'at';

  it('keeps the rules of an object property on each class', async () => {
    const { graph, warnings } = run(before(), { op: 'setPropertyKind', iri: 'ev:at', kind: 'eitherProperty' });
    expect(prop(graph, AT)!.range).toEqual([XSD + 'string', E + 'Place'].sort());
    expect(rules(graph, E + 'Event')).toEqual(expect.arrayContaining([
      { property: AT, kind: 'min', cardinality: 1, messages: [{ text: 'Say where.', language: 'en' }] }, { property: AT, kind: 'max', cardinality: 1 },
    ]));
    expect(rules(graph, E + 'Concert')).toEqual([{ property: AT, kind: 'only', filler: E + 'Hall', strength: 'should' }]);
    expect(warnings).toEqual([]);
    expect(graph.store.countQuads(null, NS.owl + 'onProperty', AT, null)).toBe(0);
    expect(triples(await reload(graph))).toEqual(triples(graph));
  });

  it('goes back, with the rules that fit', () => {
    const either = apply(before(), { op: 'setPropertyKind', iri: 'ev:at', kind: 'eitherProperty' });
    const back = apply(either, { op: 'setPropertyKind', iri: 'ev:at', kind: 'objectProperty' });
    expect([...back.kindsOf(AT)]).toEqual(['objectProperty']);
    expect(back.propertyView(AT, 'objectProperty').range).toEqual([E + 'Place']);
    expect(rules(back, E + 'Concert')).toEqual([{ property: AT, kind: 'only', filler: E + 'Hall', strength: 'should' }]);
    expect(back.store.countQuads(null, RANGE, null, null)).toBe(0);
    expect(back.store.countQuads(RANGE, null, null, null)).toBe(0);
  });

  it('says which rule is in the way', () => {
    const g = apply(withLocation(), rule('ev:Concert', { property: P, kind: 'only', filler: 'xsd:string' }));
    expect(() => apply(g, { op: 'setPropertyKind', iri: P, kind: 'objectProperty' })).toThrow(/Concert.*text/);
    const text = apply(g, { op: 'setPropertyKind', iri: P, kind: 'datatypeProperty' });
    expect(text.propertyView(P, 'datatypeProperty').range).toEqual([XSD + 'string']);
    expect(() => apply(withLocation(), { op: 'setPropertyKind', iri: P, kind: 'eitherProperty' })).toThrow(/already/);
    expect(() => apply(before(), { op: 'setPropertyKind', iri: 'ev:at', kind: 'datatypeProperty' })).toThrow(/first/);
  });

  it('keeps a code list on the classes the property is for', () => {
    const g = apply(before(), { op: 'setCodeList', property: 'ev:at', scheme: 'ev:Rooms' } as ChangeOp, off('ev:Event', { property: 'ev:at', kind: 'some', filler: 'ev:Place' }));
    const either = apply(g, { op: 'setPropertyKind', iri: 'ev:at', kind: 'eitherProperty' });
    expect(rules(either, E + 'Event')).toContainEqual({ property: AT, kind: 'only', anyOf: [E + 'Rooms', XSD + 'string'].sort() });
  });
});

describe('a file that declares a property as both kinds', () => {
  const file = `@prefix : <${E}> . @prefix owl: <${NS.owl}> . @prefix rdfs: <${NS.rdfs}> . @prefix xsd: <${XSD}> . @prefix dcterms: <${NS.dcterms}> .
    <https://example.org/events> a owl:Ontology ; dcterms:title "Events"@en ; dcterms:description "Events."@en ; dcterms:license <https://creativecommons.org/licenses/by/4.0/> .
    :Event a owl:Class ; rdfs:label "event"@en ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty :location ; owl:minCardinality 1 ] .
    :Place a owl:Class ; rdfs:label "place"@en .
    :location a owl:ObjectProperty, owl:DatatypeProperty ; rdfs:label "location"@en ; rdfs:domain :Event ; rdfs:range :Place, xsd:string .`;
  const opts = { title: 'Events', description: 'Events.', prefix: 'ev' };

  it('is imported as one that takes links or text, and says so', async () => {
    const { graph, notes } = await importOntology(file, opts);
    expect(prop(graph)).toMatchObject({ range: [XSD + 'string', E + 'Place'].sort() });
    expect(rules(graph, E + 'Event')).toEqual([{ property: P, kind: 'min', cardinality: 1 }]);
    expect(notes).toHaveLength(1);
    expect(notes![0]).toMatch(/takes links or text/);
  });

  it('is left as it is, with the reason, where a longer expression uses it', async () => {
    const more = file + ` :Venue a owl:Class ; owl:equivalentClass [ a owl:Class ; owl:intersectionOf ( :Place [ a owl:Restriction ; owl:onProperty :location ; owl:someValuesFrom :Place ] ) ] .`;
    const { graph, notes } = await importOntology(more, opts);
    expect(prop(graph)).toBeUndefined();
    expect(notes![0]).toMatch(/Venue/);
  });

  it('says nothing about a file with no such property', async () => {
    expect((await importOntology(file.replace('owl:ObjectProperty, ', '').replace(':Place, xsd', 'xsd'), opts)).notes).toBeUndefined();
  });
});

/** Which things in the data break a rule, with the message each shows. */
async function findings(g: OntologyGraph, data: string): Promise<{ on: string; severity: string; message: string }[]> {
  const prepared = await prepareOntology(g, await toShacl(g));
  const report = await checkData(prepared, `@prefix ev: <${E}> . @prefix xsd: <${XSD}> . ${data}`, 'turtle', { baseIRI: 'https://data.example/', maxTriples: 1000, turtle: true });
  return report.results.map((r) => ({ on: (r.focusNode ?? '').replace(E, ''), severity: r.severity, message: r.message ?? '' })).sort((a, b) => a.on.localeCompare(b.on));
}

describe('the data checks', () => {
  const DATA = `ev:place a ev:Place . ev:red a ev:Room .
    ev:link a ev:Event ; ev:location ev:place . ev:text a ev:Event ; ev:location "Leeds" .
    ev:number a ev:Event ; ev:location 5 . ev:other a ev:Event ; ev:location ev:red . ev:blank a ev:Event ; ev:location [ a ev:Place ] .`;
  const broken = async (g: OntologyGraph, data = DATA) => (await findings(g, data)).map((f) => f.on);

  it('takes a link to the class or text, and nothing else, on a class in the domain', async () => {
    const g = withLocation();
    expect(await broken(g)).toEqual(['number', 'other']);
    const ttl = await toShacl(g);
    expect(ttl).toMatch(/sh:or \(/);
    expect(await toShaclc(g)).toMatch(/xsd:string\s?\|/);
  });

  it('takes one kind on one class and another on the next', async () => {
    const g = apply(withLocation(), rule('ev:Event', { property: P, kind: 'only', filler: 'ev:Place' }), rule('ev:Concert', { property: P, kind: 'only', filler: 'xsd:string' }));
    expect(await broken(g)).toEqual(['number', 'other', 'text']);
    expect(await broken(g, DATA.replaceAll('ev:Event', 'ev:Concert'))).toEqual(['blank', 'link', 'number', 'other']);
    expect(await toShacl(g)).not.toMatch(/sh:or/);
  });

  it.each([
    [{ kind: 'min', cardinality: 1, filler: E + 'Place' }, ['number', 'other', 'text']],
    [{ kind: 'max', cardinality: 0, filler: XSD + 'string' }, ['text']],
    [{ kind: 'max', cardinality: 0, filler: LIT }, ['number', 'text']],
    [{ kind: 'max', cardinality: 0, filler: THING }, ['blank', 'link', 'other']],
    [{ kind: 'only', filler: THING }, ['number', 'text']],
    [{ kind: 'only', filler: LIT }, ['blank', 'link', 'other']],
    [{ kind: 'only', filler: E + 'Rooms' }, ['blank', 'link', 'number', 'text']],
    [{ kind: 'only', oneOf: [E + 'red'] }, ['blank', 'link', 'number', 'text']],
    [{ kind: 'only', anyOf: [E + 'Rooms', XSD + 'integer'] }, ['blank', 'link', 'text']],
    [{ kind: 'only', anyOf: [LIT, THING] }, []],
    [{ kind: 'value', literal: 'Leeds' }, ['blank', 'link', 'number', 'other']],
    [{ kind: 'min', cardinality: 1, nodeKind: 'iri' }, ['blank']],
    [{ kind: 'only', filler: THING, nodeKind: 'iri' }, ['blank', 'number', 'text']],
    [{ kind: 'max', cardinality: 0 }, ['blank', 'link', 'number', 'other', 'text']],
  ] as [Omit<Restriction, 'property'>, string[]][])('checks %j, in Turtle and in SHACLC, with its own message, and as advice', async (r, expected) => {
    // Without a domain, so that only the rule is checked.
    const g = apply(base(), ...CODES, { ...LOCATION, domain: [], range: ['owl:Thing', 'rdfs:Literal'] } as ChangeOp);
    expect(await broken(g)).toEqual([]);
    const ruled = apply(g, rule('ev:Event', { property: P, ...r } as Restriction));
    expect(await broken(ruled)).toEqual(expected);
    await toShaclc(ruled);
    const said = apply(g, rule('ev:Event', { property: P, ...r, strength: 'should', messages: [{ text: 'Say it properly.', language: 'en' }] } as Restriction));
    const found = await findings(said, DATA);
    expect(found.map((f) => f.on)).toEqual(expected);
    for (const f of found) expect(f).toMatchObject({ severity: 'Warning', message: expect.stringContaining('Say it properly.') });
    await toShaclc(said);
  });

  it('checks a datatype of the ontology by its limits, beside a link', async () => {
    const g = apply(base(), { op: 'addDatatype', localName: 'Code', label: 'code', definition: 'A room code.', base: 'xsd:string', facets: { pattern: '[A-Z]{2}', maxLength: 2 } } as ChangeOp, { ...LOCATION, range: ['ev:Place', 'ev:Code'] } as ChangeOp);
    expect(await broken(g, DATA + ' ev:ok a ev:Event ; ev:location "AB" .')).toEqual(['number', 'other', 'text']);
    await toShaclc(g);
  });
});

describe('generated classes', () => {
  const GEN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.gen', 'test');
  it('read and write a union, and one type where a class has one', async () => {
    const g = apply(withLocation(), rule('ev:Concert', { property: P, kind: 'only', filler: 'xsd:string' }), rule('ev:Concert', { property: P, kind: 'exactly', cardinality: 1 }),
      rule('ev:Hall', { property: P, kind: 'only', anyOf: ['ev:Place', 'ev:Event', 'xsd:date', 'xsd:integer'] }), rule('ev:Hall', { property: P, kind: 'max', cardinality: 1 }));
    const mod = await toWrapperClasses(g, { name: 'events' });
    expect(mod.ts).toMatch(/class Event [^]*?get location\(\): Set<Place \| string>/);
    expect(mod.ts).toMatch(/class Concert [^]*?get location\(\): string \{/);
    expect(mod.ts).toMatch(/class Hall [^]*?get location\(\): Event \| Place \| Thing \| number \| Date \| undefined/);
    expect(mod.dts).not.toMatch(/eitherAs|eitherFrom|return |ILangString/);
    const dir = path.join(GEN, `either-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    try {
      const file = (name: string, text: string) => writeFileSync(path.join(dir, name), text);
      file('package.json', '{"type":"module"}');
      file('source.ts', mod.ts);
      file('index.js', mod.js);
      file('index.d.ts', mod.dts);
      file('use.ts', `import { Event, Place } from './index.js'; import { DataFactory, Store } from 'n3';
        const e = new Event('https://example.org/e', new Store(), DataFactory); for (const x of e.location) { const y: string | Place = x; void y; } e.location.add('Leeds');`);
      file('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, module: 'nodenext', moduleResolution: 'nodenext', target: 'es2022', noEmit: true, types: [] }, files: ['source.ts', 'use.ts'] }));
      try {
        execFileSync(path.join(GEN, '..', '..', 'node_modules', '.bin', 'tsc'), ['-p', dir], { stdio: 'pipe' });
      } catch (err) {
        throw new Error(String((err as { stdout?: Buffer }).stdout));
      }
      const { Event, Place, Hall, Concert, Thing } = await import(path.join(dir, 'index.js'));
      const store = new Store(new Parser().parse(`@prefix ev: <${E}> . ev:a a ev:Event ; ev:location ev:p, "Leeds" . ev:p a ev:Place . ev:h ev:location "2026-01-02"^^<${XSD}date> . ev:h2 ev:location ev:p . ev:h3 ev:location ev:x .`));
      const of = (C: new (...a: unknown[]) => { location: unknown }, id: string) => new C(E + id, store, DataFactory);
      const both = [...(of(Event, 'a').location as Set<unknown>)];
      expect(both.find((x) => typeof x === 'string')).toBe('Leeds');
      expect(both.find((x) => typeof x !== 'string')).toBeInstanceOf(Place);
      expect(of(Hall, 'h').location).toEqual(new Date('2026-01-02'));
      expect(of(Hall, 'h2').location).toBeInstanceOf(Place);
      expect(of(Hall, 'h3').location).toBeInstanceOf(Thing);
      const written = (value: unknown) => {
        const h = of(Hall, 'w');
        h.location = value;
        return store.getObjects(DataFactory.namedNode(E + 'w'), DataFactory.namedNode(P), null)[0];
      };
      expect(written(5)).toEqual(DataFactory.literal('5', DataFactory.namedNode(XSD + 'integer')));
      expect(written(new Date('2026-01-02'))).toEqual(DataFactory.literal('2026-01-02', DataFactory.namedNode(XSD + 'date')));
      expect(written(new Place(E + 'p', store, DataFactory)).value).toBe(E + 'p');
      const c = of(Concert, 'c');
      c.location = 'Bath';
      expect(c.location).toBe('Bath');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('the other formats and checks', () => {
  const ruled = () => apply(withLocation(), ...CODES,
    rule('ev:Event', { property: P, kind: 'min', cardinality: 1, messages: [{ text: 'Say where.', language: 'en' }] }),
    rule('ev:Concert', { property: P, kind: 'only', anyOf: ['ev:Hall', 'xsd:string'] }), rule('ev:Concert', { property: P, kind: 'max', cardinality: 1, strength: 'should' }));

  it('keeps OWL 2 DL valid and the rest reasoned about, and says that these rules were left out', async () => {
    const g = apply(ruled(), { op: 'addDisjointness', classes: ['ev:Event', 'ev:Place'] }, { op: 'addClass', localName: 'Muddle', label: 'muddle', definition: 'An event that is a place.', subClassOf: ['ev:Event', 'ev:Place'] });
    const r = await owlReasoner(g);
    expect(r).toMatchObject({ engine: 'sparq', checked: 'complete', consistent: true, unsatisfiable: [E + 'Muddle'] });
    expect(r.explanation).toMatch(/ev:location were left out of the logic check/);
    expect(JSON.stringify(r.profile ?? '')).not.toMatch(/violation/i);
    // A rule that needs one of a class nothing can be in is a check on data, and makes no class impossible.
    expect(structuralReasoner(apply(g, rule('ev:Hall', { property: P, kind: 'min', cardinality: 1, filler: 'ev:Muddle' }))).unsatisfiable).toEqual([E + 'Muddle']);
  });

  it('goes to LinkML as any_of and comes back', async () => {
    const yaml = toLinkML(ruled());
    expect(yaml).toMatch(/location:\n\s+slot_uri: ev:location[^]*?any_of:\n\s+- range: string\n\s+- range: Place/);
    const back = await fromLinkML(yaml);
    expect(prop(back)).toMatchObject({ range: prop(ruled())!.range, domain: [E + 'Event'] });
    for (const c of ['Event', 'Concert']) expect(rules(back, E + c)).toEqual(rules(ruled(), E + c));
  });

  it('is read from a LinkML schema of someone else', async () => {
    const g = await fromLinkML(`id: https://example.org/s\nname: s\nprefixes: { s: https://example.org/s# }\ndefault_prefix: s
classes: { Place: {}, Visit: { slots: [at], slot_usage: { at: { required: true, range: Place } } } }
slots: { at: { multivalued: false, any_of: [{ range: Place }, { range: string }] } }`);
    expect(g.view().eitherProperties).toMatchObject([{ range: [XSD + 'string', 'https://example.org/s#Place'], domain: ['https://example.org/s#Visit'] }]);
    expect(rules(g, 'https://example.org/s#Visit').map((r) => r.kind).sort()).toEqual(['max', 'min', 'only']);
  });

  it('is an annotation property in Manchester syntax, and has KGCL lines', () => {
    expect(toManchester(ruled())).toMatch(/AnnotationProperty: ev:location\n[^]*?dcam:rangeIncludes|AnnotationProperty: ev:location/);
    const lines = toKGCL([LOCATION, { op: 'setPropertyKind', iri: 'ev:location', kind: 'datatypeProperty' }, rule('ev:Event', { property: P, kind: 'only', anyOf: ['ev:Hall', 'xsd:string'] })], ruled().prefixes, E);
    expect(lines.join('\n')).toMatch(/links or text[^]*make ev:location a data property[^]*ev:Hall or xsd:string/);
  });

  it('is linted like any property, without calling its kinds of value an intersection', () => {
    const codes = (g: OntologyGraph) => lint(g).filter((i) => i.iri === P || i.message.includes('ev:location')).map((i) => i.code);
    expect(codes(ruled())).toEqual([]);
    expect(codes(apply(withLocation(), { op: 'setDomainRange', iri: P, domain: ['ev:Event', 'ev:Hall'] }))).toEqual(['multiple-domains']);
    expect(lint(apply(ruled(), { op: 'deprecateTerm', iri: 'ev:Hall', reason: 'Old.' } as ChangeOp)).find((i) => i.code === 'deprecated-term-used')?.message).toMatch(/ev:Concert/);
  });

  it('is found, with where it is used', () => {
    expect(termDetail(ruled().view(), E + 'Hall')!.usedBy).toEqual([expect.objectContaining({ iri: E + 'Concert' })]);
    expect(termDetail(ruled().view(), P)).toMatchObject({ kind: 'eitherProperty' });
  });

  it('is handed to another ontology with its kinds', () => {
    const target = OntologyGraph.empty({ iri: 'https://example.org/up', namespace: 'https://example.org/up#', prefix: 'up', title: 'Up', description: 'Up.', license: 'https://creativecommons.org/licenses/by/4.0/', creators: ['A'] });
    const { ops } = upstreamOps(withLocation(), [P], target);
    expect(ops).toMatchObject([{ op: 'addEitherProperty', range: [THING, XSD + 'string'] }]);
    expect(() => apply(target, ...ops)).not.toThrow();
  });

  const verdict = (a: OntologyGraph, b: OntologyGraph) => {
    const c = classifyChange(diffOntologies(a, b), a, b);
    return [c.level, ...new Set(c.reasons.filter((r) => r.level === c.level).map((r) => r.rule))];
  };
  it('classifies what changes', () => {
    const g = withLocation();
    const only = (...anyOf: string[]) => rule('ev:Event', { property: P, kind: 'only', anyOf });
    const object = apply(base(), { op: 'addObjectProperty', localName: 'location', label: 'location', definition: 'Where something is.', domain: ['ev:Event'], range: ['ev:Place'] });
    expect(verdict(base(), g)).toEqual(['minor', 'term-added']);
    expect(verdict(object, apply(object, { op: 'setPropertyKind', iri: P, kind: 'eitherProperty' }))).toEqual(['major', 'term-kind-changed']);
    expect(verdict(g, apply(g, { op: 'setPropertyKind', iri: P, kind: 'datatypeProperty' }))).toEqual(['major', 'term-kind-changed']);
    expect(verdict(g, apply(g, { op: 'setDomainRange', iri: P, range: ['owl:Thing', 'xsd:string'] }))).toEqual(['minor', 'value-kinds-widened']);
    expect(verdict(g, apply(g, { op: 'setDomainRange', iri: P, range: ['ev:Place', 'xsd:date'] }))).toEqual(['major', 'value-kinds-narrowed']);
    expect(verdict(g, apply(g, only('ev:Place', 'xsd:string')))).toEqual(['major', 'restriction-universal-added']);
    const a = apply(g, only('ev:Place'));
    expect(verdict(a, apply(a, off('ev:Event', { property: P, kind: 'only', filler: 'ev:Place' }), only('ev:Place', 'xsd:string')))).toEqual(['minor', 'value-kinds-widened']);
    expect(verdict(apply(g, only('ev:Place', 'xsd:string')), a)).toEqual(['major', 'value-kinds-narrowed']);
    expect(verdict(g, apply(g, rule('ev:Event', { property: P, kind: 'max', cardinality: 1, strength: 'should' })))).toEqual(['minor', 'advice-changed']);
    const noted = apply(a, { op: 'updateRestriction', classIri: 'ev:Event', restriction: { property: P, kind: 'only', filler: 'ev:Place' }, set: { messages: [{ text: 'A place.', language: 'en' }] } });
    expect(verdict(a, noted)).toEqual(['patch', 'rule-message-changed']);
  });

  it('compares a rule by what it asks of data, not by its message', async () => {
    const a = apply(withLocation(), rule('ev:Event', { property: P, kind: 'max', cardinality: 1 }));
    const noted = apply(withLocation(), rule('ev:Event', { property: P, kind: 'max', cardinality: 1, messages: [{ text: 'One.', language: 'en' }] }));
    const relation = async (x: OntologyGraph, y: OntologyGraph) => (await compareGraphs(x, y)).terms.find((t) => t.iri === E + 'Event')!.relation;
    expect(await relation(a, noted)).toBe('equivalent');
    expect(await relation(withLocation(), a)).toBe('tightened');
  });
});
