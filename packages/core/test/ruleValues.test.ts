import { describe, expect, it } from 'vitest';
import { applyChangeOps, NS, OntologyGraph, serialize, toShaclc, XSD, type ChangeOp, type Restriction } from '../src/index.js';
import { baseOntology, X } from './helpers.js';
import { checksOf, type Json } from './jsonData.js';

/**
 * Rules that ask for one value ("has the value 4"). The value was always written as text, so on a property that holds
 * numbers, dates or yes/no no data could follow the rule.
 */
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, { date: '2026-01-01', author: 'Test Author' }).graph;
const xsd = (n: string) => NS.xsd + n;

function withProperty(range: string[]): OntologyGraph {
  return apply(
    baseOntology(),
    { op: 'addDatatype', localName: 'Rating', label: 'Rating', definition: 'One to five.', base: XSD.integer, facets: { minInclusive: '1', maxInclusive: '5' } } as never,
    { op: 'addClass', localName: 'Item', label: 'Item', definition: 'A thing.' },
    { op: 'addDatatypeProperty', localName: 'p', label: 'p', definition: 'A thing.', domain: [X('Item')], range },
  );
}
const asks = (literal: string, more: Partial<Restriction> = {}): ChangeOp => ({ op: 'addRestriction', classIri: X('Item'), restriction: { property: X('p'), kind: 'value', literal, ...more } });
const item = (...p: unknown[]): Json => ({ '@type': 'Item', p });

/** [the property's datatype, the value asked for, data that has it, data that has another] */
const cases: [string, string, unknown[], unknown[]][] = [
  [xsd('integer'), '4', [4], [5]],
  [xsd('positiveInteger'), '4', [4], [5]],
  [X('Rating'), '4', [4], [5]],
  [xsd('boolean'), 'true', [true], [false]],
  [xsd('boolean'), 'false', [false], [true]],
  [xsd('date'), '2026-12-24', ['2026-12-24'], ['2026-12-25']],
  [xsd('dateTime'), '2026-12-24T10:00:00Z', ['2026-12-24T10:00:00Z'], ['2026-12-24T11:00:00Z']],
  [xsd('time'), '09:30:00', ['09:30:00'], ['09:31:00']],
  [xsd('gYear'), '2026', ['2026'], ['2027']],
  // The same number, however it is written.
  [xsd('decimal'), '0.5', ['0.5', '0.50', '.5'], ['0.51', '5', '-0.5']],
  [xsd('decimal'), '4', ['4', '4.0'], ['4.01']],
  [xsd('double'), '1.5', [1.5], [1.6]],
  [xsd('string'), '4', ['4'], ['5']],
];

describe('a rule that asks for a value', () => {
  it.each(cases)('of %s: %s', async (range, value, right, wrong) => {
    const g = apply(withProperty([range]), asks(value));
    const back = await OntologyGraph.fromTurtle(await serialize(g, 'turtle'));
    expect(back.classView(X('Item')).restrictions).toEqual(g.classView(X('Item')).restrictions);
    for (const c of [await checksOf(g), await checksOf(back)]) {
      for (const v of right) {
        expect(await c.shacl(item(v)), String(v)).toEqual([]);
        expect(c.json(item(v)), String(v)).toEqual([]);
      }
      for (const v of wrong) {
        expect(await c.shacl(item(v)), String(v)).not.toEqual([]);
        expect(c.json(item(v)), String(v)).not.toEqual([]);
      }
    }
    // It has to be there, whatever else is.
    expect(await (await checksOf(g)).shacl(item(...wrong, right[0]))).toEqual([]);
    expect(await toShaclc(g)).toContain('ItemShape');
  });

  it('is read from a file with its datatype or its language', async () => {
    const file = async (range: string, value: string) => OntologyGraph.fromTurtle(`${await serialize(withProperty([range]), 'turtle')}
      <${X('Item')}> <${NS.rdfs}subClassOf> [ a <${NS.owl}Restriction> ; <${NS.owl}onProperty> <${X('p')}> ; <${NS.owl}hasValue> ${value} ] .`);
    const four = await file(xsd('integer'), '4');
    expect(four.classView(X('Item')).restrictions[0]).toMatchObject({ kind: 'value', literal: '4', datatype: xsd('integer') });
    expect(await (await checksOf(four)).shacl(item(4))).toEqual([]);

    const hello = await file(NS.rdf + 'langString', '"Hello"@en');
    expect(hello.classView(X('Item')).restrictions[0]).toMatchObject({ kind: 'value', literal: 'Hello', language: 'en' });
    const c = await checksOf(hello);
    const said = (text: string, language: string) => item({ '@value': text, '@language': language });
    for (const [doc, ok] of [[said('Hello', 'en'), true], [said('Hello', 'fr'), false], [said('Bye', 'en'), false]] as const) {
      expect((await c.shacl(doc)).length === 0).toBe(ok);
      expect(c.json(doc).length === 0).toBe(ok);
    }

    // Files that Concord wrote before it kept the datatype have the number as text. They mean the number.
    const old = await file(xsd('integer'), '"4"');
    expect(await (await checksOf(old)).shacl(item(4))).toEqual([]);
    expect(await (await checksOf(old)).shacl(item(5))).not.toEqual([]);
    expect(apply(old, { op: 'removeRestriction', classIri: X('Item'), restriction: { property: X('p'), kind: 'value', literal: '4' } }).classView(X('Item')).restrictions).toEqual([]);

    // A whole number on a property of decimals is that number, as in Turtle.
    const whole = await checksOf(await file(xsd('decimal'), '4'));
    expect(await whole.shacl(item('4.0'))).toEqual([]);
    expect(whole.json(item('4.0'))).toEqual([]);
  });

  it('follows the property when its datatype changes', async () => {
    const g = apply(withProperty([xsd('integer')]), asks('4'), { op: 'setDomainRange', iri: X('p'), range: [xsd('decimal')] } as never);
    const c = await checksOf(g);
    expect(await c.shacl(item('4.0'))).toEqual([]);
    expect(await c.shacl(item('5'))).not.toEqual([]);
  });

  it('is refused when the property can’t have the value', () => {
    const g = withProperty([xsd('integer')]);
    expect(() => apply(g, asks('four'))).toThrow('must be a plain number');
    expect(() => apply(g, asks('4.5'))).toThrow('must be a whole number');
    expect(() => apply(withProperty([xsd('boolean')]), asks('yes'))).toThrow('must be "true" or "false"');
    expect(() => apply(withProperty([xsd('date')]), asks('24 December'))).toThrow('date such as');
    expect(() => apply(g, asks('4', { language: 'en' }))).toThrow('language');
    expect(() => apply(g, asks('4', { property: X('worksFor') }))).toThrow('links to things');
    expect(apply(g, asks('04')).classView(X('Item')).restrictions[0]).toMatchObject({ literal: '4', datatype: xsd('integer') });
  });

  it('is found again without naming the datatype', () => {
    const g = apply(withProperty([xsd('integer')]), asks('4'));
    expect(() => apply(g, asks('4'))).toThrow('already has this restriction');
    const rule = { property: X('p'), kind: 'value' as const, literal: '4' };
    const said = apply(g, { op: 'updateRestriction', classIri: X('Item'), restriction: rule, set: { messages: [{ text: 'Always four.', language: 'en' }] } });
    expect(said.classView(X('Item')).restrictions[0]).toMatchObject({ datatype: xsd('integer'), messages: [{ text: 'Always four.', language: 'en' }] });
    expect(apply(said, { op: 'removeRestriction', classIri: X('Item'), restriction: rule }).classView(X('Item')).restrictions).toEqual([]);
  });

  it('says its own message for a number compared by value', async () => {
    const g = apply(withProperty([xsd('decimal')]), asks('0.5', { messages: [{ text: 'Always a half.', language: 'en' }] }));
    const shapes = await serialize(g, 'shacl');
    expect(shapes).toContain('Always a half.');
    expect(shapes).not.toContain('Missing the value');
    // With no message, it says which value is missing, also where the class has the rule and nothing else.
    const alone = apply(withProperty([xsd('decimal')]), { ...asks('0.5'), classIri: X('Place') } as ChangeOp);
    expect(await serialize(alone, 'shacl')).toContain('Missing the value 0.5');
    expect(await toShaclc(alone)).toContain('Missing the value 0.5');
    const c = await checksOf(alone);
    expect(await c.shacl({ '@type': 'Place' })).toEqual(['p QualifiedMinCount']);
    expect(c.json({ '@type': 'Place' })).toContain(' required');
  });

  it('works on a property that takes links or text', async () => {
    const g = apply(
      withProperty([xsd('string')]),
      { op: 'addEitherProperty', localName: 'q', label: 'q', definition: 'A thing.', domain: [X('Item')], range: [X('Place'), xsd('integer')] } as never,
      { op: 'addRestriction', classIri: X('Item'), restriction: { property: X('q'), kind: 'value', literal: '4' } },
    );
    const back = await OntologyGraph.fromTurtle(await serialize(g, 'turtle'));
    expect(back.classView(X('Item')).restrictions[0]).toMatchObject({ literal: '4', datatype: xsd('integer') });
    const c = await checksOf(back);
    expect(await c.shacl({ '@type': 'Item', q: [4] })).toEqual([]);
    expect(await c.shacl({ '@type': 'Item', q: [5] })).not.toEqual([]);
  });
});
