import { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import type { ChangeOp, ChangeRequestDetail } from '@concord/shared';
import type { ClassView, Restriction, RuleMessage, RuleStrength } from '@concord/core/types';
import { TEXT_ANNOTATIONS } from '@concord/core/term-rules';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { DATATYPE_NAMES, compactIri } from '../lib/format';
import { languageName, restrictionText } from '../lib/ontology';
import { useOntology } from '../pages/ontology/Layout';
import { Button, Field, InlineError, Input, Select, Textarea } from './ui';
import { Reason, SaveButtons, useFormLifetime } from './CodeLists';
import { PROPOSED } from './DefineTerms';

const COUNTS = [['', 'Any number'], ['min', 'At least'], ['exactly', 'Exactly'], ['max', 'At most']] as const;

const STRENGTHS = [['must', 'Must: data that breaks it isn’t valid'], ['should', 'Should: advice, so data that breaks it gets a warning'], ['may', 'May: a suggestion, only noted']] as const;
const sameRule = (a: Restriction, b: Restriction) => a.property === b.property && a.kind === b.kind && a.cardinality === b.cardinality && a.filler === b.filler;

const THING = 'http://www.w3.org/2002/07/owl#Thing';

/** The most text a message can have (packages/core, ruleNotes.ts). */
const MAX_MESSAGE = 500;
const LANGUAGES = ['en', 'cy', 'gd', 'ga', 'ar', 'bn', 'zh', 'nl', 'fr', 'de', 'hi', 'it', 'pl', 'pt', 'pa', 'es', 'ur'];
type Draft = { text: string; language: string };
const blankMessage: Draft = { text: '', language: 'en' };
const written = (drafts: Draft[]): RuleMessage[] => drafts.filter((d) => d.text.trim()).map((d) => ({ text: d.text.trim(), ...(d.language && { language: d.language }) }));
/** The language two messages are both in, as a rule has one for each. */
const twice = (messages: RuleMessage[]) => messages.map((m) => m.language ?? '').find((l, i, all) => all.indexOf(l) !== i);

/** The words a rule shows, one box for each language. */
function MessageFields({ value, onChange }: { value: Draft[]; onChange: (v: Draft[]) => void }) {
  const [known] = useState(() => [...new Set([...LANGUAGES, ...value.map((d) => d.language)])].filter(Boolean));
  const set = (i: number, to: Partial<Draft>) => onChange(value.map((d, j) => (j === i ? { ...d, ...to } : d)));
  const clash = twice(written(value));
  const nth = (i: number) => (value.length > 1 ? ` ${i + 1}` : '');
  return (
    <fieldset className="space-y-3">
      <legend className="mb-1 text-sm font-medium">What to tell people whose data breaks it (optional)</legend>
      <p className="text-xs text-muted">Shown when someone checks their data, such as “Say where the visit was.” Without it they see a general explanation.</p>
      {value.map((d, i) => (
        <div key={i} className="grid items-start gap-2 sm:grid-cols-[1fr_11rem]">
          <Field label={`Message${nth(i)}`}>
            <Textarea rows={2} dir="auto" lang={d.language || undefined} maxLength={MAX_MESSAGE} value={d.text} onChange={(e) => set(i, { text: e.target.value })} />
          </Field>
          <div className="space-y-1">
            <Field label={`Language${value.length > 1 ? ` of message ${i + 1}` : ''}`}>
              <Select value={d.language} onChange={(e) => set(i, { language: e.target.value })}>
                {known.map((l) => <option key={l} value={l}>{languageName(l)}</option>)}
                <option value="">Not stated</option>
              </Select>
            </Field>
            {value.length > 1 && <Button type="button" size="sm" variant="ghost" icon={X} aria-label={`Remove message ${i + 1}`} onClick={() => onChange(value.filter((_, j) => j !== i))}>Remove</Button>}
          </div>
        </div>
      ))}
      {clash !== undefined && <p role="alert" className="text-sm text-danger">Two messages {clash ? `are in ${languageName(clash)}` : 'have no language stated'}. A rule shows one in each language.</p>}
      <Button type="button" size="sm" variant="ghost" icon={Plus} onClick={() => onChange([...value, { text: '', language: LANGUAGES.find((l) => !value.some((d) => d.language === l)) ?? '' }])}>Add another language</Button>
    </fieldset>
  );
}

/** Asks for values that have an address, for a property that links to things. */
function AddressField({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <span className="block font-medium">Each value must have a web address</span>
        <span className="block text-xs text-muted">Data has to link to something with an address of its own (an IRI). Details written in place, with no address, won’t do.</span>
      </span>
    </label>
  );
}

/** Proposes a rule about one property of a class: how many values it has, what they are, or both. */
export function RuleForm({ cls, onCancel, onProposed }: { cls: ClassView; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void }) {
  const { id, ontology, view, label } = useOntology();
  const v = view.data!;
  const [property, setProperty] = useState('');
  const [count, setCount] = useState<(typeof COUNTS)[number][0]>('');
  const [number, setNumber] = useState('1');
  const [type, setType] = useState('');
  const [strictness, setStrictness] = useState<'must' | RuleStrength>('must');
  const [messages, setMessages] = useState<Draft[]>([blankMessage]);
  const [address, setAddress] = useState(false);
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const byLabel = <T extends { iri: string }>(terms: T[]) => terms.filter((t) => !TEXT_ANNOTATIONS.has(t.iri)).sort((a, b) => label(a.iri).localeCompare(label(b.iri)));
  const links = v.objectProperties.some((p) => p.iri === property);
  const n = /^\d{1,9}$/.test(number.trim()) ? Number(number) : undefined;
  const strength = strictness === 'must' ? {} : { strength: strictness };
  const said = written(messages);
  const needsAddress = links && address;
  const counted: Restriction[] = count && n !== undefined ? [{ property, kind: count, cardinality: n, ...strength }] : [];
  // An address is asked of the values, whatever else is. On its own it needs a rule to be on.
  const values: Restriction[] = type ? [{ property, kind: 'only', filler: type, ...strength }] : needsAddress && !counted.length ? [{ property, kind: 'only', filler: THING, ...strength }] : [];
  const rules = [...counted, ...values].map((r, i, all): Restriction => ({ ...r, ...(said.length && { messages: said }), ...(needsAddress && i === all.length - 1 && { nodeKind: 'iri' }) }));
  // The same rule, meant more or less strongly, is swapped for this one.
  const replaced = rules.flatMap((r) => cls.restrictions.filter((x) => sameRule(x, r) && x.strength !== r.strength));
  const there = (r: Restriction) => cls.restrictions.find((x) => sameRule(x, r) && x.strength === r.strength);
  /** The messages a rule has now, with these in place of any in the same language. */
  const over = (old: RuleMessage[] = []) => [...old.filter((m) => !said.some((x) => x.language === m.language)), ...said];
  const changes = rules.flatMap((r): ChangeOp[] => {
    const same = there(r);
    if (same) return r.messages || (r.nodeKind && !same.nodeKind) ? [{ op: 'updateRestriction', classIri: cls.iri, restriction: same, set: { ...(r.messages && { messages: over(same.messages) }), ...(r.nodeKind && { nodeKind: r.nodeKind }) }, ...(r.messages && { expect: { messages: same.messages ?? [] } }) }] : [];
    const old = replaced.find((x) => sameRule(x, r));
    const kept = over(old?.messages);
    return [{ op: 'addRestriction', classIri: cls.iri, restriction: { ...r, ...(kept.length && { messages: kept }), ...(old?.nodeKind && { nodeKind: old.nodeKind }) } }];
  });
  const already = rules.filter(there);
  const borrowed = !cls.iri.startsWith(ontology.namespace);
  const valid = !!property && changes.length > 0 && (!count || n !== undefined) && twice(said) === undefined;
  const save = useAction(async (submit: boolean) => {
    const title = `Add a rule about ${label(property)} to “${label(cls.iri)}”`;
    const ops: ChangeOp[] = [
      ...replaced.map((restriction) => ({ op: 'removeRestriction' as const, classIri: cls.iri, restriction })),
      ...changes,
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
      {links && <AddressField checked={address} onChange={setAddress} />}
      <Field label="How strict is it?">
        <Select value={strictness} onChange={(e) => setStrictness(e.target.value as typeof strictness)}>
          {STRENGTHS.map(([k, text]) => <option key={k} value={k}>{text}</option>)}
        </Select>
      </Field>
      <MessageFields value={messages} onChange={setMessages} />
      <div role="status" className="space-y-1 text-sm text-muted">
        {already.length > 0 && <p>“{already.map((r) => restrictionText(r, label)).join('” and “')}” {already.length > 1 ? 'are rules' : 'is a rule'} of {label(cls.iri)} already{changes.length ? '. This adds what is new to it' : ''}.</p>}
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

/** Proposes other words for a rule, or that its values need an address or no longer do. */
export function RuleNotesForm({ cls, rule, onCancel, onProposed }: { cls: ClassView; rule: Restriction; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void }) {
  const { id, label, view } = useOntology();
  const v = view.data!;
  const had = rule.messages ?? [];
  const [messages, setMessages] = useState<Draft[]>(had.length ? had.map((m) => ({ text: m.text, language: m.language ?? '' })) : [blankMessage]);
  const [address, setAddress] = useState(!!rule.nodeKind);
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  useEffect(() => ref.current?.querySelector('textarea')?.focus(), [ref]);
  const links = v.objectProperties.some((p) => p.iri === rule.property);
  // A rule that is only there to ask for an address says nothing without it: that one is removed instead.
  const bare = rule.kind === 'only' && rule.filler === THING;
  const said = written(messages);
  const key = (ms: RuleMessage[]) => JSON.stringify(ms.map((m) => [m.language ?? '', m.text]).sort());
  const reworded = key(said) !== key(had);
  const moved = address !== !!rule.nodeKind;
  const text = restrictionText(rule, label);
  const save = useAction(async (submit: boolean) => {
    const op: ChangeOp = {
      op: 'updateRestriction', classIri: cls.iri, restriction: rule,
      set: { ...(reworded && { messages: said }), ...(moved && { nodeKind: address ? 'iri' : null }) },
      ...(reworded && { expect: { messages: had } }),
    };
    const title = `Change ${moved ? 'a rule' : 'the message of a rule'} about ${compactIri(rule.property, v.prefixes)} on “${label(cls.iri)}”`;
    const cr = await api.createChangeRequest(id, { title, description: reason.trim() || `${label(cls.iri)}: ${text}.`, kind: 'feature', ops: [op], submit });
    if (alive.current) onProposed(cr);
  });
  const valid = (reworded || moved) && twice(said) === undefined;
  return (
    <form ref={ref} aria-label={`Change the message of a rule on ${label(cls.iri)}`} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) void save.run(true); }}>
      <h2 className="text-lg font-semibold">Change the message of a rule on “{label(cls.iri)}”</h2>
      <p className="font-mono text-sm break-words">{text}</p>
      <p className="text-sm text-muted">A new message changes only what people read. {links && !bare && 'Asking for a web address can make existing data fail. '}{PROPOSED}</p>
      <MessageFields value={messages} onChange={setMessages} />
      {links && !bare && <AddressField checked={address} onChange={setAddress} />}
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
