/**
 * Comparing two federations (or any two ontology graphs) term by term: how far one is a subset of the
 * other, and up to which terms they agree.
 *
 * Each term both define is put in one relation, judged from B's side:
 *   same       everything said about it is identical (equal term hashes and the same entailed facts);
 *   equivalent the same meaning said differently: other labels or notes, or a restated hierarchy;
 *   tightened  B says everything A says about it, and more (B's meaning is narrower: a safe refinement);
 *   loosened   A says everything B says, and more;
 *   conflict   each says something the other doesn't.
 * Terms only one side defines are `only-a` / `only-b`. Same, equivalent and tightened together are the
 * agreement signature: data written against A's meaning of those terms is still right under B.
 *
 * "Says" is compared at the level of the taxonomy and asserted axioms: entailed named superclasses
 * (from the reasoner, so a restated hierarchy still counts as the same), disjointness, and every other
 * logical axiom about the term in canonical form (restrictions, domains, ranges, characteristics).
 * Exact entailment comparison (conservative extension) is undecidable for OWL 2 DL, so this is the
 * practical approximation the design chose.
 */
import { ORDERED } from './orderedLists.js';
import { fieldRuleText, orderCodes } from './fieldRules.js';
import type { Term } from 'n3';
import { CODE_ORDER, type OntologyGraph } from './graph.js';
import { NS } from './ns.js';
import { canonical } from './rdf.js';
import { HAS_FIELD_RULE, HAS_RULE, eitherRules } from './eitherRules.js';
import { eitherFieldRules } from './eitherFieldRules.js';
import { heldRules, restrictionString } from './diff.js';
import { isRuleNote, messageText } from './ruleNotes.js';
import { addressPatternText } from './addressPatterns.js';
import { sha256Hex } from './canon.js';
import type { ClassView, FieldRule, ReasonerResult } from './types.js';

export type TermRelation = 'same' | 'equivalent' | 'tightened' | 'loosened' | 'conflict' | 'only-a' | 'only-b';
export const AGREEING: TermRelation[] = ['same', 'equivalent', 'tightened'];

export interface TermComparison {
  iri: string;
  kind: string;
  label?: string;
  relation: TermRelation;
  /** Logical statements about the term only B makes, and only A makes (readable, canonical). */
  onlyInB: string[];
  onlyInA: string[];
}

export interface GraphComparison {
  terms: TermComparison[];
  counts: Record<TermRelation, number>;
  /** Terms both define. */
  shared: number;
  /** Shared terms in the agreement signature (same, equivalent or tightened). */
  agreeing: number;
}

/** Predicates that describe a term for people (or record its history) rather than constrain its meaning. */
const ANNOTATION_NS = [NS.skos, NS.dcterms, NS.dc, NS.prov, NS.vann, NS.schema, 'http://www.w3.org/ns/adms#'];
const ANNOTATION_P = new Set([NS.rdfs + 'label', NS.rdfs + 'comment', NS.rdfs + 'seeAlso', NS.rdfs + 'isDefinedBy', NS.owl + 'versionInfo', NS.owl + 'deprecated', CODE_ORDER]);
const SKOS_LOGICAL = new Set(['inScheme', 'broader', 'topConceptOf', 'notation'].map((p) => NS.skos + p));
const isAnnotation = (p: string) => !SKOS_LOGICAL.has(p) && (ANNOTATION_P.has(p) || ANNOTATION_NS.some((ns) => p.startsWith(ns)));
const SUBCLASS = NS.rdfs + 'subClassOf';

/** What an ordered property says of data. Data for one and for a property that isn't never fits both. */
const IN_ORDER = 'its values are in one list, in order';

interface TermFacts {
  kind: string;
  label?: string;
  hash: string;
  logical: Set<string>;
}

/** Every declared term of a graph with its hash and logical facts. */
async function factsOf(g: OntologyGraph, reasoner?: ReasonerResult): Promise<Map<string, TermFacts>> {
  const store = g.store;
  const v = g.view();
  // Anonymous axioms (e.g. owl:AllDisjointClasses) in canonical form, found once.
  const referenced = new Set<string>();
  for (const q of store.getQuads(null, null, null, null)) if (q.object.termType === 'BlankNode') referenced.add(q.object.value);
  const anon = store.getQuads(null, null, null, null).filter((q) => q.subject.termType === 'BlankNode' && !referenced.has(q.subject.value) && !isRuleNote(store, q.subject as Term)).map((q) => canonical(store, q.subject as Term));
  const anonSet = [...new Set(anon)];

  // Entailed named superclasses: asserted named edges plus the reasoner's, closed transitively.
  const direct = new Map<string, Set<string>>();
  const edge = (a: string, b: string) => (a !== b ? (direct.get(a) ?? direct.set(a, new Set()).get(a)!).add(b) : undefined);
  for (const q of store.getQuads(null, SUBCLASS, null, null)) if (q.subject.termType === 'NamedNode' && q.object.termType === 'NamedNode') edge(q.subject.value, q.object.value);
  for (const [a, b] of reasoner?.inferredSubClassOf ?? []) edge(a, b);
  const supers = (c: string) => {
    const out = new Set<string>();
    for (const todo = [...(direct.get(c) ?? [])]; todo.length; ) {
      const x = todo.pop()!;
      if (x === NS.owl + 'Thing' || out.has(x)) continue;
      out.add(x);
      todo.push(...(direct.get(x) ?? []));
    }
    return out;
  };

  const out = new Map<string, TermFacts>();
  const terms = [...v.classes, ...v.objectProperties, ...v.datatypeProperties, ...(v.eitherProperties ?? []), ...v.annotationProperties, ...(v.datatypes ?? []), ...v.individuals, ...v.concepts, ...v.conceptSchemes];
  for (const t of terms) {
    if (t.iri === g.ontologyIRI || out.has(t.iri)) continue;
    const all: string[] = [];
    const logical = new Set<string>();
    const either = t.kind === 'class' ? eitherRules(store, t.iri) : [];
    const between = t.kind === 'class' ? eitherFieldRules(store, t.iri) : [];
    const checks = new Set([...either, ...between].map((x) => x.node.value));
    for (const q of store.getQuads(t.iri, null, null, null)) {
      if (q.predicate.value === CODE_ORDER && t.kind === 'concept') continue;
      const line = `<${q.predicate.value}> ${canonical(store, q.object as Term)}`;
      all.push(line);
      if (isAnnotation(q.predicate.value) || q.predicate.value === ORDERED) continue;
      // Named superclasses are compared through the entailed set below, so a restated hierarchy isn't a difference.
      if (q.predicate.value === SUBCLASS && q.object.termType === 'NamedNode') continue;
      // A rule about a property that takes links or text is read below, without its message.
      if ((q.predicate.value === HAS_RULE || q.predicate.value === HAS_FIELD_RULE) && checks.has(q.object.value)) continue;
      logical.add(line);
    }
    for (const { rule } of either) if (!rule.strength) logical.add(`<${HAS_RULE}> ${restrictionString(rule)}`);
    const sentence = (r: FieldRule) => fieldRuleText(r, { label: (iri) => `<${iri}>`, isTime: () => undefined });
    for (const { rule } of between) if (!rule.strength) logical.add(sentence(rule));
    if (t.kind === 'conceptScheme' && t.codeOrder) all.push(`order ${t.codeOrder.join(' ')}`);
    // A profile's rules say the same about data as claims do. Advice says nothing that has to hold.
    for (const r of heldRules(g, t.iri)) {
      all.push(`(${r.strength ?? 'profile'}) ${r.line}`);
      if (!r.strength) logical.add(r.line);
    }
    // Said in an annotation, but asked of the data too.
    if ('domain' in t && t.ordered) logical.add(IN_ORDER);
    // A message is for people. Asking for a web address is asked of the data, like the rule itself.
    if (t.kind === 'class') for (const r of (t as ClassView).restrictions) {
      for (const m of r.messages ?? []) all.push(`${restrictionString(r)}: ${messageText(m)}`);
      if (!r.nodeKind) continue;
      for (const line of [`<${r.property}> web address`, ...(r.addressPattern !== undefined ? [`<${r.property}> web address to ${addressPatternText(r.addressPattern)}`] : [])]) {
        all.push(r.strength ? `(${r.strength}) ${line}` : line);
        if (!r.strength) logical.add(line);
      }
    }
    // What a comparison compares is kept in an annotation, but is asked of the data too. Other rules between fields are in the triples.
    if (t.kind === 'class') for (const r of (t as ClassView).fieldRules ?? []) {
      const line = sentence(orderCodes(r, (codes) => [...codes].sort()));
      for (const m of r.messages ?? []) all.push(`${line}: ${messageText(m)}`);
      if (r.kind !== 'compare') continue;
      all.push(line);
      if (!r.strength) logical.add(line);
    }
    const needle = `<${t.iri}>`;
    for (const a of anonSet) if (a.includes(needle)) (all.push(a), logical.add(a));
    if (t.kind === 'class') for (const s of supers(t.iri)) logical.add(`<${SUBCLASS}> <${s}>`);
    out.set(t.iri, { kind: t.kind, label: t.label, hash: await sha256Hex([...new Set(all)].sort().join('\n')), logical });
  }
  return out;
}

const pretty = (s: string) => s.replace(/<([^>\s]+)>/g, (_, iri: string) => iri.replace(/^.*[#/]/, ''));

/** Compares B against A, term by term (see the module comment). Pass each side's reasoner result to count entailed superclasses. */
export async function compareGraphs(a: OntologyGraph, b: OntologyGraph, opts: { reasonerA?: ReasonerResult; reasonerB?: ReasonerResult } = {}): Promise<GraphComparison> {
  const [fa, fb] = await Promise.all([factsOf(a, opts.reasonerA), factsOf(b, opts.reasonerB)]);
  const terms: TermComparison[] = [];
  for (const [iri, x] of fa) {
    const y = fb.get(iri);
    if (!y) {
      terms.push({ iri, kind: x.kind, label: x.label, relation: 'only-a', onlyInB: [], onlyInA: [] });
      continue;
    }
    const onlyInB = [...y.logical].filter((f) => !x.logical.has(f)).sort();
    const onlyInA = [...x.logical].filter((f) => !y.logical.has(f)).sort();
    // "Same" needs the same statements AND the same logical facts: an unchanged term whose superclass
    // gained or lost a superclass has a different entailed closure, so it is at most equivalent in wording.
    const relation: TermRelation =
      (onlyInA.length && onlyInB.length) || [...onlyInA, ...onlyInB].includes(IN_ORDER) ? 'conflict' : onlyInA.length ? 'loosened' : onlyInB.length ? 'tightened' : x.hash === y.hash ? 'same' : 'equivalent';
    terms.push({ iri, kind: y.kind, label: y.label ?? x.label, relation, onlyInB: onlyInB.map(pretty), onlyInA: onlyInA.map(pretty) });
  }
  for (const [iri, y] of fb) if (!fa.has(iri)) terms.push({ iri, kind: y.kind, label: y.label, relation: 'only-b', onlyInB: [], onlyInA: [] });
  terms.sort((p, q) => p.iri.localeCompare(q.iri));
  const counts = Object.fromEntries((['same', 'equivalent', 'tightened', 'loosened', 'conflict', 'only-a', 'only-b'] as TermRelation[]).map((r) => [r, 0])) as Record<TermRelation, number>;
  for (const t of terms) counts[t.relation]++;
  const shared = terms.length - counts['only-a'] - counts['only-b'];
  return { terms, counts, shared, agreeing: counts.same + counts.equivalent + counts.tightened };
}
