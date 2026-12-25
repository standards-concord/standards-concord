/** What the form for rules between properties offers (docs/rules-between-fields.md). */
import type { ClassView, ConceptView, FieldRule, FieldTest, OntologyView } from '@concord/core/types';
import { type Comparison, comparisonProblem, fieldRuleKey, namesValues, orderOf, valueProblem, valuesInBoth } from '@concord/core/field-rules';
import { inCodeOrder, isOrdered } from '@concord/core/code-sort';
import { TEXT_ANNOTATIONS } from '@concord/core/term-rules';
import { XSD } from './turtleDoc';
import { ANY_TEXT, eitherProperties, isTextKind } from './valueKinds';
import { fitsDatatype } from './shaclFindings';

export interface PropertyKind {
  iri: string;
  link: boolean;
  datatype?: string;
  /** For a property that takes links or text: the datatypes its text can have. */
  either?: string[];
}

/** The datatypes to offer for a property that can hold any text, number or date. */
const ANY = ['string', 'integer', 'decimal', 'date', 'dateTime', 'boolean'].map((n) => XSD + n);

/** Whether a property links to things, and the built-in datatype of its values if the ontology gives one. For one that takes links or text, `asked` is the datatype to look at its text as. */
export function kindOf(v: OntologyView, iri: string, asked?: string): PropertyKind {
  if (v.objectProperties.some((p) => p.iri === iri)) return { iri, link: true };
  if (TEXT_ANNOTATIONS.has(iri)) return { iri, link: false, datatype: `${XSD}string` };
  const bases = new Map((v.datatypes ?? []).map((d) => [d.iri, d.base]));
  const both = eitherProperties(v).find((p) => p.iri === iri);
  if (both) {
    const texts = both.range.filter((k) => isTextKind(k, v));
    return { iri, link: !asked, datatype: asked, either: texts.includes(ANY_TEXT) ? ANY : [...new Set(texts.map((k) => bases.get(k) ?? k))] };
  }
  const range = v.datatypeProperties.find((p) => p.iri === iri)?.range.find((r) => (bases.get(r) ?? r).startsWith(XSD));
  return { iri, link: false, datatype: range && (bases.get(range) ?? range) };
}

/** The properties of a class and of those above it, then all others, each in the order of their names. */
export function propertyGroups(v: OntologyView, cls: string, label: (iri: string) => string): { own: string[]; other: string[] } {
  const above = new Set([cls]);
  for (const iri of above) for (const s of v.classes.find((c) => c.iri === iri)?.superClasses ?? []) above.add(s);
  const ruled = new Set(v.classes.filter((c) => above.has(c.iri)).flatMap((c) => c.restrictions.map((r) => r.property)));
  const all = [...v.datatypeProperties, ...v.objectProperties, ...eitherProperties(v)].filter((p) => !p.deprecated && !TEXT_ANNOTATIONS.has(p.iri));
  const names = (ps: typeof all) => ps.map((p) => p.iri).sort((a, b) => label(a).localeCompare(label(b)));
  const isOwn = (p: (typeof all)[number]) => ruled.has(p.iri) || p.domain.some((d) => above.has(d));
  return { own: names(all.filter(isOwn)), other: names(all.filter((p) => !isOwn(p))) };
}

/** The properties that lead to other records, rather than to codes, grouped in the same way. */
export function linkGroups(v: OntologyView, cls: string, label: (iri: string) => string): { own: string[]; other: string[] } {
  const links = new Set(v.objectProperties.filter((p) => !p.codeList && !p.ordered).map((p) => p.iri));
  const { own, other } = propertyGroups(v, cls, label);
  return { own: own.filter((p) => links.has(p)), other: other.filter((p) => links.has(p)) };
}

/** The classes that a link of this class leads to, by the class's own rules first and then by the property's range. */
export function linkedClasses(v: OntologyView, cls: ClassView, link: string): string[] {
  const known = new Set(v.classes.map((c) => c.iri));
  const ruled = cls.restrictions.flatMap((r) => (r.property === link && r.kind === 'only' && r.filler ? [r.filler] : []));
  return [...new Set([...ruled, ...(v.objectProperties.find((p) => p.iri === link)?.range ?? [])])].filter((c) => known.has(c));
}

/** The properties to offer for the record at the end of a link. */
export function linkedGroups(v: OntologyView, cls: ClassView, link: string, label: (iri: string) => string): { own: string[]; other: string[] } {
  const each = linkedClasses(v, cls, link).map((c) => propertyGroups(v, c, label));
  const { own, other } = propertyGroups(v, '', label);
  const theirs = new Set(each.flatMap((x) => x.own));
  const all = [...own, ...other].filter((p) => !inOrder(v, p));
  return { own: all.filter((p) => theirs.has(p)).sort((a, b) => label(a).localeCompare(label(b))), other: all.filter((p) => !theirs.has(p)) };
}

/** Whether the order of a property's values matters: they are in a list, which no rule compares (docs/ordered-lists.md). */
export const inOrder = (v: OntologyView, iri: string) => [...v.objectProperties, ...v.datatypeProperties, ...eitherProperties(v)].some((p) => p.iri === iri && p.ordered);

/** Why two properties can't be compared this way, in words for the form. */
export const cannotCompare = (v: OntologyView, compare: Comparison, a: string, b: string) => inOrder(v, a) || inOrder(v, b) || !!comparisonProblem(compare, compared(v, a), compared(v, b));
const compared = (v: OntologyView, iri: string) => { const { either, ...kind } = kindOf(v, iri); return { ...kind, either: !!either }; };

export interface Choice { value: string; text: string; note?: string }

/** The values to tick for a property, or undefined when they have to be written. `kept` holds what a rule names already. */
export function valueChoices(v: OntologyView, iri: string, label: (iri: string) => string, kept: string[] = [], asked?: string): Choice[] | undefined {
  const kind = kindOf(v, iri, asked);
  const other = (choices: Choice[], text: (value: string) => string) => [...choices, ...kept.filter((k) => !choices.some((c) => c.value === k)).map((value) => ({ value, text: text(value) }))];
  if (kind.link) {
    const list = v.objectProperties.find((p) => p.iri === iri)?.codeList;
    const codes: ConceptView[] = v.concepts.filter((c) => !c.deprecated && (!list || c.inScheme.includes(list)));
    // A list with an order of its own is shown in it, as everywhere else.
    if (list && isOrdered(codes)) return other(inCodeOrder(codes).map((c): Choice => ({ value: c.iri, text: label(c.iri), note: c.notation })), label);
    const things = list ? [] : v.individuals.filter((i) => !i.deprecated);
    return other([...codes.map((c): Choice => ({ value: c.iri, text: label(c.iri), note: c.notation })), ...things.map((i): Choice => ({ value: i.iri, text: label(i.iri) }))].sort((a, b) => (a.note ?? '').localeCompare(b.note ?? '') || a.text.localeCompare(b.text)), label);
  }
  if (kind.datatype === `${XSD}boolean`) return [{ value: 'true', text: 'Yes' }, { value: 'false', text: 'No' }];
  const range = v.datatypeProperties.find((p) => p.iri === iri)?.range ?? [];
  const listed = v.datatypes?.find((d) => range.includes(d.iri) && d.values?.length)?.values;
  return listed && other(listed.map((value) => ({ value, text: value })), (x) => x);
}

/** What is wrong with a written value, in words for the form. */
export function writtenProblem(value: string, datatype?: string): string | undefined {
  if (!datatype) return undefined;
  const problem = valueProblem(value, datatype);
  if (problem) return `“${value}” ${problem}.`;
  const order = orderOf(datatype);
  if ((order === 'date' || order === 'dateTime') && !fitsDatatype(value, datatype)) return `“${value}” isn’t ${order === 'date' ? 'a date such as 2026-11-04' : 'a date and time such as 2026-11-04T10:00:00'}.`;
  return undefined;
}

/** Whether every part of a rule is filled in. */
export function isComplete(rule: FieldRule): boolean {
  const test = (t: FieldTest) => !!t.property && (!namesValues(t) || !!t.values?.length);
  if (rule.kind === 'compare') return !!rule.property && !!rule.other && (!!rule.link || rule.property !== rule.other);
  if (rule.kind === 'linked') return !!rule.link && !!rule.property && rule.values.length > 0;
  if (rule.kind === 'group') return rule.properties.length > 1;
  if (rule.kind === 'types') return rule.types.length > 0;
  const { when, then } = rule;
  return test(when) && test(then) && (when.property !== then.property || (goTogether(when, then) && !inBoth(when, then).length));
}

/** Whether two tests can be about the same property: when it has one value, it also has, or doesn't have, another. */
export const goTogether = (when: FieldTest, then: FieldTest): boolean => when.is === 'oneOf' && (then.is === 'includes' || then.is === 'excludes');

/** The values that both parts of a condition about one property name. */
export const inBoth = (when: FieldTest, then: FieldTest): string[] =>
  when.property === then.property ? valuesInBoth(when, then) : [];

/** Whether a record of this class can have only one value for a property, so that no two values of it go together. */
export function holdsOne(v: OntologyView, cls: ClassView, iri: string): boolean {
  return [...v.objectProperties, ...v.datatypeProperties].some((p) => p.iri === iri && p.characteristics.includes('functional'))
    || cls.restrictions.some((r) => r.property === iri && !r.strength && (r.kind === 'max' || r.kind === 'exactly') && (r.cardinality ?? 2) <= 1 && !r.filler && !r.oneOf && !r.anyOf);
}

/** Those of these types that another must of the class says the opposite of. `change` is the rule being changed, which goes away. */
export const opposedTypes = (cls: ClassView, is: 'includes' | 'excludes', types: string[], change?: FieldRule): string[] =>
  types.filter((t) => (cls.fieldRules ?? []).some((r) => r.kind === 'types' && !r.strength && r.is !== is && r.types.includes(t) && (!change || fieldRuleKey(r) !== fieldRuleKey(change))));

/** The classes a record can be asked to state as its types, or asked not to. `kept` holds those a rule names already. */
export function typeChoices(v: OntologyView, cls: string, label: (iri: string) => string, kept: string[] = []): Choice[] {
  const classes = v.classes.filter((c) => c.iri !== cls && !c.deprecated).map((c) => c.iri);
  return [...new Set([...classes, ...kept])].map((value) => ({ value, text: label(value) })).sort((a, b) => a.text.localeCompare(b.text));
}
