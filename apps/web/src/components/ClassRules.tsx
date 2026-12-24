import { useState } from 'react';
import type { ChangeOp, ChangeRequestDetail } from '@concord/shared';
import type { ClassView, Restriction, RuleStrength } from '@concord/core/types';
import { TEXT_ANNOTATIONS } from '@concord/core/term-rules';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { DATATYPE_NAMES, compactIri } from '../lib/format';
import { restrictionText } from '../lib/ontology';
import { useOntology } from '../pages/ontology/Layout';
import { Field, InlineError, Input, Select } from './ui';
import { Reason, SaveButtons, useFormLifetime } from './CodeLists';
import { PROPOSED } from './DefineTerms';

const COUNTS = [['', 'Any number'], ['min', 'At least'], ['exactly', 'Exactly'], ['max', 'At most']] as const;

const STRENGTHS = [['must', 'Must: data that breaks it isn’t valid'], ['should', 'Should: advice, so data that breaks it gets a warning'], ['may', 'May: a suggestion, only noted']] as const;
const sameRule = (a: Restriction, b: Restriction) => a.property === b.property && a.kind === b.kind && a.cardinality === b.cardinality && a.filler === b.filler;

/** Proposes a rule about one property of a class: how many values it has, what they are, or both. */
export function RuleForm({ cls, onCancel, onProposed }: { cls: ClassView; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void }) {
  const { id, ontology, view, label } = useOntology();
  const v = view.data!;
  const [property, setProperty] = useState('');
  const [count, setCount] = useState<(typeof COUNTS)[number][0]>('');
  const [number, setNumber] = useState('1');
  const [type, setType] = useState('');
  const [strictness, setStrictness] = useState<'must' | RuleStrength>('must');
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const byLabel = <T extends { iri: string }>(terms: T[]) => terms.filter((t) => !TEXT_ANNOTATIONS.has(t.iri)).sort((a, b) => label(a.iri).localeCompare(label(b.iri)));
  const links = v.objectProperties.some((p) => p.iri === property);
  const n = /^\d{1,9}$/.test(number.trim()) ? Number(number) : undefined;
  const strength = strictness === 'must' ? {} : { strength: strictness };
  const rules: Restriction[] = [
    ...(count && n !== undefined ? [{ property, kind: count, cardinality: n, ...strength }] : []),
    ...(type ? [{ property, kind: 'only' as const, filler: type, ...strength }] : []),
  ];
  // The same rule, meant more or less strongly, is swapped for this one.
  const replaced = rules.flatMap((r) => cls.restrictions.filter((x) => sameRule(x, r) && x.strength !== r.strength));
  const borrowed = !cls.iri.startsWith(ontology.namespace);
  const valid = !!property && rules.length > 0 && (!count || n !== undefined);
  const save = useAction(async (submit: boolean) => {
    const title = `Add a rule about ${label(property)} to “${label(cls.iri)}”`;
    const ops: ChangeOp[] = [
      ...replaced.map((restriction) => ({ op: 'removeRestriction' as const, classIri: cls.iri, restriction })),
      ...rules.map((restriction) => ({ op: 'addRestriction' as const, classIri: cls.iri, restriction })),
    ];
    const cr = await api.createChangeRequest(id, { title, description: reason.trim() || `${label(cls.iri)}: ${rules.map((r) => restrictionText(r, label)).join('; ')}.`, kind: 'feature', ops, submit });
    if (alive.current) onProposed(cr);
  });
  return (
    <form ref={ref} aria-label={`Add a rule to ${label(cls.iri)}`} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) void save.run(true); }}>
      <h2 className="text-lg font-semibold">Add a rule to “{label(cls.iri)}”</h2>
      <p className="text-sm text-muted">Data about a {label(cls.iri)} is checked against its rules. {PROPOSED}</p>
      <Field label="Property">
        <Select required value={property} onChange={(e) => { setProperty(e.target.value); setType(''); }}>
          <option value="">Choose a property</option>
          <optgroup label="Text any thing can have">
            <option value={[...TEXT_ANNOTATIONS][0]}>Label (rdfs:label)</option>
            <option value={[...TEXT_ANNOTATIONS][1]}>Comment (rdfs:comment)</option>
          </optgroup>
          <optgroup label="Properties">
            {byLabel([...v.datatypeProperties, ...v.objectProperties]).map((p) => <option key={p.iri} value={p.iri}>{label(p.iri)}</option>)}
          </optgroup>
        </Select>
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="How many">
          <Select value={count} onChange={(e) => setCount(e.target.value as typeof count)}>
            {COUNTS.map(([k, text]) => <option key={k} value={k}>{text}</option>)}
          </Select>
        </Field>
        {count && <Field label="Number"><Input required value={number} onChange={(e) => setNumber(e.target.value)} inputMode="numeric" /></Field>}
      </div>
      <Field label="Its values are">
        <Select value={type} onChange={(e) => setType(e.target.value)} disabled={!property}>
          <option value="">Anything the property allows</option>
          {links ? (
            <>
              <optgroup label="Things of the class">{byLabel(v.classes).map((c) => <option key={c.iri} value={c.iri}>{label(c.iri)}</option>)}</optgroup>
              {v.conceptSchemes.length > 0 && <optgroup label="Codes from the list">{byLabel(v.conceptSchemes).map((c) => <option key={c.iri} value={c.iri}>{label(c.iri)}</option>)}</optgroup>}
            </>
          ) : (
            <>
              {!!v.datatypes?.length && <optgroup label="Datatypes defined here">{byLabel(v.datatypes).map((d) => <option key={d.iri} value={d.iri}>{label(d.iri)}</option>)}</optgroup>}
              <optgroup label="Standard datatypes">{Object.entries(DATATYPE_NAMES).map(([iri, name]) => <option key={iri} value={iri}>{name}</option>)}</optgroup>
            </>
          )}
        </Select>
      </Field>
      <Field label="How strict is it?">
        <Select value={strictness} onChange={(e) => setStrictness(e.target.value as typeof strictness)}>
          {STRENGTHS.map(([k, text]) => <option key={k} value={k}>{text}</option>)}
        </Select>
      </Field>
      <div role="status" className="space-y-1 text-sm text-muted">
        {replaced.length > 0 && <p>This replaces “{replaced.map((r) => restrictionText(r, label)).join('” and “')}”.</p>}
        {borrowed && strictness === 'must' && (
          <p>{v.metadata.profile
            ? `Another vocabulary defines ${label(cls.iri)}. This ontology is a profile, so the rule holds only for data that follows it.`
            : `Another vocabulary defines ${label(cls.iri)}. This rule will be published as a claim about everything in that class, anywhere. If it’s meant only for data that follows this ontology, make the ontology a profile first: on its Overview, under Ontology details.`}</p>
        )}
      </div>
      <Reason value={reason} onChange={setReason} />
      <InlineError error={save.error} />
      <SaveButtons cancel={onCancel} save={() => void save.run(false)} pending={save.pending} disabled={!valid} />
    </form>
  );
}

/** Proposes taking one rule off a class. */
export function RemoveRuleForm({ cls, rule, onCancel, onProposed }: { cls: ClassView; rule: Restriction; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void }) {
  const { id, label, view } = useOntology();
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const text = restrictionText(rule, label);
  const save = useAction(async (submit: boolean) => {
    const title = `Remove a rule about ${compactIri(rule.property, view.data?.prefixes)} from “${label(cls.iri)}”`;
    const cr = await api.createChangeRequest(id, { title, description: reason.trim() || `${label(cls.iri)}: ${text}.`, kind: 'feature', ops: [{ op: 'removeRestriction', classIri: cls.iri, restriction: rule }], submit });
    if (alive.current) onProposed(cr);
  });
  return (
    <form ref={ref} aria-label={`Remove a rule from ${label(cls.iri)}`} className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save.run(true); }}>
      <h2 className="text-lg font-semibold">Remove a rule from “{label(cls.iri)}”</h2>
      <p className="font-mono text-sm">{text}</p>
      <p className="text-sm text-muted">Data will no longer be checked for this. {PROPOSED}</p>
      <Reason value={reason} onChange={setReason} />
      <InlineError error={save.error} />
      <SaveButtons cancel={onCancel} save={() => void save.run(false)} pending={save.pending} disabled={false} />
    </form>
  );
}
