import { describe, expect, it } from 'vitest';
import { applyChangeOps, canonicalTriples, classifyChange, diffOntologies, lint, OntologyGraph, owlReasoner, usesOfReused } from '../src/index.js';
import type { ChangeOp } from '../src/index.js';
import { X, baseOntology } from './helpers.js';

const DCT = 'http://purl.org/dc/terms/';
const S = 'https://schema.org/';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, { date: '2026-01-02', author: 'Test Author' }).graph;
const stop = (iri: string): ChangeOp => ({ op: 'stopReusingTerm', iri });
const same = (a: OntologyGraph, b: OntologyGraph) => expect([...canonicalTriples(a.store)].sort()).toEqual([...canonicalTriples(b.store)].sort());
const reuse = (iri: string, kind: 'class' | 'objectProperty' | 'datatypeProperty'): ChangeOp => ({ op: 'reuseTerm', iri, kind, label: `reused ${iri.split(/[/#]/).pop()}` });

describe('stopping the reuse of a term', () => {
  it('puts the ontology back as it was, dates that Concord records included', () => {
    const g = baseOntology();
    for (const [iri, kind] of [[`${S}Place`, 'class'], [`${DCT}issued`, 'datatypeProperty'], [`${DCT}created`, 'datatypeProperty'], [`${DCT}modified`, 'datatypeProperty'], [`${DCT}title`, 'datatypeProperty'], [`${S}location`, 'objectProperty']] as const) {
      const reused = apply(g, reuse(iri, kind));
      expect(usesOfReused(reused, iri), iri).toEqual([]);
      same(apply(reused, stop(iri)), g);
    }
  });

  it('takes its notes along, and is a minor change', async () => {
    const reused = apply(baseOntology(), reuse('schema:Place', 'class'), { op: 'updateAnnotations', iri: 'schema:Place', set: { comment: 'Only towns.' } });
    const after = apply(reused, stop('schema:Place'));
    same(after, baseOntology());
    expect(classifyChange(diffOntologies(reused, after), reused, after)).toMatchObject({ level: 'minor', reasons: [{ rule: 'reused-term-dropped' }] });
    expect((await owlReasoner(after)).profile ?? []).toEqual([]);
  });

  it('says what uses it, and refuses until nothing does', () => {
    const g = apply(baseOntology(), reuse('schema:Place', 'class'), reuse('dcterms:issued', 'datatypeProperty'),
      { op: 'addClass', localName: 'Town', label: 'town', definition: 'A place where people live.', subClassOf: [`${S}Place`] },
      { op: 'addObjectProperty', localName: 'visits', label: 'visits', definition: 'Goes there.', range: [`${S}Place`] },
      { op: 'addRestriction', classIri: X('Person'), restriction: { property: `${DCT}issued`, kind: 'max', cardinality: 1 } });
    expect(usesOfReused(g, `${S}Place`)).toEqual([{ iri: X('Town'), label: 'town', via: 'broader class' }, { iri: X('visits'), label: 'visits', via: 'range' }]);
    expect(usesOfReused(g, `${DCT}issued`)).toEqual([{ iri: X('Person'), label: 'person', via: 'a rule' }]);
    expect(() => apply(g, stop('schema:Place'))).toThrow(/still used here: “town” <.*Town> \(broader class\), “visits” <.*visits> \(range\)\. Change those first/);
    const free = apply(g, { op: 'removeRestriction', classIri: X('Person'), restriction: { property: `${DCT}issued`, kind: 'max', cardinality: 1 } }, stop('dcterms:issued'));
    expect(free.isDeclared(`${DCT}issued`)).toBe(false);
  });

  it('counts what this ontology says of the term, advice and data as uses', () => {
    const rule = { property: X('name'), kind: 'min' as const, cardinality: 1 };
    const place = apply(baseOntology(), reuse('schema:Place', 'class'));
    expect(usesOfReused(apply(place, { op: 'addRestriction', classIri: `${S}Place`, restriction: rule }), `${S}Place`)).toMatchObject([{ iri: `${S}Place`, via: 'a rule' }]);
    const advised = apply(place, { op: 'addRestriction', classIri: `${S}Place`, restriction: { ...rule, strength: 'should' } });
    expect(usesOfReused(advised, `${S}Place`)).toMatchObject([{ iri: `${S}Place`, via: 'a rule' }]);
    expect(() => apply(advised, stop('schema:Place'))).toThrow(/what is said about it here \(a rule\)/);
    const listed = apply(place, { op: 'addDisjointness', classes: [`${S}Place`, X('Person'), X('Organisation')] });
    expect(usesOfReused(listed, `${S}Place`)).toEqual([{ via: 'a statement about several terms' }]);
    const issued = apply(baseOntology(), reuse('dcterms:issued', 'datatypeProperty'), { op: 'setDomainRange', iri: 'dcterms:issued', range: [`${XSD}string`] });
    expect(usesOfReused(issued, `${DCT}issued`)).toMatchObject([{ via: 'range' }]);
    const fact = apply(baseOntology(), reuse('dcterms:issued', 'datatypeProperty'), { op: 'addIndividual', localName: 'ann', label: 'Ann', definition: 'A person.', types: [X('Person')], facts: { [`${DCT}issued`]: ['2020'] } });
    expect(usesOfReused(fact, `${DCT}issued`)).toEqual([{ iri: X('ann'), label: 'Ann', via: 'a value' }]);
  });

  it('is only for borrowed classes and properties', () => {
    const g = baseOntology();
    expect(() => apply(g, stop(X('Person')))).toThrow(/own term; deprecate it instead/);
    expect(() => apply(g, stop('schema:Person'))).toThrow(/does not exist|not declared|unknown/);
    expect(() => apply(g, stop('dcterms:title'))).toThrow(/not a class or property that this ontology reuses/);
    expect(() => apply(g, stop('dcterms:created'))).toThrow(/not a class or property that this ontology reuses/);
    const coded = apply(g, { op: 'addConceptScheme', localName: 'States', label: 'states', definition: 'States.' }, { op: 'reuseConcept', iri: 'schema:EventCancelled', label: 'cancelled', scheme: X('States') });
    expect(() => apply(coded, stop('schema:EventCancelled'))).toThrow(/a code in a list/);
  });
});

describe('labels used twice', () => {
  const collisions = (g: OntologyGraph) => lint(g).filter((i) => i.code === 'label-collision' || i.code === 'code-duplicate-label').map((i) => [i.code, i.severity]);
  it('is an error when a borrowed term has the label of one here, whichever came first', () => {
    const place: ChangeOp = { op: 'addClass', localName: 'Site', label: 'place', definition: 'Somewhere people go.' };
    const borrowed: ChangeOp = { op: 'reuseTerm', iri: `${S}Place`, kind: 'class', label: 'Place' };
    for (const ops of [[place, borrowed], [borrowed, place]]) {
      const { graph, warnings } = applyChangeOps(baseOntology(), ops);
      expect(collisions(graph)).toEqual([['label-collision', 'error']]);
      expect(warnings.join()).toMatch(/is already used by/);
    }
  });

  it('is a warning for two codes in one list, and nothing for codes in different lists', () => {
    const list = (localName: string): ChangeOp => ({ op: 'addConceptScheme', localName, label: `list ${localName}`, definition: 'Some codes.' });
    const code = (localName: string, scheme: string): ChangeOp => ({ op: 'addConcept', scheme: X(scheme), localName, label: 'Other', definition: 'None of these.' });
    expect(collisions(apply(baseOntology(), list('One'), list('Two'), code('other-1', 'One'), code('other-2', 'Two')))).toEqual([]);
    const twice = apply(baseOntology(), list('One'), code('other-1', 'One'), code('other-2', 'One'));
    expect(collisions(twice)).toEqual([['code-duplicate-label', 'warning']]);
    expect(collisions(apply(twice, { op: 'deprecateConcept', iri: X('other-1'), reason: 'Said twice.', replacedBy: X('other-2') }))).toEqual([]);
  });
});
