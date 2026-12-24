/**
 * Entailment comparison of two versions of an ontology, after ecco (Gonçalves, Parsia and Sattler, 2012).
 *
 * The classification rules (classify.ts) compare asserted axioms one term at a time, so edits that are
 * each minor can together change what the ontology entails about terms that already existed: a new
 * class N under Place, with the existing Person placed under N, makes Person ⊑ Place a new entailment.
 * This module classifies both versions with the OWL reasoner and compares the entailed subsumptions
 * between the earlier version's named classes (its signature). A gained or lost subsumption, or a
 * class that becomes (or stops being) unsatisfiable, is a major change.
 *
 * It only ever raises a level: it runs when the rules found nothing major, and when the reasoner gives
 * no verdict on either version it adds a patch-level note saying so, leaving the rules' level as it is.
 */
import type { ChangeClassification, ChangeLevel, ClassificationReason } from './types.js';
import type { OntologyGraph } from './graph.js';
import { P } from './graph.js';
import { NS, RDF_TYPE, compactIRI } from './ns.js';
import { entailedHierarchy, type ClassHierarchy } from './reasoner.js';

const RANK: Record<ChangeLevel, number> = { patch: 0, minor: 1, major: 2 };
/** Reasons listed one by one; the rest are counted in a final reason. */
const MAX_LISTED = 12;

export interface EntailmentOptions {
  /** How to classify a graph (the server runs sparq in a worker). Defaults to entailedHierarchy on this thread. */
  hierarchy?: (graph: OntologyGraph) => Promise<ClassHierarchy>;
  /** Names the earlier version in messages, e.g. "0.3.0". Defaults to "before this change". */
  prior?: string;
}

/** Named classes the graph declares (owl:Class or rdfs:Class). */
function declaredClasses(g: OntologyGraph): Set<string> {
  const out = new Set<string>();
  const rules = new Set(g.ruleClasses().map((r) => r.iri));
  for (const type of [NS.owl + 'Class', NS.rdfs + 'Class']) {
    for (const s of g.store.getSubjects(RDF_TYPE, type, null)) if (s.termType === 'NamedNode' && !rules.has(s.value)) out.add(s.value);
  }
  return out;
}

const isTrue = (g: OntologyGraph, iri: string) => g.store.getObjects(iri, P.deprecated, null).some((t) => t.value === 'true' || t.value === '1');

/**
 * Renames between the versions, OBO style (changes.ts renameTerm): a class of the earlier version that
 * the later one deprecates with dcterms:isReplacedBy a class the earlier version did not declare.
 */
function renames(before: OntologyGraph, after: OntologyGraph, old: Set<string>, now: Set<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const x of old) {
    if (isTrue(before, x) || !isTrue(after, x)) continue;
    const y = after.store.getObjects(x, P.replacedBy, null).find((t) => t.termType === 'NamedNode')?.value;
    if (y && !old.has(y) && now.has(y)) out.set(x, y);
  }
  return out;
}

/**
 * The differences in entailed named-class subsumptions between two versions, over the earlier version's
 * signature, as classification reasons (rules entailment-added, entailment-removed). If either version
 * could not be classified, one entailment-unchecked note (patch) instead.
 */
export async function entailmentReasons(before: OntologyGraph, after: OntologyGraph, opts: EntailmentOptions = {}): Promise<ClassificationReason[]> {
  const classify = opts.hierarchy ?? ((g: OntologyGraph) => entailedHierarchy(g));
  const [h0, h1] = [await classify(before), await classify(after)];
  return compareHierarchies(before, after, h0, h1, opts.prior);
}

/** As entailmentReasons, from hierarchies already computed. */
export function compareHierarchies(before: OntologyGraph, after: OntologyGraph, h0: ClassHierarchy, h1: ClassHierarchy, prior?: string): ClassificationReason[] {
  const prefixes = { ...before.prefixes, ...after.prefixes };
  const c = (iri: string) => compactIRI(iri, prefixes);
  const than = prior ? `in ${prior}` : 'before this change';
  for (const [h, which] of [[h0, prior ? `version ${prior}` : 'the ontology before this change'], [h1, prior ? 'the working draft' : 'the ontology after this change']] as const) {
    if (h.status !== 'complete') {
      return [{ rule: 'entailment-unchecked', level: 'patch', message: `What the two versions entail could not be compared, because for ${which} ${h.reason ?? 'the reasoner gave no verdict'}. The level rests on the rules alone.` }];
    }
  }

  const old = declaredClasses(before);
  const now = declaredClasses(after);
  const rho = renames(before, after, old, now);
  // Later IRI → the earlier classes it replaces (two classes can be merged into one).
  const back = new Map<string, string[]>();
  for (const [x, y] of rho) { const l = back.get(y); if (l) l.push(x); else back.set(y, [x]); }
  const olds = (y: string) => back.get(y) ?? [y];
  // The earlier version's signature: its declared classes and every class its hierarchy names.
  const sigma = new Set(old);
  for (const [a, b] of h0.subsumptions) { sigma.add(a); sigma.add(b); }
  for (const u of h0.unsatisfiable) sigma.add(u);
  // A declared class the later version no longer declares (removed, or no longer a class) is left to the
  // term-removed and term-kind-changed rules, which already make that major.
  const kept = (x: string) => sigma.has(x) && (!old.has(x) || now.has(rho.get(x) ?? x));
  const fwd = (x: string) => rho.get(x) ?? x;
  const key = (a: string, b: string) => `${a}\n${b}`;
  const E0 = new Set(h0.subsumptions.map(([a, b]) => key(a, b)));
  const E1 = new Set(h1.subsumptions.map(([a, b]) => key(a, b)));
  const U0 = new Set(h0.unsatisfiable);
  const U1 = new Set(h1.unsatisfiable);

  const removed: [string, string][] = [];
  for (const [a, b] of h0.subsumptions) {
    if (!kept(a) || !kept(b) || U1.has(fwd(a))) continue;
    if (!E1.has(key(fwd(a), fwd(b)))) removed.push([a, b]);
  }
  const added: [string, string][] = [];
  for (const [x, y] of h1.subsumptions) {
    for (const a of olds(x)) for (const b of olds(y)) {
      if (a === b || !kept(a) || !kept(b) || U0.has(a)) continue;
      if (!E0.has(key(a, b))) added.push([a, b]);
    }
  }
  const becameUnsat = [...sigma].filter((a) => kept(a) && !U0.has(a) && U1.has(fwd(a))).sort();
  const noLongerUnsat = [...sigma].filter((a) => kept(a) && U0.has(a) && !U1.has(fwd(a))).sort();

  // Keep the reasons readable: report A ⊑ B only where it doesn't follow from another reported
  // difference, i.e. no C with A ⊑ C changed and C ⊑ B holding, or A ⊑ C holding and C ⊑ B changed
  // (in the version that has them). Of classes equivalent to each other, the first IRI stands for them all.
  const minimal = (pairs: [string, string][], holds: (a: string, b: string) => boolean, supers: (a: string) => Iterable<string>) => {
    const changed = new Set(pairs.map(([a, b]) => key(a, b)));
    const by = new Map<string, string[]>();
    for (const [a, b] of pairs) { const l = by.get(a); if (l) l.push(b); else by.set(a, [b]); }
    const implied = ([a, b]: [string, string]) => {
      for (const m of by.get(a) ?? []) if (m !== b && holds(m, b) && !(holds(b, m) && b < m)) return true;
      for (const m of supers(a)) if (m !== a && m !== b && changed.has(key(m, b)) && !(holds(m, a) && a < m)) return true;
      return false;
    };
    const out = pairs.filter((p) => !implied(p));
    return out.length || !pairs.length ? out : pairs.slice(0, 1);
  };
  const supersOf = (pairs: [string, string][]) => {
    const m = new Map<string, string[]>();
    for (const [s, t] of pairs) { const l = m.get(s); if (l) l.push(t); else m.set(s, [t]); }
    return m;
  };
  const supers0 = supersOf(h0.subsumptions);
  const supers1 = supersOf(h1.subsumptions);
  const addedShown = minimal(added, (m, b) => E1.has(key(fwd(m), fwd(b))), (a) => (supers1.get(fwd(a)) ?? []).flatMap(olds));
  const removedShown = minimal(removed, (m, b) => E0.has(key(m, b)), (a) => supers0.get(a) ?? []);
  // A class newly between them (in the later version, not in the earlier signature) explains most gains.
  const via = (a: string, b: string) => {
    const [x, y] = [fwd(a), fwd(b)];
    const m = (supers1.get(x) ?? []).find((t) => !sigma.has(t) && !back.has(t) && E1.has(key(t, y)));
    return m ? `, through ${c(m)}` : '';
  };
  const addedKeys = new Set(added.map(([a, b]) => key(a, b)));

  const reasons: ClassificationReason[] = [];
  const shownEquiv = new Set<string>();
  for (const [a, b] of addedShown) {
    if (addedKeys.has(key(b, a))) {
      // Both directions are new: one equivalence.
      const pair = [a, b].sort().join('\n');
      if (shownEquiv.has(pair)) continue;
      shownEquiv.add(pair);
      reasons.push({ rule: 'entailment-added', level: 'major', iri: a, message: `${c(a)} and ${c(b)} are now entailed to be equivalent classes, which they were not ${than}${via(a, b)}` });
    } else {
      reasons.push({ rule: 'entailment-added', level: 'major', iri: a, message: `${c(a)} is now entailed to be a subclass of ${c(b)}, which it was not ${than}${via(a, b)}` });
    }
  }
  for (const a of becameUnsat) reasons.push({ rule: 'entailment-added', level: 'major', iri: a, message: `${c(a)} is now unsatisfiable (it can have no members), which it was not ${than}` });
  for (const [a, b] of removedShown) reasons.push({ rule: 'entailment-removed', level: 'major', iri: a, message: `${c(a)} is no longer entailed to be a subclass of ${c(b)}, as it was ${than}` });
  for (const a of noLongerUnsat) reasons.push({ rule: 'entailment-removed', level: 'major', iri: a, message: `${c(a)} is no longer unsatisfiable, as it was ${than}` });
  if (reasons.length > MAX_LISTED) {
    const rest = reasons.splice(MAX_LISTED - 1);
    const n = { added: rest.filter((r) => r.rule === 'entailment-added').length, removed: rest.filter((r) => r.rule === 'entailment-removed').length };
    const rule = n.added ? 'entailment-added' : 'entailment-removed';
    reasons.push({ rule, level: 'major', message: `and ${rest.length} more difference(s) in what existing classes entail (${n.added} gained, ${n.removed} lost)` });
  }
  return reasons;
}

/**
 * Adds entailment differences to a classification. They can only raise its level. A no-op reason
 * no longer describes a change that alters entailments, so it is dropped when one is found.
 */
export function withEntailments(c: ChangeClassification, found: ClassificationReason[]): ChangeClassification {
  if (!found.length) return c;
  const raises = found.some((r) => RANK[r.level] > RANK.patch);
  const reasons = [...c.reasons.filter((r) => !(raises && r.rule === 'no-op')), ...found];
  const level = reasons.reduce<ChangeLevel>((m, r) => (RANK[r.level] > RANK[m] ? r.level : m), c.level);
  return { level, reasons };
}

/**
 * A request checked again whose new check could not compare entailments (a timeout, say) keeps the differences an
 * earlier check of the same edits found, so a reasoner with no verdict never lowers a level it had raised.
 */
export function keepEarlierEntailments(earlier: ChangeClassification | undefined, now: ChangeClassification): ChangeClassification {
  if (!earlier || !now.reasons.some((r) => r.rule === 'entailment-unchecked')) return now;
  const found = earlier.reasons.filter((r) => r.rule === 'entailment-added' || r.rule === 'entailment-removed');
  if (!found.length) return now;
  return withEntailments(now, [
    ...found,
    { rule: 'entailment-unchecked', level: 'patch', message: 'The differences in what existing classes entail were found by an earlier check of these edits. This check could not confirm them, so they are kept.' },
  ]);
}

/** Whether a classification leaves room for the entailment check to raise it (it never lowers a level). */
export const entailmentsCanRaise = (level: ChangeLevel) => level !== 'major';
