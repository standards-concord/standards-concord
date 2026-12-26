/**
 * Rules between the properties of one record (docs/rules-between-fields.md): how each reads in words, and when two say
 * the same. Plain functions with no RDF, so that the app, the server and the shapes all use the same sentences.
 * fieldRuleGraph.ts reads and writes them as OWL.
 */
import type { FieldRule, FieldTest, IRI, OntologyView } from './types.js';
import { linkedTest, linkedText } from './linkedRules.js';
export { type LinkedValue, linkedTest } from './linkedRules.js';
import { TEXT_ANNOTATIONS } from './termRules.js';
import { derives, primitiveOf } from './xsdTypes.js';

const XSD = 'http://www.w3.org/2001/XMLSchema#';

export const COMPARISONS = ['lessThan', 'lessThanOrEquals', 'equals', 'disjoint'] as const;
export const GROUP_COUNTS = ['atLeastOne', 'exactlyOne', 'atMostOne'] as const;
export type Comparison = (typeof COMPARISONS)[number];

export const MAX_GROUP = 10;
export const MAX_TYPES = 10;
export const MAX_TEST_VALUES = 200;
export const MAX_TEST_VALUE = 500;

/** What kind of values a datatype holds, for comparing them. Undefined for text and for everything that has no order here. */
export type Order = 'number' | 'date' | 'dateTime' | 'time';
export function orderOf(datatype: string | undefined): Order | undefined {
  const root = datatype && primitiveOf(datatype);
  if (root === XSD + 'decimal' || root === XSD + 'double' || root === XSD + 'float') return 'number';
  return (['date', 'dateTime', 'time'] as const).find((t) => root === XSD + t);
}

export const isTime = (datatypes: (string | undefined)[]): boolean | undefined => {
  const order = datatypes.map(orderOf).find((o) => o);
  return order && order !== 'number';
};

export interface FieldRuleWords {
  /** The name of a property or a code. */
  label: (iri: IRI) => string;
  /** Whether a property holds dates or times, which are "before" where a number is "less than". Undefined when nothing says. */
  isTime: (property: IRI) => boolean | undefined;
}

/** What a view says about its properties, in the words a rule needs. */
export function fieldRuleWords(view: Pick<OntologyView, 'datatypeProperties' | 'datatypes'> & Partial<Pick<OntologyView, 'classes'>>, label: (iri: IRI) => string): FieldRuleWords {
  const bases = new Map((view.datatypes ?? []).map((d) => [d.iri, d.base]));
  const ranges = new Map(view.datatypeProperties.map((p) => [p.iri, p.range]));
  const builtIn = (r: IRI) => bases.get(r) ?? r;
  return { label, isTime: (p) => isTime((ranges.get(p) ?? []).map(builtIn)) ?? isTimeByRules((view.classes ?? []).flatMap((k) => k.restrictions.flatMap((r) => (r.property === p && r.filler ? [builtIn(r.filler)] : [])))) };
}

/** The same, going by the datatypes that rules on classes give a property. Undefined unless they all agree. */
export function isTimeByRules(datatypes: IRI[]): boolean | undefined {
  const kinds = new Set(datatypes.filter((d) => d !== 'http://www.w3.org/2000/01/rdf-schema#Literal').map((d) => isTime([d])));
  return kinds.size === 1 ? [...kinds][0] : undefined;
}

/** Whether a test names values. */
export const namesValues = (t: FieldTest): boolean => t.is !== 'given' && t.is !== 'notGiven';

const listed = (xs: string[], last: 'and' | 'or') => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} ${last} ${xs.at(-1)}`);

/** The values of a test as people read them: a code's name, “text”, a number, yes or no. */
export function testValues(t: FieldTest, label: (iri: IRI) => string): string[] {
  const plain = t.datatype && (orderOf(t.datatype) || t.datatype === XSD + 'boolean');
  return (t.values ?? []).map((v) => (!t.datatype && /^[a-z][a-z0-9+.-]*:\S+$/i.test(v) ? label(v) : t.datatype === XSD + 'boolean' ? (v === 'true' ? 'yes' : 'no') : plain ? v : `“${v}”`));
}

/** The rule as a sentence without a full stop: "Start date must be before end date". */
export function fieldRuleText(rule: FieldRule, words: FieldRuleWords): string {
  const { label } = words;
  const must = rule.strength ? 'should' : 'must';
  const text = () => {
    if (rule.kind === 'compare') {
      const time = words.isTime(rule.property) ?? words.isTime(rule.other);
      const order = (before: string, less: string) => (time === undefined ? `${before} (or ${less})` : time ? before : less);
      const [is, than] = {
        lessThan: ['be', order('before', 'less than')], lessThanOrEquals: ['not be', order('after', 'more than')],
        equals: ['be', 'the same as'], disjoint: ['be', 'different from'],
      }[rule.compare];
      if (rule.link) return linkedText(rule, label, `${must} ${is} ${than} ${label(rule.other)}`);
      return `${label(rule.property)} ${must} ${is} ${than} ${label(rule.other)}`;
    }
    if (rule.kind === 'group') {
      const names = listed(rule.properties.map(label), 'and');
      return rule.count === 'atMostOne' ? `No more than one of ${names} ${rule.strength ? 'should' : 'may'} be given` : `${rule.count === 'atLeastOne' ? 'At least' : 'Exactly'} one of ${names} ${must} be given`;
    }
    if (rule.kind === 'linked') return linkedText(rule, label, `${must} be ${listed(testValues(linkedTest(rule), label), 'or')}`);
    if (rule.kind === 'types') {
      const [names, all] = [rule.types.map(label), rule.is === 'includes'];
      return all ? `A record ${must} also state the type${names.length > 1 ? 's' : ''} ${listed(names, 'and')}` : `A record ${must} not state the type ${listed(names, 'or')}`;
    }
    const { when, then } = rule;
    if (when.property === then.property) {
      const [has, other] = [testValues(when, label), testValues(then, label)];
      if (then.is === 'excludes' && has.length === 1 && other.length === 1) return `${label(when.property)} ${must} not include both ${has[0]} and ${other[0]}`;
      return `When ${label(when.property)} includes ${listed(has, 'or')}, it ${must} ${then.is === 'excludes' ? 'not' : 'also'} include ${listed(other, 'or')}`;
    }
    const is = when.is === 'given' ? 'is given' : when.is === 'notGiven' ? 'is not given' : `is ${listed(testValues(when, label), 'or')}`;
    const be = then.is === 'given' ? 'be given' : then.is === 'notGiven' ? 'not be given' : `${then.is === 'includes' ? 'include' : then.is === 'excludes' ? 'not include' : 'be'} ${listed(testValues(then, label), 'or')}`;
    return `When ${label(when.property)} ${is}, ${label(then.property)} ${must} ${be}`;
  };
  const said = text();
  // A name starts the sentence, so it gets a capital, but an address or a prefixed name stays as it is.
  const starts = rule.kind === 'compare' && !rule.link ? rule.property : rule.kind === 'condition' && !said.startsWith('When ') ? rule.when.property : undefined;
  const first = starts && /^\p{Ll}[^:<>]*$/u.test(label(starts)) ? said[0].toUpperCase() + said.slice(1) : said;
  return rule.strength === 'may' ? `${first} (a suggestion)` : first;
}

const uniqueSorted = (xs: string[]) => [...new Set(xs)].sort();
const tidyTest = (t: FieldTest): FieldTest => ({ property: t.property, is: t.is, ...(namesValues(t) && { values: uniqueSorted(t.values ?? []), ...(t.datatype && { datatype: t.datatype }) }) });

/** The one way a rule is written among those that say the same. */
export function normaliseFieldRule(rule: FieldRule): FieldRule {
  const rest = { ...(rule.strength && { strength: rule.strength }), ...(rule.messages?.length && { messages: rule.messages }) };
  if (rule.kind === 'compare') return { kind: 'compare', property: rule.property, compare: rule.compare, other: rule.other, ...(rule.link && { link: rule.link }), ...rest };
  if (rule.kind === 'group') return { kind: 'group', count: rule.count, properties: uniqueSorted(rule.properties), ...rest };
  if (rule.kind === 'types') return { kind: 'types', is: rule.is, types: uniqueSorted(rule.types), ...rest };
  if (rule.kind === 'linked') return { kind: 'linked', link: rule.link, property: rule.property, values: uniqueSorted(rule.values), ...(rule.datatype && { datatype: rule.datatype }), ...rest };
  const [when, then] = [tidyTest(rule.when), tidyTest(rule.then)];
  // "When A is x, B must not include y" says the same with its two parts the other way round.
  if (then.is === 'excludes') {
    const other: FieldTest = { ...then, is: 'oneOf' };
    if (when.is !== 'oneOf') return normaliseFieldRule({ ...rule, when: other, then: { property: when.property, is: when.is === 'given' ? 'notGiven' : 'given' } });
    const says = (t: FieldTest) => JSON.stringify([t.property, t.datatype ?? '', t.values]);
    if (says(other) < says(when)) return { kind: 'condition', when: other, then: { ...when, is: 'excludes' }, ...rest };
  }
  const both = uniqueSorted([when.property, then.property]);
  if (when.is === 'given' && then.is === 'notGiven') return { kind: 'group', count: 'atMostOne', properties: both, ...rest };
  if (when.is === 'notGiven' && then.is === 'given') return { kind: 'group', count: 'atLeastOne', properties: both, ...rest };
  if (when.is === 'notGiven' && then.is === 'notGiven') return { kind: 'condition', when: { property: then.property, is: 'given' }, then: { property: when.property, is: 'given' }, ...rest };
  return { kind: 'condition', when, then, ...rest };
}

/** The values of one test that another names too. A number is the same however it is written, and whatever its datatype. */
export function valuesInBoth(a: Pick<FieldTest, 'values' | 'datatype'>, b: Pick<FieldTest, 'values' | 'datatype'>): string[] {
  const value = (v: string, datatype: string | undefined) => {
    if (orderOf(datatype) !== 'number') return `${datatype ?? ''} ${v}`;
    // Only a number with an exponent is worked out, so that long ones keep every digit.
    const [, sign, whole, part] = /^\s*([+-]?)0*(\d*)(?:\.(\d*?)0*)?\s*$/.exec(/e/i.test(v) ? String(Number(v)) : v) ?? [];
    return whole === undefined ? v : `number ${whole || part ? sign.replace('+', '') : ''}${whole || 0}${part ? `.${part}` : ''}`;
  };
  const others = new Set((b.values ?? []).map((v) => value(v, b.datatype)));
  return (a.values ?? []).filter((v) => others.has(value(v, a.datatype)));
}

/** The other form a condition is kept in, if it is not kept as it was asked for: its parts turned round, or as how many are given. */
export function keptAs(rule: FieldRule): FieldRule | undefined {
  if (rule.kind !== 'condition') return undefined;
  const kept = normaliseFieldRule(rule);
  if (kept.kind === 'condition') {
    if (JSON.stringify(kept.when) === JSON.stringify(tidyTest(rule.when))) return undefined;
    // "Must not include both a and b" reads the same either way.
    if (kept.when.property === kept.then.property && kept.when.values?.length === 1 && kept.then.values?.length === 1) return undefined;
  }
  const asked = fieldRuleCodes(rule);
  return orderCodes(kept, (codes) => asked.filter((c) => codes.includes(c)));
}

/** What a rule says, as a key: the same for two rules that differ only in strength or messages. */
export function fieldRuleKey(rule: FieldRule): string {
  const r = normaliseFieldRule(rule);
  const test = (t: FieldTest) => [t.property, t.is, ...(t.values ?? [])];
  if (r.kind === 'group') return JSON.stringify([r.kind, r.count, ...r.properties]);
  if (r.kind === 'condition') return JSON.stringify([r.kind, test(r.when), test(r.then)]);
  if (r.kind === 'types') return JSON.stringify([r.kind, r.is, ...r.types]);
  if (r.kind === 'linked') return JSON.stringify([r.kind, r.link, r.property, ...r.values]);
  if (r.link) return JSON.stringify([r.kind, r.compare, r.property, r.other, r.link]);
  // The same as, and different from, read the same both ways round.
  const pair = [r.property, r.other];
  return JSON.stringify([r.kind, r.compare, ...(r.compare === 'equals' || r.compare === 'disjoint' ? pair.sort() : pair)]);
}

/** The key of a rule and how strongly it is meant: what tells the rules of a class apart. */
export const heldRuleKey = (rule: FieldRule) => `${fieldRuleKey(rule)} ${rule.strength ?? 'must'}`;

export const fieldRuleProperties = (rule: FieldRule): IRI[] => (rule.kind === 'linked' ? [rule.link, rule.property] : rule.kind === 'compare' ? [...new Set([rule.property, rule.other, ...(rule.link ? [rule.link] : [])])] : rule.kind === 'group' ? rule.properties : rule.kind === 'types' ? [] : [...new Set([rule.when.property, rule.then.property])]);

/** Those of them that the record itself has, rather than one it links to. */
export const ownFieldProperties = (rule: FieldRule): IRI[] => (rule.kind === 'linked' ? [rule.link] : rule.kind === 'compare' && rule.link ? [...new Set([rule.other, rule.link])] : fieldRuleProperties(rule));

/** The classes a rule names as types of a record. */
export const fieldRuleTypes = (rule: FieldRule): IRI[] => (rule.kind === 'types' ? rule.types : []);

/** The codes a rule names. */
export const fieldRuleCodes = (rule: FieldRule): IRI[] => (rule.kind === 'linked' ? (rule.datatype ? [] : rule.values) : rule.kind === 'condition' ? [rule.when, rule.then].flatMap((t) => (t.datatype ? [] : t.values ?? [])) : []);

/** The rule with the codes of its conditions in the order `ordered` gives them. */
export function orderCodes(rule: FieldRule, ordered: (codes: IRI[]) => IRI[]): FieldRule {
  if (rule.kind === 'linked') return rule.datatype ? rule : { ...rule, values: ordered(rule.values) };
  if (rule.kind !== 'condition') return rule;
  const test = (t: FieldTest): FieldTest => (t.values && !t.datatype ? { ...t, values: ordered(t.values) } : t);
  return { ...rule, when: test(rule.when), then: test(rule.then) };
}

/** The rule with every address in it rewritten. `literal` says which properties hold plain values, which are never rewritten. */
export function mapFieldRule(rule: FieldRule, iri: (i: string) => string, literal: (property: string) => boolean = () => false): FieldRule {
  const test = (t: FieldTest): FieldTest => ({
    ...t, property: iri(t.property), ...(t.datatype && { datatype: iri(t.datatype) }),
    ...(t.values && { values: t.datatype || literal(t.property) ? t.values : t.values.map(iri) }),
  });
  if (rule.kind === 'compare') return { ...rule, property: iri(rule.property), other: iri(rule.other), ...(rule.link && { link: iri(rule.link) }) };
  if (rule.kind === 'linked') return { ...rule, link: iri(rule.link), property: iri(rule.property), values: rule.datatype || literal(rule.property) ? rule.values : rule.values.map(iri), ...(rule.datatype && { datatype: iri(rule.datatype) }) };
  if (rule.kind === 'group') return { ...rule, properties: rule.properties.map(iri) };
  if (rule.kind === 'types') return { ...rule, types: rule.types.map(iri) };
  return { ...rule, when: test(rule.when), then: test(rule.then) };
}

/** What a comparison needs to know of a property: whether it links to things, takes links or text (`either`), and the datatype of its values. */
export interface ComparedProperty { iri: string; link: boolean; either?: boolean; datatype?: string }

/** Whether two properties' values can be compared this way, given the built-in datatype of each. Undefined says nothing against it. */
export function comparisonProblem(compare: Comparison, a: ComparedProperty, b: ComparedProperty): string | undefined {
  const ordered = compare === 'lessThan' || compare === 'lessThanOrEquals';
  if (ordered) {
    for (const x of [a, b]) {
      if (x.either) return `<${x.iri}> can hold a link or text, which can't be before or after another value`;
      if (x.link) return `<${x.iri}> links to things, which can't be before or after each other`;
      if (TEXT_ANNOTATIONS.has(x.iri) || (x.datatype && !orderOf(x.datatype))) return `only numbers, dates, dates with times, and times can be before or after each other, and <${x.iri}> holds none of these`;
    }
  }
  if (a.either || b.either) return undefined;
  if (a.link !== b.link) return `one of <${a.iri}> and <${b.iri}> links to things and the other holds plain values, so they can't be compared`;
  if (!a.datatype || !b.datatype) return undefined;
  const kind = (d: string) => orderOf(d) ?? primitiveOf(d);
  if (kind(a.datatype) !== kind(b.datatype)) return `<${a.iri}> and <${b.iri}> hold different kinds of value, so they can't be compared`;
  // SHACL compares these as they are written, datatype and all: 1.5 as an xsd:decimal is never an xsd:double.
  if (!ordered && !derives(a.datatype, b.datatype) && !derives(b.datatype, a.datatype)) return `<${a.iri}> and <${b.iri}> have different datatypes (<${a.datatype}> and <${b.datatype}>), so no two of their values count as the same: give both the same datatype first`;
  return undefined;
}

/** What is wrong with a value for a datatype, if it's one whose values Concord can check. */
export function valueProblem(value: string, datatype: string): string | undefined {
  const root = primitiveOf(datatype);
  if (datatype === XSD + 'boolean') return value === 'true' || value === 'false' ? undefined : 'must be "true" or "false"';
  if (orderOf(datatype) === 'number') {
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(value)) return 'must be a plain number such as 4 or 0.5';
    if (derives(datatype, XSD + 'integer') && !/^[+-]?\d+$/.test(value)) return 'must be a whole number';
  }
  if (root === XSD + 'time' && !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.test(value)) return 'must be a time such as 09:30:00';
  return undefined;
}
