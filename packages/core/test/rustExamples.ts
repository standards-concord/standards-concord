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

/** Values that go together in one list, and the types a record states (docs/rules-between-fields.md), each about a class of its own so that no rule hides another. */
export function together(): OntologyGraph {
  const facet = (is: 'includes' | 'excludes', values: string[]) => ({ property: X('facet'), is, values: values.map(X) });
  const when = { property: X('facet'), is: 'oneOf' as const, values: [X('refinance')] };
  const word = (is: 'includes' | 'excludes', values: string[]) => ({ property: X('word'), is, values, datatype: XSD.string });
  const classes = ['Needs', 'Bars', 'Words', 'NoWord', 'Venues', 'NoLink', 'One', 'Advised', 'Credential', 'Plain', 'Ordered', 'Numbered', 'Alike', 'Apart', 'LinkedAlike', 'CodesApart'];
  return apply(
    baseOntology(),
    ...['Verifiable', 'Draft', 'Signed'].map((n): ChangeOp => ({ op: 'addClass', ...named(n) })),
    ...classes.map((n): ChangeOp => ({ op: 'addClass', ...named(n) })),
    { op: 'addClass', ...named('NarrowCredential'), subClassOf: [X('Credential')] },
    { op: 'addConceptScheme', ...named('Facet') },
    ...['refinance', 'purchase', 'cashOut', 'noCashOut'].map((c): ChangeOp => ({ op: 'addConcept', ...named(c), scheme: X('Facet') })),
    { op: 'addObjectProperty', ...named('facet'), domain: classes.map(X), range: [NS.skos + 'Concept'] },
    { op: 'setCodeList', property: X('facet'), scheme: X('Facet') },
    { op: 'addDatatypeProperty', ...named('word'), domain: classes.map(X), range: [XSD.string] },
    { op: 'addDatatypeProperty', ...named('grade'), domain: classes.map(X), range: [XSD.integer], functional: true },
    { op: 'addObjectProperty', ...named('friend'), domain: classes.map(X) },
    { op: 'addEitherProperty', ...named('venue'), domain: classes.map(X), range: [X('Place'), XSD.string] },
    text('signature', 'Signed', XSD.string),
    // Lists that are compared with each other.
    ...['Ordered', 'Numbered', 'Alike', 'Apart'].flatMap((on, i) => [`first${i}`, `second${i}`].map((n) => text(n, on, [NS.xsd + 'date', XSD.decimal, XSD.string, XSD.integer][i], false))),
    ...['here', 'there'].map((n): ChangeOp => ({ op: 'addObjectProperty', ...named(n), domain: [X('LinkedAlike')], range: [X('Agent')] })),
    { op: 'addObjectProperty', ...named('otherFacet'), domain: [X('CodesApart')], range: [NS.skos + 'Concept'] },
    { op: 'setCodeList', property: X('otherFacet'), scheme: X('Facet') },
    between('Ordered', { kind: 'compare', property: X('first0'), compare: 'lessThan', other: X('second0') }),
    between('Numbered', { kind: 'compare', property: X('first1'), compare: 'lessThanOrEquals', other: X('second1') }),
    between('Alike', { kind: 'compare', property: X('first2'), compare: 'equals', other: X('second2') }),
    between('Apart', { kind: 'compare', property: X('first3'), compare: 'disjoint', other: X('second3') }),
    between('LinkedAlike', { kind: 'compare', property: X('here'), compare: 'equals', other: X('there') }),
    between('CodesApart', { kind: 'compare', property: X('facet'), compare: 'disjoint', other: X('otherFacet') }),
    between('Needs', { kind: 'condition', when, then: facet('includes', ['cashOut', 'noCashOut']) }),
    between('Bars', { kind: 'condition', when, then: facet('excludes', ['purchase']) }),
    between('Words', { kind: 'condition', when: { property: X('grade'), is: 'given' }, then: word('includes', ['Hello', 'Hi']) }),
    between('NoWord', { kind: 'condition', when: { property: X('grade'), is: 'oneOf', values: ['4'], datatype: XSD.integer }, then: word('excludes', ['Hello', 'Hi']) }),
    between('Venues', { kind: 'condition', when: { property: X('grade'), is: 'given' }, then: { property: X('venue'), is: 'includes', values: ['Hello'], datatype: XSD.string } }),
    between('NoLink', { kind: 'condition', when: { property: X('word'), is: 'given' }, then: { property: X('friend'), is: 'excludes', values: [X('purchase')] } }),
    between('One', { kind: 'condition', when: { property: X('word'), is: 'given' }, then: { property: X('grade'), is: 'excludes', values: ['4', '5'], datatype: XSD.integer } }),
    between('Advised', { kind: 'condition', when, then: facet('includes', ['cashOut']), strength: 'should' }),
    between('Advised', { kind: 'types', is: 'includes', types: [X('Verifiable')], strength: 'may' }),
    between('Credential', { kind: 'types', is: 'includes', types: [X('Verifiable'), X('Signed')], messages: [{ text: 'Say that it is \u201csigned\u201d.', language: 'en' }] }),
    between('Credential', { kind: 'types', is: 'excludes', types: [X('Draft'), X('Place')] }),
  );
}

/** Rules about a record that another links to (docs/rules-between-fields.md), each on a class of its own. */
export function linked(): OntologyGraph {
  const kinds: [string, string][] = [['date', XSD.date], ['time', XSD.dateTime], ['share', XSD.decimal], ['count', XSD.integer], ['name', XSD.string], ['sure', XSD.boolean]];
  const classes = ['Dated', 'Timed', 'Shared', 'Counted', 'Named', 'Unnamed', 'Known', 'Unknown', 'Coded', 'Numbered', 'Spelt', 'Sure', 'Hinted', 'Wide'];
  const over = { link: X('report') };
  return apply(
    baseOntology(),
    { op: 'addClass', ...named('Report') }, { op: 'addClass', ...named('LongReport'), subClassOf: [X('Report')] },
    ...classes.map((n): ChangeOp => ({ op: 'addClass', ...named(n) })),
    ...kinds.flatMap(([n, range]): ChangeOp[] => [text(`${n}There`, 'Report', range, false), { op: 'addDatatypeProperty', ...named(`${n}Here`), domain: classes.map(X), range: [range] }]),
    { op: 'addConceptScheme', ...named('Outcome') },
    ...['good', 'poor'].map((c): ChangeOp => ({ op: 'addConcept', ...named(c), scheme: X('Outcome') })),
    { op: 'addObjectProperty', ...named('outcome'), domain: [X('Report')], codeList: X('Outcome') },
    link('author', 'Report', 'Agent', false),
    { op: 'addObjectProperty', ...named('reader'), domain: classes.map(X), range: [X('Agent')] },
    { op: 'addObjectProperty', ...named('report'), domain: classes.map(X), range: [X('Report')] },
    link('first', 'Wide', 'Report'),
    between('Dated', { kind: 'compare', property: X('dateThere'), compare: 'lessThan', other: X('dateHere'), ...over }),
    between('Timed', { kind: 'compare', property: X('timeThere'), compare: 'lessThanOrEquals', other: X('timeHere'), ...over }),
    between('Shared', { kind: 'compare', property: X('shareThere'), compare: 'lessThan', other: X('shareHere'), ...over }),
    between('Counted', { kind: 'compare', property: X('countThere'), compare: 'lessThanOrEquals', other: X('countHere'), ...over }),
    between('Named', { kind: 'compare', property: X('nameThere'), compare: 'equals', other: X('nameHere'), ...over }),
    between('Unnamed', { kind: 'compare', property: X('nameThere'), compare: 'disjoint', other: X('nameHere'), ...over }),
    between('Known', { kind: 'compare', property: X('author'), compare: 'equals', other: X('reader'), ...over }),
    between('Unknown', { kind: 'compare', property: X('author'), compare: 'disjoint', other: X('reader'), ...over }),
    between('Coded', { kind: 'linked', ...over, property: X('outcome'), values: [X('good')] }),
    between('Numbered', { kind: 'linked', ...over, property: X('shareThere'), values: ['4', '0.50'], datatype: XSD.decimal }),
    between('Spelt', { kind: 'linked', ...over, property: X('nameThere'), values: ['a', 'Hello'], datatype: XSD.string }),
    between('Sure', { kind: 'linked', ...over, property: X('sureThere'), values: ['true'], datatype: XSD.boolean }),
    between('Hinted', { kind: 'linked', ...over, property: X('countThere'), values: ['4'], datatype: XSD.integer, strength: 'should' }),
    between('Wide', { kind: 'compare', property: X('dateThere'), compare: 'lessThan', other: X('dateHere'), link: X('first') }),
  );
}


/** Classes that each link to the next. Rust only follows such a chain so far unless the crate says otherwise. */
export function chain(length: number): OntologyGraph {
  const each = Array.from({ length }, (_, i) => i);
  return apply(baseOntology(), ...each.map((i): ChangeOp => ({ op: 'addClass', ...named(`Step${i}`) })), ...each.map((i) => link(`next${i}`, `Step${i}`, `Step${(i + 1) % length}`, i % 2 === 0)));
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

/** Values kept in order, which can be there twice: links, codes, dates and texts, each with a number of places (docs/ordered-lists.md). */
export function inOrder(): OntologyGraph {
  const kept = (op: ChangeOp): ChangeOp => ({ ...op, ordered: true }) as ChangeOp;
  return apply(
    baseOntology(),
    { op: 'addClass', ...named('Recipe') }, { op: 'addClass', ...named('Step') },
    { op: 'addConceptScheme', ...named('Taste') }, ...['sweet', 'sour'].map((c): ChangeOp => ({ op: 'addConcept', ...named(c), scheme: X('Taste') })),
    kept(link('steps', 'Recipe', 'Step', false)), kept(text('tested', 'Recipe', XSD.date, false)), kept(text('names', 'Recipe', XSD.string, false)),
    kept({ op: 'addObjectProperty', ...named('tastes'), domain: [X('Recipe')], codeList: X('Taste') }),
    kept({ op: 'addEitherProperty', ...named('authors'), domain: [X('Recipe')], range: [X('Person'), XSD.string] }),
    rule('Recipe', { property: X('steps'), kind: 'min', cardinality: 2 }), rule('Recipe', { property: X('steps'), kind: 'max', cardinality: 3 }),
    rule('Recipe', { property: X('names'), kind: 'exactly', cardinality: 2 }), rule('Recipe', { property: X('authors'), kind: 'max', cardinality: 1 }),
    rule('Recipe', { property: X('tastes'), kind: 'min', cardinality: 1 }), rule('Recipe', { property: X('tested'), kind: 'min', cardinality: 2, strength: 'should' }),
    between('Recipe', { kind: 'condition', when: { property: X('tastes'), is: 'oneOf', values: [X('sour')] }, then: { property: X('tested'), is: 'given' } }),
  );
}
