import { useId, useState } from 'react';
import type { ConceptView } from '@concord/core/types';
import { inCodeOrder } from '@concord/core/code-sort';
import { useOntology } from '../pages/ontology/Layout';
import { Field, Input } from './ui';

/** Tick boxes for choosing some of the codes (or datatypes or properties, by address) given. `chosen` can also hold some that aren't among them; those are kept. */
export function CodePicker({ legend, codes, noun = 'codes', chosen, onChange }: { legend: string; codes: (Pick<ConceptView, 'iri'> & Partial<ConceptView>)[]; noun?: 'codes' | 'datatypes' | 'properties'; chosen: string[]; onChange: (iris: string[]) => void }) {
  const { label } = useOntology();
  const id = useId();
  const [filter, setFilter] = useState('');
  const q = filter.trim().toLowerCase();
  const sorted = inCodeOrder([...codes].sort((a, b) => (a.notation ?? '').localeCompare(b.notation ?? '') || label(a.iri).localeCompare(label(b.iri))));
  const shown = sorted.filter((c) => !q || `${label(c.iri)} ${c.notation ?? ''} ${c.definition ?? ''}`.toLowerCase().includes(q));
  const count = codes.filter((c) => chosen.includes(c.iri)).length;
  return (
    <fieldset aria-describedby={`${id}-count`}>
      <legend className="mb-1 text-sm font-medium">{legend}</legend>
      {codes.length > 15 && <Field label={`Filter ${noun}`} className="mb-2"><Input value={filter} onChange={(e) => setFilter(e.target.value)} /></Field>}
      <div className="max-h-72 overflow-y-auto rounded-md border border-line px-3 py-1">
        {shown.map((c) => (
          <label key={c.iri} className="flex min-h-9 items-start gap-2 py-1.5 text-sm">
            <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]" checked={chosen.includes(c.iri)} onChange={(e) => onChange(e.target.checked ? [...chosen, c.iri] : chosen.filter((x) => x !== c.iri))} />
            <span className="min-w-0 break-words">{label(c.iri)}{c.notation && <span className="text-muted"> ({c.notation})</span>}{c.deprecated && <span className="text-muted">, deprecated</span>}</span>
          </label>
        ))}
        {!shown.length && <p className="py-1.5 text-sm text-muted">{codes.length ? `No ${noun} match “${filter}”.` : `No ${noun} to choose from.`}</p>}
      </div>
      <p id={`${id}-count`} role="status" className="mt-1 text-xs text-muted">{count} of {codes.length} chosen</p>
    </fieldset>
  );
}
