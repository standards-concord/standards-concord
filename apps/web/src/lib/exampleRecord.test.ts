import { describe, expect, it } from 'vitest';
import { applyChangeOps, checkData, DEFAULT_DATA_BASE, OntologyGraph, prepareOntology, toShacl } from '@concord/core';
import type { ChangeOp } from '@concord/core/types';
import { exampleRecord } from './exampleRecord';

const ns = 'https://example.org/garden#';
const start = `@prefix gdn: <${ns}> . @prefix owl: <http://www.w3.org/2002/07/owl#> . <https://example.org/garden> a owl:Ontology .`;
const build = async (ops: ChangeOp[]) => applyChangeOps(await OntologyGraph.fromTurtle(start), ops, {}).graph;
const at = (n: string) => ns + n;
const d = 'A thing.';
const must = (cls: string, property: string): ChangeOp => ({ op: 'addRestriction', classIri: at(cls), restriction: { property: at(property), kind: 'min', cardinality: 1 } });

describe('an example record for an ontology', () => {
  it('gives everything the rules ask for, with the records it links to, and conforms', async () => {
    const g = await build([
      { op: 'addClass', localName: 'Shed', label: 'Shed', definition: d },
      { op: 'addClass', localName: 'Loan', label: 'Loan', definition: d },
      { op: 'addConceptScheme', localName: 'Condition', label: 'Condition', definition: d },
      { op: 'addConcept', scheme: at('Condition'), localName: 'worn', label: 'worn', definition: d },
      { op: 'addDatatype', localName: 'Rating', label: 'Rating', definition: d, base: 'http://www.w3.org/2001/XMLSchema#integer', facets: { minInclusive: '3', maxInclusive: '5' } } as ChangeOp,
      { op: 'addDatatypeProperty', localName: 'dueDate', label: 'due date', definition: d, domain: [at('Loan')], range: ['http://www.w3.org/2001/XMLSchema#date'] },
      { op: 'addDatatypeProperty', localName: 'rating', label: 'rating', definition: d, domain: [at('Loan')], range: [at('Rating')] },
      { op: 'addDatatypeProperty', localName: 'name', label: 'name', definition: d, domain: [at('Shed')], range: ['http://www.w3.org/2001/XMLSchema#string'] },
      { op: 'addObjectProperty', localName: 'fromShed', label: 'from shed', definition: d, domain: [at('Loan')], range: [at('Shed')] },
      { op: 'addObjectProperty', localName: 'condition', label: 'condition', definition: d, domain: [at('Loan')], codeList: at('Condition') },
      must('Loan', 'dueDate'), must('Loan', 'fromShed'), must('Loan', 'condition'), must('Shed', 'name'),
    ]);
    const example = exampleRecord(g.view(), ns)!;
    expect(example).toContain('ex:Loan-1 a gdn:Loan ;');
    expect(example).toContain('gdn:fromShed ex:Shed-1');
    expect(example).toContain('gdn:condition gdn:worn');
    const report = await checkData(await prepareOntology(g, await toShacl(g)), example, 'turtle', { baseIRI: DEFAULT_DATA_BASE, maxTriples: 1000 });
    expect(report.results).toEqual([]);
    expect(report.terms).toEqual([]);
    expect(report.usesOntology).toBe(true);
  });

  it('is not offered where there is no class', async () => {
    expect(exampleRecord((await build([])).view(), ns)).toBeUndefined();
  });

  // Data that shares nothing with the ontology breaks no rule: that used to read as a pass.
  it('is told apart from data that uses none of the ontology', async () => {
    const g = await build([{ op: 'addClass', localName: 'Shed', label: 'Shed', definition: d }]);
    const p = await prepareOntology(g, await toShacl(g));
    const check = (text: string) => checkData(p, text, 'turtle', { baseIRI: DEFAULT_DATA_BASE, maxTriples: 1000 });
    expect(await check('@prefix o: <https://other.org/> . o:a a o:Shed ; o:name "x" .')).toMatchObject({ conforms: true, usesOntology: false });
    expect(await check('')).toMatchObject({ conforms: true, usesOntology: false });
    expect(await check(`<https://other.org/a> a <${ns}Shed> .`)).toMatchObject({ usesOntology: true });
  });
});
