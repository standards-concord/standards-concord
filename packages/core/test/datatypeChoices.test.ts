import { describe, expect, it } from 'vitest';
import { applyChangeOps, checkData, classifyChange, diffOntologies, fromLinkML, lint, OntologyGraph, owlReasoner, prepareOntology, toLinkML, toManchester, toShacl, toShaclc, toWrapperClasses } from '../src/index.js';
import type { ChangeOp, Restriction } from '../src/types.js';

const NS = 'https://example.org/sheets#';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const ex = (n: string) => NS + n;
const rule = (oneOf: string[], more: Partial<Restriction> = {}): Restriction => ({ property: ex('valueType'), kind: 'only', oneOf, ...more });
const add = (restriction: Restriction): ChangeOp => ({ op: 'addRestriction', classIri: ex('Column'), restriction });

function sheets(): OntologyGraph {
  const g = OntologyGraph.empty({ iri: 'https://example.org/sheets', namespace: NS, prefix: 'sht', title: 'Sheets', description: 'Columns of sheets.', creators: ['A'] });
  return applyChangeOps(g, [
    { op: 'addClass', localName: 'Column', label: 'column', definition: 'A column of a sheet.' },
    { op: 'addObjectProperty', localName: 'valueType', label: 'value type', definition: 'The datatype a column holds.', domain: ['Column'].map(ex) },
    { op: 'addDatatype', localName: 'Money', label: 'money', definition: 'An amount.', base: XSD + 'decimal', facets: { minInclusive: '0' } },
  ]).graph;
}
const rules = (g: OntologyGraph) => g.classView(ex('Column')).restrictions;

describe('a rule that lists datatypes as values', () => {
  const g = applyChangeOps(sheets(), [add(rule(['xsd:string', 'xsd:date', ex('Money')], { messages: [{ text: 'Say what the column holds.', language: 'en' }] }))]).graph;
  const values = [XSD + 'date', XSD + 'string', ex('Money')].sort();

  it('reads back as it was given, through Turtle too', async () => {
    expect(rules(g)).toEqual([{ ...rule(values), messages: [{ text: 'Say what the column holds.', language: 'en' }] }]);
    const text = await g.toTurtle();
    expect(text).toContain('dcterms:references');
    const back = await OntologyGraph.fromTurtle(text);
    expect(rules(back)).toEqual(rules(g));
    expect(diffOntologies(g, back).terms).toEqual([]);
  });

  it('makes no individual of a datatype, so it is still OWL 2 DL', async () => {
    const text = await g.toTurtle();
    expect(text).not.toMatch(/xsd:date\s+a /);
    expect(text).not.toContain('owl:oneOf');
    const r = await owlReasoner(g);
    expect(r).toMatchObject({ available: true, consistent: true });
    expect(r.profile ?? []).toEqual([]);
    expect(lint(g, { strict: true }).filter((f) => f.severity === 'error')).toEqual([]);
    expect(toManchester(g)).toMatch(/dcterms:references xsd:date/);
  });

  it('is sh:in in the shapes, and checks data', async () => {
    expect(await toShacl(g)).toMatch(/sh:in \( ?xsd:date xsd:string sht:Money ?\)/);
    const prepared = await prepareOntology(g, await toShacl(g));
    const check = (value: string) => checkData(prepared, `@prefix e: <${NS}> . @prefix xsd: <${XSD}> . <urn:c> a e:Column ; e:valueType ${value} .`, 'turtle', { baseIRI: 'https://data.example/', maxTriples: 100 });
    expect((await check('xsd:date')).conforms).toBe(true);
    const bad = await check('xsd:boolean');
    expect(bad.conforms).toBe(false);
    expect(JSON.stringify(bad)).toContain('Say what the column holds.');
  });

  it('reads the same in compact shapes and generated code, beside a property that holds dates', async () => {
    const dated = applyChangeOps(g, [{ op: 'addDatatypeProperty', localName: 'made', label: 'made', definition: 'When it was made.', domain: [ex('Column')], range: [XSD + 'date'] }]).graph;
    expect(await toShaclc(dated)).toMatch(/in=\[ ?xsd:date xsd:string sht:Money ?\]/);
    const between = applyChangeOps(dated, [add(rule(['xsd:boolean', 'xsd:date', 'xsd:string'], { strength: 'should' }))]).graph;
    expect(await toShaclc(between)).toMatch(/in=\[ ?xsd:boolean xsd:date xsd:string ?\]/);
    expect((await toWrapperClasses(dated)).ts).toContain('NamedNodeAs.string');
  });

  it('goes through LinkML and back', async () => {
    const yaml = toLinkML(g);
    expect(rules(await fromLinkML(yaml)).filter((r) => r.oneOf)).toEqual(rules(g));
    const plain = applyChangeOps(sheets(), [add(rule(['xsd:string', 'xsd:date']))]).graph;
    expect(rules(await fromLinkML(toLinkML(plain))).filter((r) => r.oneOf)).toEqual(rules(plain));
    const advice = applyChangeOps(sheets(), [add(rule(['xsd:string', 'xsd:date'], { strength: 'should' }))]).graph;
    expect(rules(await fromLinkML(toLinkML(advice))).filter((r) => r.oneOf)).toEqual(rules(advice));
  });

  it('is major to narrow and minor to widen', () => {
    const swap = (from: string[], to: string[]) => {
      const a = applyChangeOps(sheets(), [add(rule(from))]).graph;
      const b = applyChangeOps(a, [{ op: 'removeRestriction', classIri: ex('Column'), restriction: rule(from) }, add(rule(to))]).graph;
      return classifyChange(diffOntologies(a, b), a, b).level;
    };
    expect(swap(['xsd:string', 'xsd:date'], ['xsd:string'])).toBe('major');
    expect(swap(['xsd:string'], ['xsd:string', 'xsd:date'])).toBe('minor');
  });

  it('keeps its datatypes when its message changes, and leaves nothing when removed', async () => {
    const said = applyChangeOps(g, [{ op: 'updateRestriction', classIri: ex('Column'), restriction: rule(values), set: { messages: [] } }]).graph;
    expect(rules(said)).toEqual([rule(values)]);
    const gone = applyChangeOps(said, [{ op: 'removeRestriction', classIri: ex('Column'), restriction: rule(values) }]).graph;
    expect(await gone.toTurtle()).toBe(await sheets().toTurtle());
  });

  it('follows a datatype that is renamed or removed', () => {
    const renamed = applyChangeOps(g, [{ op: 'renameTerm', iri: ex('Money'), newLocalName: 'Amount' }]).graph;
    expect(rules(renamed)[0].oneOf).toEqual([...values, ex('Amount')].sort());
    const removed = applyChangeOps(g, [{ op: 'removeTerm', iri: ex('Money') }]);
    expect(rules(removed.graph)[0].oneOf).toEqual([XSD + 'date', XSD + 'string']);
    expect(removed.warnings.join()).toMatch(/took it out of the datatypes a rule on/);
    const only = applyChangeOps(sheets(), [add(rule([ex('Money')]))]).graph;
    expect(() => applyChangeOps(only, [{ op: 'removeTerm', iri: ex('Money') }])).toThrow(/only datatype a rule/);
  });

  it('refuses what cannot be meant', () => {
    expect(() => applyChangeOps(sheets(), [add(rule(['xsd:strng']))])).toThrow(/not a datatype that exists/);
    const coded = applyChangeOps(sheets(), [
      { op: 'addConceptScheme', localName: 'Kinds', label: 'kinds', definition: 'Kinds.' },
      { op: 'addConcept', localName: 'other', label: 'other', definition: 'Other.', scheme: ex('Kinds') },
    ]).graph;
    expect(() => applyChangeOps(coded, [add(rule(['xsd:string', ex('other')]))])).toThrow(/not both/);
    expect(() => applyChangeOps(g, [{ op: 'reuseTerm', iri: 'http://purl.org/dc/terms/references', kind: 'objectProperty', label: 'references' }])).toThrow(/can't use it/);
    const uses = applyChangeOps(sheets(), [{ op: 'reuseTerm', iri: 'http://purl.org/dc/terms/references', kind: 'objectProperty', label: 'references' }]).graph;
    expect(() => applyChangeOps(uses, [add(rule(['xsd:string']))])).toThrow(/as a property of its data/);
  });

  it('works as advice, on a rule class', () => {
    const a = applyChangeOps(sheets(), [add(rule(['xsd:string'], { strength: 'should' }))]).graph;
    expect(rules(a)).toEqual([rule([XSD + 'string'], { strength: 'should' })]);
  });

  it('leaves a paper cited on an axiom alone', async () => {
    const text = `${await sheets().toTurtle()}\n<${NS}Column> <http://www.w3.org/2000/01/rdf-schema#subClassOf> _:r . _:r a <http://www.w3.org/2002/07/owl#Restriction> ; <http://www.w3.org/2002/07/owl#onProperty> <${NS}valueType> ; <http://www.w3.org/2002/07/owl#allValuesFrom> <http://www.w3.org/2002/07/owl#Thing> .
[] a <http://www.w3.org/2002/07/owl#Axiom> ; <http://www.w3.org/2002/07/owl#annotatedSource> <${NS}Column> ; <http://www.w3.org/2002/07/owl#annotatedProperty> <http://www.w3.org/2000/01/rdf-schema#subClassOf> ; <http://www.w3.org/2002/07/owl#annotatedTarget> _:r ; <http://purl.org/dc/terms/references> <https://example.org/paper> .`;
    expect(rules(await OntologyGraph.fromTurtle(text))[0]).toMatchObject({ filler: 'http://www.w3.org/2002/07/owl#Thing' });
  });
});
