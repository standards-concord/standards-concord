/**
 * Rules between fields where one of the properties takes links or text (docs/rules-between-fields.md, "With a property
 * that takes links or text"). OWL's class expressions can't be about such a property, so the rule is a SHACL node shape
 * on the class, as its other rules are property shapes (eitherRules.ts), and like those it is written without RDF lists.
 *
 * The types a record states are kept the same way ("The types a record states"). In OWL a statement about types is about
 * what follows from them too, so there is nothing true to say there.
 */
import type { Literal, Store, Term } from 'n3';
import type { FieldRule, FieldTest, IRI, RuleMessage, RuleStrength } from './types.js';
import { NS, RDF_TYPE } from './ns.js';
import { blankNode, nn, removeBlankSubtree, typedLit } from './rdf.js';
import { COMPARISONS, fieldRuleProperties, normaliseFieldRule } from './fieldRules.js';
import { followsLink } from './linkedRules.js';
import { type Fact, ruleOfParts, testTerm } from './fieldRuleGraph.js';
import { HAS_FIELD_RULE, SEVERITY, isEither } from './eitherRules.js';
import { messageLiteral, messagesOf } from './ruleNotes.js';

const SH = NS.sh;

/** Whether a rule has to be kept as a check on data, as OWL has no words for it. */
export const isDataCheck = (store: Store, rule: FieldRule): boolean => rule.kind === 'types' || (!followsLink(rule) && fieldRuleProperties(rule).some((p) => isEither(store, p)));

type Says = [string, Term][];
const shape = (s: Store, says: Says): Term => {
  const b = blankNode();
  for (const [p, o] of says) s.addQuad(b, nn(SH + p), o as never);
  return b;
};
const int = (n: number) => typedLit(String(n), NS.xsd + 'integer');

/** "One of these": not none of them. */
const anyOf = (s: Store, each: Term[]): [string, Term] => ['not', shape(s, each.map((x) => ['not', x]))];
const oneOf = (s: Store, t: FieldTest): [string, Term] => anyOf(s, t.values!.map((v) => shape(s, [['hasValue', testTerm(t, v)]])));

const factSays = (s: Store, f: Fact): Term => shape(s, [['path', nn(f.property)], ...((): Says => {
  if (f.is === 'given') return [['minCount', int(1)]];
  if (f.is === 'notGiven') return [['maxCount', int(0)]];
  if (f.is === 'noneOf' || f.is === 'includes') return [['qualifiedValueShape', shape(s, [oneOf(s, { ...f, is: 'oneOf' })])], f.is === 'noneOf' ? ['qualifiedMaxCount', int(0)] : ['qualifiedMinCount', int(1)]];
  return [['minCount', int(1)], oneOf(s, f)];
})()]);

/** The facts of a rule: it holds when every fact of one of the parts does. */
function partsOf(rule: Exclude<FieldRule, { kind: 'compare' | 'types' | 'linked' }>): Fact[][] {
  if (rule.kind === 'condition') {
    const { when, then } = rule;
    return [[{ ...when, is: when.is === 'given' ? 'notGiven' : when.is === 'notGiven' ? 'given' : 'noneOf' } as Fact], [then.is === 'excludes' ? { ...then, is: 'noneOf' } as Fact : then]];
  }
  const { count, properties: ps } = rule;
  if (count === 'atLeastOne') return ps.map((property) => [{ property, is: 'given' }]);
  if (count === 'atMostOne' && ps.length === 2) return ps.map((property) => [{ property, is: 'notGiven' }]);
  return ps.map((p) => [...(count === 'exactlyOne' ? [{ property: p, is: 'given' } as Fact] : []), ...ps.filter((x) => x !== p).map((property): Fact => ({ property, is: 'notGiven' }))]);
}

/** Writes a normalised, checked rule on a class. */
export function writeEitherFieldRule(s: Store, cls: IRI, rule: FieldRule): Term {
  if (rule.kind === 'linked') throw new Error('a value of a linked record is held as OWL (fieldRuleGraph.ts)');
  const b = shape(s, rule.kind === 'compare'
    ? [['property', shape(s, [['path', nn(rule.property)], [rule.compare, nn(rule.other)]])]]
    : rule.kind === 'types' ? [['property', shape(s, [['path', nn(RDF_TYPE)], ...rule.types.map((t): [string, Term] => (rule.is === 'includes' ? ['hasValue', nn(t)] : ['not', shape(s, [['hasValue', nn(t)]])]))])]]
    : [anyOf(s, partsOf(rule).map((facts) => shape(s, facts.map((f) => ['property', factSays(s, f)]))))]);
  if (rule.strength) s.addQuad(b as never, nn(SH + 'severity'), nn(SEVERITY[rule.strength]));
  setEitherFieldMessages(s, b, rule.messages ?? []);
  s.addQuad(nn(cls), nn(HAS_FIELD_RULE), b as never);
  return b;
}

export function setEitherFieldMessages(s: Store, node: Term, messages: RuleMessage[]): void {
  s.removeQuads(s.getQuads(node as never, nn(SH + 'message'), null, null));
  for (const m of messages) s.addQuad(node as never, nn(SH + 'message'), messageLiteral(m));
}

type Said = Map<string, Term[]>;
function saidOf(s: Store, t: Term): Said {
  const out: Said = new Map();
  for (const q of s.getQuads(t as never, null, null, null)) {
    const p = q.predicate.value.startsWith(SH) ? q.predicate.value.slice(SH.length) : q.predicate.value;
    out.set(p, [...(out.get(p) ?? []), q.object as Term]);
  }
  return out;
}
/** The one value of each of these, if that is everything a shape says. */
function exactly(said: Said, ...names: string[]): Term[] | undefined {
  return said.size === names.length && names.every((n) => said.get(n)?.length === 1) ? names.map((n) => said.get(n)![0]) : undefined;
}
/** The shapes joined with "or" in what `anyOf` writes. */
function anyOfParts(s: Store, not: Term | undefined): Term[] | undefined {
  const none = not?.termType === 'BlankNode' ? saidOf(s, not) : undefined;
  return none?.size === 1 ? none.get('not') : undefined;
}

function valuesOf(s: Store, not: Term | undefined): Pick<FieldTest, 'values' | 'datatype'> | undefined {
  const terms = anyOfParts(s, not)?.map((x) => exactly(saidOf(s, x), 'hasValue')?.[0]);
  if (!terms?.length || terms.some((t) => !t)) return undefined;
  if (terms.every((t) => t!.termType === 'NamedNode')) return { values: terms.map((t) => t!.value) };
  const datatype = (terms[0] as Literal).datatype?.value;
  if (terms.some((t) => t!.termType !== 'Literal' || (t as Literal).language || (t as Literal).datatype.value !== datatype)) return undefined;
  return { values: terms.map((t) => t!.value), datatype };
}

/** The types that a shape about rdf:type asks for or rules out. */
function typesOf(s: Store, about: Said): FieldRule | undefined {
  if (about.size !== 2 || about.get('path')?.length !== 1 || about.get('path')![0].value !== RDF_TYPE) return undefined;
  const is = about.has('hasValue') ? 'includes' : 'excludes';
  const types = is === 'includes' ? about.get('hasValue')! : (about.get('not') ?? []).map((x) => exactly(saidOf(s, x), 'hasValue')?.[0]);
  return types.length && types.every((t) => t?.termType === 'NamedNode') ? { kind: 'types', is, types: types.map((t) => t!.value) } : undefined;
}

function factOf(s: Store, node: Term): Fact | undefined {
  const said = saidOf(s, node);
  const path = said.get('path');
  if (path?.length !== 1 || path[0].termType !== 'NamedNode') return undefined;
  said.delete('path');
  const property = path[0].value;
  if (exactly(said, 'minCount')?.[0].value === '1') return { property, is: 'given' };
  if (exactly(said, 'maxCount')?.[0].value === '0') return { property, is: 'notGiven' };
  const must = exactly(said, 'minCount', 'not');
  const has = must?.[0].value === '1' ? valuesOf(s, must[1]) : undefined;
  if (has) return { property, is: 'oneOf', ...has } as Fact;
  const none = exactly(said, 'qualifiedValueShape', 'qualifiedMaxCount');
  const some = exactly(said, 'qualifiedValueShape', 'qualifiedMinCount');
  const includes = some?.[1].value === '1' ? valuesOf(s, exactly(saidOf(s, some[0]), 'not')?.[0]) : undefined;
  if (includes) return { property, is: 'includes', ...includes } as Fact;
  const hasNot = none?.[1].value === '0' ? valuesOf(s, exactly(saidOf(s, none[0]), 'not')?.[0]) : undefined;
  return hasNot && ({ property, is: 'noneOf', ...hasNot } as Fact);
}

/** Reads a rule back; undefined if the shape says anything Concord wouldn't write, which makes it someone's own note. */
export function readEitherFieldRule(s: Store, node: Term): FieldRule | undefined {
  const said = saidOf(s, node);
  const messages = messagesOf(said.get('message') ?? []);
  const severity = said.get('severity');
  const strength = (Object.keys(SEVERITY) as RuleStrength[]).find((k) => SEVERITY[k] === severity?.[0].value);
  if (severity && (severity.length > 1 || (!strength && severity[0].value !== SH + 'Violation'))) return undefined;
  said.delete('message');
  said.delete('severity');
  const rest = { ...(strength && { strength }), ...(messages.length && { messages }) };
  let rule: FieldRule | undefined;
  const compared = exactly(said, 'property')?.[0];
  if (compared) {
    const about = saidOf(s, compared);
    rule = typesOf(s, about);
    for (const compare of COMPARISONS) {
      const [property, other] = exactly(about, 'path', compare) ?? [];
      if (property?.termType === 'NamedNode' && other?.termType === 'NamedNode' && property.value !== other.value) rule = { kind: 'compare', property: property.value, compare, other: other.value };
    }
  } else {
    const parts = anyOfParts(s, exactly(said, 'not')?.[0])?.map((x) => {
      const each = saidOf(s, x);
      return each.size === 1 ? each.get('property')?.map((f) => factOf(s, f)) : undefined;
    });
    rule = parts?.every((p) => p?.length && p.every((f) => f)) ? ruleOfParts(parts as Fact[][]) : undefined;
  }
  return rule && isDataCheck(s, rule) ? normaliseFieldRule({ ...rule, ...rest }) : undefined;
}

/** A class's rules of this kind, or every class's. */
export function eitherFieldRules(s: Store, cls?: IRI): { cls: IRI; node: Term; rule: FieldRule }[] {
  return s.getQuads(cls === undefined ? null : nn(cls), nn(HAS_FIELD_RULE), null, null).flatMap((q) => {
    const rule = q.subject.termType === 'NamedNode' && q.object.termType === 'BlankNode' ? readEitherFieldRule(s, q.object as Term) : undefined;
    return rule ? [{ cls: q.subject.value, node: q.object as Term, rule }] : [];
  });
}

export function removeEitherFieldRule(s: Store, cls: IRI, node: Term): void {
  s.removeQuads(s.getQuads(nn(cls), nn(HAS_FIELD_RULE), node as never, null));
  removeBlankSubtree(s, node);
}
