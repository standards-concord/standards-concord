/**
 * Properties whose values may be links or text (docs/either-properties.md). To OWL they are annotation properties.
 * What their values can be is `dcam:rangeIncludes` on the property, and a class's rules about one are SHACL property
 * shapes on the class, one for each rule. This file reads and writes both, without RDF lists, which OWL 2 DL has no
 * room for in annotations.
 */
import type { Literal, Store, Term } from 'n3';
import type { IRI, Restriction, RuleStrength } from './types.js';
import { NS, RDF_TYPE, isBuiltinDatatype } from './ns.js';
import { blankNode, cloneStore, hasType, literal, nn, objects, removeBlankSubtree, subjects, typedLit } from './rdf.js';
import { COMPARISONS } from './fieldRules.js';
import { messageLiteral, messagesOf } from './ruleNotes.js';

const SH = NS.sh;
export const RANGE_INCLUDES = 'http://purl.org/dc/dcam/rangeIncludes';
export const ANY_LINK = NS.owl + 'Thing';
export const ANY_TEXT = NS.rdfs + 'Literal';
export const HAS_RULE = SH + 'property';
/** For rules between fields (eitherFieldRules.ts). */
export const HAS_FIELD_RULE = SH + 'node';
const IN_SCHEME = NS.skos + 'inScheme';
const ANNOTATION = NS.owl + 'AnnotationProperty';
export const SEVERITY: Record<RuleStrength, string> = { should: SH + 'Warning', may: SH + 'Info' };

/** Everything this file writes, which OWL 2 DL wants declared as annotation properties. */
export const EITHER_VOCABULARY = [
  RANGE_INCLUDES, HAS_RULE, HAS_FIELD_RULE,
  ...['path', 'not', 'class', 'datatype', 'nodeKind', 'hasValue', 'minCount', 'maxCount', 'qualifiedValueShape', 'qualifiedMinCount', 'qualifiedMaxCount', 'severity', 'message', ...COMPARISONS].map((p) => SH + p),
];

/** Whether values of this kind are text, numbers or dates, rather than links. */
export const isTextKind = (store: Store, iri: IRI): boolean => iri === ANY_TEXT || isBuiltinDatatype(iri) || hasType(store, iri, NS.rdfs + 'Datatype');
const isCodeList = (store: Store, iri: IRI) => hasType(store, iri, NS.skos + 'ConceptScheme');

/** What the values of a property can be, as its dcam:rangeIncludes says. */
export const valueKinds = (store: Store, property: IRI): IRI[] =>
  [...new Set(objects(store, property, RANGE_INCLUDES).filter((t) => t.termType === 'NamedNode').map((t) => t.value))].sort();

/** Whether a property takes links as well as text. */
export function isEither(store: Store, iri: IRI): boolean {
  if (!hasType(store, iri, ANNOTATION) || hasType(store, iri, NS.owl + 'ObjectProperty') || hasType(store, iri, NS.owl + 'DatatypeProperty')) return false;
  const kinds = valueKinds(store, iri);
  return kinds.some((k) => isTextKind(store, k)) && kinds.some((k) => !isTextKind(store, k));
}

/** The kinds without those that another of them includes: a link to anything includes every class, and any text every datatype. */
export function widestKinds(store: Store, kinds: IRI[]): IRI[] {
  const all = new Set(kinds);
  return [...all].filter((k) => k === ANY_LINK || k === ANY_TEXT || !all.has(isTextKind(store, k) ? ANY_TEXT : ANY_LINK)).sort();
}

/* ---- one rule --------------------------------------------------------- */

const put = (store: Store, s: Term, p: string, o: Term) => store.addQuad(s as never, nn(p), o as never);
const node = (store: Store, says: [string, Term][]): Term => {
  const b = blankNode();
  for (const [p, o] of says) put(store, b, p, o);
  return b;
};

/** What a value of one kind is, as statements on a shape. */
function kindSays(store: Store, kind: IRI): [string, Term][] {
  if (kind === ANY_LINK) return [[SH + 'nodeKind', nn(SH + 'BlankNodeOrIRI')]];
  if (kind === ANY_TEXT) return [[SH + 'nodeKind', nn(SH + 'Literal')]];
  if (isTextKind(store, kind)) return [[SH + 'datatype', nn(kind)]];
  if (isCodeList(store, kind)) return [[HAS_RULE, node(store, [[SH + 'path', nn(IN_SCHEME)], [SH + 'hasValue', nn(kind)]])]];
  return [[SH + 'class', nn(kind)]];
}

/** "One of these": not none of them. */
const oneOfThese = (store: Store, each: [string, Term][][]): [string, Term] =>
  [SH + 'not', node(store, each.map((says) => [SH + 'not', node(store, says)]))];

type Says = Map<string, Term[]>;
function saysOf(store: Store, t: Term): Says {
  const out: Says = new Map();
  for (const q of store.getQuads(t as never, null, null, null)) out.set(q.predicate.value, [...(out.get(q.predicate.value) ?? []), q.object as Term]);
  return out;
}

/** The kind of value a shape's statements ask for; undefined if they say anything else. */
function kindIn(store: Store, says: Says): IRI | undefined {
  if (says.size !== 1) return undefined;
  const [[p, values]] = [...says];
  if (values.length !== 1) return undefined;
  const o = values[0];
  if (p === SH + 'nodeKind') return o.value === SH + 'BlankNodeOrIRI' ? ANY_LINK : o.value === SH + 'Literal' ? ANY_TEXT : undefined;
  if ((p === SH + 'class' || p === SH + 'datatype') && o.termType === 'NamedNode') return o.value;
  if (p !== HAS_RULE || o.termType !== 'BlankNode') return undefined;
  const inner = saysOf(store, o);
  const [path, list] = [inner.get(SH + 'path'), inner.get(SH + 'hasValue')];
  return inner.size === 2 && path?.[0].value === IN_SCHEME && list?.length === 1 && list[0].termType === 'NamedNode' ? list[0].value : undefined;
}

/** Writes a checked rule on a class, as one property shape. */
export function writeEitherRule(store: Store, cls: IRI, r: Restriction): Term {
  const b = blankNode();
  put(store, nn(cls), HAS_RULE, b);
  const add = (p: string, o: Term) => put(store, b, SH + p, o);
  const count = () => typedLit(String(r.cardinality ?? 1), NS.xsd + 'integer');
  add('path', nn(r.property));
  if (r.kind === 'only') {
    if (r.oneOf) put(store, b, ...oneOfThese(store, r.oneOf.map((code) => [[SH + 'hasValue', nn(code)]])));
    else if (r.anyOf) put(store, b, ...oneOfThese(store, r.anyOf.map((k) => kindSays(store, k))));
    // Links with addresses only is a node kind of its own.
    else if (!(r.filler === ANY_LINK && r.nodeKind)) for (const [p, o] of kindSays(store, r.filler!)) put(store, b, p, o);
  } else if (r.kind === 'value') add('hasValue', r.literal !== undefined ? literal(r.literal) : nn(r.filler!));
  else {
    const [least, most] = [r.kind !== 'max', r.kind === 'max' || r.kind === 'exactly'];
    if (r.filler) {
      add('qualifiedValueShape', node(store, kindSays(store, r.filler)));
      if (least) add('qualifiedMinCount', count());
      if (most) add('qualifiedMaxCount', count());
    } else {
      if (least) add('minCount', count());
      if (most) add('maxCount', count());
    }
  }
  if (r.strength) add('severity', nn(SEVERITY[r.strength]));
  writeEitherNotes(store, b, r);
  return b;
}

/** Sets the message and address setting of a rule that is already there. */
export function writeEitherNotes(store: Store, rule: Term, r: Pick<Restriction, 'kind' | 'filler' | 'messages' | 'nodeKind'>): void {
  const clear = (p: string, only?: string[]) => store.removeQuads(store.getQuads(rule as never, nn(SH + p), null, null).filter((q) => !only || only.includes(q.object.value)));
  clear('message');
  clear('nodeKind', ['IRI', 'IRIOrLiteral', ...(r.kind === 'only' && r.filler === ANY_LINK ? ['BlankNodeOrIRI'] : [])].map((k) => SH + k));
  for (const m of r.messages ?? []) put(store, rule, SH + 'message', messageLiteral(m));
  const onlyLinks = r.kind === 'only' && r.filler === ANY_LINK;
  if (r.nodeKind || onlyLinks) put(store, rule, SH + 'nodeKind', nn(SH + (!onlyLinks ? 'IRIOrLiteral' : r.nodeKind ? 'IRI' : 'BlankNodeOrIRI')));
}

/** A rule's property, without reading the rest of it. */
export const eitherRuleProperty = (store: Store, rule: Term): IRI | undefined => {
  const paths = objects(store, rule, SH + 'path');
  return paths.length === 1 && paths[0].termType === 'NamedNode' && isEither(store, paths[0].value) ? paths[0].value : undefined;
};

/** Reads a rule back; undefined if the shape says anything Concord wouldn't write, which makes it someone's own note. */
export function readEitherRule(store: Store, rule: Term): Restriction | undefined {
  const property = eitherRuleProperty(store, rule);
  if (!property) return undefined;
  const says = saysOf(store, rule);
  const take = (p: string) => {
    const values = says.get(SH + p);
    says.delete(SH + p);
    return values;
  };
  const single = (p: string) => {
    const values = take(p);
    if (values && values.length > 1) says.set(p, values);
    return values?.[0];
  };
  take('path');
  const messages = messagesOf(take('message') ?? []);
  const severity = single('severity')?.value;
  const strength = (Object.keys(SEVERITY) as RuleStrength[]).find((k) => SEVERITY[k] === severity);
  if (severity && !strength && severity !== SH + 'Violation') return undefined;
  const nodeKind = says.get(SH + 'nodeKind')?.length === 1 ? says.get(SH + 'nodeKind')![0].value : undefined;
  let address = false;
  if (nodeKind === SH + 'IRIOrLiteral' || nodeKind === SH + 'IRI') {
    address = true;
    says.delete(SH + 'nodeKind');
    if (nodeKind === SH + 'IRI') says.set(SH + 'nodeKind', [nn(SH + 'BlankNodeOrIRI')]);
  }
  const rest = (): Partial<Restriction> | undefined => {
    const value = says.get(SH + 'hasValue');
    // A rule asks for plain text or a link, so a number or text in a language stays the note it was.
    const plain = (t: Term) => t.termType !== 'Literal' || (t as Literal).datatype.value === NS.xsd + 'string';
    if (value) return says.size === 1 && value.length === 1 && plain(value[0]) ? { kind: 'value', ...(value[0].termType === 'Literal' ? { literal: value[0].value } : { filler: value[0].value }) } : undefined;
    const not = says.get(SH + 'not');
    if (not) {
      const none = not.length === 1 && says.size === 1 ? saysOf(store, not[0]) : undefined;
      const each = none?.size === 1 ? none.get(SH + 'not')?.map((t) => saysOf(store, t)) : undefined;
      if (!each?.length) return undefined;
      const codes = each.map((x) => (x.size === 1 && x.get(SH + 'hasValue')?.length === 1 ? x.get(SH + 'hasValue')![0] : undefined));
      if (codes.every((t) => t?.termType === 'NamedNode')) return { kind: 'only', oneOf: [...new Set(codes.map((t) => t!.value))].sort() };
      const kinds = each.map((x) => kindIn(store, x));
      return kinds.every((k) => k !== undefined) ? { kind: 'only', anyOf: [...new Set(kinds as string[])].sort() } : undefined;
    }
    const kind = kindIn(store, says);
    if (kind) return { kind: 'only', filler: kind };
    const shape = single('qualifiedValueShape');
    const [min, max] = shape ? [single('qualifiedMinCount'), single('qualifiedMaxCount')] : [single('minCount'), single('maxCount')];
    const filler = shape && kindIn(store, saysOf(store, shape));
    if (says.size || (shape && !filler) || (!min && !max) || (min && max && min.value !== max.value)) return undefined;
    const cardinality = Number((min ?? max)!.value);
    return Number.isInteger(cardinality) && cardinality >= 0 ? { kind: min && max ? 'exactly' : min ? 'min' : 'max', cardinality, ...(filler && { filler }) } : undefined;
  };
  const r = rest();
  return r && ({ property, ...r, ...(strength && { strength }), ...(messages.length && { messages }), ...(address && { nodeKind: 'iri' }) } as Restriction);
}

/** A class's rules about properties of this kind. */
export function eitherRules(store: Store, cls: IRI): { node: Term; rule: Restriction }[] {
  return objects(store, cls, HAS_RULE).filter((t) => t.termType === 'BlankNode').flatMap((t) => {
    const rule = readEitherRule(store, t);
    return rule ? [{ node: t, rule }] : [];
  });
}

export function removeEitherRule(store: Store, cls: IRI, rule: Term): void {
  store.removeQuads(store.getQuads(nn(cls), nn(HAS_RULE), rule as never, null));
  removeBlankSubtree(store, rule);
}

/** Every place where a rule lists this code among those it allows: the "not none of these" shape and the class. */
export function eitherRulesNaming(store: Store, code: IRI): { set: Term; member: Term; cls: IRI }[] {
  return subjects(store, SH + 'hasValue', code).flatMap((member) => subjects(store, SH + 'not', member).flatMap((set) =>
    subjects(store, SH + 'not', set).flatMap((rule) => subjects(store, HAS_RULE, rule).filter((c) => c.termType === 'NamedNode').map((c) => ({ set, member, cls: c.value })))));
}
/** Allows another code wherever `code` is allowed. */
export function allowBeside(store: Store, set: Term, code: IRI): void {
  put(store, set, SH + 'not', node(store, [[SH + 'hasValue', nn(code)]]));
}
export const codesAllowed = (store: Store, set: Term): number => objects(store, set, SH + 'not').length;
export function disallow(store: Store, set: Term, member: Term): void {
  store.removeQuads(store.getQuads(set as never, nn(SH + 'not'), member as never, null));
  removeBlankSubtree(store, member);
}

/** The graph without these rules, for the logic check, which has no use for them. */
export function withoutEitherRules(store: Store): Store {
  const rules = [HAS_RULE, HAS_FIELD_RULE].flatMap((p) => store.getQuads(null, nn(p), null, null)).filter((q) => q.object.termType === 'BlankNode' && q.subject.termType === 'NamedNode');
  if (!rules.length) return store;
  const out = cloneStore(store);
  for (const q of rules) {
    out.removeQuad(q);
    removeBlankSubtree(out, q.object as Term);
  }
  return out;
}

/** Declares the vocabulary above where it is used and nothing says yet what it is. */
export function declareEitherVocabulary(store: Store): void {
  for (const p of EITHER_VOCABULARY) {
    const [used, about] = [store.countQuads(null, nn(p), null, null), store.countQuads(nn(p), null, null, null)];
    if (used && !about) store.addQuad(nn(p), nn(RDF_TYPE), nn(ANNOTATION));
  }
}
