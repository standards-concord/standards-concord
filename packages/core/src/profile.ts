/**
 * Where a class's rules are written (docs/profiles.md). A must about one of the ontology's own classes is a plain
 * claim on that class. Advice, and a profile's rules about borrowed classes, go on a rule class instead, so the
 * published OWL never claims them of everything in the class.
 */
import type { Term } from 'n3';
import type { RuleStrength } from './types.js';
import { NS, RDF_TYPE, localName } from './ns.js';
import { langLit, literal, nn, removeBlankSubtree } from './rdf.js';
import { liftRuleNotes } from './ruleNotes.js';
import { OntologyGraph, P, PROFILE, RULES_FOR, RULE_SEVERITY, SEVERITY_IRI, T, declareAnnotationProperties } from './graph.js';

const WORDS: Record<RuleStrength | 'rules', [label: string, comment: string]> = {
  rules: ['in this profile', 'as described in data that follows this profile. These rules are about that data only, not about the class everywhere.'],
  should: ['as advised', 'described the way this ontology advises. Data that does otherwise is still valid.'],
  may: ['with optional details', 'described with the details this ontology suggests. Data without them is still valid.'],
};

/** The class to write a rule about `cls` on, made if it is needed and not there yet. */
export function ruleHolder(g: OntologyGraph, cls: string, strength?: RuleStrength): string {
  if (!strength && !(g.isProfile && !cls.startsWith(g.namespace))) return cls;
  const have = g.ruleClasses(cls).find((r) => r.strength === strength);
  if (have) return have.iri;
  const kind = strength ?? 'rules';
  const local = localName(cls).replace(/[^A-Za-z0-9]+/g, '-') || 'Class';
  // The hyphen keeps these apart from every class name a person can choose.
  const prefix = Object.entries(g.prefixes).find(([p, ns]) => p && ns && cls === ns + localName(cls))?.[0];
  const names = [`${local}-${kind}`, ...(prefix ? [`${prefix}-${local}-${kind}`] : [])];
  // Free means that nothing even mentions the name: a rule class is one only while nothing refers to it.
  const free = (name: string) => {
    const iri = nn(g.namespace + name);
    return !g.store.countQuads(iri, null, null, null) && !g.store.countQuads(null, iri, null, null) && !g.store.countQuads(null, null, iri, null);
  };
  let name = names.find(free);
  for (let i = 2; !name; i++) if (free(`${local}-${kind}-${i}`)) name = `${local}-${kind}-${i}`;
  const holder = nn(g.namespace + name);
  const add = (p: string, o: Term) => g.store.addQuad(holder, nn(p), o as never);
  const [label, comment] = WORDS[kind];
  add(RDF_TYPE, nn(T.Class));
  add(P.label, langLit(`${local} ${label}`));
  add(P.comment, langLit(`Any ${local} ${comment}`));
  if (g.ontologyIRI) add(P.isDefinedBy, nn(g.ontologyIRI));
  add(P.subClassOf, nn(cls));
  add(RULES_FOR, nn(cls));
  if (strength) add(RULE_SEVERITY, nn(SEVERITY_IRI[strength]));
  declareAnnotationProperties(g.store, [RULES_FOR, ...(strength ? [RULE_SEVERITY] : [])]);
  return holder.value;
}

/** Drops an annotation property's bare declaration once nothing uses it. One that the file describes is the file's own. */
export function undeclareUnused(g: OntologyGraph, p: string): void {
  if (!g.store.countQuads(null, nn(p), null, null) && g.store.countQuads(nn(p), null, null, null) === 1) g.store.removeQuad(nn(p), nn(RDF_TYPE), nn(T.AnnotationProperty));
}

/** Removes a rule class and the rules on it, and the annotation properties once nothing uses them. */
export function removeRuleClass(g: OntologyGraph, iri: string): void {
  for (const q of g.store.getQuads(nn(iri), null, null, null)) {
    g.store.removeQuad(q);
    removeBlankSubtree(g.store, q.object as Term);
  }
  for (const p of [RULES_FOR, RULE_SEVERITY]) undeclareUnused(g, p);
}

/** Drops those of `were`, the rule classes before an edit, that the edit left without a rule. */
export function tidyRuleClasses(g: OntologyGraph, were: Iterable<string>): void {
  for (const iri of were) if (!g.store.getObjects(nn(iri), nn(P.subClassOf), null).some((o) => o.termType === 'BlankNode')) removeRuleClass(g, iri);
}

/** Puts a class's rules where they belong now: after a rename, or when the ontology becomes a profile or stops being one. */
export function rehomeRules(g: OntologyGraph, cls: string, which: 'all' | 'musts' = 'all'): void {
  const nodes = g.ruleNodes(cls).filter((n) => which === 'all' || !n.strength);
  const were = g.ruleClasses(cls).map((r) => r.iri);
  const lifted = nodes.map((n) => ({ ...n, putBack: liftRuleNotes(g.store, n.holder, n.node) }));
  for (const n of nodes) g.store.removeQuad(nn(n.holder), nn(P.subClassOf), n.node as never);
  tidyRuleClasses(g, were);
  for (const n of lifted) {
    const holder = ruleHolder(g, cls, n.strength);
    g.store.addQuad(nn(holder), nn(P.subClassOf), n.node as never);
    n.putBack(holder);
  }
}

/**
 * Writes the profile mark in the form its property takes in this ontology: an address, or its text where the ontology
 * uses dcterms:type as a datatype property (a message's kind, say), since an address there would be malformed.
 */
export function writeMark(g: OntologyGraph): void {
  const [ont, p] = [nn(g.ontologyIRI), nn(PROFILE.p)];
  const mark = g.kindsOf(PROFILE.p).has('datatypeProperty') ? literal(PROFILE.o) : nn(PROFILE.o);
  for (const q of g.store.getQuads(ont, p, null, null)) if (q.object.value === PROFILE.o) g.store.removeQuad(q);
  g.store.addQuad(ont, p, mark);
  declareAnnotationProperties(g.store, [PROFILE.p]);
}

/** The borrowed classes that plain claims are made about. */
export function claimedClasses(g: OntologyGraph): string[] {
  const claimed = g.store.getQuads(null, nn(P.subClassOf), null, null)
    .filter((q) => q.subject.termType === 'NamedNode' && q.object.termType === 'BlankNode' && !q.subject.value.startsWith(g.namespace) && !g.ruleClassOf(q.subject.value));
  return [...new Set(claimed.map((q) => q.subject.value))];
}

/** Marks or unmarks the ontology as a profile. Returns the borrowed classes whose rules moved. */
export function setProfile(g: OntologyGraph, on: boolean): string[] {
  if (on) {
    writeMark(g);
  } else {
    for (const q of g.store.getQuads(nn(g.ontologyIRI), nn(PROFILE.p), null, null)) if (q.object.value === PROFILE.o) g.store.removeQuad(q);
    undeclareUnused(g, PROFILE.p);
  }
  const held = new Set(g.ruleClasses().filter((r) => !r.strength).map((r) => r.target));
  if (on) for (const cls of claimedClasses(g)) held.add(cls);
  for (const cls of held) rehomeRules(g, cls, 'musts');
  return [...held].sort();
}

/**
 * Reads a profile's rules as plain claims about the classes they are for, as they are in data that follows it. The
 * logic check uses this, so contradictions between a profile's rules are found and named by the borrowed class.
 */
export function assumeProfile(g: OntologyGraph): OntologyGraph {
  const held = g.ruleClasses().filter((r) => !r.strength);
  if (!held.length) return g;
  const out = g.clone();
  for (const r of held) {
    for (const { node, holder } of out.ruleNodes(r.target)) if (holder === r.iri) {
      const putBack = liftRuleNotes(out.store, holder, node);
      out.store.removeQuad(nn(holder), nn(P.subClassOf), node as never);
      out.store.addQuad(nn(r.target), nn(P.subClassOf), node as never);
      putBack(r.target);
    }
    removeRuleClass(out, r.iri);
  }
  return out;
}
