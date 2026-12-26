/**
 * What an ontology does with a term it reuses from another vocabulary. Reusing one can be undone when nothing here
 * depends on it (`stopReusingTerm`); until then, this says what does.
 */
import type { Term } from 'n3';
import { NS, RDF_TYPE } from './ns.js';
import { objects } from './rdf.js';
import { HAS_FIELD_RULE, HAS_RULE, RANGE_INCLUDES } from './eitherRules.js';
import { PATH } from './fieldRuleGraph.js';
import { ANNOTATED_SOURCE, ANNOTATED_TARGET, RULE_COMPARISONS } from './ruleNotes.js';
import { ANNOTATION_PREDICATES, MAPPING_PROPERTIES, type OntologyGraph, P, T } from './graph.js';

export interface ReuseUse {
  /** The term that uses it: the reused term itself where this ontology says something more about it. Missing for the ontology as a whole. */
  iri?: string;
  label?: string;
  /** In a few plain words, such as "a rule" or "broader class". */
  via: string;
}

const KINDS: string[] = [T.Class, T.RdfsClass, T.ObjectProperty, T.DatatypeProperty, T.AnnotationProperty, NS.rdf + 'Property'];
const VIA: Record<string, string> = {
  [P.subClassOf]: 'broader class', [P.equivalentClass]: 'same meaning', [P.disjointWith]: 'nothing in common', [P.domain]: 'domain', [P.range]: 'range',
  [P.subPropertyOf]: 'broader property', [P.inverseOf]: 'inverse', [NS.owl + 'equivalentProperty']: 'same meaning', [RDF_TYPE]: 'example of the class',
};
/** Concord's own records on terms, which aren't data about them. */
const RECORDS = new Set([P.created, NS.dcterms + 'modified', P.contributor, P.provenance]);

/** Whether this ontology declares a class or property that another vocabulary defines. */
export function isReused(g: OntologyGraph, iri: string): boolean {
  const kinds = [...g.kindsOf(iri)];
  return !!g.namespace && !iri.startsWith(g.namespace) && kinds.length > 0 && kinds.every((k) => k === 'class' || k === 'objectProperty' || k === 'datatypeProperty' || k === 'eitherProperty');
}

/** Everything in the ontology that depends on a reused term being declared, one entry for each term and way. Notes about it, and mappings to it, don't. */
export function usesOfReused(g: OntologyGraph, iri: string): ReuseUse[] {
  const s = g.store;
  const found = new Map<string, ReuseUse>();
  const add = (owner: string | undefined, via: string) => {
    // A rule held on a class of its own is about the class it is for.
    const about = owner && (g.ruleClassOf(owner)?.target ?? owner);
    found.set(`${about ?? ''} ${via}`, { ...(about && { iri: about, ...(g.term(about)?.label && { label: g.term(about)!.label }) }), via });
  };
  const note = (p: string) => ANNOTATION_PREDICATES.has(p) || MAPPING_PROPERTIES.includes(p) || objects(s, p, RDF_TYPE).some((t) => t.value === T.AnnotationProperty);
  /** What the parts of a check on data are about, though to OWL they are annotations (eitherRules.ts). */
  const inCheck = (node: Term) => {
    let at: Term | undefined = node;
    for (const seen = new Set<string>(); at?.termType === 'BlankNode' && !seen.has(at.value); ) {
      seen.add(at.value);
      const up = s.getQuads(null, null, at as never, null)[0];
      if (up?.subject.termType === 'NamedNode') return up.predicate.value === HAS_RULE || up.predicate.value === HAS_FIELD_RULE;
      at = up?.subject as Term | undefined;
    }
    return false;
  };
  /** The named term an anonymous part belongs to, and how it hangs on it. */
  const owner = (node: Term): { iri?: string; via: string } | undefined => {
    let via = 'a rule';
    for (const seen = new Set<string>(); node.termType === 'BlankNode' && !seen.has(node.value); ) {
      seen.add(node.value);
      const up = s.getQuads(null, null, node as never, null).find((q) => q.predicate.value !== NS.owl + 'annotatedTarget');
      if (!up) return objects(s, node, RDF_TYPE).some((t) => t.value === NS.owl + 'Axiom') ? undefined : { via: 'a statement about several terms' };
      if (up.subject.termType === 'NamedNode' && up.predicate.value !== P.subClassOf) via = VIA[up.predicate.value] ?? 'a rule';
      node = up.subject as Term;
    }
    return { iri: node.value, via };
  };
  const rules = g.ruleClasses(iri).map((r) => r.iri);
  if (rules.length) add(iri, 'a rule');
  for (const q of s.getQuads(iri, null, null, null)) {
    const check = q.object.termType === 'BlankNode' && (q.predicate.value === HAS_RULE || q.predicate.value === HAS_FIELD_RULE);
    if (!check && (q.predicate.value === RDF_TYPE ? KINDS.includes(q.object.value) : note(q.predicate.value))) continue;
    add(iri, check || (q.object.termType === 'BlankNode' && q.predicate.value === P.subClassOf) ? 'a rule' : q.predicate.value === RDF_TYPE ? 'a characteristic' : VIA[q.predicate.value] ?? 'a statement');
  }
  for (const q of s.getQuads(null, null, iri, null)) {
    if (q.subject.value === iri || rules.includes(q.subject.value)) continue;
    // A comparison between two properties is on the annotation of its rule.
    if ([...RULE_COMPARISONS, PATH].includes(q.predicate.value) && s.countQuads(q.subject, ANNOTATED_TARGET, null, null)) {
      add(objects(s, q.subject as Term, ANNOTATED_SOURCE)[0]?.value, 'a rule');
      continue;
    }
    if (q.predicate.value === RANGE_INCLUDES) add(q.subject.value, 'what its values can be');
    if (note(q.predicate.value) && !(q.subject.termType === 'BlankNode' && inCheck(q.subject as Term))) continue;
    if (q.subject.termType === 'NamedNode') add(q.subject.value, VIA[q.predicate.value] ?? 'a value');
    else {
      const o = owner(q.subject as Term);
      if (o) add(o.iri, o.via);
    }
  }
  // As a property: data that this ontology holds. What its header and terms say with it is only their description.
  if (!RECORDS.has(iri)) for (const q of s.getQuads(null, iri, null, null)) if (g.kindsOf(q.subject.value).has('individual')) add(q.subject.value, 'a value');
  return [...found.values()].sort((a, b) => (a.label ?? a.iri ?? '').localeCompare(b.label ?? b.iri ?? '') || a.via.localeCompare(b.via));
}

/** The uses as one line, for a message. */
export const usesText = (uses: ReuseUse[], self: string) =>
  uses.slice(0, 8).map((u) => (!u.iri ? u.via : u.iri === self ? `what is said about it here (${u.via})` : `${u.label ? `“${u.label}” ` : ''}<${u.iri}> (${u.via})`)).join(', ') + (uses.length > 8 ? ` and ${uses.length - 8} more` : '');
