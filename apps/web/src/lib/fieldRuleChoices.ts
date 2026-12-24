/** What the form for rules between properties offers (docs/rules-between-fields.md). */
import type { ConceptView, FieldRule, FieldTest, OntologyView } from '@concord/core/types';
import { type Comparison, comparisonProblem, orderOf, valueProblem } from '@concord/core/field-rules';
import { TEXT_ANNOTATIONS } from '@concord/core/term-rules';
import { XSD } from './turtleDoc';
import { fitsDatatype } from './shaclFindings';

export interface PropertyKind { iri: string; link: boolean; datatype?: string }

/** Whether a property links to things, and the built-in datatype of its values if the ontology gives one. */
export function kindOf(v: OntologyView, iri: string): PropertyKind {
  if (v.objectProperties.some((p) => p.iri === iri)) return { iri, link: true };
  if (TEXT_ANNOTATIONS.has(iri)) return { iri, link: false, datatype: `${XSD}string` };
  const bases = new Map((v.datatypes ?? []).map((d) => [d.iri, d.base]));
  const range = v.datatypeProperties.find((p) => p.iri === iri)?.range.find((r) => (bases.get(r) ?? r).startsWith(XSD));
  return { iri, link: false, datatype: range && (bases.get(range) ?? range) };
}

/** The properties of a class and of those above it, then all others, each in the order of their names. */
export function propertyGroups(v: OntologyView, cls: string, label: (iri: string) => string): { own: string[]; other: string[] } {
  const above = new Set([cls]);
  for (const iri of above) for (const s of v.classes.find((c) => c.iri === iri)?.superClasses ?? []) above.add(s);
  const ruled = new Set(v.classes.filter((c) => above.has(c.iri)).flatMap((c) => c.restrictions.map((r) => r.property)));
  const all = [...v.datatypeProperties, ...v.objectProperties].filter((p) => !p.deprecated && !TEXT_ANNOTATIONS.has(p.iri));
  const names = (ps: typeof all) => ps.map((p) => p.iri).sort((a, b) => label(a).localeCompare(label(b)));
  const isOwn = (p: (typeof all)[number]) => ruled.has(p.iri) || p.domain.some((d) => above.has(d));
  return { own: names(all.filter(isOwn)), other: names(all.filter((p) => !isOwn(p))) };
}

/** Why two properties can't be compared this way, in words for the form. */
export const cannotCompare = (v: OntologyView, compare: Comparison, a: string, b: string) => !!comparisonProblem(compare, kindOf(v, a), kindOf(v, b));

export interface Choice { value: string; text: string; note?: string }

/** The values to tick for a property, or undefined when they have to be written. `kept` holds what a rule names already. */
export function valueChoices(v: OntologyView, iri: string, label: (iri: string) => string, kept: string[] = []): Choice[] | undefined {
  const kind = kindOf(v, iri);
  const other = (choices: Choice[], text: (value: string) => string) => [...choices, ...kept.filter((k) => !choices.some((c) => c.value === k)).map((value) => ({ value, text: text(value) }))];
  if (kind.link) {
    const list = v.objectProperties.find((p) => p.iri === iri)?.codeList;
    const codes: ConceptView[] = v.concepts.filter((c) => !c.deprecated && (!list || c.inScheme.includes(list)));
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
  const test = (t: FieldTest) => !!t.property && (t.is !== 'oneOf' || !!t.values?.length);
  if (rule.kind === 'compare') return !!rule.property && !!rule.other && rule.property !== rule.other;
  if (rule.kind === 'group') return rule.properties.length > 1;
  return test(rule.when) && test(rule.then) && rule.when.property !== rule.then.property;
}
