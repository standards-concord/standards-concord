import { describe, expect, it } from 'vitest';
import {
  applyChangeOps, classifyChange, compareHierarchies, diffOntologies, entailedHierarchy, entailmentReasons, withEntailments,
} from '../src/index.js';
import type { ChangeOp, ClassHierarchy, OntologyGraph } from '../src/index.js';
import { X, baseOntology } from './helpers.js';

/** Classifies a change with the rules, then with the entailment comparison, as the server does. */
async function run(ops: ChangeOp[], before: OntologyGraph = baseOntology(), hierarchy?: (g: OntologyGraph) => Promise<ClassHierarchy>) {
  const after = applyChangeOps(before, ops, { date: '2026-12-17' }).graph;
  const rules = classifyChange(diffOntologies(before, after), before, after);
  const found = await entailmentReasons(before, after, { hierarchy });
  const c = withEntailments(rules, found);
  return { rules, found, ...c, ids: c.reasons.map((r) => r.rule) };
}

/** A base where Volunteer ⊑ ∃worksFor.Organisation and worksFor has domain Person, so Volunteer ⊑ Person is entailed. */
const withVolunteer = () => applyChangeOps(baseOntology(), [
  { op: 'addClass', localName: 'Volunteer', label: 'volunteer', definition: 'Someone who works for an organisation without pay.', restrictions: [{ property: X('worksFor'), kind: 'some', filler: X('Organisation') }] },
], { date: '2026-01-01' }).graph;

describe('entailedHierarchy', () => {
  it('returns the whole entailed hierarchy, asserted and inferred, without owl:Thing', async () => {
    const h = await entailedHierarchy(withVolunteer());
    expect(h.status).toBe('complete');
    const pairs = h.subsumptions.map(([a, b]) => `${a.split('#')[1]} ${b.split('#')[1]}`);
    expect(pairs).toEqual(expect.arrayContaining(['Employee Person', 'Employee Agent', 'Person Agent', 'Volunteer Person', 'Volunteer Agent']));
    expect(h.subsumptions.some(([, b]) => b.endsWith('#Thing'))).toBe(false);
  });
});

describe('entailment comparison', () => {
  // Two edits the rules each call minor used to make a minor release that reclassified Person as a Place.
  it('makes a new subsumption between existing classes major, naming the new class it goes through', async () => {
    const r = await run([
      { op: 'addClass', localName: 'Venue', label: 'venue', definition: 'A place where people meet.', subClassOf: [X('Place')] },
      { op: 'setSuperClasses', iri: X('Person'), superClasses: [X('Agent'), X('Venue')] },
    ]);
    expect(r.rules.level).toBe('minor');
    expect(r.level).toBe('major');
    const added = r.reasons.filter((x) => x.rule === 'entailment-added');
    // Employee ⊑ Place follows from Person ⊑ Place, so only Person's is listed.
    expect(added.map((x) => x.message)).toEqual(['ex:Person is now entailed to be a subclass of ex:Place, which it was not before this change, through ex:Venue']);
    expect(added[0].iri).toBe(X('Person'));
  });

  // Broadening a domain is minor by the rules, but it retracts what existential restrictions entailed.
  it('makes a lost subsumption between existing classes major', async () => {
    const r = await run([{ op: 'setDomainRange', iri: X('worksFor'), domain: [X('Agent')] }], withVolunteer());
    expect(r.rules.level).toBe('minor');
    expect(r.level).toBe('major');
    expect(r.reasons.filter((x) => x.rule === 'entailment-removed').map((x) => x.message)).toEqual([
      'ex:Volunteer is no longer entailed to be a subclass of ex:Person, as it was before this change',
    ]);
  });

  it('reports two new subsumptions in opposite directions as one equivalence', async () => {
    const r = await run([
      { op: 'addClass', localName: 'Hub', label: 'hub', definition: 'A place that is also a person.', subClassOf: [X('Place'), X('Person')] },
      { op: 'setSuperClasses', iri: X('Person'), superClasses: [X('Agent'), X('Hub')] },
      { op: 'setSuperClasses', iri: X('Place'), superClasses: [X('Hub')] },
    ]);
    expect(r.rules.level).toBe('minor');
    expect(r.reasons.find((x) => x.rule === 'entailment-added' && x.message.includes('equivalent'))?.message)
      .toMatch(/^ex:Person and ex:Place are now entailed to be equivalent classes, which they were not before this change/);
  });

  it('finds nothing for a rename, an addition under an existing class or an annotation change', async () => {
    for (const ops of [
      [{ op: 'renameTerm', iri: X('Person'), newLocalName: 'Human' }],
      [{ op: 'addClass', localName: 'Manager', label: 'manager', definition: 'An employee who manages others.', subClassOf: [X('Employee')] }],
      [{ op: 'updateAnnotations', iri: X('Place'), set: { definition: 'A location in physical space.' } }],
    ] as ChangeOp[][]) {
      const r = await run(ops);
      expect(r.found, JSON.stringify(ops)).toEqual([]);
      expect(r.level).toBe(r.rules.level);
    }
  });

  // Two classes replaced by one new class used to map back to only one of them, so the other's gain was missed.
  it('finds a gain for each of two classes merged into one new class', async () => {
    const base = applyChangeOps(baseOntology(), [
      { op: 'addClass', localName: 'Site', label: 'site', definition: 'Where something is.' },
      { op: 'addClass', localName: 'Spot', label: 'spot', definition: 'A small place.', subClassOf: [X('Place')] },
    ], { date: '2026-01-01' }).graph;
    const r = await run([
      { op: 'addClass', localName: 'Location', label: 'location', definition: 'A place where something is.', subClassOf: [X('Place')] },
      { op: 'deprecateTerm', iri: X('Site'), reason: 'Merged into location.', replacedBy: X('Location') },
      { op: 'deprecateTerm', iri: X('Spot'), reason: 'Merged into location.', replacedBy: X('Location') },
    ], base);
    expect(r.found.map((x) => x.message)).toEqual(['ex:Site is now entailed to be a subclass of ex:Place, which it was not before this change']);
  });

  it('keeps differences an earlier check of the same edits found when this check has no verdict', async () => {
    const { keepEarlierEntailments } = await import('../src/index.js');
    const earlier = { level: 'major' as const, reasons: [{ rule: 'entailment-added', level: 'major' as const, iri: X('Person'), message: 'ex:Person is now entailed to be a subclass of ex:Place' }, { rule: 'term-added', level: 'minor' as const, message: 'added' }] };
    const now = { level: 'minor' as const, reasons: [{ rule: 'term-added', level: 'minor' as const, message: 'added' }, { rule: 'entailment-unchecked', level: 'patch' as const, message: 'timed out' }] };
    const kept = keepEarlierEntailments(earlier, now);
    expect(kept.level).toBe('major');
    expect(kept.reasons.map((x) => x.rule)).toEqual(['term-added', 'entailment-unchecked', 'entailment-added', 'entailment-unchecked']);
    // A check that did compare, and found nothing, is believed.
    const clean = { level: 'minor' as const, reasons: [{ rule: 'term-added', level: 'minor' as const, message: 'added' }] };
    expect(keepEarlierEntailments(earlier, clean)).toBe(clean);
  });

  it('notes when it could not compare, without changing the level', async () => {
    const unknown = async (): Promise<ClassHierarchy> => ({ status: 'unknown', reason: 'sparq ran out of its work budget before reaching a verdict', unsatisfiable: [], subsumptions: [] });
    const r = await run([{ op: 'addClass', localName: 'Venue', label: 'venue', definition: 'A place where people meet.', subClassOf: [X('Place')] }], baseOntology(), unknown);
    expect(r.level).toBe('minor');
    expect(r.found).toEqual([expect.objectContaining({ rule: 'entailment-unchecked', level: 'patch' })]);
    expect(r.found[0].message).toContain('ran out of its work budget');
  });

  it('reports a class that becomes unsatisfiable and drops a no-op reason', () => {
    const g = baseOntology();
    const P = X('Person');
    const h0: ClassHierarchy = { status: 'complete', unsatisfiable: [], subsumptions: [[P, X('Agent')]] };
    const h1: ClassHierarchy = { status: 'complete', unsatisfiable: [P], subsumptions: [] };
    const found = compareHierarchies(g, g, h0, h1, '1.2.0');
    expect(found).toEqual([{ rule: 'entailment-added', level: 'major', iri: P, message: 'ex:Person is now unsatisfiable (it can have no members), which it was not in 1.2.0' }]);
    const c = withEntailments({ level: 'patch', reasons: [{ rule: 'no-op', level: 'patch', message: '2 triple-level change(s) with no term-level effect' }] }, found);
    expect(c).toEqual({ level: 'major', reasons: found });
  });

  it('lists at most twelve differences and counts the rest', () => {
    const g = baseOntology();
    const subs = Array.from({ length: 20 }, (_, i) => [X(`A${i}`), X('Place')] as [string, string]);
    const h0: ClassHierarchy = { status: 'complete', unsatisfiable: [], subsumptions: subs };
    const h1: ClassHierarchy = { status: 'complete', unsatisfiable: [], subsumptions: [] };
    const found = compareHierarchies(g, g, h0, h1);
    expect(found).toHaveLength(12);
    expect(found[11].message).toBe('and 9 more difference(s) in what existing classes entail (0 gained, 9 lost)');
  });
});
