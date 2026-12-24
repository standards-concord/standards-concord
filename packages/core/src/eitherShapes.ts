/**
 * What the data checks ask of a property that takes links or text (docs/either-properties.md): one check for each rule
 * about its kinds of value, each a list of alternatives, and one for the property's own kinds on the classes in its domain.
 */
import type { Term } from 'n3';
import type { Restriction, RuleMessage } from './types.js';
import { NS } from './ns.js';
import { blankNode, literal, nn, writeList } from './rdf.js';
import type { Store } from 'n3';
import { ANY_LINK, ANY_TEXT } from './eitherRules.js';
import type { PropShape } from './shacl.js';
import { valueInData } from './ruleValues.js';

const SH = NS.sh;

/** One kind of value: of a class, of a datatype, one of the codes named, or any link or any text. */
export interface ValueKind {
  cls?: string;
  datatype?: string;
  /** Values checked by value rather than by datatype (see PropShape.values). */
  values?: PropShape['values'];
  in?: string[];
  any?: 'link' | 'text';
}
/** A value has to be of one of these kinds. */
export interface ValueChoice {
  of: ValueKind[];
  messages?: RuleMessage[];
}

export interface EitherContext {
  isDatatype: (iri: string) => boolean;
  narrowerOrEqual: (a: { cls?: string; datatype?: string }, b: { cls?: string; datatype?: string }) => boolean;
  /** The codes of a code list; undefined for one whose codes aren't in this ontology; null for anything else. */
  codesOf: (iri: string) => string[] | undefined | null;
  /** A datatype as the shapes check it, or undefined if no value is of it. */
  checked: (datatype: string) => ValueKind[];
  note: (list: string) => void;
}

/** Asks for a value to be among those given, and says which of `hasValues` it is. */
export function askFor(ps: PropShape, value: Term): number {
  const values = (ps.hasValues ??= []);
  const at = values.findIndex((v) => v.equals(value));
  return at >= 0 ? at : values.push(value) - 1;
}

/** Adds the check that a rule's value is there. */
export function addValue(ps: PropShape, r: Restriction, written: string | undefined): { check: 'hasValues' | 'qualified'; index: number } {
  const value = valueInData(r, written);
  if ('term' in value) return { check: 'hasValues', index: askFor(ps, value.term) };
  ps.qualified.push({ shape: { number: value.number }, min: 1 });
  return { check: 'qualified', index: ps.qualified.length - 1 };
}

const isText = (k: ValueKind) => k.any === 'text' || k.datatype !== undefined || k.values !== undefined;

/** Adds a property's rules on one class (of one strength) to its shape. `range` is given where the class is in its domain. Returns the rules whose message no check shows. */
export function addEitherChecks(ps: PropShape, rules: Restriction[], range: string[] | undefined, c: EitherContext): Restriction[] {
  const kind = (iri: string): ValueKind => {
    if (iri === ANY_LINK) return { any: 'link' };
    if (iri === ANY_TEXT) return { any: 'text' };
    if (c.isDatatype(iri)) return { datatype: iri };
    const codes = c.codesOf(iri);
    if (codes === undefined) c.note(iri);
    return codes === undefined ? { any: 'link' } : codes ? { in: [...codes].sort() } : { cls: iri };
  };
  const narrower = (a: ValueKind, b: ValueKind): boolean => {
    if (isText(a) !== isText(b)) return false;
    if (b.any || a.any) return Boolean(b.any);
    if (a.in || b.in) return Boolean(a.in && b.in && a.in.every((x) => b.in!.includes(x)));
    return c.narrowerOrEqual(a, b);
  };
  const implies = (a: ValueKind[], b: ValueKind[], under = narrower) => a.every((x) => b.some((y) => under(x, y)));

  const shown = new Set<Restriction>();
  const only = rules.filter((r) => r.kind === 'only').map((rule) => ({ rule, of: rule.oneOf ? [{ in: [...rule.oneOf].sort() }] : (rule.anyOf ?? [rule.filler!]).map(kind) }));
  // A check that a stricter one makes redundant is left out.
  const kept = only.filter((x, i) => !only.some((y, j) => i !== j && implies(y.of, x.of) && (j < i || !implies(x.of, y.of))));
  const choices: (ValueChoice & { rule?: Restriction })[] = kept.map(({ rule, of }) => ({ of, rule, ...(rule.messages?.length && { messages: rule.messages }) }));
  // Data that uses a code doesn't also say what class the code is of, so codes meet any kind of link in the range.
  const meets = (a: ValueKind, b: ValueKind) => (a.in && !isText(b) ? true : narrower(a, b));
  if (range && !kept.some((x) => implies(x.of, range.map(kind), meets))) {
    const left = range.map(kind).filter((k) => kept.every((x) => x.of.some((y) => isText(y) === isText(k))));
    if (left.length) choices.push({ of: left });
  }

  // What is left when every check applies: the types that generated code reads.
  const joint = choices.map((x) => x.of).reduce<ValueKind[] | undefined>((all, of) =>
    !all ? of : all.flatMap((x) => of.filter((y) => isText(x) === isText(y)).map((y) => (narrower(y, x) ? y : x))), undefined);
  if (joint) ps.codeTypes = [...new Map(joint.map((k) => [JSON.stringify(k), k])).values()];
  const [link, text] = [!joint || joint.some((k) => !isText(k)), !joint || joint.some(isText)];
  if (link && rules.some((r) => r.nodeKind)) ps.nodeKind = text ? 'iriOrLiteral' : 'iri';

  for (const { of, rule, messages } of choices) {
    // Having an address says that it is a link as well.
    if (of.length === 1 && of[0].any === 'link' && ps.nodeKind === 'iri') continue;
    // A datatype with no values at all is no alternative; if none is left, nothing is allowed.
    const checked = of.flatMap((k) => (k.datatype ? c.checked(k.datatype) : [k]));
    if (!checked.length) {
      ps.maxCount = 0;
      continue;
    }
    (ps.anyOf ??= []).push({ of: checked, ...(messages && { messages }) });
    if (rule) shown.add(rule);
  }

  const said = (check: NonNullable<PropShape['said']>[number]['check'], r: Restriction, index?: number) => {
    if (!r.messages?.length) return;
    (ps.said ??= []).push({ check, ...(index !== undefined && { index }), messages: r.messages });
    shown.add(r);
  };
  const counts = rules.filter((r) => r.kind !== 'only' && r.kind !== 'value');
  const [least, most] = [(r: Restriction) => (r.kind === 'max' ? undefined : r.cardinality ?? 1), (r: Restriction) => (r.kind === 'max' || r.kind === 'exactly' ? r.cardinality : undefined)];
  for (const r of counts) {
    const [min, max] = [least(r), most(r)];
    if (r.filler) ps.qualified.push({ shape: kindShape(kind(r.filler)), ...(min !== undefined && { min }), ...(max !== undefined && { max }) }), said('qualified', r, ps.qualified.length - 1);
    else {
      if (min !== undefined) ps.minCount = Math.max(ps.minCount ?? 0, min);
      if (max !== undefined) ps.maxCount = Math.min(ps.maxCount ?? Infinity, max);
    }
  }
  for (const r of counts) if (!r.filler) {
    if (least(r) && ps.minCount === least(r)) said('minCount', r);
    if (most(r) !== undefined && ps.maxCount === most(r)) said('maxCount', r);
  }
  for (const r of rules) if (r.kind === 'value') {
    const { check, index } = addValue(ps, r, undefined);
    said(check, r, index);
  }
  if (ps.nodeKind) for (const r of rules) if (r.nodeKind) said('nodeKind', r);
  return rules.filter((r) => r.messages?.length && !shown.has(r));
}

const kindShape = (k: ValueKind): PropShape['qualified'][number]['shape'] => (k.any ? { any: k.any } : k.datatype ? { datatype: k.datatype } : { cls: k.cls });

/** The node kind that says "any link" or "any text". */
export const anyKind = (any: 'link' | 'text'): Term => nn(SH + (any === 'link' ? 'BlankNodeOrIRI' : 'Literal'));

/** Writes a choice on a property shape: its one kind, or an sh:or of them. `facets` writes the checks by value. */
export function writeChoice(out: Store, shape: Term, choice: ValueChoice, facets: (at: Term, v: NonNullable<ValueKind['values']>) => void): void {
  const add = (s: Term, p: string, o: Term) => out.addQuad(s as never, nn(SH + p), o as never);
  const one = (at: Term, k: ValueKind) => {
    if (k.any) add(at, 'nodeKind', anyKind(k.any));
    if (k.cls) add(at, 'class', nn(k.cls));
    if (k.datatype) add(at, 'datatype', nn(k.datatype));
    if (k.in) add(at, 'in', writeList(out, k.in.map((x) => nn(x))));
    if (k.values) facets(at, k.values);
  };
  if (choice.of.length === 1) return one(shape, choice.of[0]);
  add(shape, 'or', writeList(out, choice.of.map((k) => {
    const alternative = blankNode();
    one(alternative, k);
    return alternative;
  })));
}
