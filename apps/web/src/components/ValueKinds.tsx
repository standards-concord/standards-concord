import { useRef } from 'react';
import { Plus, X } from 'lucide-react';
import { DATATYPE_NAMES } from '../lib/format';
import { ANY_LINK, ANY_TEXT, isTextKind, kindWords } from '../lib/valueKinds';
import { useOntology } from '../pages/ontology/Layout';
import { Button, Select } from './ui';

/** What a property that takes links or text starts with: a link to anything, or plain text. */
export const FIRST_KINDS = [ANY_LINK, 'http://www.w3.org/2001/XMLSchema#string'];
/** The most kinds one choice can have (packages/core, changes.ts). */
const MAX_KINDS = 20;

/** The options for one kind of value. `only` leaves out the links or the text, and `lists` adds the code lists. */
export function KindOptions({ only, lists }: { only?: 'links' | 'text'; lists?: boolean }) {
  const { view, label } = useOntology();
  const v = view.data!;
  const options = <T extends { iri: string }>(terms: T[]) => [...terms].sort((a, b) => label(a.iri).localeCompare(label(b.iri))).map((t) => <option key={t.iri} value={t.iri}>{label(t.iri)}</option>);
  return (
    <>
      {only !== 'text' && <optgroup label="Links"><option value={ANY_LINK}>A link to anything</option>{options(v.classes)}</optgroup>}
      {only !== 'text' && lists && v.conceptSchemes.length > 0 && <optgroup label="Codes from the list">{options(v.conceptSchemes)}</optgroup>}
      {only !== 'links' && (
        <optgroup label="Text, numbers and dates">
          <option value={ANY_TEXT}>Any text, number or date</option>
          {options(v.datatypes ?? [])}
          {Object.entries(DATATYPE_NAMES).filter(([iri]) => iri !== ANY_TEXT).map(([iri, name]) => <option key={iri} value={iri}>{name}</option>)}
        </optgroup>
      )}
    </>
  );
}

/** Picks the kinds that a value can be any one of, one list for each. */
export function KindPicker({ legend, value, onChange, lists }: { legend: string; value: string[]; onChange: (v: string[]) => void; lists?: boolean }) {
  const { label } = useOntology();
  const box = useRef<HTMLFieldSetElement>(null);
  return (
    <fieldset ref={box} className="space-y-2">
      <legend className="mb-1 text-sm font-medium">{legend}</legend>
      {value.map((kind, i) => (
        <div key={i} className="flex items-center gap-2">
          <span className="w-5 shrink-0 text-sm text-muted" aria-hidden>{i ? 'or' : ''}</span>
          <Select aria-label={`Kind of value ${i + 1}`} value={kind} onChange={(e) => onChange(value.map((k, j) => (j === i ? e.target.value : k)))}>
            <KindOptions lists={lists} />
          </Select>
          {value.length > 2 && <Button type="button" size="sm" variant="ghost" icon={X} aria-label={`Remove ${kindWords(kind, label)}`} onClick={() => {
            onChange(value.filter((_, j) => j !== i));
            // Its own button goes with it.
            box.current?.querySelectorAll('select')[Math.max(0, i - 1)]?.focus();
          }}>Remove</Button>}
        </div>
      ))}
      {value.length < MAX_KINDS && <Button type="button" size="sm" variant="ghost" icon={Plus} onClick={() => onChange([...value, 'http://www.w3.org/2001/XMLSchema#date'])}>Add another kind</Button>}
    </fieldset>
  );
}

/** Why a choice of kinds can't be used yet, or undefined when it can. */
export function useKindsProblem(kinds: string[], both: boolean): string | undefined {
  const { view } = useOntology();
  if (new Set(kinds).size < kinds.length) return 'The same kind is there twice. Choose another, or remove one.';
  const text = kinds.filter((k) => isTextKind(k, view.data)).length;
  if (both && (!text || text === kinds.length)) return text ? 'All of these are text, numbers or dates. Choose something to link to as well.' : 'All of these are links. Choose some kind of text as well.';
}
