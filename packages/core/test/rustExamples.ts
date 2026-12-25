import { applyChangeOps, NS, OntologyGraph, XSD, type ChangeOp, type FieldRule, type Restriction } from '../src/index.js';
import { baseOntology, X } from './helpers.js';

/** Ontologies for the Rust types (rust.test.ts and rust-proof.ts): one of every kind of rule, and names and texts that would break a careless generator. */

const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, { date: '2026-01-01', author: 'Test Author' }).graph;
const named = (localName: string, definition = `The ${localName} of a thing.`) => ({ localName, label: localName, definition });
const text = (localName: string, on: string, range: string, functional = true): ChangeOp => ({ op: 'addDatatypeProperty', ...named(localName), domain: [X(on)], range: [range], functional });
const link = (localName: string, on: string, range: string, functional = true): ChangeOp => ({ op: 'addObjectProperty', ...named(localName), domain: [X(on)], range: [X(range)], ...(functional && { characteristics: ['functional' as const] }) });
const rule = (on: string, restriction: Restriction): ChangeOp => ({ op: 'addRestriction', classIri: X(on), restriction });
const between = (on: string, r: FieldRule): ChangeOp => ({ op: 'addFieldRule', classIri: X(on), rule: r });
const datatype = (localName: string, base: string, facets: Record<string, string | number>): ChangeOp => ({ op: 'addDatatype', ...named(localName), base, facets }) as never;

/** Values of every datatype, codes, links, links or text, with rules and advice about each. */
export function orders(): OntologyGraph {
  return apply(
    baseOntology(),
    { op: 'addClass', ...named('Order') },
    { op: 'addClass', ...named('GiftOrder'), subClassOf: [X('Order')] },
    { op: 'addConceptScheme', ...named('Status') },
    ...['open', 'sent', 'returned'].map((c): ChangeOp => ({ op: 'addConcept', ...named(c, `An order that is ${c}.`), scheme: X('Status') })),
    { op: 'setCodeOrder', scheme: X('Status'), order: [X('open'), X('sent'), X('returned')] },
    datatype('Reference', XSD.string, { pattern: 'AB\\-[0-9]{3}(\\d|x)?' }), datatype('Note', XSD.string, { minLength: 2, maxLength: 5 }),
    datatype('Price', XSD.decimal, { minInclusive: '0.5', maxExclusive: '100' }), datatype('Rating', XSD.integer, { minInclusive: '1', maxInclusive: '5' }),
    datatype('Share', NS.xsd + 'double', { minExclusive: '0', maxInclusive: '1' }),
    { op: 'addDatatype', ...named('Size'), values: ['S', 'M'], base: XSD.string } as never,
    text('reference', 'Order', X('Reference')), text('note', 'Order', X('Note')), text('price', 'Order', X('Price')), text('rating', 'Order', X('Rating')),
    text('share', 'Order', X('Share')), text('size', 'Order', X('Size')), text('placed', 'Order', XSD.date), text('due', 'Order', XSD.date), text('sentAt', 'Order', XSD.dateTime),
    text('stamp', 'Order', NS.xsd + 'dateTimeStamp'), text('took', 'Order', NS.xsd + 'duration'), text('urgent', 'Order', XSD.boolean), text('weight', 'Order', NS.xsd + 'double'),
    text('items', 'Order', NS.xsd + 'positiveInteger'), text('serial', 'Order', NS.xsd + 'unsignedLong'), text('tag', 'Order', XSD.string, false), text('lots', 'Order', XSD.integer, false),
    text('greeting', 'Order', NS.rdf + 'langString', false),
    link('buyer', 'Order', 'Agent'), link('helper', 'Order', 'Person', false), link('near', 'Order', 'Place', false),
    { op: 'addObjectProperty', ...named('about'), domain: [X('Order')] },
    { op: 'addObjectProperty', ...named('status'), domain: [X('Order')], range: [NS.skos + 'Concept'], characteristics: ['functional'] },
    { op: 'setCodeList', property: X('status'), scheme: X('Status') },
    { op: 'addObjectProperty', ...named('steps'), domain: [X('Order')], range: [NS.skos + 'Concept'] },
    { op: 'setCodeList', property: X('steps'), scheme: X('Status') },
    { op: 'addEitherProperty', ...named('venue'), domain: [X('Order')], range: [X('Place'), XSD.string, XSD.date] },
    rule('Order', { property: X('reference'), kind: 'exactly', cardinality: 1, messages: [{ text: 'Every order has a “reference”.', language: 'en' }] }),
    rule('Order', { property: X('tag'), kind: 'max', cardinality: 3 }),
    rule('Order', { property: X('helper'), kind: 'only', filler: X('Person'), nodeKind: 'iri' }),
    rule('Order', { property: X('helper'), kind: 'max', cardinality: 1, filler: X('Employee') }),
    rule('Order', { property: X('venue'), kind: 'max', cardinality: 1, filler: XSD.date }),
    rule('Order', { property: X('note'), kind: 'min', cardinality: 1, strength: 'should' }),
    rule('Order', { property: X('steps'), kind: 'only', oneOf: [X('open'), X('sent')], strength: 'may' }),
    rule('GiftOrder', { property: X('tag'), kind: 'min', cardinality: 2 }),
    rule('GiftOrder', { property: X('status'), kind: 'only', oneOf: [X('open'), X('sent')] }),
    rule('GiftOrder', { property: X('lots'), kind: 'value', literal: '4' }),
    between('Order', { kind: 'group', count: 'atMostOne', properties: [X('weight'), X('items'), X('serial')] }),
    between('Order', { kind: 'condition', when: { property: X('status'), is: 'oneOf', values: [X('sent')] }, then: { property: X('sentAt'), is: 'given' } }),
    between('Order', { kind: 'condition', when: { property: X('rating'), is: 'oneOf', values: ['1', '2'], datatype: XSD.integer }, then: { property: X('tag'), is: 'oneOf', values: ['a', 'b'], datatype: XSD.string } }),
    between('Order', { kind: 'compare', property: X('placed'), compare: 'lessThanOrEquals', other: X('due') }),
    between('GiftOrder', { kind: 'group', count: 'atLeastOne', properties: [X('urgent'), X('about')], strength: 'should' }),
  );
}

/** Names that are Rust's own or clash with each other once written its way, and text that tries to leave its string or comment. */
export async function awkward(): Promise<OntologyGraph> {
  const nasty = 'Ends here */ or "here\\" or\n#[test] fn x() {}\r```\nassert!(false)\n```\n\u202e txet {braces} {{ $crate';
  const g = apply(
    baseOntology(),
    ...['Option', 'String', 'Vec', 'Box', 'Other', 'Value', 'Self', 'AnyRecord', 'AnyAgent', 'Link', 'Record', 'Unknown', 'Graph', 'Thing', 'Status'].map((n): ChangeOp => ({ op: 'addClass', ...named(n, nasty) })),
    { op: 'addConceptScheme', ...named('Status2', nasty) }, { op: 'addConceptScheme', ...named('Vec2') },
    ...['type', 'Other', 'other', '1st', 'Self'].map((c): ChangeOp => ({ op: 'addConcept', localName: `k-${c}`, label: nasty, definition: nasty, scheme: X('Status2') })),
    ...['type', 'self', 'crate', 'id', 'types', 'other', 'fooBar', 'gen', 'place', 'found', 'at', 'v', 'new', 'check'].map((n): ChangeOp => ({ op: 'addDatatypeProperty', localName: n, label: n, definition: nasty, domain: [X('Option')], range: [XSD.string], functional: true })),
    { op: 'addDatatype', ...named('Odd'), base: XSD.string, facets: { pattern: '["\\\\/*{}]+(é|\u{1f600})?' } } as never,
    text('odd', 'String', X('Odd'), false), link('string', 'String', 'String'), link('boxed', 'String', 'Box', false),
    rule('Option', { property: X('type'), kind: 'min', cardinality: 1, messages: [{ text: nasty.slice(0, 40), language: 'en' }] }),
  );
  // Names that Concord wouldn't let anyone choose, but that an imported ontology can have.
  const more = ['foo_bar', 'FooBar', 'été', 'a-b'].map((n) => `<${X(n)}> a <${NS.owl}DatatypeProperty>, <${NS.owl}FunctionalProperty> ; <${NS.rdfs}domain> <${X('Option')}>, <${X('Vec')}> ; <${NS.rdfs}range> <${XSD.integer}> .`);
  return OntologyGraph.fromTurtle([await g.toTurtle(), ...more, `<${X('snake_case')}> a <${NS.owl}Class> . <${X('snake-case')}> a <${NS.owl}Class> .`].join('\n'));
}
