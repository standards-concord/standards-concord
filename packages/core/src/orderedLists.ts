/**
 * Properties whose values are kept in an order (docs/ordered-lists.md): the steps of a recipe, the authors of a paper.
 * In data such a property has one value, an RDF list, and the list holds the values. OWL 2 DL keeps rdf:List for itself,
 * so the ontology speaks of the values in the list, as it does for any property, and an annotation says they are in order.
 */
import { Store } from 'n3';
import type { Quad, Term } from 'n3';
import { NS, RDF_TYPE } from './ns.js';
import { RDF_FIRST, RDF_REST, blankNode, canonical, literal, namedNode, nn, objects, quad, readList, typedLit, writeList } from './rdf.js';

/** LinkML's own word for it: "the order of elements of a multivalued slot is guaranteed to be preserved". */
export const ORDERED = 'https://w3id.org/linkml/list_elements_ordered';
const SH = NS.sh;
const BOOLEAN = NS.xsd + 'boolean';
const YES = typedLit('true', BOOLEAN);

const saysYes = (t: Term) => t.termType === 'Literal' && (t.value === 'true' || t.value === '1');

/** Whether the order of a property's values matters, so that data holds them in a list. */
export const isOrderedProperty = (s: Store, property: string): boolean => objects(s, property, ORDERED).some(saysYes);

/** Every property whose values are in an order. */
export const orderedProperties = (s: Store): Set<string> =>
  new Set(s.getQuads(null, nn(ORDERED), null, null).filter((q) => q.subject.termType === 'NamedNode' && saysYes(q.object as Term)).map((q) => q.subject.value));

export function markOrdered(s: Store, property: string, ordered: boolean): void {
  s.removeQuads(s.getQuads(nn(property), nn(ORDERED), null, null));
  if (ordered) s.addQuad(nn(property), nn(ORDERED), YES);
}

/** What OWL says of a property as a whole that can't be so of a list, by the words for it. */
const WHOLE: [string, string][] = [
  [NS.rdfs + 'subPropertyOf', 'a super-property'], [NS.owl + 'inverseOf', 'an inverse'], [NS.owl + 'equivalentProperty', 'an equivalent property'], [NS.owl + 'propertyDisjointWith', 'a disjoint property'],
];
const CHARACTERISTICS = ['Functional', 'InverseFunctional', 'Transitive', 'Symmetric', 'Asymmetric', 'Reflexive', 'Irreflexive'];

/**
 * What stands in the way of keeping a property's values in a list, for each property that has something. Each thing has a
 * key that stays the same while it does, so that taking one of several away isn't refused for those that are left.
 */
export function orderProblems(s: Store): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const p of orderedProperties(s)) {
    const problems = problemsOf(s, p);
    if (problems.size) out.set(p, problems);
  }
  return out;
}

function problemsOf(s: Store, p: string): Map<string, string> {
  const out = new Map<string, string>();
  const has = (type: string) => s.countQuads(nn(p), nn(RDF_TYPE), nn(NS.owl + type), null) > 0;
  const other = (words: string) => `the values of <${p}> are kept in order, in a list, so it can't ${words}`;
  for (const x of CHARACTERISTICS) if (has(`${x}Property`))
    out.set(x, x === 'Functional' ? `the values of <${p}> are kept in order, so it can't be functional: one value has no order` : `${other(`be ${x.replace(/(?!^)[A-Z]/, (c) => ` ${c}`).toLowerCase()}`)}: that would be about each value by itself`);
  for (const [iri, words] of WHOLE) if (s.countQuads(nn(p), nn(iri), null, null) || s.countQuads(null, nn(iri), nn(p), null)) out.set(iri, `${other(`have ${words}, or be one`)}: that would be about each value by itself`);
  for (const [iri, words] of [['propertyChainAxiom', 'a property chain'], ['hasKey', 'a key']]) for (const q of s.getQuads(null, nn(NS.owl + iri), null, null))
    if (q.subject.value === p || readList(s, q.object as Term)?.some((m) => m.value === p)) out.set(iri, other(`be part of ${words}`));
  const fact = s.getQuads(null, nn(p), null, null).find((q) => q.subject.termType === 'NamedNode');
  if (fact) out.set('fact', `the values of <${p}> are kept in order, and OWL can't hold a list, so the ontology itself can't state any, as it does for <${fact.subject.value}>`);
  return out;
}

/**
 * Properties of a file whose range is rdf:List, the usual way to say it outside OWL 2 DL, said in Concord's way instead.
 * One that a rule is about is left as it is: "exactly 1" there means one list, and would come to mean one value in it.
 * So is one with another range as well, which is said of the list too, and would come to be said of each value in it.
 */
export function keepListsInOrder(s: Store): string[] {
  const out: string[] = [];
  const [range, list, type, functional] = [nn(NS.rdfs + 'range'), nn(NS.rdf + 'List'), nn(RDF_TYPE), nn(NS.owl + 'FunctionalProperty')];
  for (const q of s.getQuads(null, range, list, null)) {
    const p = q.subject;
    if (p.termType !== 'NamedNode' || !s.countQuads(p, type, nn(NS.owl + 'ObjectProperty'), null) || s.countQuads(null, nn(NS.owl + 'onProperty'), p, null) || s.countQuads(p, range, null, null) > 1) continue;
    // Functional means one list, which goes without saying now.
    const one = s.getQuads(p, type, functional, null);
    s.removeQuads([q, ...one]);
    markOrdered(s, p.value, true);
    if (problemsOf(s, p.value).size) {
      markOrdered(s, p.value, false);
      s.addQuads([q, ...one]);
    } else out.push(p.value);
  }
  return out.sort();
}

/* ------------------------------------------------------------------------ */
/* SHACL                                                                     */
/* ------------------------------------------------------------------------ */

const add = (s: Store, a: Term, p: string, o: Term) => void s.addQuad(a as never, nn(p), o as never);
const int = (n: number) => typedLit(String(n), NS.xsd + 'integer');
const restStar = (s: Store): Term => {
  const b = blankNode();
  add(s, b, SH + 'zeroOrMorePath', nn(RDF_REST));
  return b;
};
/** `( p [ sh:zeroOrMorePath rdf:rest ] rdf:first )`: the values in the list. */
export const memberPath = (s: Store, p: string): Term => writeList(s, [nn(p), restStar(s), nn(RDF_FIRST)]);
/** `( p [ sh:zeroOrMorePath rdf:rest ] )`: the places in the list, and its end. A value that is there twice has two places. */
export const placePath = (s: Store, p: string): Term => writeList(s, [nn(p), restStar(s)]);

export const LIST_MESSAGE = 'The order of these values matters, so give them in one complete list, not one by one.';

/** The property that a path above is about, as the SHACL engine writes the path. */
export const listProperty = (path: string): string | undefined =>
  new RegExp(`^\\( <([^>]+)> \\[ <${SH}zeroOrMorePath> <${RDF_REST}> \\](?: <${RDF_FIRST}>)? \\)$`).exec(path)?.[1];

/** Checks that a property has one value at most, and that it is a list with an end, and one value at each place. */
export function writeListCheck(s: Store, shape: Term, p: string, list: string): void {
  const b = blankNode();
  add(s, shape, SH + 'property', b);
  add(s, b, SH + 'path', nn(p));
  add(s, b, SH + 'maxCount', int(1));
  add(s, b, SH + 'node', nn(list));
  add(s, b, SH + 'message', literal(LIST_MESSAGE, 'en'));
}

/** The shape of a list: it comes to its end, and each place before that has one value and one next place. */
export function writeListShape(s: Store, list: string): void {
  const l = nn(list);
  const property = (of: Term, path: Term, ...says: [string, Term][]) => {
    const b = blankNode();
    add(s, of, SH + 'property', b);
    add(s, b, SH + 'path', path);
    for (const [p, o] of says) add(s, b, SH + p, o);
  };
  add(s, l, RDF_TYPE, nn(SH + 'NodeShape'));
  const [place, end] = [blankNode(), blankNode()];
  for (const p of [RDF_FIRST, RDF_REST]) property(place, nn(p), ['maxCount', int(1)]);
  property(l, restStar(s), ['hasValue', nn(NS.rdf + 'nil')], ['node', place]);
  // Only the end has no value.
  property(end, nn(RDF_FIRST), ['maxCount', int(0)]);
  property(l, restStar(s), ['qualifiedValueShape', end], ['qualifiedMaxCount', int(1)]);
}

/**
 * Shapes with every list check taken for what it is about, so that the rest can be read as if the property had its values
 * directly, and the properties that have lists. Only the exact paths and shapes written above are.
 */
export function withoutLists(shapes: Store): { shapes: Store; lists: Set<string> } {
  const lists = new Set<string>();
  const paths = shapes.getQuads(null, nn(SH + 'path'), null, null).filter((q) => q.object.termType === 'BlankNode');
  if (!paths.length) return { shapes, lists };
  const out = new Store(shapes.getQuads(null, null, null, null));
  const drop = (t: Term) => {
    for (const q of out.getQuads(t as never, null, null, null)) {
      out.removeQuad(q);
      if (q.object.termType === 'BlankNode') drop(q.object as Term);
    }
  };
  const star = `[ <${SH}zeroOrMorePath> <${RDF_REST}> ]`;
  for (const q of paths) {
    const said = canonical(shapes, q.object as Term);
    const m = /^\( <([^>]+)> (.*?)( <[^>]+>)? \)$/.exec(said);
    if (!m || m[2] !== star || (m[3] && m[3] !== ` <${RDF_FIRST}>`)) continue;
    lists.add(m[1]);
    out.removeQuad(q);
    drop(q.object as Term);
    add(out, q.subject as Term, SH + 'path', nn(m[1]));
    if (m[3]) continue;
    // What is counted at each place is said of the value there: say it of the value.
    for (const v of out.getObjects(q.subject, nn(SH + 'qualifiedValueShape'), null) as Term[]) for (const at of out.getQuads(v as never, nn(SH + 'property'), null, null)) {
      const own = out.getQuads(at.object as never, null, null, null);
      if (!own.some((x) => x.predicate.value === SH + 'path' && x.object.value === RDF_FIRST)) continue;
      out.removeQuads([at, ...own]);
      for (const x of own) if (![SH + 'path', SH + 'minCount'].includes(x.predicate.value)) add(out, v, x.predicate.value, x.object as Term);
    }
  }
  const described = (s: Store, t: Term) => s.getQuads(t as never, null, null, null).map((q) => `${q.predicate.value} ${canonical(s, q.object as Term)}`).sort().join('\n');
  const model = new Store();
  writeListShape(model, 'urn:list');
  const wanted = described(model, namedNode('urn:list'));
  for (const list of new Set(out.getObjects(null, nn(SH + 'node'), null).filter((t) => t.termType === 'NamedNode').map((t) => t.value))) {
    if (described(shapes, nn(list)) !== wanted) continue;
    out.removeQuads(out.getQuads(null, nn(SH + 'node'), nn(list), null));
    drop(nn(list));
  }
  return { shapes: out, lists };
}

/* ------------------------------------------------------------------------ */
/* Data                                                                      */
/* ------------------------------------------------------------------------ */

/** The places of a list, from its first: the statements that each makes. Stops where the list goes round. */
export function listPlaces(head: Term, statementsOf: (t: Term) => Quad[]): Quad[] {
  const out: Quad[] = [];
  const seen = new Set<string>();
  for (const todo = [head]; todo.length; ) {
    const t = todo.pop()!;
    const key = `${t.termType}:${t.value}`;
    if (t.termType === 'Literal' || seen.has(key)) continue;
    seen.add(key);
    for (const q of statementsOf(t)) if (q.predicate.value === RDF_FIRST || q.predicate.value === RDF_REST) {
      out.push(q);
      if (q.predicate.value === RDF_REST) todo.push(q.object as Term);
    }
  }
  return out;
}

/** Data as the ontology speaks of it: each value in a list is a value of the property, and the lists themselves are gone. */
export function withoutListsInData(ordered: Set<string>, data: Quad[]): Quad[] {
  if (!ordered.size || !data.some((q) => ordered.has(q.predicate.value))) return data;
  const key = (t: Term) => `${t.termType}:${t.value}`;
  const places = new Map<string, Quad[]>();
  for (const q of data) if (q.predicate.value === RDF_FIRST || q.predicate.value === RDF_REST) {
    const at = places.get(key(q.subject as Term));
    if (at) at.push(q);
    else places.set(key(q.subject as Term), [q]);
  }
  const used = new Set<Quad>();
  const values: Quad[] = [];
  const heads = new Set<Quad>();
  for (const q of data) {
    if (!ordered.has(q.predicate.value)) continue;
    const list = listPlaces(q.object as Term, (t) => places.get(key(t)) ?? []);
    if (!list.length && q.object.value !== NS.rdf + 'nil') continue;
    heads.add(q);
    for (const x of list) {
      used.add(x);
      if (x.predicate.value === RDF_FIRST) values.push(quad(q.subject as Term, q.predicate as Term, x.object as Term));
    }
  }
  return [...data.filter((q) => !heads.has(q) && !used.has(q)), ...values];
}
