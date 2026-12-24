/**
 * Changing a property between the kinds that OWL has (links, or text and other values) and the one that takes both
 * (docs/either-properties.md), and moving the rules about it to where that kind keeps them.
 */
import type { Term } from 'n3';
import type { IRI, Restriction } from './types.js';
import { NS, RDF_TYPE } from './ns.js';
import { cloneStore, nn, objects, readList, removeBlankSubtree, subjects } from './rdf.js';
import { ANY_LINK, ANY_TEXT, HAS_RULE, RANGE_INCLUDES, declareEitherVocabulary, eitherRuleProperty, isTextKind, readEitherRule, removeEitherRule, valueKinds, widestKinds, writeEitherRule } from './eitherRules.js';
import { liftFieldRules, putBackFieldRules } from './fieldRuleEdits.js';
import { readRuleNotes } from './ruleNotes.js';
import { CHARACTERISTIC_TYPES, P, T, OntologyGraph } from './graph.js';

export type PropertyKind = 'eitherProperty' | 'objectProperty' | 'datatypeProperty';
export const KIND_WORDS: Record<PropertyKind, string> = { eitherProperty: 'a property that takes links or text', objectProperty: 'an object property', datatypeProperty: 'a datatype property' };
const TYPE: Record<PropertyKind, string> = { eitherProperty: T.AnnotationProperty, objectProperty: T.ObjectProperty, datatypeProperty: T.DatatypeProperty };
const STRING = NS.xsd + 'string';

export interface KindChange {
  g: OntologyGraph;
  iri: IRI;
  to: PropertyKind;
  /** What the values can be afterwards, checked. */
  range?: IRI[];
  warnings: string[];
  fail: (message: string) => never;
  /** Writes a rule that has been read, where the property's new kind keeps it. */
  addRule: (cls: IRI, r: Restriction) => void;
}

/** Predicates that put a property in relation to others, which one that takes links or text can't be. */
const RELATIONS = ['equivalentProperty', 'propertyDisjointWith', 'inverseOf'].map((p) => NS.owl + p).concat(P.subPropertyOf);

/** The classes named in a class expression that only joins them with "or". */
function unionOf(g: OntologyGraph, t: Term | undefined): IRI[] | undefined {
  const head = t?.termType === 'BlankNode' ? objects(g.store, t, NS.owl + 'unionOf')[0] : undefined;
  const members = head && readList(g.store, head);
  return members?.length && members.every((m) => m.termType === 'NamedNode') ? members.map((m) => m.value) : undefined;
}

/** Classes that the property is said to be for, in a union or not. */
export function domainClasses(g: OntologyGraph, iri: IRI): IRI[] {
  return [...new Set(objects(g.store, iri, P.domain).flatMap((d) => (d.termType === 'NamedNode' ? [d.value] : unionOf(g, d) ?? [])))].sort();
}

/** Makes a link or text property take both. */
export function toEither({ g, iri, range, warnings, fail, addRule }: Omit<KindChange, 'to'>): void {
  const s = g.store;
  const between = liftFieldRules(g, iri);
  const kinds = g.kindsOf(iri);
  const views = (['objectProperty', 'datatypeProperty'] as const).filter((k) => kinds.has(k)).map((k) => g.propertyView(iri, k));
  const list = views.find((v) => v.codeList)?.codeList;
  const old = objects(s, iri, P.range).flatMap((t) => (t.termType === 'NamedNode' ? [t.value] : list ? [] : unionOf(g, t) ?? []));
  const domain = domainClasses(g, iri);
  const joined = objects(s, iri, P.domain).filter((d) => d.termType === 'BlankNode');
  if (list && !domain.length) fail(`<${iri}> takes its values from the code list <${list}> everywhere, and has no class to keep that rule on. Clear its code list first, or give it a domain`);
  if (!range) {
    const sides = { link: old.filter((k) => !isTextKind(s, k)), text: old.filter((k) => isTextKind(s, k)) };
    // A side that the property didn't have before is as open as it can be read; one it had with no range was open.
    range = [...(sides.link.length ? sides.link : [ANY_LINK]), ...(sides.text.length ? sides.text : [kinds.has('datatypeProperty') ? ANY_TEXT : STRING])];
  }

  const rules: { cls: IRI; holder: IRI; node: Term; rule: Restriction }[] = [];
  for (const node of subjects(s, NS.owl + 'onProperty', iri)) {
    const uses = s.getQuads(null, null, node as never, null).filter((q) => q.predicate.value !== NS.owl + 'annotatedTarget');
    const holder = uses.length === 1 && uses[0].predicate.value === P.subClassOf && uses[0].subject.termType === 'NamedNode' ? uses[0].subject.value : undefined;
    const read = holder ? g.restrictionOf(node) : undefined;
    const either = read && !read.oneOf && read.fillerExpression && read.kind === 'only' ? unionOf(g, objects(s, node, NS.owl + 'allValuesFrom')[0]) : undefined;
    if (!holder || !read || (read.fillerExpression && !read.oneOf && !either)) {
      const owner = ownerOf(g, node);
      return fail(`<${iri}> is part of a longer class expression${owner ? ` on <${owner}>` : ''}, which can't be about ${KIND_WORDS.eitherProperty}: change or remove that expression first`);
    }
    const { fillerExpression: _, ...rule } = read;
    const held = g.ruleClassOf(holder);
    const asks = readRuleNotes(s, holder, node).addressPattern !== undefined ? 'says how its web addresses look'
      : rule.kind !== 'only' && rule.kind !== 'value' && (rule.oneOf || g.term(rule.filler ?? '')?.kind === 'conceptScheme') ? 'counts its codes' : undefined;
    if (asks) fail(`a rule on <${held?.target ?? holder}> ${asks}, so <${iri}> can't become ${KIND_WORDS.eitherProperty}: change or remove that rule first`);
    rules.push({
      cls: held?.target ?? holder, holder, node,
      rule: { ...rule, ...(held?.strength && { strength: held.strength }), ...(either && { anyOf: either }), ...readRuleNotes(s, holder, node) },
    });
  }
  const chain = [...s.getQuads(null, nn(NS.owl + 'propertyChainAxiom'), null, null), ...s.getQuads(null, nn(NS.owl + 'hasKey'), null, null)].find((q) => readList(s, q.object as Term)?.some((m) => m.value === iri) || q.subject.value === iri);
  if (chain) fail(`<${iri}> is part of a ${chain.predicate.value.endsWith('hasKey') ? 'key' : 'property chain'} on <${chain.subject.value}>, which can't be about ${KIND_WORDS.eitherProperty}: remove that first`);

  for (const { holder, node } of rules) {
    s.removeQuads(s.getQuads(nn(holder), nn(P.subClassOf), node as never, null));
    removeBlankSubtree(s, node);
  }
  const functional = views.some((v) => v.characteristics.includes('functional'));
  const lost = [...new Set(views.flatMap((v) => v.characteristics))].filter((c) => c !== 'functional');
  if (lost.length) warnings.push(`<${iri}> is no longer ${lost.join(', ')}: that can only be said of a property that always links to things`);
  for (const p of RELATIONS) for (const q of [...s.getQuads(nn(iri), nn(p), null, null), ...s.getQuads(null, nn(p), nn(iri), null)]) {
    warnings.push(`<${q.subject.value}> no longer has <${q.object.value}> as its ${{ [P.subPropertyOf]: 'super-property', [NS.owl + 'inverseOf']: 'inverse' }[p] ?? 'equivalent or disjoint property'}, which can't be said of ${KIND_WORDS.eitherProperty}`);
    s.removeQuad(q);
    removeBlankSubtree(s, q.object as Term);
  }
  for (const q of s.getQuads(nn(iri), nn(P.range), null, null)) {
    s.removeQuad(q);
    removeBlankSubtree(s, q.object as Term);
  }
  s.removeQuads(s.getQuads(nn(iri), nn(RDF_TYPE), null, null).filter((q) => [T.ObjectProperty, T.DatatypeProperty, NS.rdf + 'Property', ...Object.values(CHARACTERISTIC_TYPES)].includes(q.object.value)));
  s.addQuad(nn(iri), nn(RDF_TYPE), nn(T.AnnotationProperty));
  setValueKinds(g, iri, range);
  // The domain of an annotation property has to be a class with a name. Several would each hold of every record, so
  // "A or B" becomes what it does in the data checks: a rule on each of the classes.
  const each = new Set(joined.flatMap((d) => unionOf(g, d) ?? []));
  for (const d of joined) {
    s.removeQuads(s.getQuads(nn(iri), nn(P.domain), d as never, null));
    removeBlankSubtree(s, d);
  }
  if (joined.length) warnings.push(`<${iri}> no longer has ${each.size ? `${[...each].map((c) => `<${c}>`).join(' or ')} as its domain` : 'the domain it had'}, as ${KIND_WORDS.eitherProperty} can't have a class expression there${each.size ? ': a rule on each of those classes says what its values can be' : ''}`);

  putBackFieldRules(g, iri, between, fail);

  // A rule that counted every value counts every value still.
  const counted = (filler: IRI | undefined) => filler === ANY_LINK || filler === ANY_TEXT || (old.length === 1 && old[0] === filler);
  for (const { cls, rule } of rules) {
    if (rule.kind !== 'only' && rule.kind !== 'value' && counted(rule.filler)) {
      const { filler: _, ...all } = rule;
      addRule(cls, forEither(all));
    } else addRule(cls, forEither(rule));
  }
  if (list) for (const cls of domain) addRule(cls, { property: iri, kind: 'only', anyOf: [list, ...range.filter((k) => isTextKind(s, k))] });
  if (!list) for (const cls of each) if (!objects(s, iri, P.domain).some((d) => d.value === cls) && !g.classView(cls).restrictions.some((r) => r.property === iri && r.kind === 'only' && !r.strength)) addRule(cls, { property: iri, kind: 'only', anyOf: widestKinds(s, range) });
  if (functional) {
    for (const cls of domain) if (!g.classView(cls).restrictions.some((r) => r.property === iri && !r.strength && !r.filler && ['max', 'exactly'].includes(r.kind) && r.cardinality! <= 1)) addRule(cls, { property: iri, kind: 'max', cardinality: 1 });
    if (!domain.length) warnings.push(`<${iri}> had at most one value everywhere. It has no domain to keep that on, so give the classes that use it an "at most 1" rule`);
  }
}

/** Makes a property that takes links or text take only one of them. */
export function fromEither({ g, iri, to, range, warnings, fail, addRule }: KindChange): void {
  const s = g.store;
  const between = liftFieldRules(g, iri);
  const text = to === 'datatypeProperty';
  const fits = (kind: IRI) => isTextKind(s, kind) === text;
  const other = text ? 'links' : 'text';
  const open = text ? ANY_TEXT : ANY_LINK;

  const wrong = s.getQuads(null, nn(iri), null, null).find((q) => (q.object.termType === 'Literal') !== text);
  if (wrong) fail(`<${wrong.subject.value}> has ${text ? 'a link' : 'text'} for <${iri}> in this ontology, so it can't become ${KIND_WORDS[to]}: change that value first`);

  const next: { cls: IRI; rule: Restriction }[] = [];
  const nodes = s.getQuads(null, nn(HAS_RULE), null, null).filter((q) => q.subject.termType === 'NamedNode' && eitherRuleProperty(s, q.object as Term) === iri);
  for (const q of nodes) {
    const cls = q.subject.value;
    const rule = readEitherRule(s, q.object as Term);
    if (!rule) return fail(`<${cls}> has a note about <${iri}> that Concord can't read as a rule: remove it from the file first`);
    const blocked = (why: string): never => fail(`a rule on <${cls}> ${why}, so <${iri}> can't become ${KIND_WORDS[to]}: change or remove that rule first`);
    const { nodeKind, ...kept } = rule;
    if (nodeKind && text) warnings.push(`the rule on <${cls}> no longer asks <${iri}> for web addresses, as text has none`);
    const r: Restriction = { ...kept, ...(nodeKind && !text && { nodeKind }) };
    if (r.oneOf && text) blocked('lists the codes it allows');
    if (r.kind === 'value' && (r.literal !== undefined) !== text) blocked(`asks for ${text ? 'a link' : 'a text value'}`);
    else if (r.kind !== 'value' && r.filler && !fits(r.filler)) blocked(`is about ${other}`);
    if (r.anyOf) {
      const left = widestKinds(s, r.anyOf.filter(fits));
      delete r.anyOf;
      if (!left.length) blocked(`allows only ${other}`);
      if (left.length > 1) blocked(`allows several kinds of ${text ? 'text' : 'link'}, and ${KIND_WORDS[to]} has one`);
      // "Any link" is no rule at all for a property that only has links.
      if (left[0] === open && !r.messages && !r.nodeKind) continue;
      r.filler = left[0];
    }
    next.push({ cls, rule: r });
  }
  const kinds = range ?? widestKinds(s, valueKinds(s, iri).filter(fits));
  if (kinds.length > 1) fail(`<${iri}> can hold several kinds of ${text ? 'text' : 'link'}: say which one it is to have (range)`);

  for (const q of nodes) removeEitherRule(s, q.subject.value, q.object as Term);
  s.removeQuads(s.getQuads(nn(iri), nn(RANGE_INCLUDES), null, null));
  s.removeQuad(nn(iri), nn(RDF_TYPE), nn(T.AnnotationProperty));
  s.addQuad(nn(iri), nn(RDF_TYPE), nn(TYPE[to]));
  for (const k of kinds) if (k !== open) s.addQuad(nn(iri), nn(P.range), nn(k));
  for (const { cls, rule } of next) addRule(cls, rule);
  putBackFieldRules(g, iri, between, fail);
}

export function setValueKinds(g: OntologyGraph, iri: IRI, kinds: IRI[]): void {
  g.store.removeQuads(g.store.getQuads(nn(iri), nn(RANGE_INCLUDES), null, null));
  for (const k of widestKinds(g.store, kinds)) g.store.addQuad(nn(iri), nn(RANGE_INCLUDES), nn(k));
}

/** The named term whose axioms an anonymous node is part of. */
function ownerOf(g: OntologyGraph, node: Term): IRI | undefined {
  let at: Term | undefined = node;
  for (const seen = new Set<string>(); at?.termType === 'BlankNode' && !seen.has(at.value); ) {
    seen.add(at.value);
    at = g.store.getQuads(null, null, at as never, null)[0]?.subject as Term | undefined;
  }
  return at?.termType === 'NamedNode' ? at.value : undefined;
}

/**
 * Makes every property that a file declares as both an object and a datatype property, which OWL 2 DL forbids, one
 * that takes links or text, and says so in plain words. One that can't be is left as it is, with the reason.
 */
export function mergeDoubleKinds(g: OntologyGraph): { graph: OntologyGraph; notes: string[] } {
  const notes: string[] = [];
  let graph = g;
  const both = subjects(g.store, RDF_TYPE, T.ObjectProperty).filter((t) => t.termType === 'NamedNode' && g.kindsOf(t.value).has('datatypeProperty')).map((t) => t.value).sort();
  for (const iri of both) {
    const next = new OntologyGraph(cloneStore(graph.store), graph.prefixes);
    const warnings: string[] = [];
    const said = `The file says <${iri}> links to things and also that it holds text. OWL allows a property only one of the two.`;
    try {
      toEither({ g: next, iri, warnings, fail: (m) => { throw new Error(m); }, addRule: (cls, r) => void writeEitherRule(next.store, cls, forEither(r)) });
      declareEitherVocabulary(next.store);
      graph = next;
      notes.push(`${said} Concord made it a property that takes links or text, and kept its rules on each class.${warnings.length ? ` Also: ${warnings.join('. ')}.` : ''}`);
    } catch (err) {
      notes.push(`${said} Concord can make it a property that takes both, but not yet: ${(err as Error).message}.`);
    }
  }
  return { graph, notes };
}

/** A rule as this kind of property has it: "at least one" is a count. */
export const forEither = (r: Restriction): Restriction => (r.kind === 'some' ? { ...r, kind: 'min', cardinality: 1 } : r);
