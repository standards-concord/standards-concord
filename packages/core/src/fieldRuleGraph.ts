/**
 * Rules between fields as OWL (docs/rules-between-fields.md). How many of several, and conditions, are class expressions.
 * A comparison, which OWL can't make, is an annotation on a rule that claims nothing.
 */
import type { Literal, Store, Term } from 'n3';
import type { FieldRule, FieldTest } from './types.js';
import { NS, RDF_TYPE, humanize, isBuiltinDatatype, localName } from './ns.js';
import { TEXT_ANNOTATIONS } from './termRules.js';
import { blankNode, firstObject, literal, nn, objects, readList, subjects, typedLit, writeList } from './rdf.js';
import { linkedTest } from './linkedRules.js';
import { COMPARISONS, type Comparison, type FieldRuleWords, fieldRuleText, isTime, isTimeByRules, normaliseFieldRule, valuesInBoth } from './fieldRules.js';
import type { OntologyGraph } from './graph.js';
import { ANNOTATED_TARGET, RULE_NODE_KIND, axiomNotes } from './ruleNotes.js';

const OWL = NS.owl;
const THING = OWL + 'Thing';
const NOTHING = OWL + 'Nothing';
const LITERAL = NS.rdfs + 'Literal';
/** On the annotation of a comparison: the property of the linked record that is compared. */
export const PATH = NS.sh + 'path';
const compareIri = (c: Comparison) => NS.sh + c;

/** Whether a property's values are plain (text, numbers, dates), going by its declaration. */
export const holdsLiterals = (store: Store, property: string): boolean =>
  TEXT_ANNOTATIONS.has(property) || (store.countQuads(nn(property), nn(RDF_TYPE), nn(OWL + 'DatatypeProperty'), null) > 0 && !store.countQuads(nn(property), nn(RDF_TYPE), nn(OWL + 'ObjectProperty'), null));

/** The built-in datatype a property's values have, by its range. One the ontology defines counts as the one it is based on. */
export function valueDatatype(g: OntologyGraph, property: string): string | undefined {
  for (const range of objects(g.store, property, NS.rdfs + 'range')) {
    const dt = range.termType === 'NamedNode' ? builtInOf(g, range.value) : undefined;
    if (dt && dt !== LITERAL) return dt;
  }
  return undefined;
}

/** The built-in datatype that one comes down to. */
export function builtInOf(g: OntologyGraph, datatype: string): string | undefined {
  let dt: string | undefined = datatype;
  for (const seen = new Set<string>(); dt && !isBuiltinDatatype(dt) && !seen.has(dt); ) {
    seen.add(dt);
    const t = g.term(dt);
    dt = t?.kind === 'datatype' ? t.base : undefined;
  }
  return dt && isBuiltinDatatype(dt) ? dt : undefined;
}

/** The words for a graph's rules between fields: by default each term's label, or its name in words. */
export function graphRuleWords(g: OntologyGraph, label = (iri: string) => g.literalOf(iri, NS.skos + 'prefLabel') ?? g.literalOf(iri, NS.rdfs + 'label') ?? humanize(localName(iri))): FieldRuleWords {
  return { label, isTime: (p) => isTime([valueDatatype(g, p)]) ?? isTimeByRules(datatypesByRules(g, p)) };
}

/** The datatypes that the rules on classes give a property's values. */
const datatypesByRules = (g: OntologyGraph, property: string): string[] =>
  subjects(g.store, OWL + 'onProperty', property).flatMap((r) => ['allValuesFrom', 'someValuesFrom', 'onDataRange'].flatMap((p) => objects(g.store, r, OWL + p))).flatMap((d) => (d.termType === 'NamedNode' ? [builtInOf(g, d.value) ?? d.value] : []));

/** A rule as the sentence that shapes and generated code give for it. */
export const ruleSentence = (g: OntologyGraph, rule: FieldRule) => fieldRuleText(rule, graphRuleWords(g));

/* ------------------------------------------------------------------------ */
/* Reading                                                                   */
/* ------------------------------------------------------------------------ */

const one = (s: Store, node: Term, p: string) => firstObject(s, node, OWL + p);
const members = (s: Store, node: Term, p: string): Term[] | undefined => {
  const head = node.termType === 'BlankNode' ? one(s, node, p) : undefined;
  return (head && readList(s, head)) || undefined;
};
const isAny = (t: Term | undefined) => t?.termType === 'NamedNode' && (t.value === THING || t.value === LITERAL);

export type Fact = FieldTest | { property: string; is: 'noneOf'; values: string[]; datatype?: string };

/** The property and values of `p value v`, `p some {v w}` or, with `every`, `p only {v w}`. */
function valuesOf(s: Store, node: Term, every = false): FieldTest | undefined {
  const on = one(s, node, 'onProperty');
  if (on?.termType !== 'NamedNode') return undefined;
  const set = one(s, node, every ? 'allValuesFrom' : 'someValuesFrom');
  const single = every ? undefined : one(s, node, 'hasValue');
  const terms = single ? [single] : set ? members(s, set, 'oneOf') : undefined;
  if (!terms?.length) return undefined;
  if (terms.every((t) => t.termType === 'NamedNode')) return { property: on.value, is: 'oneOf', values: terms.map((t) => t.value) };
  const datatype = (terms[0] as Literal).datatype?.value;
  if (terms.some((t) => t.termType !== 'Literal' || (t as Literal).language || (t as Literal).datatype.value !== datatype)) return undefined;
  return { property: on.value, is: 'oneOf', values: terms.map((t) => t.value), datatype };
}

const sameTest = (a: FieldTest, b: FieldTest) => a.property === b.property && a.datatype === b.datatype && [...a.values!].sort().join('\n') === [...b.values!].sort().join('\n');

/** What one part of a rule asks of one property, if that is all it does. */
function factOf(s: Store, node: Term): Fact | undefined {
  if (node.termType !== 'BlankNode') return undefined;
  const not = one(s, node, 'complementOf');
  if (not) {
    const f = factOf(s, not);
    if (f?.is === 'given') return { property: f.property, is: 'notGiven' };
    if (f?.is === 'notGiven') return { property: f.property, is: 'given' };
    // The opposite of "has one of these" is no test of its own: only the first part of a condition is written so.
    const v = valuesOf(s, not);
    return v && { property: v.property, is: 'noneOf', values: v.values!, ...(v.datatype && { datatype: v.datatype }) };
  }
  const both = members(s, node, 'intersectionOf');
  if (both?.length === 2) {
    for (const [a, b] of [both, [...both].reverse()]) {
      const [some, only] = [valuesOf(s, a), valuesOf(s, b, true)];
      if (some && only && sameTest(some, only)) return some;
    }
    return undefined;
  }
  const on = one(s, node, 'onProperty');
  if (on?.termType !== 'NamedNode') return undefined;
  const property = on.value;
  const count = (p: string) => { const n = one(s, node, p); return n && Number(n.value); };
  if (isAny(one(s, node, 'someValuesFrom')) || count('minCardinality') === 1) return { property, is: 'given' };
  const only = one(s, node, 'allValuesFrom');
  if ((only?.termType === 'NamedNode' && only.value === NOTHING) || count('maxCardinality') === 0 || count('cardinality') === 0) return { property, is: 'notGiven' };
  const has = valuesOf(s, node);
  return has && { ...has, is: 'includes' };
}

/** The properties that a part says all are, or all are not, given. */
function countOf(facts: (Fact | undefined)[]): { given: string[]; not: string[] } | undefined {
  if (facts.some((f) => f?.is !== 'given' && f?.is !== 'notGiven')) return undefined;
  const of = (is: string) => facts.filter((f) => f!.is === is).map((f) => f!.property);
  return { given: of('given'), not: of('notGiven') };
}

const distinct = (xs: string[]) => new Set(xs).size === xs.length;

function expressionRule(s: Store, node: Term): FieldRule | undefined {
  const parts = members(s, node, 'unionOf');
  if (!parts) return undefined;
  return ruleOfParts(parts.map((p) => {
    const whole = factOf(s, p);
    return whole ? [whole] : (members(s, p, 'intersectionOf') ?? [p]).map((x) => factOf(s, x));
  }));
}

/** The rule that holds when every fact of one of these parts does, if there is one. */
export function ruleOfParts(parts: (Fact | undefined)[][]): FieldRule | undefined {
  if (parts.length < 2) return undefined;
  const facts = parts.map((p) => (p.length === 1 ? p[0] : undefined));
  if (facts.every((f) => f?.is === 'given')) {
    const properties = facts.map((f) => f!.property);
    return distinct(properties) ? { kind: 'group', count: 'atLeastOne', properties } : undefined;
  }
  if (parts.length === 2) {
    if (facts.every((f) => f?.is === 'notGiven') && facts[0]!.property !== facts[1]!.property) return { kind: 'group', count: 'atMostOne', properties: facts.map((f) => f!.property) };
    // (not when) or then, whichever way round it is written.
    for (const [a, b] of [facts, [...facts].reverse()]) {
      if (!a || !b) continue;
      const { property } = a;
      if (a.is === 'noneOf' && (b.is === 'noneOf' || b.is === 'includes')) {
        // The two may be about the same property, if they are about different values of it.
        if (property === b.property && valuesInBoth(a, b).length) continue;
        return { kind: 'condition', when: { property, is: 'oneOf', values: a.values, ...(a.datatype && { datatype: a.datatype }) }, then: b.is === 'noneOf' ? { ...b, is: 'excludes' } : b };
      }
      if (property === b.property || b.is === 'noneOf') continue;
      if (a.is === 'noneOf') return { kind: 'condition', when: { property, is: 'oneOf', values: a.values, ...(a.datatype && { datatype: a.datatype }) }, then: b };
      if (a.is === 'notGiven') return { kind: 'condition', when: { property, is: 'given' }, then: b };
      if (a.is === 'given' && (b.is === 'oneOf' || b.is === 'includes')) return { kind: 'condition', when: { property, is: 'notGiven' }, then: b };
    }
  }
  const counts = parts.map(countOf);
  if (counts.some((c) => !c)) return undefined;
  const all = [...new Set(counts.flatMap((c) => [...c!.given, ...c!.not]))].sort();
  if (parts.length !== all.length) return undefined;
  // Each part gives one of them, a different one each time, and rules out every other one.
  const rest = (c: { given: string[]; not: string[] }) => all.filter((p) => !c.not.includes(p));
  if (counts.some((c) => !distinct(c!.not) || rest(c!).length !== 1 || c!.given.length > 1 || (c!.given.length && c!.given[0] !== rest(c!)[0])) || !distinct(counts.map((c) => rest(c!)[0]))) return undefined;
  if (counts.every((c) => c!.given.length === 1)) return { kind: 'group', count: 'exactlyOne', properties: all };
  if (counts.every((c) => !c!.given.length) && all.length > 2) return { kind: 'group', count: 'atMostOne', properties: all };
  return undefined;
}

/** Whether a rule is there only to hold what its annotation says: `p only owl:Thing`. */
function claimsNothing(s: Store, node: Term): string | undefined {
  const on = one(s, node, 'onProperty');
  return on?.termType === 'NamedNode' && isAny(one(s, node, 'allValuesFrom')) ? on.value : undefined;
}

/** The comparison held on `holder subClassOf node`, if there is one. */
function comparisonOf(s: Store, holder: string, node: Term): FieldRule | undefined {
  const property = claimsNothing(s, node);
  if (!property) return undefined;
  const notes = axiomNotes(s, holder, node);
  if (notes.some((a) => s.countQuads(a as never, nn(RULE_NODE_KIND), null, null))) return undefined;
  const found = notes.flatMap((a) => COMPARISONS.flatMap((compare) => objects(s, a, compareIri(compare)).map((other) => ({ compare, other }))));
  if (found.length !== 1 || found[0].other.termType !== 'NamedNode') return undefined;
  // The rule is on the link when what is compared is a property of the record it leads to.
  const inside = notes.flatMap((a) => objects(s, a, PATH));
  if (inside.length) return inside.length === 1 && inside[0].termType === 'NamedNode' ? { kind: 'compare', property: inside[0].value, compare: found[0].compare, other: found[0].other.value, link: property } : undefined;
  if (found[0].other.value === property) return undefined;
  return { kind: 'compare', property, compare: found[0].compare, other: found[0].other.value };
}

/** `link only (property only {these})`. */
function linkedValueOf(s: Store, node: Term): FieldRule | undefined {
  const link = one(s, node, 'onProperty');
  const inside = one(s, node, 'allValuesFrom');
  const asked = link?.termType === 'NamedNode' && inside?.termType === 'BlankNode' ? valuesOf(s, inside, true) : undefined;
  return asked && { kind: 'linked', link: link!.value, property: asked.property, values: asked.values!, ...(asked.datatype && { datatype: asked.datatype }) };
}

/** The rule between fields that an anonymous superclass of `holder` is, without its strength or messages. */
export function fieldRuleOf(s: Store, holder: string, node: Term): FieldRule | undefined {
  if (node.termType !== 'BlankNode') return undefined;
  const found = comparisonOf(s, holder, node) ?? linkedValueOf(s, node) ?? expressionRule(s, node);
  return found && normaliseFieldRule(found);
}

/* ------------------------------------------------------------------------ */
/* Writing                                                                   */
/* ------------------------------------------------------------------------ */

const add = (s: Store, a: Term, p: string, o: Term) => s.addQuad(a as never, nn(p), o as never);
function expression(s: Store, p: 'unionOf' | 'intersectionOf' | 'complementOf', o: Term[]): Term {
  const b = blankNode();
  add(s, b, RDF_TYPE, nn(OWL + 'Class'));
  add(s, b, OWL + p, p === 'complementOf' ? o[0] : writeList(s, o));
  return b;
}
function restriction(s: Store, property: string, p: 'someValuesFrom' | 'allValuesFrom' | 'hasValue', o: Term): Term {
  const b = blankNode();
  add(s, b, RDF_TYPE, nn(OWL + 'Restriction'));
  add(s, b, OWL + 'onProperty', nn(property));
  add(s, b, OWL + p, o);
  return b;
}
const anyValue = (s: Store, property: string) => nn(holdsLiterals(s, property) ? LITERAL : THING);
const given = (s: Store, property: string) => restriction(s, property, 'someValuesFrom', anyValue(s, property));
const notGiven = (s: Store, property: string) => expression(s, 'complementOf', [given(s, property)]);

export const testTerm = (t: FieldTest, value: string): Term => (!t.datatype ? nn(value) : t.datatype === NS.xsd + 'string' ? literal(value) : typedLit(value, t.datatype));
function valueSet(s: Store, t: FieldTest): Term {
  const b = blankNode();
  add(s, b, RDF_TYPE, nn(t.datatype ? NS.rdfs + 'Datatype' : OWL + 'Class'));
  add(s, b, OWL + 'oneOf', writeList(s, t.values!.map((v) => testTerm(t, v))));
  return b;
}
const hasOne = (s: Store, t: FieldTest) => (t.values!.length === 1 ? restriction(s, t.property, 'hasValue', testTerm(t, t.values![0])) : restriction(s, t.property, 'someValuesFrom', valueSet(s, t)));

/** Writes a normalised, checked rule. The comparison itself goes on with `writeComparison`, once the rule has a holder. */
export function writeFieldRule(s: Store, rule: FieldRule): Term {
  if (rule.kind === 'compare') return restriction(s, rule.link ?? rule.property, 'allValuesFrom', anyValue(s, rule.link ?? rule.property));
  if (rule.kind === 'linked') return restriction(s, rule.link, 'allValuesFrom', restriction(s, rule.property, 'allValuesFrom', valueSet(s, linkedTest(rule))));
  if (rule.kind === 'group') {
    const { count, properties: ps } = rule;
    if (count === 'atLeastOne') return expression(s, 'unionOf', ps.map((p) => given(s, p)));
    if (count === 'atMostOne' && ps.length === 2) return expression(s, 'unionOf', ps.map((p) => notGiven(s, p)));
    return expression(s, 'unionOf', ps.map((p) => expression(s, 'intersectionOf', [...(count === 'exactlyOne' ? [given(s, p)] : []), ...ps.filter((x) => x !== p).map((x) => notGiven(s, x))])));
  }
  if (rule.kind === 'types') throw new Error('what types a record states is a check on data (eitherFieldRules.ts)');
  const { when, then } = rule;
  const first = when.is === 'given' ? notGiven(s, when.property) : when.is === 'notGiven' ? given(s, when.property) : expression(s, 'complementOf', [hasOne(s, when)]);
  const second = then.is === 'given' ? given(s, then.property) : then.is === 'notGiven' ? notGiven(s, then.property)
    : then.is === 'includes' ? hasOne(s, then) : then.is === 'excludes' ? expression(s, 'complementOf', [hasOne(s, then)])
    : expression(s, 'intersectionOf', [hasOne(s, then), restriction(s, then.property, 'allValuesFrom', valueSet(s, then))]);
  return expression(s, 'unionOf', [first, second]);
}

/** Says what a comparison compares, on the annotation of its axiom. Returns the annotation properties used. */
export function writeComparison(s: Store, holder: string, node: Term, rule: FieldRule): string[] {
  if (rule.kind !== 'compare') return [];
  const [first] = axiomNotes(s, holder, node);
  const a = first ?? blankNode();
  add(s, a, RDF_TYPE, nn(OWL + 'Axiom'));
  add(s, a, OWL + 'annotatedSource', nn(holder));
  add(s, a, OWL + 'annotatedProperty', nn(NS.rdfs + 'subClassOf'));
  add(s, a, ANNOTATED_TARGET, node);
  add(s, a, compareIri(rule.compare), nn(rule.other));
  if (rule.link) add(s, a, PATH, nn(rule.property));
  return [compareIri(rule.compare), ...(rule.link ? [PATH] : [])];
}

/** Puts one rule in another's place, with whatever is said about it. */
export function replaceRuleNode(s: Store, holder: string, from: Term, to: Term): void {
  const notes = axiomNotes(s, holder, from);
  add(s, nn(holder), NS.rdfs + 'subClassOf', to);
  for (const a of notes) {
    add(s, a, ANNOTATED_TARGET, to);
    s.removeQuads(s.getQuads(a as never, nn(ANNOTATED_TARGET), from as never, null));
  }
}
