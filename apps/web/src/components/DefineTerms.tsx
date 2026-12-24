import { useState } from 'react';
import type { ChangeOp, ChangeRequestDetail } from '@concord/shared';
import type { DatatypeView } from '@concord/core/types';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { useSession } from '../lib/session';
import { codeListNamespace, derivedCodeName } from '../lib/codeLists';
import { LIMIT_KINDS, blankLimits, datatypeProblem, definitionFrom, limitsOf, type DatatypeLimits, type LimitKind } from '../lib/datatypes';
import { localName } from '../lib/format';
import { useOntology } from '../pages/ontology/Layout';
import { Card, Field, InlineError, Input, Select, Textarea } from './ui';
import { LocalName, Reason, SaveButtons, localError, useFormLifetime } from './CodeLists';
import { ProposedEditNotice } from './TermEdit';
import { FIRST_KINDS, KindPicker, useKindsProblem } from './ValueKinds';
import { LinkOrTextForm } from './PropertyKind';

export const PROPOSED = 'Your edit is proposed as a change request; the published ontology and the working draft stay as they are until it is approved and merged.';

/** What a datatype allows: listed values, a range of numbers, or the length and pattern of text. */
function LimitFields({ value, onChange }: { value: DatatypeLimits; onChange: (v: DatatypeLimits) => void }) {
  const set = (v: Partial<DatatypeLimits>) => onChange({ ...value, ...v });
  const text = (key: keyof DatatypeLimits, label: string, props: Record<string, unknown> = {}) => (
    <Field label={label}>
      <Input value={value[key]} onChange={(e) => set({ [key]: e.target.value })} {...props} />
    </Field>
  );
  return (
    <>
      <Field label="What it allows">
        <Select value={value.kind} onChange={(e) => set({ kind: e.target.value as LimitKind })}>
          {LIMIT_KINDS.map(([kind, name]) => <option key={kind} value={kind}>{name}</option>)}
        </Select>
      </Field>
      {value.kind === 'values' && (
        <Field label="Values" hint="One on each line, exactly as they are written in data. Use a code list instead when each value needs its own definition.">
          <Textarea required rows={4} value={value.values} onChange={(e) => set({ values: e.target.value })} />
        </Field>
      )}
      {value.kind === 'numbers' && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            {text('min', 'Lowest value', { inputMode: 'decimal' })}
            {text('max', 'Highest value', { inputMode: 'decimal' })}
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="size-4 accent-[var(--accent)]" checked={value.whole === 'yes'} onChange={(e) => set({ whole: e.target.checked ? 'yes' : '' })} />
            Whole numbers only
          </label>
        </>
      )}
      {value.kind === 'text' && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            {text('minLength', 'Shortest length', { inputMode: 'numeric' })}
            {text('maxLength', 'Longest length', { inputMode: 'numeric' })}
          </div>
          <Field label="Pattern (optional)" hint="A regular expression for the whole text, without ^ or $, e.g. [A-Z]{2}[0-9]{4}">
            <Input value={value.pattern} onChange={(e) => set({ pattern: e.target.value })} spellCheck={false} />
          </Field>
        </>
      )}
    </>
  );
}

/** A new datatype, or a change to what an existing one allows. */
export function DatatypeForm({ term, onCancel, onProposed }: { term?: DatatypeView; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void }) {
  const { id, view, label } = useOntology();
  const v = view.data!;
  const namespace = codeListNamespace(v);
  const [name, setName] = useState('');
  const [definition, setDefinition] = useState('');
  const [customName, setCustomName] = useState<string>();
  const [limits, setLimits] = useState<DatatypeLimits>(() => (term ? limitsOf(term) : blankLimits));
  const [property, setProperty] = useState('');
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const typeName = customName ?? derivedCodeName(name, true);
  const nameError = term ? undefined : localError(typeName, true, namespace, v, []);
  const problem = datatypeProblem(limits);
  const allows = problem ? undefined : definitionFrom(limits, term?.base);
  const unchanged = !!term && JSON.stringify(limits) === JSON.stringify(limitsOf(term));
  const valid = !!allows && !unchanged && (term || (!!name.trim() && !!definition.trim() && !nameError));
  const save = useAction(async (submit: boolean) => {
    const ops: ChangeOp[] = term
      ? [{ op: 'setDatatype', iri: term.iri, ...allows! }]
      : [{ op: 'addDatatype', localName: typeName, label: name.trim(), definition: definition.trim(), ...allows! }];
    if (property) ops.push({ op: 'setDomainRange', iri: property, range: [namespace + typeName] });
    const title = term ? `Change what “${label(term.iri)}” allows` : `Add the datatype “${name.trim()}”`;
    const cr = await api.createChangeRequest(id, { title, description: reason.trim() || `${title}.`, kind: 'feature', ops, submit });
    if (alive.current) onProposed(cr);
  });
  return (
    <form ref={ref} aria-label={term ? `Change what ${label(term.iri)} allows` : 'New datatype'} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) void save.run(true); }}>
      <h2 className="text-lg font-semibold">{term ? `Change what “${label(term.iri)}” allows` : 'New datatype'}</h2>
      <p className="text-sm text-muted">{PROPOSED}</p>
      {!term && (
        <>
          <Field label="Name"><Input required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. star rating" /></Field>
          <Field label="Definition"><Textarea required rows={3} value={definition} onChange={(e) => setDefinition(e.target.value)} /></Field>
          <LocalName name={typeName} onChange={setCustomName} error={name ? nameError : undefined} namespace={namespace} />
        </>
      )}
      <LimitFields value={limits} onChange={setLimits} />
      {problem && (term || JSON.stringify({ ...limits, kind: '' }) !== JSON.stringify({ ...blankLimits, kind: '' })) && <p className="text-sm text-danger">{problem}</p>}
      {!term && v.datatypeProperties.length > 0 && (
        <Field label="Use for property" hint="Replaces the property’s range. Data with values the datatype doesn’t allow would stop passing the checks.">
          <Select value={property} onChange={(e) => setProperty(e.target.value)}>
            <option value="">Choose later</option>
            {v.datatypeProperties.map((p) => <option key={p.iri} value={p.iri}>{label(p.iri)}</option>)}
          </Select>
        </Field>
      )}
      <Reason value={reason} onChange={setReason} />
      <InlineError error={save.error} />
      <SaveButtons cancel={onCancel} save={() => void save.run(false)} pending={save.pending} disabled={!valid} />
    </form>
  );
}

const REUSE_KINDS = [['class', 'Class'], ['objectProperty', 'Property that links to another thing'], ['datatypeProperty', 'Property that holds text, a number or a date'], ['eitherProperty', 'Property that takes a link or text']] as const;

/** Declares a term that another vocabulary defines, so this ontology can say how it uses it. */
function ReuseTermForm({ onCancel, onProposed }: { onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void }) {
  const { id, view } = useOntology();
  const [iri, setIri] = useState('');
  const [kind, setKind] = useState<(typeof REUSE_KINDS)[number][0]>('class');
  const [kinds, setKinds] = useState(FIRST_KINDS);
  const problem = useKindsProblem(kinds, true);
  const either = kind === 'eitherProperty';
  const [customLabel, setCustomLabel] = useState<string>();
  const [comment, setComment] = useState('');
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const label = customLabel ?? localName(iri.trim()).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const valid = /^(https?:\/\/\S+|urn:\S+|[A-Za-z][\w-]*:[^\s/]\S*)$/.test(iri.trim()) && !!label.trim() && !(either && problem);
  const save = useAction(async (submit: boolean) => {
    const title = `Reuse “${label.trim()}”`;
    const cr = await api.createChangeRequest(id, {
      title, description: reason.trim() || `Use ${iri.trim()} from another vocabulary instead of defining our own.`, kind: 'feature', submit,
      ops: [{ op: 'reuseTerm', iri: iri.trim(), kind, label: label.trim(), comment: comment.trim() || undefined, ...(either && { range: kinds }) }],
    });
    if (alive.current) onProposed(cr);
  });
  const prefixes = Object.keys(view.data!.prefixes).filter((p) => !['owl', 'rdf', 'rdfs', 'xsd', ''].includes(p));
  return (
    <form ref={ref} aria-label="Reuse a term" className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) void save.run(true); }}>
      <h2 className="text-lg font-semibold">Reuse a term</h2>
      <p className="text-sm text-muted">Use a term another vocabulary already defines, such as schema:Place. It keeps its own address and meaning; you say how your data uses it. {PROPOSED}</p>
      <Field label="Address" hint={`The term’s full address${prefixes.includes('schema') ? ', or a short form such as schema:Place' : ''}.`}>
        <Input required value={iri} onChange={(e) => setIri(e.target.value)} placeholder="https://schema.org/Place" spellCheck={false} />
      </Field>
      <Field label="Kind of term">
        <Select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          {REUSE_KINDS.map(([k, text]) => <option key={k} value={k}>{text}</option>)}
        </Select>
      </Field>
      {either && <KindPicker legend="In this ontology a value can be" value={kinds} onChange={setKinds} />}
      {either && problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
      <Field label="Label"><Input required value={label} onChange={(e) => setCustomLabel(e.target.value)} /></Field>
      <Field label="How it is used here (optional)"><Textarea rows={2} value={comment} onChange={(e) => setComment(e.target.value)} /></Field>
      <Reason value={reason} onChange={setReason} />
      <InlineError error={save.error} />
      <SaveButtons cancel={onCancel} save={() => void save.run(false)} pending={save.pending} disabled={!valid} />
    </form>
  );
}

export function DefineTermPanel({ what, onCancel }: { what: 'datatype' | 'reuse' | 'link-or-text'; onCancel: () => void }) {
  const { session } = useSession();
  const [proposed, setProposed] = useState<ChangeRequestDetail>();
  if (!session?.user) return <Card className="p-5"><p>Sign in to propose {what === 'datatype' ? 'a datatype' : what === 'reuse' ? 'reusing a term' : 'a property'}.</p></Card>;
  const Form = what === 'datatype' ? DatatypeForm : what === 'reuse' ? ReuseTermForm : LinkOrTextForm;
  return <Card className="p-5">{proposed ? <ProposedEditNotice cr={proposed} onDismiss={onCancel} /> : <Form onCancel={onCancel} onProposed={setProposed} />}</Card>;
}
