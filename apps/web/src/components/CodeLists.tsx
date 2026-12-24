import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { ArrowUpDown, Plus, X } from 'lucide-react';
import type { ConceptView, ConceptSchemeView, PropertyView } from '@concord/core/types';
import { inCodeOrder } from '@concord/core/code-sort';
import { isValidLocalName } from '@concord/core/names';
import type { ChangeRequestDetail, CodeListEditOp, ConceptAnnotations, OntologyView } from '@concord/shared';
import { api, ApiError } from '../api';
import { useAction } from '../lib/hooks';
import { useSession } from '../lib/session';
import { codeListNamespace, derivedCodeName } from '../lib/codeLists';
import { allTerms } from '../lib/ontology';
import { compactIri } from '../lib/format';
import { useOntology } from '../pages/ontology/Layout';
import { Badge, Button, Card, Field, InlineError, Input, Select, Textarea, cx } from './ui';
import { Disclosure } from './Disclosure';
import { CodePicker } from './CodePicker';
import { LevelBadge } from './badges';
import { ProposedEditNotice, useOpenRequestsFor } from './TermEdit';
import { ChangedMark, DefinitionMeaning, ListEditor, useEditRefresh } from './TermEditShared';

const CodeOrder = lazy(() => import('./CodeOrder'));

type Row = { key: number; label: string; definition: string; notation: string; localName?: string; parent: string; /** The code is a term another vocabulary defines, at this address. */ existing?: boolean; iri?: string; };
const blankRow = (key: number): Row => ({ key, label: '', definition: '', notation: '', parent: '' });
const local = (row: Row) => row.localName ?? derivedCodeName(row.label);
const addressOf = (row: Row, namespace: string) => row.existing ? (row.iri ?? '').trim() : namespace + local(row);
function rowError(row: Row, rows: Row[], namespace: string, view: OntologyView, reserved: string[]) {
  const others = rows.filter((x) => x.key !== row.key);
  if (!row.existing) return localError(local(row), false, namespace, view, [...reserved, ...others.filter((x) => !x.existing).map(local)]);
  const iri = (row.iri ?? '').trim();
  if (!/^(https?:\/\/|urn:)[^\s<>"{}|\\^`]+$/i.test(iri)) return 'Use the full address, such as https://schema.org/EventCancelled.';
  if (iri.startsWith(namespace)) return 'This address belongs to this ontology. Create a new code instead.';
  if (allTerms(view).some((t) => t.iri === iri) || others.some((x) => addressOf(x, namespace) === iri)) return 'This ontology already uses this address. To put one of its codes in another list too, use “Add codes from another list” on that list.';
}
export function localError(name: string, scheme: boolean, namespace: string, view: OntologyView, otherNames: string[]) {
  if (!isValidLocalName(name, scheme ? 'class' : 'individual')) return scheme ? 'Use UpperCamelCase letters and digits, starting with a capital letter.' : 'Use letters, digits and hyphens, starting with a letter or digit.';
  if (allTerms(view).some((t) => t.iri === namespace + name) || otherNames.includes(name)) return 'This IRI is already used. Choose another local name.';
}
export function LocalName({ name, onChange, error, namespace }: { name: string; onChange: (s: string) => void; error?: string; namespace: string; }) {
  const { view } = useOntology();
  const [editing, setEditing] = useState(false);
  return <div className="space-y-1 text-xs text-muted">
    <p>IRI: {compactIri(namespace + name, view.data?.prefixes)} <button type="button" className="ml-2 text-accent hover:underline" onClick={() => setEditing(!editing)}>{editing ? 'Done' : 'Edit'}</button></p>
    {editing && <Field label="IRI local name"><Input value={name} aria-invalid={!!error} onChange={(e) => onChange(e.target.value)} /></Field>}
    {error && <p className="text-danger">{error}</p>}
  </div>;
}
function NewCodeRows({ rows, setRows, codes, namespace, view, reserved = [] }: { rows: Row[]; setRows: (r: Row[]) => void; codes: ConceptView[]; namespace: string; view: OntologyView; reserved?: string[]; }) {
  const counter = useRef(1);
  return <div className="space-y-4">
    {rows.map((r, i) => {
      const set = (v: Partial<Row>) => setRows(rows.map((x) => x.key === r.key ? { ...x, ...v } : x));
      const error = rowError(r, rows, namespace, view, reserved);
      const duplicate = !!r.notation.trim() && [...codes.map((c) => c.notation), ...rows.filter((x) => x.key !== r.key).map((x) => x.notation.trim())].includes(r.notation.trim());
      return <fieldset key={r.key} className="space-y-3 border-t border-line pt-3">
        <legend className="sr-only">New code {i + 1}</legend>
        <div className="flex items-center justify-between gap-2">
          <span aria-hidden className="text-sm font-medium">New code {i + 1}</span>
          {rows.length > 1 && <Button type="button" size="sm" variant="ghost" icon={X} aria-label={`Remove new code ${i + 1}`} title={`Remove new code ${i + 1}`} onClick={() => setRows(rows.filter((x) => x.key !== r.key).map((x) => x.parent === `new:${r.key}` ? { ...x, parent: '' } : x))} />}
        </div>
        <div className="grid gap-3 sm:grid-cols-[1fr_10rem]">
          <Field label="Label"><Input required value={r.label} onChange={(e) => set({ label: e.target.value })} /></Field>
          <Field label="Code (optional)"><Input value={r.notation} aria-invalid={duplicate} placeholder="e.g. GARD" onChange={(e) => set({ notation: e.target.value })} /></Field>
        </div>
        {duplicate && <p className="text-xs text-danger">This code is already used in the list.</p>}
        <Field label="Definition"><Textarea required rows={2} value={r.definition} onChange={(e) => set({ definition: e.target.value })} /></Field>
        <div className="grid gap-3 sm:grid-cols-2 sm:items-start">
          <Field label="Parent"><Select value={r.parent} onChange={(e) => set({ parent: e.target.value })}>
            <option value="">Top level</option>
            {codes.map((c) => <option key={c.iri} value={c.iri}>{c.label ?? c.iri}</option>)}
            {rows.slice(0, i).map((x) => <option key={x.key} value={`new:${x.key}`}>{x.label || `New code ${rows.indexOf(x) + 1}`}</option>)}
          </Select></Field>
          <div className={cx('space-y-1', !r.existing && 'sm:pt-7')}>
            {r.existing ? <>
              <Field label="Address of the term"><Input required value={r.iri ?? ''} aria-invalid={!!r.iri && !!error} aria-describedby={r.iri && error ? `code-address-error-${r.key}` : undefined} placeholder="https://schema.org/EventCancelled" onChange={(e) => set({ iri: e.target.value })} /></Field>
              {r.iri && error && <p id={`code-address-error-${r.key}`} className="text-xs text-danger">{error}</p>}
            </> : <LocalName name={local(r)} onChange={(localName) => set({ localName })} error={r.label ? error : undefined} namespace={namespace} />}
            {/* One button for both ways, so it keeps the keyboard focus. */}
            <button type="button" className="text-left text-xs text-accent hover:underline" onClick={() => set({ existing: !r.existing })}>{r.existing ? 'Create a new code instead' : 'Use a term another vocabulary defines'}</button>
          </div>
        </div>
      </fieldset>;
    })}
    <Button type="button" size="sm" variant="ghost" icon={Plus} disabled={rows.length >= 48} onClick={() => setRows([...rows, blankRow(counter.current++)])}>Add another code</Button>
  </div>;
}
export function SaveButtons({ cancel, save, pending, disabled }: { cancel: () => void; save: () => void; pending: boolean; disabled: boolean; }) {
  return <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-3">
    <Button type="button" variant="ghost" onClick={cancel} disabled={pending}>Cancel</Button>
    <Button type="button" variant="secondary" onClick={save} disabled={disabled || pending}>Save as draft</Button>
    <Button type="submit" variant="primary" loading={pending} disabled={disabled}>Propose change</Button>
  </div>;
}
export function Reason({ value, onChange }: { value: string; onChange: (v: string) => void; }) {
  return <Field label="Why this change? (optional)" hint="Shown to reviewers with the change request."><Textarea rows={2} value={value} onChange={(e) => onChange(e.target.value)} /></Field>;
}
export function useFormLifetime() {
  const ref = useRef<HTMLFormElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    (ref.current?.querySelector<HTMLElement>('input') ?? ref.current?.querySelector<HTMLElement>('select, textarea'))?.focus();
    return () => { alive.current = false; };
  }, []);
  return { ref, alive };
}

/** Where a property takes its values from a list. A property of another vocabulary is limited on one class only: a rule on the property itself would be a claim about everyone's data. */
type Use = { property: string; onClass: string; };
const noUse: Use = { property: '', onClass: '' };
const useReady = (u: Use, v: OntologyView) => !!u.property && (!!u.onClass || u.property.startsWith(codeListNamespace(v)));
const useOp = (u: Use, scheme: string): CodeListEditOp => ({ op: 'setCodeList', property: u.property, scheme, onClass: u.onClass || undefined });
function UseFields({ use, scheme, onChange, properties, propertyLabel, placeholder, hint }: { use: Use; scheme?: string; onChange: (u: Use) => void; properties: PropertyView[]; propertyLabel: string; placeholder: string; hint?: string; }) {
  const { view, label } = useOntology();
  const v = view.data!;
  const foreign = !!use.property && !use.property.startsWith(codeListNamespace(v));
  const classes = [...v.classes].filter((k) => !k.deprecated).sort((a, b) => label(a.iri).localeCompare(label(b.iri)));
  const choose = (property: string) => {
    // The class that already says something about this property is almost always the one meant.
    const using = property.startsWith(codeListNamespace(v)) ? [] : classes.filter((k) => k.restrictions.some((r) => r.property === property));
    onChange({ property, onClass: using.length === 1 ? using[0].iri : '' });
  };
  // What the choice would replace or combine with, so nobody drops another list without knowing.
  const lists = new Set((v.conceptSchemes ?? []).map((s) => s.iri));
  const everywhere = v.objectProperties.find((p) => p.iri === use.property)?.codeList;
  const here = v.classes.find((k) => k.iri === use.onClass)?.restrictions.find((r) => r.kind === 'only' && !r.strength && r.property === use.property && r.filler && lists.has(r.filler))?.filler;
  const some = v.classes.find((k) => k.iri === use.onClass)?.restrictions.find((r) => r.kind === 'only' && !r.strength && r.property === use.property && r.oneOf)?.oneOf;
  // Classes above it that have a list of their own for this property: their rules hold for it too.
  const above = new Set(use.onClass ? [use.onClass] : []);
  for (const c of above) for (const s of v.classes.find((k) => k.iri === c)?.superClasses ?? []) above.add(s);
  const inherited = v.classes.filter((k) => k.iri !== use.onClass && above.has(k.iri)).flatMap((k) => k.restrictions).find((r) => r.kind === 'only' && !r.strength && r.property === use.property && r.filler && r.filler !== scheme && lists.has(r.filler))?.filler;
  const typed = v.classes.filter((k) => above.has(k.iri)).flatMap((k) => k.restrictions).find((r) => r.kind === 'only' && !r.strength && r.property === use.property && r.filler && !lists.has(r.filler) && r.filler !== 'http://www.w3.org/2002/07/owl#Thing')?.filler;
  const effect = !use.property ? '' : use.onClass
    ? here && here === scheme ? 'It already uses this list there.' : here ? `This replaces “${label(here)}” there.` : everywhere ? `This property already uses “${label(everywhere)}” everywhere, so only codes in both lists would be allowed.` : inherited ? `A broader class already uses “${label(inherited)}” for it, so only codes in both lists would be allowed.` : ''
    : everywhere ? `This replaces “${label(everywhere)}”.` : '';
  return <>
    <Field label={propertyLabel} hint={hint} className="min-w-56 flex-1"><Select value={use.property} onChange={(e) => choose(e.target.value)}><option value="">{placeholder}</option>{properties.map((p) => <option key={p.iri} value={p.iri}>{p.label ?? p.iri}</option>)}</Select></Field>
    {use.property && <Field label="On" hint={foreign ? 'This property belongs to another vocabulary, so choose the class whose records use the list.' : undefined} className="min-w-56 flex-1"><Select required={foreign} value={use.onClass} onChange={(e) => onChange({ ...use, onClass: e.target.value })}><option value="">{foreign ? 'Choose a class' : 'Everything that has this property'}</option>{classes.map((k) => <option key={k.iri} value={k.iri}>{label(k.iri)}</option>)}</Select></Field>}
    {effect && <p role="status" className="w-full text-sm">{effect}</p>}
    {some && <p className="w-full text-sm">A rule there already allows only {some.map((c) => `“${label(c)}”`).join(', ')}, so only those of them that are in this list would be allowed.</p>}
    {typed && <p className="w-full text-sm">That class already says these values are of the class “{label(typed)}”, so data would have to say that of each code as well.</p>}
  </>;
}

export function ProposeCodesForm({ scheme, onCancel, onProposed }: { scheme?: ConceptSchemeView; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void; }) {
  const { id, view } = useOntology();
  const v = view.data!;
  const namespace = codeListNamespace(v);
  const [name, setName] = useState('');
  const [definition, setDefinition] = useState('');
  const [customName, setCustomName] = useState<string>();
  const schemeName = customName ?? derivedCodeName(name, true);
  const schemeIri = scheme?.iri ?? namespace + schemeName;
  const codes = (v.concepts ?? []).filter((c) => c.inScheme.includes(schemeIri));
  const [use, setUse] = useState<Use>(noUse);
  const [rows, setRows] = useState<Row[]>([blankRow(0)]);
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const error = !scheme ? localError(schemeName, true, namespace, v, rows.filter((r) => !r.existing).map(local)) : undefined;
  const notations = [...codes.map((c) => c.notation), ...rows.map((r) => r.notation.trim())].filter(Boolean);
  const valid = (!use.property || useReady(use, v)) && (scheme || (name.trim() && definition.trim() && !error)) && rows.length > 0 && rows.every((r) => r.label.trim() && r.definition.trim() && !rowError(r, rows, namespace, v, !scheme ? [schemeName] : [])) && new Set(notations).size === notations.length;
  const save = useAction(async (submit: boolean) => {
    const ops: CodeListEditOp[] = [];
    if (!scheme) ops.push({ op: 'addConceptScheme', localName: schemeName, label: name.trim(), definition: definition.trim() });
    for (const r of rows) {
      const parent = r.parent.startsWith('new:') ? addressOf(rows.find((x) => `new:${x.key}` === r.parent)!, namespace) : r.parent;
      const code = { label: r.label.trim(), definition: r.definition.trim(), notation: r.notation.trim() || undefined, scheme: schemeIri, broader: parent || undefined };
      ops.push(r.existing ? { op: 'reuseConcept', iri: addressOf(r, namespace), ...code } : { op: 'addConcept', localName: local(r), ...code });
    }
    if (use.property) ops.push(useOp(use, schemeIri));
    const cr = await api.proposeCodeListEdit(id, { ops, reason: reason.trim() || undefined, submit });
    if (alive.current) onProposed(cr);
  });
  return <form ref={ref} aria-label={scheme ? 'Propose codes' : 'New code list'} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) void save.run(true); }}>
    {scheme ? <h3 className="text-base font-semibold">Propose codes for “{scheme.label}”</h3> : <h2 className="text-lg font-semibold">New code list</h2>}
    <p className="text-sm text-muted">Your edit is proposed as a change request; the published ontology and the working draft stay as they are until it is approved and merged.</p>
    {!scheme && <>
      <Field label="Name"><Input required value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Definition"><Textarea required rows={3} value={definition} onChange={(e) => setDefinition(e.target.value)} /></Field>
      <LocalName name={schemeName} onChange={setCustomName} error={name ? error : undefined} namespace={namespace} />
      <UseFields use={use} onChange={setUse} properties={v.objectProperties} propertyLabel="Use for property" placeholder="Choose later" hint="Data that already uses this property with other values would stop passing the checks, so this makes the change major." />
    </>}
    <NewCodeRows rows={rows} setRows={setRows} codes={codes} namespace={namespace} view={v} reserved={!scheme ? [schemeName] : []} />
    {!rows.length && <p className="text-sm text-danger">Add at least one code.</p>}
    <Reason value={reason} onChange={setReason} />
    <InlineError error={save.error} />
    <SaveButtons cancel={onCancel} save={() => void save.run(false)} pending={save.pending} disabled={!valid} />
  </form>;
}

export function NewCodeListPanel({ onCancel }: { onCancel: () => void; }) {
  const { session } = useSession();
  const [proposed, setProposed] = useState<ChangeRequestDetail>();
  if (!session?.user) return <Card className="p-5"><p>Sign in to propose a code list.</p></Card>;
  return <Card className="p-5">{proposed ? <ProposedEditNotice cr={proposed} onDismiss={onCancel} /> : <ProposeCodesForm onCancel={onCancel} onProposed={setProposed} />}</Card>;
}

export function CodeListContents({ scheme, onSelect, onProposed, refreshKey }: { refreshKey?: string; scheme: ConceptSchemeView; onSelect: (iri: string) => void; onProposed: (c: ChangeRequestDetail) => void; }) {
  const { id, view, label } = useOntology();
  const { session } = useSession();
  const { alive } = useFormLifetime();
  const [adding, setAdding] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [ordering, setOrdering] = useState(false);
  const orderButton = useId();
  const refocusOrder = useRef(false);
  useEffect(() => {
    if (!ordering && refocusOrder.current) document.getElementById(orderButton)?.focus();
    refocusOrder.current = false;
  }, [ordering, orderButton]);
  const [using, setUsing] = useState(false);
  const [use, setUse] = useState<Use>(noUse);
  const [filter, setFilter] = useState('');
  const others = useOpenRequestsFor(id, scheme.iri, refreshKey);
  const codes = inCodeOrder((view.data!.concepts ?? []).filter((c) => c.inScheme.includes(scheme.iri)).sort((a, b) => (a.notation ?? '').localeCompare(b.notation ?? '') || label(a.iri).localeCompare(label(b.iri))));
  const properties = view.data!.objectProperties.filter((p) => p.codeList === scheme.iri);
  const onClasses = view.data!.classes.flatMap((k) => k.restrictions.filter((r) => r.kind === 'only' && !r.strength && r.filler === scheme.iri).map((r) => ({ property: r.property, onClass: k.iri })));
  const available = view.data!.objectProperties.filter((p) => p.codeList !== scheme.iri);
  const held = new Set(codes.map((c) => c.iri));
  // Rules that allow some of its codes only.
  const partly = view.data!.classes.flatMap((k) => k.restrictions.filter((r) => r.kind === 'only' && !r.strength && r.oneOf?.some((c) => held.has(c))).map((r) => ({ property: r.property, onClass: k.iri, some: true })));
  const uses: (Use & { some?: boolean })[] = [...properties.map((p) => ({ property: p.iri, onClass: '' })), ...onClasses, ...partly];
  const elsewhere = (view.data!.concepts ?? []).some((c) => !held.has(c.iri) && !c.deprecated && c.inScheme.length > 0);
  const link = (iri: string) => <button type="button" className="text-left text-accent hover:underline" onClick={() => onSelect(iri)}>{label(iri)}</button>;
  const saveUse = useAction(async () => { const cr = await api.proposeCodeListEdit(id, { ops: [useOp(use, scheme.iri)], submit: true }); if (alive.current) { setUsing(false); setUse(noUse); onProposed(cr); } });
  const q = filter.trim().toLowerCase();
  const matches = new Set(codes.filter((c) => !q || `${c.label} ${c.notation ?? ''} ${c.definition ?? ''}`.toLowerCase().includes(q)).map((c) => c.iri));
  // Retain ancestors so filtering doesn't lose the hierarchy.
  const show = new Set(matches);
  const byIri = new Map(codes.map((c) => [c.iri, c]));
  const includeParents = (iri: string) => { for (const p of byIri.get(iri)?.broader ?? []) if (!show.has(p)) { show.add(p); includeParents(p); } };
  for (const iri of matches) includeParents(iri);
  const seen = new Set<string>();
  const tree = (items: ConceptView[], root = false) => !root && !items.some((c) => show.has(c.iri) && !seen.has(c.iri)) ? null : <ul aria-label={root ? `Codes in ${scheme.label ?? label(scheme.iri)}` : undefined} className={root ? 'space-y-2' : 'mt-2 ml-5 space-y-2 border-l border-line pl-3'}>
    {items.filter((c) => show.has(c.iri) && !seen.has(c.iri)).map((c) => {
      seen.add(c.iri);
      return <li key={c.iri}><div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        {c.notation && <span className="text-sm text-muted tabular-nums">{c.notation}</span>}
        <button type="button" className={cx('text-left text-sm text-accent hover:underline', c.deprecated && 'line-through')} onClick={() => onSelect(c.iri)}>{label(c.iri)}</button>
        {c.deprecated && <Badge tone="warn">Deprecated</Badge>}
        {c.definition && <span className="min-w-0 flex-1 truncate text-sm text-muted" title={c.definition}>{c.definition.split('\n')[0]}</span>}
      </div>{tree(codes.filter((x) => x.broader.includes(c.iri)))}</li>;
    })}
  </ul>;
  return <>
    {/* Same layout as the always-visible rows on other terms' panels. */}
    <dl className="border-t border-line">
      <div className="grid gap-1 py-2.5 sm:grid-cols-[160px_1fr] sm:items-baseline sm:gap-4">
        <dt className="text-xs font-medium text-muted">Values for</dt>
        <dd className="text-sm">
          <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            {uses.length ? uses.map((u, i) => <span key={u.property + u.onClass + (u.some ? ' some' : '')}>{link(u.property)}{u.onClass && <span className="text-muted"> on {link(u.onClass)}</span>}{u.some && <span className="text-muted"> (some codes)</span>}{i < uses.length - 1 && <span className="text-muted">,</span>}</span>) : <span className="text-muted">No property uses this list yet.</span>}
            {session?.user && !using && available.length > 0 && <Button size="sm" variant="ghost" icon={Plus} onClick={() => setUsing(true)}>Use for a property</Button>}
          </span>
          {using && <form aria-label="Use for a property" className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (useReady(use, view.data!)) void saveUse.run(); }}>
            <UseFields use={use} scheme={scheme.iri} onChange={setUse} properties={available} propertyLabel="Property" placeholder="Choose a property" />
            <Button type="button" variant="ghost" onClick={() => setUsing(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={!useReady(use, view.data!)} loading={saveUse.pending}>Propose change</Button>
            <p className="w-full text-xs text-muted">Data that already uses this property with other values would stop passing the checks, so this is reviewed as a major change.</p>
            <InlineError error={saveUse.error} />
          </form>}
        </dd>
      </div>
    </dl>
    <Disclosure title="Codes" summary={codes.length} defaultOpen className="border-t border-line pt-3" heading={3}>
      {codes.length > 15 && <Field label="Filter codes"><Input value={filter} onChange={(e) => setFilter(e.target.value)} /></Field>}
      {tree(codes.filter((c) => !c.broader.some((p) => byIri.has(p))), true)}
      {!codes.length && <p className="text-sm text-muted">No codes yet.</p>}
      {q && !matches.size && <p className="text-sm text-muted">No codes match “{filter}”.</p>}
      {scheme.codeOrder && codes.length > 1 && <p className="mt-3 text-xs text-muted">In the order this list’s editors chose.</p>}
      {session?.user && !adding && !sharing && !ordering && <div className="mt-3 flex flex-wrap gap-1">
        <Button variant="ghost" size="sm" icon={Plus} onClick={() => setAdding(true)}>Propose codes</Button>
        {elsewhere && <Button variant="ghost" size="sm" icon={Plus} onClick={() => setSharing(true)}>Add codes from another list</Button>}
        {codes.length > 1 && <Button id={orderButton} variant="ghost" size="sm" icon={ArrowUpDown} onClick={() => setOrdering(true)}>Change the order</Button>}
      </div>}
      {ordering && <div className="mt-4"><Suspense fallback={<p role="status" className="text-sm text-muted">Loading…</p>}><CodeOrder scheme={scheme} codes={codes} onCancel={() => { refocusOrder.current = true; setOrdering(false); }} onProposed={(cr) => { setOrdering(false); onProposed(cr); }} /></Suspense></div>}
      {sharing && <div className="mt-4"><ShareCodesForm scheme={scheme} onCancel={() => setSharing(false)} onProposed={(cr) => { setSharing(false); onProposed(cr); }} /></div>}
      {adding && <div className="mt-4"><ProposeCodesForm scheme={scheme} onCancel={() => setAdding(false)} onProposed={(cr) => { setAdding(false); onProposed(cr); }} /></div>}
    </Disclosure>
    {others.length > 0 && <div className="mt-4 text-sm"><p className="font-medium">Proposed changes waiting:</p><ul className="mt-1 space-y-1">{others.map((c) => <li key={c.id}><Link className="text-accent hover:underline" to={`/o/${id}/changes/${c.id}`}>#{c.number} {c.title}</Link></li>)}</ul></div>}
  </>;
}

/** Proposes putting codes of other lists in this one too. */
function ShareCodesForm({ scheme, onCancel, onProposed }: { scheme: ConceptSchemeView; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void; }) {
  const { id, view, label } = useOntology();
  const v = view.data!;
  const [chosen, setChosen] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const free = (v.concepts ?? []).filter((c) => !c.deprecated && !c.inScheme.includes(scheme.iri));
  const lists = v.conceptSchemes.filter((s) => free.some((c) => c.inScheme.includes(s.iri))).sort((a, b) => label(a.iri).localeCompare(label(b.iri)));
  const [from, setFrom] = useState(lists.length === 1 ? lists[0].iri : '');
  const valid = chosen.length > 0 && chosen.length <= 50;
  const save = useAction(async (submit: boolean) => {
    const cr = await api.proposeCodeListEdit(id, { ops: chosen.map((iri) => ({ op: 'addConceptToScheme', iri, scheme: scheme.iri })), reason: reason.trim() || undefined, submit });
    if (alive.current) onProposed(cr);
  });
  return <form ref={ref} aria-label="Add codes from another list" className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) void save.run(true); }}>
    <h3 className="text-base font-semibold">Add codes from another list to “{label(scheme.iri)}”</h3>
    <p className="text-sm text-muted">The codes stay in the lists they’re in now. Changing a code’s label or definition changes it in every list.</p>
    <Field label="From the list"><Select required value={from} onChange={(e) => { setFrom(e.target.value); setChosen([]); }}>
      <option value="">Choose a code list</option>
      {lists.map((s) => <option key={s.iri} value={s.iri}>{label(s.iri)}</option>)}
    </Select></Field>
    {from && <CodePicker key={from} legend="Codes to add" codes={free.filter((c) => c.inScheme.includes(from))} chosen={chosen} onChange={setChosen} />}
    {chosen.length > 50 && <p className="text-sm text-danger">Add at most 50 codes at a time.</p>}
    <Reason value={reason} onChange={setReason} />
    <InlineError error={save.error} />
    <SaveButtons cancel={onCancel} save={() => void save.run(false)} pending={save.pending} disabled={!valid} />
  </form>;
}

type EditValues = { label: string; definition: string; notation: string; parent: string; lists: string[]; altLabels: string[]; examples: string[]; editorialNote: string; };
const editValues = (t: ConceptView | ConceptSchemeView): EditValues => ({ label: t.label ?? '', definition: t.definition ?? '', notation: t.kind === 'concept' ? t.notation ?? '' : '', parent: t.kind === 'concept' ? t.broader[0] ?? '' : '', lists: t.kind === 'concept' ? t.inScheme : [], altLabels: t.altLabels ?? [], examples: t.examples ?? [], editorialNote: t.editorialNote ?? '' });
const clean = (v: string | string[]) => Array.isArray(v) ? [...new Set(v.map((s) => s.trim()).filter(Boolean))] : v.trim();
const same = (f: keyof EditValues, a: EditValues, b: EditValues) => { const x = clean(a[f]), y = clean(b[f]); return Array.isArray(x) && Array.isArray(y) ? JSON.stringify([...x].sort()) === JSON.stringify([...y].sort()) : x === y; };
const editLabels: Record<keyof EditValues, string> = { label: 'Label', definition: 'Definition', notation: 'Code', parent: 'Parent', lists: 'Code lists', altLabels: 'Also known as', examples: 'Examples', editorialNote: 'Editorial note' };
const annotationFields = ['label', 'definition', 'notation', 'altLabels', 'examples', 'editorialNote'] as const;
export function CodeEditForm({ term, onCancel, onProposed }: { term: ConceptView | ConceptSchemeView; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void; }) {
  const { id, view, label } = useOntology();
  const isCode = term.kind === 'concept';
  const fields: (keyof EditValues)[] = isCode ? [...annotationFields, 'parent', 'lists'] : ['label', 'definition', 'altLabels', 'editorialNote'];
  const [baseline, setBaseline] = useState(() => editValues(term));
  const [entered, setForm] = useState(() => editValues(term));
  const [intent, setIntent] = useState<'same-meaning' | 'new-meaning'>();
  const [reason, setReason] = useState('');
  const [deprecating, setDeprecating] = useState(false);
  const [deprecationReason, setDeprecationReason] = useState('');
  const [replacement, setReplacement] = useState('');
  const [refreshed, setRefreshed] = useState<{ theirs: (keyof EditValues)[]; unresolved: (keyof EditValues)[]; }>();
  const { ref, alive } = useFormLifetime();
  const lists = (view.data!.conceptSchemes ?? []).filter((s) => !s.deprecated || baseline.lists.includes(s.iri)).sort((a, b) => label(a.iri).localeCompare(label(b.iri)));
  const listsOf = (iri: string) => (view.data!.concepts ?? []).find((c) => c.iri === iri)?.inScheme ?? [];
  // With several parents the form changes the first, and only in its own list.
  const parentList = isCode && term.broader.length > 1 ? listsOf(baseline.parent).find((s) => baseline.lists.includes(s)) : undefined;
  // A code can't be under one that is in none of its lists.
  const form = { ...entered, parent: baseline.lists.every((s) => entered.lists.includes(s)) || listsOf(entered.parent).some((s) => entered.lists.includes(s)) ? entered.parent : '' };
  const changed = fields.filter((f) => !same(f, form, baseline));
  // A new parent takes over only in the lists it is in, so the old one can keep its place in another.
  const parentLists = isCode && baseline.parent ? listsOf(baseline.parent).filter((s) => baseline.lists.includes(s) && form.lists.includes(s)) : [];
  // The move is made while the code is in its old lists and its new ones.
  const during = new Set([...baseline.lists, ...form.lists]);
  const share = listsOf(baseline.parent).some((s) => during.has(s) && listsOf(form.parent).includes(s));
  const staysIn = form.parent && form.parent !== baseline.parent && !share ? parentLists[0] : undefined;
  const rewords = changed.includes('definition') && !!baseline.definition && !!form.definition.trim();
  const valid = (changed.length > 0 || deprecating) && form.label.trim() && (!isCode || form.lists.length > 0) && (!rewords || intent) && (!deprecating || deprecationReason.trim()) && !refreshed?.unresolved.length;
  const codes = isCode ? (view.data!.concepts ?? []).filter((c) => c.inScheme.some((s) => form.lists.includes(s))) : [];
  const parents = parentList && form.lists.includes(parentList) ? codes.filter((c) => c.inScheme.includes(parentList)) : codes;
  // What replaces a code has to be in every list the code is in.
  const replacements = codes.filter((c) => c.iri !== term.iri && form.lists.every((s) => c.inScheme.includes(s)));
  const excluded = new Set([term.iri]);
  const descendants = (iri: string) => { for (const c of codes) if (c.broader.includes(iri) && !excluded.has(c.iri)) { excluded.add(c.iri); descendants(c.iri); } };
  descendants(term.iri);
  const save = useAction(async (submit: boolean) => {
    const set: ConceptAnnotations = {}, previous: ConceptAnnotations = {};
    for (const f of annotationFields) if (changed.includes(f)) { Object.assign(set, { [f]: clean(form[f]) }); Object.assign(previous, { [f]: baseline[f] }); }
    const ops: CodeListEditOp[] = [];
    if (Object.keys(set).length) ops.push({ op: 'updateConcept', iri: term.iri, set, previous, definitionIntent: rewords ? intent : undefined });
    for (const scheme of form.lists) if (!baseline.lists.includes(scheme)) ops.push({ op: 'addConceptToScheme', iri: term.iri, scheme });
    if (changed.includes('parent')) ops.push({ op: 'moveConcept', iri: term.iri, broader: form.parent || null, scheme: parentList, previous: { broader: baseline.parent || null } });
    for (const scheme of baseline.lists) if (!form.lists.includes(scheme)) ops.push({ op: 'removeConceptFromScheme', iri: term.iri, scheme });
    if (deprecating) ops.push({ op: 'deprecateConcept', iri: term.iri, reason: deprecationReason.trim(), replacedBy: replacement || undefined });
    const cr = await api.proposeCodeListEdit(id, { ops, submit, reason: reason.trim() || undefined });
    if (alive.current) onProposed(cr);
  });
  const loadLatest = useEditRefresh({
    form, baseline, fields, same, alive, fetchLatest: async () => {
      const latest = await api.term(id, term.iri);
      if (latest.kind !== 'concept' && latest.kind !== 'conceptScheme') throw new Error('This code or code list is no longer available.');
      return editValues(latest);
    }, apply: (latest, next, theirs, unresolved) => { setBaseline(latest); setForm(next); setRefreshed({ theirs, unresolved }); save.clearError(); }
  });
  const text = (field: 'label' | 'definition' | 'notation' | 'editorialNote', rows = 1) => <Field label={<>{editLabels[field]}<ChangedMark on={changed.includes(field)} /></>}>
    {rows === 1 ? <Input value={form[field]} onChange={(e) => setForm({ ...entered, [field]: e.target.value })} /> : <Textarea rows={rows} value={form[field]} onChange={(e) => setForm({ ...entered, [field]: e.target.value })} />}
  </Field>;
  return <form ref={ref} aria-label={`Edit ${label(term.iri)}`} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) void save.run(true); }}>
    <h2 className="text-lg font-semibold">Edit “{label(term.iri)}”</h2>
    <p className="text-sm text-muted">Your edit is proposed as a change request; the published ontology and the working draft stay as they are until it is approved and merged.</p>
    {refreshed && <div role="status" className="space-y-2 text-sm"><p>Loaded the latest values. Your edits are kept. {refreshed.theirs.length ? 'Someone else changed:' : 'Nothing you are editing has changed.'}</p>{refreshed.theirs.map((f) => <div key={f}>{editLabels[f]}: {f === 'lists' ? baseline.lists.map(label).join('; ') : Array.isArray(baseline[f]) ? baseline[f].join('; ') : baseline[f] || '(empty)'}{refreshed.unresolved.includes(f) && <div className="flex gap-2"><span>You changed this too.</span>{(['theirs', 'mine'] as const).map((choice) => <Button key={choice} type="button" variant="secondary" size="sm" onClick={() => { if (choice === 'theirs') setForm({ ...entered, [f]: baseline[f] }); setRefreshed({ ...refreshed, unresolved: refreshed.unresolved.filter((x) => x !== f) }); }}>{choice === 'theirs' ? 'Use theirs' : 'Keep mine'}</Button>)}</div>}</div>)}</div>}
    {text('label')}{!form.label.trim() && <p className="text-xs text-danger">A {isCode ? 'code' : 'code list'} needs a label.</p>}
    {text('definition', 3)}
    {rewords && <DefinitionMeaning intent={intent} onChange={setIntent} noun={isCode ? 'code' : 'code list'} />}
    {isCode && <>
      {text('notation')}
      {changed.includes('notation') && baseline.notation && <p className="rounded-md bg-warn-soft px-3 py-2 text-sm">Data that stored the old code will no longer match. This is a <LevelBadge level="major" /> change.</p>}
      {lists.length > 1 && <fieldset>
        <legend className="mb-1 text-sm font-medium">Code lists<ChangedMark on={changed.includes('lists')} /></legend>
        {lists.map((s) => <label key={s.iri} className="flex min-h-9 items-start gap-2 py-1.5 text-sm"><input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]" checked={form.lists.includes(s.iri)} onChange={(e) => setForm({ ...entered, lists: e.target.checked ? [...entered.lists, s.iri] : entered.lists.filter((x) => x !== s.iri) })} /><span className="min-w-0 break-words">{label(s.iri)}</span></label>)}
      </fieldset>}
      {!form.lists.length && <p className="text-xs text-danger">A code needs to be in at least one list.</p>}
      {baseline.lists.some((s) => !form.lists.includes(s)) && form.lists.length > 0 && <p className="rounded-md bg-warn-soft px-3 py-2 text-sm">Data that takes its values from the list you unticked can no longer use this code. This is a <LevelBadge level="major" /> change.</p>}
      <Field hint={parentList ? `This code has several parents. This is the one in “${label(parentList)}”.` : undefined} label={<>Parent<ChangedMark on={changed.includes('parent')} /></>}><Select value={form.parent} onChange={(e) => setForm({ ...entered, parent: e.target.value })}><option value="">Top level</option>{parents.filter((c) => !excluded.has(c.iri)).map((c) => <option key={c.iri} value={c.iri}>{label(c.iri)}</option>)}</Select></Field>
      {staysIn && <p className="text-sm text-muted">“{label(baseline.parent)}” stays its parent in “{label(staysIn)}”, which “{label(form.parent)}” isn't in.</p>}
      {changed.includes('parent') && <p className="rounded-md bg-warn-soft px-3 py-2 text-sm">Moving this code changes its place in the list. This is a <LevelBadge level="major" /> change.</p>}
    </>}
    <ListEditor field="altLabels" noun="alternative label" items={form.altLabels} changed={changed.includes('altLabels')} onChange={(altLabels) => setForm({ ...entered, altLabels })} />
    {isCode && <ListEditor field="examples" noun="example" multiline items={form.examples} changed={changed.includes('examples')} onChange={(examples) => setForm({ ...entered, examples })} />}
    {text('editorialNote', 2)}
    {isCode && !term.deprecated && <Disclosure title="Deprecate this code" keepMounted>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={deprecating} onChange={(e) => setDeprecating(e.target.checked)} />Deprecate this code with this change</label>
      {deprecating && <div className="mt-3 space-y-3"><Field label="Reason for deprecation"><Textarea required rows={2} value={deprecationReason} onChange={(e) => setDeprecationReason(e.target.value)} /></Field><Field label="Replacement code (optional)"><Select value={replacement} onChange={(e) => setReplacement(e.target.value)}><option value="">No replacement</option>{replacements.map((c) => <option key={c.iri} value={c.iri}>{label(c.iri)}</option>)}</Select></Field></div>}
    </Disclosure>}
    <Reason value={reason} onChange={setReason} />
    {((rewords && intent === 'new-meaning') || (changed.includes('definition') && baseline.definition && !form.definition.trim())) && <p className="rounded-md bg-warn-soft px-3 py-2 text-sm">Changing what a {isCode ? 'code' : 'code list'} means is a <LevelBadge level="major" /> change, so it needs the stricter sign-off.</p>}
    <InlineError error={save.error ?? loadLatest.error} />
    {save.error instanceof ApiError && save.error.status === 409 && <Button type="button" variant="secondary" size="sm" loading={loadLatest.pending} onClick={() => void loadLatest.run()}>Load the latest values (keeps your text)</Button>}
    {rewords && !intent && <p className="text-xs text-muted">Say whether the new definition keeps the meaning</p>}
    <SaveButtons cancel={onCancel} save={() => void save.run(false)} pending={save.pending} disabled={!valid} />
  </form>;
}
