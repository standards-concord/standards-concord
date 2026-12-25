import { useState } from 'react';
import type { ChangeOp, ChangeRequestDetail } from '@concord/shared';
import type { PropertyView } from '@concord/core/types';
import { api } from '../api';
import { codeListNamespace } from '../lib/codeLists';
import { useAction } from '../lib/hooks';
import { choiceWords, isTextKind } from '../lib/valueKinds';
import { useOntology } from '../pages/ontology/Layout';
import { LocalName, Reason, SaveButtons, localError, useFormLifetime } from './CodeLists';
import { PROPOSED } from './DefineTerms';
import { OrderTick } from './OrderTick';
import { Field, InlineError, Input, Select, Textarea } from './ui';
import { FIRST_KINDS, KindOptions, KindPicker, useKindsProblem } from './ValueKinds';

type Kind = Extract<ChangeOp, { op: 'setPropertyKind' }>['kind'];
type FormProps = { onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void };

/** "place of birth" as placeOfBirth. */
const propertyName = (text: string) => text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^A-Za-z0-9]+/).filter(Boolean).map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w[0].toLowerCase() + w.slice(1))).join('');

/** Proposes a new property whose values can be links or text. */
export function LinkOrTextForm({ onCancel, onProposed }: FormProps) {
  const { id, view, label } = useOntology();
  const v = view.data!;
  const namespace = codeListNamespace(v);
  const [name, setName] = useState('');
  const [definition, setDefinition] = useState('');
  const [customName, setCustomName] = useState<string>();
  const [domain, setDomain] = useState('');
  const [kinds, setKinds] = useState(FIRST_KINDS);
  const [ordered, setOrdered] = useState(false);
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const local = customName ?? propertyName(name);
  const nameError = /^[a-z][A-Za-z0-9]*$/.test(local) ? (localError(local, false, namespace, v, []) && 'This IRI is already used. Choose another local name.') : 'Use lowerCamelCase letters and digits, starting with a small letter.';
  const problem = useKindsProblem(kinds, true);
  const valid = !!name.trim() && !!definition.trim() && !nameError && !problem;
  const save = useAction(async (submit: boolean) => {
    const title = `Add the property “${name.trim()}”`;
    const cr = await api.createChangeRequest(id, {
      title, description: reason.trim() || `${title}. Its values can be ${choiceWords(kinds, label)}.`, kind: 'feature', submit,
      ops: [{ op: 'addEitherProperty', localName: local, label: name.trim(), definition: definition.trim(), ...(domain && { domain: [domain] }), range: kinds, ...(ordered && { ordered }) }],
    });
    if (alive.current) onProposed(cr);
  });
  return (
    <form ref={ref} aria-label="New property that takes a link or text" className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) void save.run(true); }}>
      <h2 className="text-lg font-semibold">New property that takes a link or text</h2>
      <p className="text-sm text-muted">For something people link to in some data and write out in other data, such as a location that is a place or an address in words. Rules on each class can then ask for one of the two. {PROPOSED}</p>
      <Field label="Name"><Input required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. location" /></Field>
      <Field label="Definition"><Textarea required rows={3} value={definition} onChange={(e) => setDefinition(e.target.value)} /></Field>
      <LocalName name={local} onChange={setCustomName} error={name ? nameError : undefined} namespace={namespace} />
      <Field label="Used on (optional)" hint="The class that has this property. Its data is checked for these kinds of value.">
        <Select value={domain} onChange={(e) => setDomain(e.target.value)}>
          <option value="">Any class</option>
          {[...v.classes].sort((a, b) => label(a.iri).localeCompare(label(b.iri))).map((c) => <option key={c.iri} value={c.iri}>{label(c.iri)}</option>)}
        </Select>
      </Field>
      <KindPicker legend="A value can be" value={kinds} onChange={setKinds} />
      {problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
      <OrderTick checked={ordered} onChange={setOrdered} />
      <Reason value={reason} onChange={setReason} />
      <InlineError error={save.error} />
      <SaveButtons cancel={onCancel} save={() => void save.run(false)} pending={save.pending} disabled={!valid} />
    </form>
  );
}

const CHOICES: [Kind, string][] = [['objectProperty', 'Always a link'], ['datatypeProperty', 'Always text, a number or a date'], ['eitherProperty', 'A link or text']];

/** Proposes that a property takes links, text or both, and which. */
export function PropertyKindForm({ term, onCancel, onProposed }: FormProps & { term: PropertyView }) {
  const { id, view, label } = useOntology();
  const v = view.data!;
  const was = term.kind as Kind;
  const [kind, setKind] = useState<Kind>(was);
  const [kinds, setKinds] = useState(() => (was === 'eitherProperty' ? term.range : [
    ...(was === 'objectProperty' && term.range.length ? term.range : FIRST_KINDS.slice(0, 1)),
    ...(was === 'datatypeProperty' && term.range.length ? term.range : FIRST_KINDS.slice(1)),
  ]));
  const left = term.range.filter((k) => isTextKind(k, v) === (kind === 'datatypeProperty'));
  const [one, setOne] = useState('');
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const either = kind === 'eitherProperty';
  const problem = useKindsProblem(kinds, true);
  const same = kind === was && (!either || (kinds.length === term.range.length && kinds.every((k) => term.range.includes(k))));
  const needsOne = !either && kind !== was && was === 'eitherProperty' && left.length > 1 && !one;
  const valid = !same && !needsOne && (!either || !problem);
  const save = useAction(async (submit: boolean) => {
    const op: ChangeOp = kind === was
      ? { op: 'setDomainRange', iri: term.iri, range: kinds }
      : { op: 'setPropertyKind', iri: term.iri, kind, ...(either ? { range: kinds } : one && { range: [one] }) };
    const title = `Change what the values of “${label(term.iri)}” can be`;
    const cr = await api.createChangeRequest(id, { title, description: reason.trim() || `${title}${either ? `: ${choiceWords(kinds, label)}` : ''}.`, kind: 'feature', ops: [op], submit });
    if (alive.current) onProposed(cr);
  });
  return (
    <form ref={ref} aria-label={`Change what the values of ${label(term.iri)} can be`} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) void save.run(true); }}>
      <h2 className="text-lg font-semibold">Change what the values of “{label(term.iri)}” can be</h2>
      <p className="text-sm text-muted">{PROPOSED}</p>
      <Field label="A value is">
        <Select value={kind} onChange={(e) => { setKind(e.target.value as Kind); setOne(''); }}>
          {CHOICES.filter(([k]) => was === 'eitherProperty' || k === was || k === 'eitherProperty').map(([k, text]) => <option key={k} value={k}>{text}</option>)}
        </Select>
      </Field>
      {either && <KindPicker legend="It can be" value={kinds} onChange={setKinds} />}
      {either && problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
      {!either && kind !== was && (
        <Field label={kind === 'objectProperty' ? 'It links to' : 'It holds'}>
          <Select value={one} onChange={(e) => setOne(e.target.value)} required={left.length > 1}>
            <option value="">{left.length > 1 ? 'Choose one' : `As now: ${choiceWords(left, label)}`}</option>
            <KindOptions only={kind === 'objectProperty' ? 'links' : 'text'} />
          </Select>
        </Field>
      )}
      {kind !== was && (
        <p role="status" className="text-sm text-muted">
          {either
            ? 'The rules that classes have about it are kept. Software that expects only one kind of value may need to change, so the next release will have a new major version.'
            : `If a class has a rule that needs ${kind === 'objectProperty' ? 'text' : 'a link'}, change or remove that rule first. Data with ${kind === 'objectProperty' ? 'text' : 'links'} here will no longer be valid, so the next release will have a new major version.`}
        </p>
      )}
      <Reason value={reason} onChange={setReason} />
      <InlineError error={save.error} />
      <SaveButtons cancel={onCancel} save={() => void save.run(false)} pending={save.pending} disabled={!valid} />
    </form>
  );
}
