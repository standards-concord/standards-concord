import { useState } from 'react';
import type { ChangeOp, ChangeRequestDetail } from '@concord/shared';
import type { ClassView, ConceptView, OntologyView, Restriction, RuleStrength } from '@concord/core/types';
import { TEXT_ANNOTATIONS } from '@concord/core/term-rules';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { DATATYPE_NAMES, compactIri } from '../lib/format';
import { restrictionText } from '../lib/ontology';
import { useOntology } from '../pages/ontology/Layout';
import { Field, InlineError, Input, Select } from './ui';
import { Reason, SaveButtons, useFormLifetime } from './CodeLists';
import { CodePicker } from './CodePicker';
import { PROPOSED } from './DefineTerms';

const COUNTS = [['', 'Any number'], ['min', 'At least'], ['exactly', 'Exactly'], ['max', 'At most']] as const;

const STRENGTHS = [['must', 'Must: data that breaks it isn’t valid'], ['should', 'Should: advice, so data that breaks it gets a warning'], ['may', 'May: a suggestion, only noted']] as const;
const sameRule = (a: Restriction, b: Restriction) => a.property === b.property && a.kind === b.kind && a.cardinality === b.cardinality && a.filler === b.filler && sameCodes(a.oneOf, b.oneOf);
const sameCodes = (a?: string[], b?: string[]) => (!a && !b) || (!!a && !!b && a.length === b.length && a.every((x) => b.includes(x)));
/** The view's text for a set of codes is only for display: the codes themselves say what the rule is. */
const plain = ({ fillerExpression, ...r }: Restriction): Restriction => (r.oneOf || fillerExpression === undefined ? r : { ...r, fillerExpression });

/** In the "Its values are" choice, a list with this in front of its address stands for some of its codes. */
const SOME = 'some:';
/** The list a rule's codes come from: the one that holds most of them. None when it names something else than codes. */
function listOf(rule: Restriction, v: OntologyView): string | undefined {
  const codes = (rule.oneOf ?? []).map((iri) => v.concepts.find((c) => c.iri === iri));
  if (!codes.length || codes.some((c) => !c)) return undefined;
  const held = (list: string) => codes.filter((c) => c!.inScheme.includes(list)).length;
  return v.conceptSchemes.map((s) => s.iri).filter(held).sort((a, b) => held(b) - held(a))[0];
}
/** Whether the form can change this rule: it names the codes it allows. */
export const canChange = (rule: Restriction, v: OntologyView) => rule.kind === 'only' && !!listOf(rule, v);

/** Proposes a rule about one property of a class: how many values it has, what they are, or both. With `change`, a rule's codes or strictness. */
export function RuleForm({ cls, change, onCancel, onProposed }: { cls: ClassView; change?: Restriction; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void }) {
  const { id, ontology, view, label } = useOntology();
  const v = view.data!;
  const [property, setProperty] = useState(change?.property ?? '');
  const [count, setCount] = useState<(typeof COUNTS)[number][0]>('');
  const [number, setNumber] = useState('1');
  const [type, setType] = useState(() => (change ? SOME + listOf(change, v) : ''));
  const [chosen, setChosen] = useState<string[]>(change?.oneOf ?? []);
  const [strictness, setStrictness] = useState<'must' | RuleStrength>(change?.strength ?? 'must');
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const byLabel = <T extends { iri: string }>(terms: T[]) => terms.filter((t) => !TEXT_ANNOTATIONS.has(t.iri)).sort((a, b) => label(a.iri).localeCompare(label(b.iri)));
  const links = v.objectProperties.some((p) => p.iri === property);
  const n = /^\d{1,9}$/.test(number.trim()) ? Number(number) : undefined;
  const strength = strictness === 'must' ? {} : { strength: strictness };
  const list = type.startsWith(SOME) ? type.slice(SOME.length) : undefined;
  // Codes that the rule names already are offered too, even if they're deprecated or in another list.
  const codes: ConceptView[] = list ? v.concepts.filter((c) => (c.inScheme.includes(list) && !c.deprecated) || chosen.includes(c.iri) || change?.oneOf?.includes(c.iri)) : [];
  const rules: Restriction[] = [
    ...(count && n !== undefined ? [{ property, kind: count, cardinality: n, ...strength }] : []),
    ...(list ? (chosen.length ? [{ property, kind: 'only' as const, oneOf: chosen, ...strength }] : []) : type ? [{ property, kind: 'only' as const, filler: type, ...strength }] : []),
  ];
  // The same rule, meant more or less strongly, is swapped for this one. So are the codes a rule as strong as this one allows.
  const replaced = change ? [change] : rules.flatMap((r) => cls.restrictions.filter((x) => (sameRule(x, r) ? x.strength !== r.strength : r.oneOf && x.oneOf && x.kind === 'only' && x.property === r.property && x.strength === r.strength)));
  const already = rules.some((r) => cls.restrictions.some((x) => sameRule(x, r) && x.strength === r.strength));
  // Codes that the property's own list, or another list the class must use, leaves out all the same.
  const limits = [v.objectProperties.find((p) => p.iri === property)?.codeList, ...cls.restrictions.filter((r) => r.kind === 'only' && !r.strength && r.property === property).map((r) => r.filler)].filter((x) => v.conceptSchemes.some((s) => s.iri === x));
  const outside = list ? limits.flatMap((l) => { const out = codes.filter((c) => chosen.includes(c.iri) && !c.inScheme.includes(l!)); return out.length ? [{ list: l!, out }] : []; })[0] : undefined;
  const borrowed = !cls.iri.startsWith(ontology.namespace);
  const valid = !!property && rules.length > 0 && !already && (!list || chosen.length > 0) && (!count || n !== undefined);
  const choose = (value: string) => {
    setType(value);
    const iri = value.startsWith(SOME) ? value.slice(SOME.length) : undefined;
    // Start from what a rule for this property allows already, if its codes come from this list.
    setChosen((iri && cls.restrictions.find((r) => r.kind === 'only' && r.property === property && listOf(r, v) === iri)?.oneOf) || []);
  };
  const save = useAction(async (submit: boolean) => {
    const title = change ? `Change a rule about ${label(property)} on “${label(cls.iri)}”` : `Add a rule about ${label(property)} to “${label(cls.iri)}”`;
    const ops: ChangeOp[] = [
      ...replaced.map((restriction) => ({ op: 'removeRestriction' as const, classIri: cls.iri, restriction: plain(restriction) })),
      ...rules.map((restriction) => ({ op: 'addRestriction' as const, classIri: cls.iri, restriction })),
    ];
    const cr = await api.createChangeRequest(id, { title, description: reason.trim() || `${label(cls.iri)}: ${rules.map((r) => restrictionText(r, label)).join('; ')}.`, kind: 'feature', ops, submit });
    if (alive.current) onProposed(cr);
  });
  return (
    <form ref={ref} aria-label={`${change ? 'Change a rule of' : 'Add a rule to'} ${label(cls.iri)}`} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) void save.run(true); }}>
      <h2 className="text-lg font-semibold">{change ? `Change the rule about ${label(property)}` : `Add a rule to “${label(cls.iri)}”`}</h2>
      <p className="text-sm text-muted">Data about a {label(cls.iri)} is checked against its rules. {PROPOSED}</p>
      {!change && <><Field label="Property">
        <Select required value={property} onChange={(e) => { setProperty(e.target.value); setType(''); setChosen([]); }}>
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
        <Select value={type} onChange={(e) => choose(e.target.value)} disabled={!property}>
          <option value="">Anything the property allows</option>
          {links ? (
            <>
              <optgroup label="Things of the class">{byLabel(v.classes).map((c) => <option key={c.iri} value={c.iri}>{label(c.iri)}</option>)}</optgroup>
              {v.conceptSchemes.length > 0 && <optgroup label="Codes from the list">{byLabel(v.conceptSchemes).map((c) => <option key={c.iri} value={c.iri}>{label(c.iri)}</option>)}</optgroup>}
              {v.conceptSchemes.length > 0 && <optgroup label="Only some codes from the list">{byLabel(v.conceptSchemes).map((c) => <option key={c.iri} value={SOME + c.iri}>Some of {label(c.iri)}</option>)}</optgroup>}
            </>
          ) : (
            <>
              {!!v.datatypes?.length && <optgroup label="Datatypes defined here">{byLabel(v.datatypes).map((d) => <option key={d.iri} value={d.iri}>{label(d.iri)}</option>)}</optgroup>}
              <optgroup label="Standard datatypes">{Object.entries(DATATYPE_NAMES).map(([iri, name]) => <option key={iri} value={iri}>{name}</option>)}</optgroup>
            </>
          )}
        </Select>
      </Field></>}
      {list && <CodePicker key={list} legend={`Allowed codes from “${label(list)}”`} codes={codes} chosen={chosen} onChange={setChosen} />}
      <Field label="How strict is it?">
        <Select value={strictness} onChange={(e) => setStrictness(e.target.value as typeof strictness)}>
          {STRENGTHS.map(([k, text]) => <option key={k} value={k}>{text}</option>)}
        </Select>
      </Field>
      <div role="status" className="space-y-1 text-sm text-muted">
        {already && !change && <p>This class already has this rule.</p>}
        {outside && <p>{outside.out.map((c) => `“${label(c.iri)}”`).join(' and ')} {outside.out.length > 1 ? 'aren’t' : 'isn’t'} in “{label(outside.list)}”, which these values already have to come from, so data can’t use {outside.out.length > 1 ? 'them' : 'it'}.</p>}
        {replaced.length > 0 && !already && <p>This replaces “{replaced.map((r) => restrictionText(r, label)).join('” and “')}”.</p>}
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
    const cr = await api.createChangeRequest(id, { title, description: reason.trim() || `${label(cls.iri)}: ${text}.`, kind: 'feature', ops: [{ op: 'removeRestriction', classIri: cls.iri, restriction: plain(rule) }], submit });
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
