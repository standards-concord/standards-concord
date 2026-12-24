import { addressPatternProblem, startProblem, startsOf, startsWithPattern, MAX_STARTS } from '@concord/core/address-patterns';
import { valueProblem } from '@concord/core/field-rules';
import type { OntologyView, Restriction } from '@concord/core/types';
import { Field, Input, Select, Textarea } from './ui';

/** What a rule can ask of the values themselves: how an address looks, one exact value, and what a number counts (docs/rules-about-values.md). */

/* ---------------------------- how an address looks --------------------------- */

export interface Look { how: '' | 'starts' | 'pattern'; text: string; /** The pattern the rule had, kept as it was written while it still says the same. */ was?: string }

export function lookOf(pattern?: string): Look {
  const starts = pattern === undefined ? undefined : startsOf(pattern);
  return pattern === undefined ? { how: '', text: '' } : starts ? { how: 'starts', text: starts.join('\n'), was: pattern } : { how: 'pattern', text: pattern, was: pattern };
}
const startsIn = (text: string) => [...new Set(text.split('\n').map((x) => x.trim()).filter(Boolean))];

/** The pattern that the choices come to, or what is still wrong with them. */
export function patternOf(look: Look): { pattern?: string; problem?: string } {
  if (!look.how) return {};
  if (look.how === 'pattern') {
    const problem = addressPatternProblem(look.text);
    return problem ? { problem } : { pattern: look.text };
  }
  const starts = startsIn(look.text);
  if (!starts.length) return { problem: 'Write how the address starts, such as https://' };
  if (starts.length > MAX_STARTS) return { problem: `A rule can allow at most ${MAX_STARTS} starts.` };
  const problem = starts.map(startProblem).find(Boolean);
  if (problem) return { problem };
  const before = look.was === undefined ? undefined : startsOf(look.was);
  return { pattern: before?.length === starts.length && before.every((s) => starts.includes(s)) ? look.was : startsWithPattern(starts) };
}

export function AddressLook({ value, onChange }: { value: Look; onChange: (v: Look) => void }) {
  const { problem } = patternOf(value);
  const example = value.how === 'starts' ? 'https://' : '^https://[a-z]+\\.example/';
  return (
    <div className="space-y-3 border-l-2 border-line pl-4">
      <Field label="How each address looks">
        <Select value={value.how} onChange={(e) => onChange({ ...value, how: e.target.value as Look['how'], text: '' })}>
          <option value="">Any address</option>
          <option value="starts">It starts with certain text, such as https://</option>
          <option value="pattern">It matches a pattern (a regular expression)</option>
        </Select>
      </Field>
      {value.how === 'starts' && (
        <Field label="Each address starts with" hint="To allow more than one start, put each on its own line.">
          <Textarea rows={2} className="min-h-16 font-mono" placeholder={example} value={value.text} onChange={(e) => onChange({ ...value, text: e.target.value })} spellCheck={false} />
        </Field>
      )}
      {value.how === 'pattern' && (
        <Field label="Pattern" hint="The pattern can match anywhere in the address. Put ^ first to match from the start, and $ last to match to the end.">
          <Input className="font-mono" placeholder={example} value={value.text} onChange={(e) => onChange({ ...value, text: e.target.value })} spellCheck={false} />
        </Field>
      )}
      {value.text && problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
    </div>
  );
}

/* ------------------------------ one exact value ------------------------------ */

const XSD = 'http://www.w3.org/2001/XMLSchema#';
/** The built-in datatype a property's values have. */
export function datatypeOf(property: string, v: OntologyView): string | undefined {
  let d = v.datatypeProperties.find((p) => p.iri === property)?.range[0];
  for (let i = 0; i < 10 && d && !d.startsWith(XSD); i++) d = v.datatypes?.find((x) => x.iri === d)?.base;
  return d;
}
export const isYesNo = (property: string, v: OntologyView) => datatypeOf(property, v) === `${XSD}boolean`;

const HINTS: Record<string, string> = { date: 'Such as 2026-01-31', dateTime: 'Such as 2026-01-31T09:30:00Z', time: 'Such as 09:30:00', integer: 'A whole number', decimal: 'A number such as 0.5' };

/** A day that is in the calendar. */
const isDay = (y: string, m: string, d: string) => { const t = new Date(Date.UTC(2000, 0, 1)); t.setUTCFullYear(Number(y), Number(m) - 1, Number(d)); return t.getUTCMonth() === Number(m) - 1 && t.getUTCDate() === Number(d); };

/** Why the property can't have this value. The server checks it too; this says so before anything is proposed. */
export function exactProblem(property: string, v: OntologyView, value: string): string | undefined {
  const text = value.trim();
  const datatype = datatypeOf(property, v);
  if (!text || !datatype) return undefined;
  const type = datatype.slice(XSD.length);
  if (type === 'date' || type === 'dateTime') {
    const m = /^(\d{4,})-(\d\d)-(\d\d)(T\d\d:\d\d:\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?$/.exec(text);
    if (!m || !isDay(m[1], m[2], m[3]) || !!m[4] !== (type === 'dateTime')) return type === 'date' ? 'The value must be a date such as 2026-01-31.' : 'The value must be a date and time such as 2026-01-31T09:30:00Z.';
  }
  const problem = valueProblem(text, datatype);
  return problem && `The value ${problem}.`;
}

export function ExactValue({ property, view, value, onChange, single }: { property: string; view: OntologyView; value: string; onChange: (v: string) => void; /** Whether a rule already keeps the property to one value. */ single: boolean }) {
  const datatype = datatypeOf(property, view);
  const problem = exactProblem(property, view, value);
  return (
    <div className="space-y-1">
      <Field label="The value it must have" hint={HINTS[datatype?.slice(XSD.length) ?? '']}>
        {isYesNo(property, view)
          ? <Select value={value} onChange={(e) => onChange(e.target.value)}><option value="">Choose one</option><option value="true">Yes (true)</option><option value="false">No (false)</option></Select>
          : <Input value={value} onChange={(e) => onChange(e.target.value)} />}
      </Field>
      {problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
      {!single && <p className="text-xs text-muted">Data must give this value, and could give others beside it. To allow no other, choose “Exactly” 1 under “How many” as well.</p>}
    </div>
  );
}

/* ---------------------------- what a number counts --------------------------- */

export function WhatCounts({ all, onChange }: { all: boolean; onChange: (all: boolean) => void }) {
  return (
    <Field label="What the number counts" hint={all ? 'Data can use no other values.' : 'Data can use other values as well. They aren’t counted. This suits a property that takes values from several code lists.'}>
      <Select value={all ? 'all' : 'these'} onChange={(e) => onChange(e.target.value === 'all')}>
        <option value="all">All its values, and each has to be one of these</option>
        <option value="these">Only the values that are one of these</option>
      </Select>
    </Field>
  );
}

/* --------------------------- properties as values ---------------------------- */

const properties = (v: OntologyView) => [...v.objectProperties, ...v.datatypeProperties, ...(v.eitherProperties ?? [])];
export const propertyChoices = (v: OntologyView) => properties(v).filter((p) => !p.deprecated).map((p) => ({ iri: p.iri }));
export function listsProperties(rule: Restriction, v: OntologyView): boolean {
  if (!rule.oneOf?.length || rule.oneOf.some((iri) => v.concepts.some((c) => c.iri === iri))) return false;
  const all = new Set(properties(v).map((p) => p.iri));
  return rule.oneOf.every((iri) => all.has(iri));
}
