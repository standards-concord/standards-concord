import { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import type { ChangeOp, ChangeRequestDetail } from '@concord/shared';
import type { ClassView, ConceptView, OntologyView, Restriction, RuleMessage, RuleStrength } from '@concord/core/types';
import { TEXT_ANNOTATIONS } from '@concord/core/term-rules';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { DATATYPE_NAMES, compactIri } from '../lib/format';
import { languageName, restrictionText } from '../lib/ontology';
import { useOntology } from '../pages/ontology/Layout';
import { Button, Field, InlineError, Input, Select, Textarea } from './ui';
import { Reason, SaveButtons, useFormLifetime } from './CodeLists';
import { CodePicker } from './CodePicker';
import { PROPOSED } from './DefineTerms';
import { eitherProperties } from '../lib/valueKinds';
import { AddressLook, ExactValue, WhatCounts, datatypeOf, exactProblem, isYesNo, listsProperties, lookOf, patternOf, propertyChoices, type Look } from './RuleValues';
import { KindPicker, useKindsProblem } from './ValueKinds';

const COUNTS = [['', 'Any number'], ['min', 'At least'], ['exactly', 'Exactly'], ['max', 'At most']] as const;

export const STRENGTHS = [['must', 'Must: data that breaks it isn’t valid'], ['should', 'Should: advice, so data that breaks it gets a warning'], ['may', 'May: a suggestion, only noted']] as const;
const sameRule = (a: Restriction, b: Restriction) => a.property === b.property && a.kind === b.kind && a.cardinality === b.cardinality && a.filler === b.filler && a.literal === b.literal && sameCodes(a.oneOf, b.oneOf) && sameCodes(a.anyOf, b.anyOf);
const sameCodes = (a?: string[], b?: string[]) => (!a && !b) || (!!a && !!b && a.length === b.length && a.every((x) => b.includes(x)));
/** The view's text for a set of codes is only for display: the codes themselves say what the rule is. */
const plain = ({ fillerExpression, ...r }: Restriction): Restriction => (r.oneOf || fillerExpression === undefined ? r : { ...r, fillerExpression });

/** In the "Its values are" choice, a list with this in front of its address stands for some of its codes. */
const SOME = 'some:';
/** In the same choice: any one of several kinds, for a property that takes links or text. */
const CHOICE = 'choice';
/** The list a rule's codes come from: the one that holds most of them. None when it names something else than codes. */
function listOf(rule: Restriction, v: OntologyView): string | undefined {
  const codes = (rule.oneOf ?? []).map((iri) => v.concepts.find((c) => c.iri === iri));
  if (!codes.length || codes.some((c) => !c)) return undefined;
  const held = (list: string) => codes.filter((c) => c!.inScheme.includes(list)).length;
  return v.conceptSchemes.map((s) => s.iri).filter(held).sort((a, b) => held(b) - held(a))[0];
}
/** The same choice, for a rule whose values are datatypes themselves. */
const DATATYPES = 'datatypes';
const listsDatatypes = (rule: Restriction, v: OntologyView) => !!rule.oneOf?.length && rule.oneOf.every((iri) => iri in DATATYPE_NAMES || iri.startsWith(XSD) || !!v.datatypes?.some((d) => d.iri === iri));
/** The same choice, for a rule whose values are properties of the ontology. */
const PROPERTIES = 'properties';
/** One exact value, for a property that holds text, a number, a date or yes or no. */
const VALUE = 'value';
/** Whether the form can change this rule: it names the codes, datatypes or properties it allows or counts. */
export const canChange = (rule: Restriction, v: OntologyView) => !!listOf(rule, v) || (rule.kind === 'only' && listsDatatypes(rule, v)) || listsProperties(rule, v);

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const THING = 'http://www.w3.org/2002/07/owl#Thing';

/** The most text a message can have (packages/core, ruleNotes.ts). */
const MAX_MESSAGE = 500;
const LANGUAGES = ['en', 'cy', 'gd', 'ga', 'ar', 'bn', 'zh', 'nl', 'fr', 'de', 'hi', 'it', 'pl', 'pt', 'pa', 'es', 'ur'];
type Draft = { text: string; language: string };
export const blankMessage: Draft = { text: '', language: 'en' };
/** A rule's messages, ready to edit. */
export const drafts = (messages: RuleMessage[]): Draft[] => messages.map((m) => ({ text: m.text, language: m.language ?? '' }));
/** Messages as one text, to tell whether they differ. */
export const messagesKey = (messages: RuleMessage[] = []) => JSON.stringify(messages.map((m) => [m.language ?? '', m.text]).sort());
export const written = (drafts: Draft[]): RuleMessage[] => drafts.filter((d) => d.text.trim()).map((d) => ({ text: d.text.trim(), ...(d.language && { language: d.language }) }));
/** The language two messages are both in, as a rule has one for each. */
export const twice = (messages: RuleMessage[]) => messages.map((m) => m.language ?? '').find((l, i, all) => all.indexOf(l) !== i);

/** The words a rule shows, one box for each language. */
export function MessageFields({ value, onChange, example = 'Say where the visit was.' }: { value: Draft[]; onChange: (v: Draft[]) => void; example?: string }) {
  const [known] = useState(() => [...new Set([...LANGUAGES, ...value.map((d) => d.language)])].filter(Boolean));
  const set = (i: number, to: Partial<Draft>) => onChange(value.map((d, j) => (j === i ? { ...d, ...to } : d)));
  const clash = twice(written(value));
  const nth = (i: number) => (value.length > 1 ? ` ${i + 1}` : '');
  return (
    <fieldset className="space-y-3">
      <legend className="mb-1 text-sm font-medium">What to tell people whose data breaks it (optional)</legend>
      <p className="text-xs text-muted">Shown when someone checks their data, such as “{example}” Without it they see a general explanation.</p>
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
function AddressField({ checked, onChange, either, look, onLook }: { either?: boolean; checked: boolean; onChange: (v: boolean) => void; look: Look; onLook: (v: Look) => void }) {
  return (<div className="space-y-3">
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <span className="block font-medium">{either ? 'Each link must have a web address' : 'Each value must have a web address'}</span>
        <span className="block text-xs text-muted">Data has to link to something with an address of its own (an IRI). Details written in place, with no address, won’t do.{either && ' Text is not affected.'}</span>
      </span>
    </label>
    {checked && !either && <AddressLook value={look} onChange={onLook} />}
  </div>
  );
}

/** Proposes a rule about one property of a class: how many values it has, what they are, or both. With `change`, a rule's codes or strictness. */
export function RuleForm({ cls, change, onCancel, onProposed }: { cls: ClassView; change?: Restriction; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void }) {
  const { id, ontology, view, label } = useOntology();
  const v = view.data!;
  const [property, setProperty] = useState(change?.property ?? '');
  const [count, setCount] = useState<(typeof COUNTS)[number][0]>('');
  const [number, setNumber] = useState('1');
  const [type, setType] = useState(() => (!change ? '' : listsDatatypes(change, v) ? DATATYPES : listsProperties(change, v) ? PROPERTIES : SOME + listOf(change, v)));
  const [chosen, setChosen] = useState<string[]>(change?.oneOf ?? []);
  const [strictness, setStrictness] = useState<'must' | RuleStrength>(change?.strength ?? 'must');
  const [messages, setMessages] = useState<Draft[]>(change?.messages ? drafts(change.messages) : [blankMessage]);
  const [address, setAddress] = useState(!!change?.nodeKind);
  const [look, setLook] = useState(() => lookOf(change?.addressPattern));
  const [literal, setLiteral] = useState('');
  const [countsAll, setCountsAll] = useState(true);
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const byLabel = <T extends { iri: string }>(terms: T[]) => terms.filter((t) => !TEXT_ANNOTATIONS.has(t.iri)).sort((a, b) => label(a.iri).localeCompare(label(b.iri)));
  const either = eitherProperties(v).find((p) => p.iri === property);
  const links = !!either || v.objectProperties.some((p) => p.iri === property);
  const [kinds, setKinds] = useState<string[]>([]);
  const problem = useKindsProblem(kinds, false);
  const n = /^\d{1,9}$/.test(number.trim()) ? Number(number) : undefined;
  const strength = strictness === 'must' ? {} : { strength: strictness };
  const list = type.startsWith(SOME) ? type.slice(SOME.length) : undefined;
  // Codes that the rule names already are offered too, even if they're deprecated or in another list.
  const codes: ConceptView[] = list ? v.concepts.filter((c) => (c.inScheme.includes(list) && !c.deprecated) || chosen.includes(c.iri) || change?.oneOf?.includes(c.iri)) : [];
  const datatypes = type === DATATYPES ? [...new Set([...(v.datatypes ?? []).filter((d) => !d.deprecated).map((d) => d.iri), ...Object.keys(DATATYPE_NAMES), ...chosen, ...(change?.oneOf ?? [])])] : undefined;
  const picked = !!list || !!datatypes || type === PROPERTIES;
  const said = written(messages);
  const needsAddress = links && address;
  const addressLook = needsAddress && !either ? patternOf(look) : {};
  // A number can count only the values that are these, and leave room for others.
  const canCountSome = links && !either && !!count && !!type && type !== DATATYPES;
  const some = canCountSome && !countsAll;
  const counted: Restriction[] = count && n !== undefined && !some ? [{ property, kind: count, cardinality: n, ...strength }] : [];
  // An address is asked of the values, whatever else is. On its own it needs a rule to be on.
  const how: Pick<Restriction, 'kind' | 'cardinality'> = change ? { kind: change.kind, ...(change.cardinality !== undefined && { cardinality: change.cardinality }) } : some && count ? { kind: count, cardinality: n } : { kind: 'only' };
  const values: Restriction[] = picked ? (chosen.length && (!some || n !== undefined) ? [{ property, ...how, oneOf: chosen, ...strength }] : [])
    : type === VALUE ? (literal.trim() ? [{ property, kind: 'value', literal: literal.trim(), ...strength }] : [])
    : type === CHOICE ? [{ property, kind: 'only', anyOf: kinds, ...strength }]
      : type ? (some && n === undefined ? [] : [{ property, ...how, filler: type, ...strength }])
        : needsAddress && !counted.length ? [{ property, kind: 'only', ...(either ? { anyOf: either.range } : { filler: THING }), ...strength }] : [];
  const rules = [...counted, ...values].map((r, i, all): Restriction => ({ ...r, ...(said.length && { messages: said }), ...(needsAddress && i === all.length - 1 && { nodeKind: 'iri', ...(addressLook.pattern && { addressPattern: addressLook.pattern }) }) }));
  // By what it says: the page reads its rules again whenever the window gets focus.
  const isChanged = (r: Restriction) => !!change && sameRule(r, change) && r.strength === change.strength;
  const there = (r: Restriction) => cls.restrictions.find((x) => sameRule(x, r) && x.strength === r.strength);
  // The same rule, meant more or less strongly, is swapped for this one. So are the codes a rule as strong as this one allows, and yes for no.
  const swapped = (r: Restriction) => cls.restrictions.filter((x) => (sameRule(x, r) ? x.strength !== r.strength : x.kind === r.kind && x.property === r.property && x.strength === r.strength && (r.kind === 'only' ? (r.oneOf && x.oneOf) || (r.anyOf && x.anyOf) : r.kind === 'value' && isYesNo(property, v))));
  const replaced = change ? (rules.some((r) => isChanged(r) && there(r)) ? [] : [change]) : rules.flatMap((r) => (there(r) ? [] : swapped(r)));
  /** The messages a rule has now, with these in place of any in the same language. A rule being changed shows all it has, so these are the ones to keep. */
  const over = (old: RuleMessage[] = []) => (change ? said : [...old.filter((m) => !said.some((x) => x.language === m.language)), ...said]);
  const changes = rules.flatMap((r): ChangeOp[] => {
    const same = there(r);
    if (same) {
      // What the form opened with, not what the rule says since: someone may have changed it meanwhile.
      const seen = change && isChanged(r) ? change : same;
      const next = over(seen.messages);
      const reworded = messagesKey(next) !== messagesKey(seen.messages);
      const nodeKind = r.nodeKind && !seen.nodeKind ? 'iri' : change && seen.nodeKind && !r.nodeKind ? null : undefined;
      const pattern = nodeKind === null || r.addressPattern === seen.addressPattern || (!change && !r.addressPattern) ? undefined : r.addressPattern ?? null;
      if (!reworded && nodeKind === undefined && pattern === undefined) return [];
      return [{ op: 'updateRestriction', classIri: cls.iri, restriction: plain(same), set: { ...(reworded && { messages: next }), ...(nodeKind !== undefined && { nodeKind }), ...(pattern !== undefined && { addressPattern: pattern }) }, ...((reworded || pattern !== undefined) && { expect: { ...(reworded && { messages: seen.messages ?? [] }), ...(pattern !== undefined && { addressPattern: seen.addressPattern ?? null }) } }) }];
    }
    const old = change ? undefined : swapped(r)[0];
    const kept = over(old?.messages);
    return [{ op: 'addRestriction', classIri: cls.iri, restriction: { ...r, ...(kept.length && { messages: kept }), ...(old?.nodeKind && { nodeKind: old.nodeKind }), ...(old?.addressPattern && !r.addressPattern && { addressPattern: old.addressPattern }) } }];
  });
  const already = change ? [] : rules.filter(there);
  // Codes that the property's own list, or another list the class must use, leaves out all the same.
  const limits = [v.objectProperties.find((p) => p.iri === property)?.codeList, ...cls.restrictions.filter((r) => r.kind === 'only' && !r.strength && r.property === property).map((r) => r.filler)].filter((x) => v.conceptSchemes.some((s) => s.iri === x));
  const outside = list && !some ? limits.flatMap((l) => { const out = codes.filter((c) => chosen.includes(c.iri) && !c.inScheme.includes(l!)); return out.length ? [{ list: l!, out }] : []; })[0] : undefined;
  const borrowed = !cls.iri.startsWith(ontology.namespace);
  const valid = !!property && changes.length > 0 && !addressLook.problem && (!picked || chosen.length > 0) && (type !== VALUE || (!!literal.trim() && !exactProblem(property, v, literal))) && !(type === CHOICE && problem) && (!count || n !== undefined) && twice(said) === undefined;
  const choose = (value: string) => {
    setType(value);
    setLiteral('');
    if (value === CHOICE && either) setKinds(either.range);
    const iri = value.startsWith(SOME) ? value.slice(SOME.length) : undefined;
    // Start from what a rule for this property allows already, if its codes come from this list.
    setChosen(cls.restrictions.find((r) => r.kind === 'only' && r.property === property && (value === DATATYPES ? listsDatatypes(r, v) : value === PROPERTIES ? listsProperties(r, v) : !!iri && listOf(r, v) === iri))?.oneOf ?? []);
  };
  const save = useAction(async (submit: boolean) => {
    const title = change ? `Change a rule about ${label(property)} on “${label(cls.iri)}”` : `Add a rule about ${label(property)} to “${label(cls.iri)}”`;
    const ops: ChangeOp[] = [
      ...replaced.map((restriction) => ({ op: 'removeRestriction' as const, classIri: cls.iri, restriction: plain(restriction) })),
      ...changes,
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
            {byLabel([...v.datatypeProperties, ...v.objectProperties, ...eitherProperties(v)]).map((p) => <option key={p.iri} value={p.iri}>{label(p.iri)}</option>)}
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
          {either && <><option value={CHOICE}>Any one of several kinds</option><option value={THING}>A link to anything</option></>}
          {links && (
            <>
              <optgroup label="Things of the class">{byLabel(v.classes).map((c) => <option key={c.iri} value={c.iri}>{label(c.iri)}</option>)}</optgroup>
              {v.conceptSchemes.length > 0 && <optgroup label="Codes from the list">{byLabel(v.conceptSchemes).map((c) => <option key={c.iri} value={c.iri}>{label(c.iri)}</option>)}</optgroup>}
              {v.conceptSchemes.length > 0 && <optgroup label="Only some codes from the list">{byLabel(v.conceptSchemes).map((c) => <option key={c.iri} value={SOME + c.iri}>Some of {label(c.iri)}</option>)}</optgroup>}
              <optgroup label="Datatypes"><option value={DATATYPES}>Some datatypes, such as Date or String</option></optgroup>
              {!either && <optgroup label="Properties"><option value={PROPERTIES}>Some properties of this ontology</option></optgroup>}
            </>
          )}
          {(either || !links) && (
            <>
              {!either && datatypeOf(property, v) && <option value={VALUE}>{isYesNo(property, v) ? 'Always yes, or always no' : 'One exact value'}</option>}
              {!!v.datatypes?.length && <optgroup label="Datatypes defined here">{byLabel(v.datatypes).map((d) => <option key={d.iri} value={d.iri}>{label(d.iri)}</option>)}</optgroup>}
              <optgroup label="Standard datatypes">{Object.entries(DATATYPE_NAMES).map(([iri, name]) => <option key={iri} value={iri}>{name}</option>)}</optgroup>
            </>
          )}
        </Select>
      </Field></>}
      {canCountSome && <WhatCounts all={countsAll} onChange={setCountsAll} />}
      {type === VALUE && <ExactValue property={property} view={v} value={literal} onChange={setLiteral} single={((count === 'exactly' || count === 'max') && n === 1) || cls.restrictions.some((r) => r.property === property && !r.strength && !r.filler && !r.oneOf && (r.kind === 'exactly' || r.kind === 'max') && r.cardinality === 1)} />}
      {type === PROPERTIES && <>
        <CodePicker legend={some || (change && change.kind !== 'only') ? 'Properties to count' : 'Allowed properties'} noun="properties" codes={propertyChoices(v)} chosen={chosen} onChange={setChosen} />
        <p className="text-xs text-muted">Each value is then the address of a property itself, not what the property says. This suits data about other data, such as which details of an application were checked.</p>
      </>}
      {list && <CodePicker key={list} legend={`${some || (change && change.kind !== 'only') ? 'Codes to count' : 'Allowed codes'} from “${label(list)}”`} codes={codes} chosen={chosen} onChange={setChosen} />}
      {type === CHOICE && <KindPicker legend="Its values can be" value={kinds} onChange={setKinds} lists />}
      {type === CHOICE && problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
      {datatypes && <>
        <CodePicker legend="Allowed datatypes" noun="datatypes" codes={datatypes.map((iri) => ({ iri }))} chosen={chosen} onChange={setChosen} />
        <p className="text-xs text-muted">Each value is then the address of a datatype, not a date or a number itself. This suits data that describes other data, such as what a spreadsheet’s column holds.</p>
      </>}
      {links && <AddressField either={!!either} checked={address} onChange={setAddress} look={look} onLook={setLook} />}
      <Field label="How strict is it?">
        <Select value={strictness} onChange={(e) => setStrictness(e.target.value as typeof strictness)}>
          {STRENGTHS.map(([k, text]) => <option key={k} value={k}>{text}</option>)}
        </Select>
      </Field>
      <MessageFields value={messages} onChange={setMessages} />
      <div role="status" className="space-y-1 text-sm text-muted">
        {already.length > 0 && <p>“{already.map((r) => restrictionText(r, label)).join('” and “')}” {already.length > 1 ? 'are rules' : 'is a rule'} of {label(cls.iri)} already{changes.length ? '. This adds what is new to it' : ''}.</p>}
        {outside && <p>{outside.out.map((c) => `“${label(c.iri)}”`).join(' and ')} {outside.out.length > 1 ? 'aren’t' : 'isn’t'} in “{label(outside.list)}”, which these values already have to come from, so data can’t use {outside.out.length > 1 ? 'them' : 'it'}.</p>}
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
  const [messages, setMessages] = useState<Draft[]>(had.length ? drafts(had) : [blankMessage]);
  const [address, setAddress] = useState(!!rule.nodeKind);
  const [look, setLook] = useState(() => lookOf(rule.addressPattern));
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  useEffect(() => ref.current?.querySelector('textarea')?.focus(), [ref]);
  const either = eitherProperties(v).some((p) => p.iri === rule.property);
  const links = either || v.objectProperties.some((p) => p.iri === rule.property);
  // A rule that is only there to ask for an address says nothing without it: that one is removed instead.
  const bare = !either && rule.kind === 'only' && rule.filler === THING;
  const said = written(messages);
  const reworded = messagesKey(said) !== messagesKey(had);
  const moved = address !== !!rule.nodeKind;
  const { pattern, problem } = address && links && !either ? patternOf(look) : {};
  const relooked = address && !problem && pattern !== rule.addressPattern;
  const text = restrictionText(rule, label);
  const save = useAction(async (submit: boolean) => {
    const op: ChangeOp = {
      op: 'updateRestriction', classIri: cls.iri, restriction: plain(rule),
      set: { ...(reworded && { messages: said }), ...(moved && { nodeKind: address ? 'iri' : null }), ...(relooked && { addressPattern: pattern ?? null }) },
      ...((reworded || relooked) && { expect: { ...(reworded && { messages: had }), ...(relooked && { addressPattern: rule.addressPattern ?? null }) } }),
    };
    const title = `Change ${moved || relooked ? 'a rule' : 'the message of a rule'} about ${compactIri(rule.property, v.prefixes)} on “${label(cls.iri)}”`;
    const cr = await api.createChangeRequest(id, { title, description: reason.trim() || `${label(cls.iri)}: ${text}.`, kind: 'feature', ops: [op], submit });
    if (alive.current) onProposed(cr);
  });
  const valid = (reworded || moved || relooked) && !problem && twice(said) === undefined;
  return (
    <form ref={ref} aria-label={`Change the message of a rule on ${label(cls.iri)}`} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) void save.run(true); }}>
      <h2 className="text-lg font-semibold">Change the message of a rule on “{label(cls.iri)}”</h2>
      <p className="font-mono text-sm break-words">{text}</p>
      <p className="text-sm text-muted">A new message changes only what people read. {links && 'Asking more of web addresses can make existing data fail. '}{PROPOSED}</p>
      <MessageFields value={messages} onChange={setMessages} />
      {links && !bare && <AddressField either={either} checked={address} onChange={setAddress} look={look} onLook={setLook} />}
      {bare && <AddressLook value={look} onChange={setLook} />}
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
