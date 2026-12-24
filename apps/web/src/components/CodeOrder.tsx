import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import type { ConceptSchemeView, ConceptView } from '@concord/core/types';
import type { ChangeRequestDetail } from '@concord/shared';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { useOntology } from '../pages/ontology/Layout';
import { Reason, SaveButtons, useFormLifetime } from './CodeLists';
import { Button, InlineError, Input } from './ui';

/** The codes at one level, by the code above them ('' at the top). A code under several is shown under the first. */
type Levels = Record<string, string[]>;
function levelsOf(codes: ConceptView[]): Levels {
  const has = new Set(codes.map((c) => c.iri));
  const parent = new Map(codes.map((c) => [c.iri, c.broader.find((p) => has.has(p)) ?? '']));
  // Codes in a ring of parents have no top: they are listed there.
  for (const c of codes) for (let at = c.iri, seen = new Set<string>(); at; at = parent.get(at)!) {
    if (seen.has(at)) { parent.set(at, ''); break; }
    seen.add(at);
  }
  const out: Levels = { '': [] };
  for (const c of codes) (out[parent.get(c.iri)!] ??= []).push(c.iri);
  return out;
}
const flat = (levels: Levels, at = ''): string[] => (levels[at] ?? []).flatMap((c) => [c, ...flat(levels, c)]);

/** Proposes the order of a list's codes. Codes move among those at their own level, and take the codes under them along. */
export default function CodeOrder({ scheme, codes, onCancel, onProposed }: { scheme: ConceptSchemeView; codes: ConceptView[]; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void }) {
  const { id, label } = useOntology();
  const { ref, alive } = useFormLifetime();
  // What the form opened with: if the list's order changes meanwhile, the server says so.
  const [opened] = useState(() => ({ order: scheme.codeOrder ?? null, levels: levelsOf(codes) }));
  const [levels, setLevels] = useState(opened.levels);
  const [said, setSaid] = useState('');
  const [reason, setReason] = useState('');
  const focus = useRef<string[]>([]);
  // Moving a row can take the focus off its button or its place, and the button of the last place is off.
  useEffect(() => {
    for (const name of focus.current.splice(0)) {
      const button = [...(ref.current?.querySelectorAll<HTMLButtonElement | HTMLInputElement>('[data-move]') ?? [])].find((b) => b.dataset.move === name);
      if (button && !button.disabled) return button.focus();
    }
  }, [levels, ref]);
  const move = (parent: string, code: string, to: number, by?: 'up' | 'down' | 'place') => {
    const row = levels[parent].filter((c) => c !== code);
    const place = Math.max(0, Math.min(row.length, to));
    row.splice(place, 0, code);
    if (by === 'place') focus.current = [`place ${code}`];
    else if (by) focus.current = [`${by} ${code}`, `${by === 'up' ? 'down' : 'up'} ${code}`];
    setLevels({ ...levels, [parent]: row });
    setSaid(`${label(code)} is now ${place + 1} of ${row.length}${parent ? ` under ${label(parent)}` : ''}.`);
  };
  const order = flat(levels);
  const changed = !opened.order || order.join(' ') !== flat(opened.levels).join(' ');
  const save = useAction(async (submit: boolean, chosen: string[] | null) => {
    const cr = await api.proposeCodeListEdit(id, { ops: [{ op: 'setCodeOrder', scheme: scheme.iri, order: chosen, expect: opened.order }], reason: reason.trim() || undefined, submit });
    if (alive.current) onProposed(cr);
  });
  const rows = (parent: string) => <ol className={parent ? 'ml-5 border-l border-line pl-3' : 'divide-y divide-line'}>
    {(levels[parent] ?? []).map((code, i, all) => {
      const name = label(code);
      const put = (input: HTMLInputElement, by?: 'place') => { const to = input.valueAsNumber; if (Number.isInteger(to) && to !== i + 1) move(parent, code, to - 1, by); else input.value = String(i + 1); };
      return <li key={code} className="py-1.5">
        <div className="flex items-center gap-2 text-sm">
          <div className="w-16 shrink-0"><Input key={i} type="number" min={1} max={all.length} defaultValue={i + 1} disabled={all.length < 2} aria-label={`Place of ${name}`} data-move={`place ${code}`}
            onBlur={(e) => put(e.target)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); put(e.currentTarget, 'place'); } }} /></div>
          <span className="min-w-0 flex-1 break-words">{name}</span>
          <Button type="button" size="sm" variant="ghost" icon={ArrowUp} data-move={`up ${code}`} aria-label={`Move ${name} up`} title={`Move ${name} up`} disabled={i === 0} onClick={() => move(parent, code, i - 1, 'up')} />
          <Button type="button" size="sm" variant="ghost" icon={ArrowDown} data-move={`down ${code}`} aria-label={`Move ${name} down`} title={`Move ${name} down`} disabled={i === all.length - 1} onClick={() => move(parent, code, i + 1, 'down')} />
        </div>
        {levels[code] && rows(code)}
      </li>;
    })}
  </ol>;
  return <form ref={ref} aria-label="Change the order" className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (changed) void save.run(true, order); }}>
    <h3 className="text-base font-semibold">Order of the codes in “{label(scheme.iri)}”</h3>
    <p className="text-sm text-muted">The codes come in this order here, on the public page and in the published files. Data is checked just as before.</p>
    {rows('')}
    <p role="status" className="text-xs text-muted">{said}</p>
    <Reason value={reason} onChange={setReason} />
    <InlineError error={save.error} />
    {opened.order && <p className="text-sm"><button type="button" className="text-accent hover:underline" disabled={save.pending} onClick={() => void save.run(true, null)}>Propose going back to no chosen order</button></p>}
    <SaveButtons cancel={onCancel} save={() => void save.run(false, order)} pending={save.pending} disabled={!changed} />
  </form>;
}
