import type { DatatypeDefinition, DatatypeFacets } from '@concord/core/types';
import { patternProblem } from '@concord/core/patterns';
import { INTEGER_BOUNDS } from '@concord/core/xsd-types';

/** The New datatype form's fields, and the datatype definitions they stand for. */

const XSD = 'http://www.w3.org/2001/XMLSchema#';
export type LimitKind = 'values' | 'numbers' | 'text';
export const LIMIT_KINDS: [LimitKind, string][] = [
  ['values', 'Only the values I list'],
  ['numbers', 'Numbers within a range'],
  ['text', 'Text of a certain length or pattern'],
];
export type DatatypeLimits = { kind: LimitKind; values: string; min: string; max: string; whole: 'yes' | ''; minLength: string; maxLength: string; pattern: string };
export const blankLimits: DatatypeLimits = { kind: 'values', values: '', min: '', max: '', whole: '', minLength: '', maxLength: '', pattern: '' };

const NUMBER = /^[+-]?(\d+(\.\d+)?|\.\d+)$/;
const listed = (text: string) => text.split('\n').map((v) => v.trim()).filter(Boolean);

/** Whether every number written can be a value of a built-in number datatype. */
function holds(type: string, numbers: string[]): boolean {
  if (/^(decimal|double|float)$/.test(type)) return numbers.every((v) => NUMBER.test(v));
  const [min, max] = INTEGER_BOUNDS[type] ?? [];
  return numbers.every((v) => /^[+-]?\d+$/.test(v) && (min === undefined || BigInt(v) >= BigInt(min)) && (max === undefined || BigInt(v) <= BigInt(max)));
}

/** The built-in datatype: the one being edited where it still fits, otherwise the plain one for the kind. */
export function baseOf(l: DatatypeLimits, current?: string): string {
  const type = current?.startsWith(XSD) ? current.slice(XSD.length) : '';
  const isReal = /^(decimal|double|float)$/.test(type);
  const isWhole = type === 'integer' || type in INTEGER_BOUNDS;
  if (l.kind === 'text') return type === 'anyURI' ? current! : `${XSD}string`;
  if (l.kind === 'values') {
    if (!current || !(isReal || isWhole)) return current ?? `${XSD}string`;
    const values = listed(l.values);
    return holds(type, values) ? current : isWhole && holds('integer', values) ? `${XSD}integer` : `${XSD}string`;
  }
  if (!l.whole) return isReal ? current! : `${XSD}decimal`;
  return isWhole && holds(type, [l.min.trim(), l.max.trim()].filter(Boolean)) ? current! : `${XSD}integer`;
}

/** Why the form can't be proposed yet, in the order a person fills it in. */
export function datatypeProblem(l: DatatypeLimits): string | undefined {
  if (l.kind === 'values') {
    const values = listed(l.values);
    if (!values.length) return 'List at least one value.';
    const twice = values.find((v, i) => values.indexOf(v) !== i);
    return twice && `“${twice}” is listed twice.`;
  }
  if (l.kind === 'numbers') {
    const [min, max] = [l.min.trim(), l.max.trim()];
    if (!min && !max) return 'Give a lowest or a highest value.';
    for (const v of [min, max]) if (v && !(l.whole ? /^[+-]?\d+$/ : NUMBER).test(v)) return `“${v}” isn’t a ${l.whole ? 'whole ' : ''}number.`;
    return min && max && Number(min) > Number(max) ? 'The lowest value is higher than the highest.' : undefined;
  }
  const [min, max] = [l.minLength.trim(), l.maxLength.trim()];
  if (!min && !max && !l.pattern) return 'Give a length or a pattern.';
  for (const v of [min, max]) if (v && !/^\d+$/.test(v)) return `“${v}” isn’t a length.`;
  if (min && max && Number(min) > Number(max)) return 'The shortest length is longer than the longest.';
  return l.pattern ? patternProblem(l.pattern) : undefined;
}

export function definitionFrom(l: DatatypeLimits, current?: string): DatatypeDefinition {
  const base = baseOf(l, current);
  if (l.kind === 'values') return { base, values: listed(l.values) };
  const facets: DatatypeFacets =
    l.kind === 'numbers'
      ? { ...(l.min.trim() && { minInclusive: l.min.trim() }), ...(l.max.trim() && { maxInclusive: l.max.trim() }) }
      : { ...(l.minLength.trim() && { minLength: Number(l.minLength) }), ...(l.maxLength.trim() && { maxLength: Number(l.maxLength) }), ...(l.pattern && { pattern: l.pattern }) };
  return { base, facets };
}

/** The form's fields for an existing datatype. */
export function limitsOf(d: Partial<DatatypeDefinition>): DatatypeLimits {
  if (d.values) return { ...blankLimits, values: d.values.join('\n') };
  const f = d.facets ?? {};
  const text = f.minLength !== undefined || f.maxLength !== undefined || f.pattern !== undefined || /#(string|anyURI)$/.test(d.base ?? '');
  if (text) return { ...blankLimits, kind: 'text', minLength: f.minLength?.toString() ?? '', maxLength: f.maxLength?.toString() ?? '', pattern: f.pattern ?? '' };
  return { ...blankLimits, kind: 'numbers', min: f.minInclusive ?? '', max: f.maxInclusive ?? '', whole: /#(decimal|double|float)$/.test(d.base ?? '') ? '' : 'yes' };
}

/** Whether the form shows everything the datatype says, so that editing it there loses nothing. */
export const formCovers = (d: Partial<DatatypeDefinition> & { expressions?: string[] }): boolean => {
  if (!d.base || d.expressions?.length || (!d.values && !d.facets)) return false;
  const l = limitsOf(d);
  if (datatypeProblem(l)) return false;
  const again = definitionFrom(l, d.base);
  const entries = (o: object = {}) => JSON.stringify(Object.entries(o).filter(([, v]) => v !== undefined).sort());
  return again.base === d.base && entries(again.facets) === entries(d.facets) && JSON.stringify(again.values) === JSON.stringify(d.values);
};
