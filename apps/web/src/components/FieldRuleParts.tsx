/** What the forms for rules between properties are made of (FieldRuleForms.tsx). */
import { useId, useState } from 'react';
import type { FieldTest, OntologyView } from '@concord/core/types';
import { MAX_TEST_VALUES, namesValues, orderOf } from '@concord/core/field-rules';
import { TEXT_ANNOTATIONS } from '@concord/core/term-rules';
import { type Choice, kindOf, valueChoices, writtenProblem } from '../lib/fieldRuleChoices';
import { kindWords } from '../lib/valueKinds';
import { useOntology } from '../pages/ontology/Layout';
import { Field, Input, Select, Textarea } from './ui';

export const [LABEL, COMMENT] = [...TEXT_ANNOTATIONS];
export const ANY_TEXT_NAMES: Record<string, string> = { [LABEL]: 'Label (rdfs:label)', [COMMENT]: 'Comment (rdfs:comment)' };

/** Tick boxes, with a box to filter them when there are many. */
export function Choices({ legend, hint, choices, chosen, max, onChange }: { legend: string; hint?: string; choices: Choice[]; chosen: string[]; max: number; onChange: (values: string[]) => void }) {
  const id = useId();
  const [filter, setFilter] = useState('');
  const q = filter.trim().toLowerCase();
  const shown = choices.filter((c) => !q || `${c.text} ${c.note ?? ''}`.toLowerCase().includes(q));
  return (
    <fieldset aria-describedby={`${id}-count`}>
      <legend className="mb-1 text-sm font-medium">{legend}</legend>
      {hint && <p className="mb-1 text-xs text-muted">{hint}</p>}
      {choices.length > 15 && <Field label={`Filter: ${legend}`} className="mb-2"><Input value={filter} onChange={(e) => setFilter(e.target.value)} /></Field>}
      <div className="max-h-60 overflow-y-auto rounded-md border border-line px-3 py-1">
        {shown.map((c) => (
          <label key={c.value} className="flex min-h-9 items-start gap-2 py-1.5 text-sm">
            <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]" checked={chosen.includes(c.value)} disabled={!chosen.includes(c.value) && chosen.length >= max}
              onChange={(e) => onChange(e.target.checked ? [...chosen, c.value] : chosen.filter((x) => x !== c.value))} />
            <span className="min-w-0 break-words">{c.text}{c.note && <span className="text-muted"> ({c.note})</span>}</span>
          </label>
        ))}
        {!shown.length && <p className="py-1.5 text-sm text-muted">{choices.length ? `Nothing matches “${filter}”.` : 'There is nothing to choose from yet.'}</p>}
      </div>
      <p id={`${id}-count`} role="status" className="mt-1 text-xs text-muted">{chosen.length} chosen{chosen.length >= max ? `, which is the most a rule can have` : ''}</p>
    </fieldset>
  );
}

export function PropertySelect({ name, value, groups, text, allow, onChange }: { name: string; value: string; groups: { own: string[]; other: string[] }; text?: boolean; allow?: (iri: string) => boolean; onChange: (iri: string) => void }) {
  const { label } = useOntology();
  const option = (iri: string) => <option key={iri} value={iri} disabled={!!allow && !allow(iri) && iri !== value}>{label(iri)}</option>;
  return (
    <Field label={name}>
      <Select required value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose a property</option>
        {groups.own.length > 0 && <optgroup label="Its own properties">{groups.own.map(option)}</optgroup>}
        {groups.other.length > 0 && <optgroup label="Other properties">{groups.other.map(option)}</optgroup>}
        {text && <optgroup label="Text any thing can have">{[LABEL, COMMENT].map((iri) => <option key={iri} value={iri}>{ANY_TEXT_NAMES[iri]}</option>)}</optgroup>}
        {value && ![...groups.own, ...groups.other, ...(text ? [LABEL, COMMENT] : [])].includes(value) && option(value)}
      </Select>
    </Field>
  );
}

/** One half of a condition: a property, and what is so of it. `lines` holds the values as they are typed, one on each line. */
export type Half = { property: string; is: FieldTest['is']; ticked: string[]; lines: string; /** For a property that takes links or text: the datatype of the values when they are text. */ text?: string };
export const half = (t?: FieldTest): Half => ({ property: t?.property ?? '', is: t?.is ?? 'given', ticked: t?.values ?? [], lines: (t?.values ?? []).join('\n'), text: t?.datatype });
export function testOf(h: Half, v: OntologyView, label: (iri: string) => string): FieldTest {
  if (!namesValues(h)) return { property: h.property, is: h.is };
  const { link, datatype } = kindOf(v, h.property, h.text);
  // Ticked values are said in the order they are offered in, which for codes is their list's own.
  const choices = valueChoices(v, h.property, label, h.ticked, h.text);
  const values = choices ? choices.map((c) => c.value).filter((x) => h.ticked.includes(x)) : [...new Set(h.lines.split('\n').map((x) => x.trim()).filter(Boolean))];
  return { property: h.property, is: h.is, values, ...(!link && datatype && { datatype }) };
}

/** The values that a rule names for a property: ticked where the ontology lists them, and written where it doesn't. */
export function ValueFields({ value, test, kept, onChange }: { value: Half; test: FieldTest; kept?: Pick<FieldTest, 'property' | 'values' | 'datatype'>; onChange: (h: Half) => void }) {
  const { view, label } = useOntology();
  const v = view.data!;
  const { datatype, either } = kindOf(v, value.property, value.text);
  const choices = value.property ? valueChoices(v, value.property, label, kept?.property === value.property && (!either || kept.datatype === value.text) ? kept.values : [], value.text) : undefined;
  const problem = !choices && test.values?.map((x) => writtenProblem(x, datatype)).find((x) => x);
  const order = orderOf(datatype);
  const example = order && { date: '2026-11-04', dateTime: '2026-11-04T10:00:00', time: '09:30:00', number: '5' }[order];
  return (
    <>
      {either && (
        <Field label={`Kind of value of ${label(value.property)}`} hint="Its values can be links or text, and this rule is about one of the two.">
          <Select value={value.text ?? ''} onChange={(e) => onChange({ ...value, text: e.target.value || undefined, ticked: [], lines: '' })}>
            <option value="">Codes, or other things here</option>
            {[...new Set([...either, ...(value.text ? [value.text] : [])])].map((d) => <option key={d} value={d}>{kindWords(d, label)}</option>)}
          </Select>
        </Field>
      )}
      {value.property && (choices
        ? <Choices key={`${value.property} ${value.text ?? ''}`} legend={`Values of ${label(value.property)}`} choices={choices} chosen={value.ticked} max={MAX_TEST_VALUES} onChange={(ticked) => onChange({ ...value, ticked })} />
        : <Field label={`Values of ${label(value.property)}`} hint={`One on each line${example ? `, such as ${example}` : ', exactly as they are in the data'}.`}>
            <Textarea rows={3} dir="auto" value={value.lines} onChange={(e) => onChange({ ...value, lines: e.target.value })} />
          </Field>)}
      {problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
    </>
  );
}
