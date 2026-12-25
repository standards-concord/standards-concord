import { useId, useState } from 'react';
import type { ChangeOp, ChangeRequestDetail } from '@concord/shared';
import type { ClassView, FieldRule, FieldTest, OntologyView, RuleMessage, RuleStrength } from '@concord/core/types';
import { type Comparison, MAX_GROUP, MAX_TEST_VALUES, MAX_TYPES, fieldRuleKey, fieldRuleProperties, fieldRuleText, keptAs, namesValues, orderOf } from '@concord/core/field-rules';
import { TEXT_ANNOTATIONS } from '@concord/core/term-rules';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { ruleWords } from '../lib/ontology';
import { type Choice, cannotCompare, goTogether, holdsOne, inBoth, inOrder, isComplete, kindOf, opposedTypes, propertyGroups, typeChoices, valueChoices, writtenProblem } from '../lib/fieldRuleChoices';
import { eitherProperties, kindWords } from '../lib/valueKinds';
import { useOntology } from '../pages/ontology/Layout';
import { Field, InlineError, Input, Select, Textarea } from './ui';
import { Reason, SaveButtons, useFormLifetime } from './CodeLists';
import { MessageFields, STRENGTHS, blankMessage, drafts, messagesKey, twice, written } from './ClassRules';
import { PROPOSED } from './DefineTerms';

const KINDS = [['compare', 'Compare one property with another'], ['group', 'How many of several properties are given'], ['condition', 'When one property is given or has a value, ask something of another'], ['types', 'Which types a record states']] as const;
const COMPARE = [['lessThan', 'be before, or less than'], ['lessThanOrEquals', 'not be after, or more than'], ['equals', 'be the same as'], ['disjoint', 'be different from']] as const;
const COUNT = [['atLeastOne', 'At least one'], ['exactlyOne', 'Exactly one'], ['atMostOne', 'No more than one']] as const;
const WHEN = [['given', 'is given'], ['notGiven', 'is not given'], ['oneOf', 'is one of these']] as const;
const THEN = [['given', 'must be given'], ['notGiven', 'must not be given'], ['oneOf', 'must be one of these'], ['includes', 'must include one of these'], ['excludes', 'must not include any of these']] as const;
const TYPES = [['includes', 'It must also state these types'], ['excludes', 'It must not state these types']] as const;

const [LABEL, COMMENT] = [...TEXT_ANNOTATIONS];
const ANY_TEXT_NAMES: Record<string, string> = { [LABEL]: 'Label (rdfs:label)', [COMMENT]: 'Comment (rdfs:comment)' };

/** Tick boxes, with a box to filter them when there are many. */
function Choices({ legend, hint, choices, chosen, max, onChange }: { legend: string; hint?: string; choices: Choice[]; chosen: string[]; max: number; onChange: (values: string[]) => void }) {
  const id = useId();
  const [filter, setFilter] = useState('');
  const q = filter.trim().toLowerCase();
  const shown = choices.filter((c) => !q || `${c.text} ${c.note ?? ''}`.toLowerCase().includes(q));
  return (
    <fieldset aria-describedby={`${id}-count`}>
      <legend className="mb-1 text-sm font-medium">{legend}</legend>
      {hint && <p className="mb-1 text-xs text-muted">{hint}</p>}
      {choices.length > 15 && <Field label={`Filter: ${legend}`} className="mb-2"><Input value={filter} onChange={(e) => setFilter(e.target.value)} /></Field>}
      <div className="max-h-60 overflow-y-auto rounded-md border border-line px-3 py-1">
        {shown.map((c) => (
          <label key={c.value} className="flex min-h-9 items-start gap-2 py-1.5 text-sm">
            <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]" checked={chosen.includes(c.value)} disabled={!chosen.includes(c.value) && chosen.length >= max}
              onChange={(e) => onChange(e.target.checked ? [...chosen, c.value] : chosen.filter((x) => x !== c.value))} />
            <span className="min-w-0 break-words">{c.text}{c.note && <span className="text-muted"> ({c.note})</span>}</span>
          </label>
        ))}
        {!shown.length && <p className="py-1.5 text-sm text-muted">{choices.length ? `Nothing matches “${filter}”.` : 'There is nothing to choose from yet.'}</p>}
      </div>
      <p id={`${id}-count`} role="status" className="mt-1 text-xs text-muted">{chosen.length} chosen{chosen.length >= max ? `, which is the most a rule can have` : ''}</p>
    </fieldset>
  );
}

function PropertySelect({ name, value, groups, text, allow, onChange }: { name: string; value: string; groups: { own: string[]; other: string[] }; text?: boolean; allow?: (iri: string) => boolean; onChange: (iri: string) => void }) {
  const { label } = useOntology();
  const option = (iri: string) => <option key={iri} value={iri} disabled={!!allow && !allow(iri) && iri !== value}>{label(iri)}</option>;
  return (
    <Field label={name}>
      <Select required value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose a property</option>
        {groups.own.length > 0 && <optgroup label="Its own properties">{groups.own.map(option)}</optgroup>}
        {groups.other.length > 0 && <optgroup label="Other properties">{groups.other.map(option)}</optgroup>}
        {text && <optgroup label="Text any thing can have">{[LABEL, COMMENT].map((iri) => <option key={iri} value={iri}>{ANY_TEXT_NAMES[iri]}</option>)}</optgroup>}
        {value && ![...groups.own, ...groups.other, ...(text ? [LABEL, COMMENT] : [])].includes(value) && option(value)}
      </Select>
    </Field>
  );
}

/** One half of a condition: a property, and what is so of it. `lines` holds the values as they are typed, one on each line. */
type Half = { property: string; is: FieldTest['is']; ticked: string[]; lines: string; /** For a property that takes links or text: the datatype of the values when they are text. */ text?: string };
const half = (t?: FieldTest): Half => ({ property: t?.property ?? '', is: t?.is ?? 'given', ticked: t?.values ?? [], lines: (t?.values ?? []).join('\n'), text: t?.datatype });
function testOf(h: Half, v: OntologyView, label: (iri: string) => string): FieldTest {
  if (!namesValues(h)) return { property: h.property, is: h.is };
  const { link, datatype } = kindOf(v, h.property, h.text);
  // Ticked values are said in the order they are offered in, which for codes is their list's own.
  const choices = valueChoices(v, h.property, label, h.ticked, h.text);
  const values = choices ? choices.map((c) => c.value).filter((x) => h.ticked.includes(x)) : [...new Set(h.lines.split('\n').map((x) => x.trim()).filter(Boolean))];
  return { property: h.property, is: h.is, values, ...(!link && datatype && { datatype }) };
}

/** `other` is the other half. Both can be about one property when they say which of its values go together. */
function HalfFields({ first, value, test, groups, other, kept, onChange }: { first: boolean; value: Half; test: FieldTest; groups: { own: string[]; other: string[] }; other: Half; kept?: FieldTest; onChange: (h: Half) => void }) {
  const { view, label } = useOntology();
  const v = view.data!;
  const { datatype, either } = kindOf(v, value.property, value.text);
  const names = namesValues(value);
  const same = !!value.property && value.property === other.property;
  const together = first ? goTogether(value, other) : other.is === 'oneOf';
  /** What can be asked: of the values of a text any thing can have, nothing, and of one property only which of its values go together. */
  const can = (is: Half['is']) => !(namesValues({ property: '', is }) && TEXT_ANNOTATIONS.has(value.property)) && (!same || (first ? is === 'oneOf' : is === 'includes' || is === 'excludes'));
  const choices = names && value.property ? valueChoices(v, value.property, label, kept?.property === value.property && (!either || kept.datatype === value.text) ? kept.values : [], value.text) : undefined;
  const problem = !choices && test.values?.map((x) => writtenProblem(x, datatype)).find((x) => x);
  const order = orderOf(datatype);
  const example = order && { date: '2026-11-04', dateTime: '2026-11-04T10:00:00', time: '09:30:00', number: '5' }[order];
  return (
    <fieldset className="space-y-3 rounded-md border border-line p-3">
      <legend className="px-1 text-sm font-medium">{first ? 'When' : 'Then'}</legend>
      {!first && together && <p className="text-xs text-muted">This can be the same property, to say which of its values go together.</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        <PropertySelect name={first ? 'This property' : 'This other property'} value={value.property} groups={groups} text={!names} allow={(iri) => iri !== other.property || together}
          onChange={(property) => onChange({ ...value, property, is: !first && property === other.property && value.is !== 'excludes' ? 'includes' : value.is, ticked: [], lines: '', text: undefined })} />
        <Field label={first ? 'Condition' : 'What is asked'}>
          <Select value={value.is} onChange={(e) => onChange({ ...value, is: e.target.value as Half['is'] })}>
            {(first ? WHEN : THEN).map(([k, text]) => <option key={k} value={k} disabled={!can(k)}>{text}</option>)}
          </Select>
        </Field>
      </div>
      {names && either && (
        <Field label={`Kind of value of ${label(value.property)}`} hint="Its values can be links or text, and this rule is about one of the two.">
          <Select value={value.text ?? ''} onChange={(e) => onChange({ ...value, text: e.target.value || undefined, ticked: [], lines: '' })}>
            <option value="">Codes, or other things here</option>
            {[...new Set([...either, ...(value.text ? [value.text] : [])])].map((d) => <option key={d} value={d}>{kindWords(d, label)}</option>)}
          </Select>
        </Field>
      )}
      {names && value.property && (choices
        ? <Choices key={`${value.property} ${value.text ?? ''}`} legend={`Values of ${label(value.property)}`} choices={choices} chosen={value.ticked} max={MAX_TEST_VALUES} onChange={(ticked) => onChange({ ...value, ticked })} />
        : <Field label={`Values of ${label(value.property)}`} hint={`One on each line${example ? `, such as ${example}` : ', exactly as they are in the data'}.`}>
            <Textarea rows={3} dir="auto" value={value.lines} onChange={(e) => onChange({ ...value, lines: e.target.value })} />
          </Field>)}
      {problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
    </fieldset>
  );
}

type FormProps = { cls: ClassView; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void };

/** Proposes a rule between properties of a class. With `change`, another in place of that one, or other words for it. */
export function FieldRuleForm({ cls, change, onCancel, onProposed }: FormProps & { change?: FieldRule }) {
  const { id, ontology, view, label } = useOntology();
  const v = view.data!;
  const [kind, setKind] = useState<FieldRule['kind'] | ''>(change?.kind ?? '');
  const compared = change?.kind === 'compare' ? change : undefined;
  const [property, setProperty] = useState(compared?.property ?? '');
  const [compare, setCompare] = useState<Comparison>(compared?.compare ?? 'lessThan');
  const [other, setOther] = useState(compared?.other ?? '');
  const [count, setCount] = useState(change?.kind === 'group' ? change.count : 'atLeastOne');
  const [members, setMembers] = useState<string[]>(change?.kind === 'group' ? change.properties : []);
  const condition = change?.kind === 'condition' ? change : undefined;
  const [when, setWhen] = useState(() => half(condition?.when));
  const [then, setThen] = useState(() => half(condition?.then));
  const typed = change?.kind === 'types' ? change : undefined;
  const [states, setStates] = useState<(typeof TYPES)[number][0]>(typed?.is ?? 'includes');
  const [types, setTypes] = useState<string[]>(typed?.types ?? []);
  const [strictness, setStrictness] = useState<'must' | RuleStrength>(change?.strength ?? 'must');
  const [messages, setMessages] = useState(() => (change?.messages ? drafts(change.messages) : [blankMessage]));
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const words = ruleWords(label);
  const groups = propertyGroups(v, cls.iri, label);
  const said = written(messages);
  const strength = strictness === 'must' ? {} : { strength: strictness };
  const [first, second] = [testOf(when, v, label), testOf(then, v, label)];
  const rule: FieldRule | undefined = kind === 'compare' ? { kind, property, compare, other, ...strength } : kind === 'group' ? { kind, count, properties: members, ...strength } : kind === 'condition' ? { kind, when: first, then: second, ...strength } : kind === 'types' ? { kind, is: states, types, ...strength } : undefined;
  const complete = !!rule && isComplete(rule);
  const clash = kind === 'condition' ? inBoth(first, second) : [];
  const alone = kind === 'condition' && complete && first.property === second.property && holdsOne(v, cls, first.property);
  const badValue = kind === 'condition' && [first, second].some((t) => t.datatype && t.values?.some((x) => writtenProblem(x, t.datatype)));
  const mismatch = kind === 'compare' && complete && cannotCompare(v, compare, property, other);
  const against = kind === 'types' && strictness === 'must' ? opposedTypes(cls, states, types, change) : [];
  const text = complete ? fieldRuleText(rule, words) : '';
  const listed = complete ? keptAs(rule) : undefined;

  // By what it says: the page reads its rules again whenever the window gets focus.
  const says = complete ? fieldRuleKey(rule) : undefined;
  const held = (cls.fieldRules ?? []).find((r) => fieldRuleKey(r) === says);
  const isSame = !!change && says === fieldRuleKey(change) && rule!.strength === change.strength;
  const already = !!held && held.strength === rule?.strength && !isSame;
  /** The rules this one takes the place of: the one being changed, and the same one meant more or less strongly. */
  const replaced = !complete || isSame ? [] : [...new Map([change, held].filter((r) => r !== undefined).map((r) => [fieldRuleKey(r), r])).values()];
  const kept: RuleMessage[] = change ? said : [...(held?.messages ?? []).filter((m) => !said.some((x) => x.language === m.language)), ...said];
  const reworded = isSame && messagesKey(said) !== messagesKey(change.messages);
  const ops: ChangeOp[] = !complete || already ? [] : isSame
    ? reworded ? [{ op: 'updateFieldRule', classIri: cls.iri, rule: change, set: { messages: said }, expect: { messages: change.messages ?? [] } }] : []
    : [...replaced.map((r): ChangeOp => ({ op: 'removeFieldRule', classIri: cls.iri, rule: r })), { op: 'addFieldRule', classIri: cls.iri, rule: { ...rule, ...(kept.length && { messages: kept }) } }];
  const valid = ops.length > 0 && !badValue && !mismatch && !against.length && twice(said) === undefined;
  const borrowed = !cls.iri.startsWith(ontology.namespace);
  const save = useAction(async (submit: boolean) => {
    const title = change ? `Change a rule between properties of “${label(cls.iri)}”` : `Add a rule between properties to “${label(cls.iri)}”`;
    const cr = await api.createChangeRequest(id, { title, description: reason.trim() || `${label(cls.iri)}: ${text}.`, kind: 'feature', ops, submit });
    if (alive.current) onProposed(cr);
  });
  const missing = change && fieldRuleProperties(change).filter((p) => !TEXT_ANNOTATIONS.has(p) && !v.objectProperties.some((x) => x.iri === p) && !v.datatypeProperties.some((x) => x.iri === p) && !eitherProperties(v).some((x) => x.iri === p));
  return (
    <form ref={ref} aria-label={`${change ? 'Change a rule between properties of' : 'Add a rule between properties to'} ${label(cls.iri)}`} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) void save.run(true); }}>
      <h2 className="text-lg font-semibold">{change ? `Change a rule between properties of “${label(cls.iri)}”` : `Add a rule between properties to “${label(cls.iri)}”`}</h2>
      <p className="text-sm text-muted">A rule about several properties or values of the same {label(cls.iri)}, such as a start date before an end date, or about the types it states. {PROPOSED}</p>
      <Field label="Kind of rule" hint={kind ? undefined : 'To say which values of one property go together, or never do, choose the kind that starts with “When”.'}>
        <Select required value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="">Choose a kind</option>
          {KINDS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}
        </Select>
      </Field>
      {kind === 'compare' && (
        <div className="grid gap-3 sm:grid-cols-3">
          <PropertySelect name="Property" value={property} groups={groups} allow={(iri) => !inOrder(v, iri)} onChange={setProperty} />
          <Field label="Must"><Select value={compare} onChange={(e) => setCompare(e.target.value as Comparison)}>{COMPARE.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</Select></Field>
          <PropertySelect name="Other property" value={other} groups={groups} allow={(iri) => iri !== property && !(property && cannotCompare(v, compare, property, iri))} onChange={setOther} />
        </div>
      )}
      {kind === 'group' && (
        <>
          <Field label="How many must be given"><Select value={count} onChange={(e) => setCount(e.target.value as typeof count)}>{COUNT.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</Select></Field>
          <Choices legend="Of these properties" hint={`Choose 2 to ${MAX_GROUP}.`} max={MAX_GROUP} chosen={members} onChange={setMembers}
            choices={[...new Set([...groups.own, ...groups.other, LABEL, COMMENT, ...members])].map((iri) => ({ value: iri, text: ANY_TEXT_NAMES[iri] ?? label(iri) }))} />
        </>
      )}
      {kind === 'condition' && (
        <>
          <HalfFields first value={when} test={first} groups={groups} other={then} kept={condition?.when} onChange={setWhen} />
          <HalfFields first={false} value={then} test={second} groups={groups} other={when} kept={condition?.then} onChange={setThen} />
        </>
      )}
      {kind === 'types' && (
        <>
          <p className="text-sm text-muted">Data gives the types of each {label(cls.iri)} by name. A type counts only if it’s named: one that follows from a narrower type doesn’t.</p>
          <Field label="What is asked"><Select value={states} onChange={(e) => setStates(e.target.value as typeof states)}>{TYPES.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</Select></Field>
          <Choices legend="Types" hint={`Choose 1 to ${MAX_TYPES}. A class of another vocabulary has to be reused here first.`} max={MAX_TYPES} chosen={types} onChange={setTypes} choices={typeChoices(v, cls.iri, label, typed?.types)} />
        </>
      )}
      <Field label="How strict is it?">
        <Select value={strictness} onChange={(e) => setStrictness(e.target.value as typeof strictness)}>
          {STRENGTHS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}
        </Select>
      </Field>
      <MessageFields value={messages} onChange={setMessages} example={kind === 'group' ? 'Give an email address or a phone number.' : kind === 'types' ? (states === 'includes' ? 'Name both types, not only the narrower one.' : 'Leave out the general type.') : 'The end date has to be after the start date.'} />
      <div role="status" className="space-y-1 text-sm text-muted">
        {complete && <p>In words: <strong className="font-medium text-fg">{text}</strong>.</p>}
        {listed && <p>It will be listed as “{fieldRuleText(listed, words)}”, which means the same.</p>}
        {complete && (kind === 'compare' && compare === 'equals') && <p>If one of the two is given, the other has to be too.</p>}
        {clash.length > 0 && <p>Choose different values in each part: {clash.map((x) => (first.datatype ? `“${x}”` : label(x))).join(', ')} {clash.length > 1 ? 'are' : 'is'} in both.</p>}
        {alone && <p>{label(first.property)} can have only one value here, so it never has values from both parts.</p>}
        {against.length > 0 && <p>Another rule here {states === 'includes' ? 'forbids' : 'asks for'} {against.map(label).join(', ')}, so no record could follow both.</p>}
        {mismatch && <p>These two hold different kinds of value, so data can’t be compared this way.</p>}
        {already && <p>{label(cls.iri)} has this rule already.</p>}
        {replaced.length > 0 && !already && <p>This replaces “{replaced.map((r) => fieldRuleText(r, words)).join('” and “')}”.</p>}
        {!!missing?.length && <p>{missing.map(label).join(' and ')} is no longer a property of this ontology, so this rule can’t be changed, only removed.</p>}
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

/** Proposes taking a rule between properties off a class. */
export function RemoveFieldRuleForm({ cls, rule, onCancel, onProposed }: FormProps & { rule: FieldRule }) {
  const { id, label } = useOntology();
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const text = fieldRuleText(rule, ruleWords(label));
  const save = useAction(async (submit: boolean) => {
    const cr = await api.createChangeRequest(id, { title: `Remove a rule between properties from “${label(cls.iri)}”`, description: reason.trim() || `${label(cls.iri)}: ${text}.`, kind: 'feature', ops: [{ op: 'removeFieldRule', classIri: cls.iri, rule }], submit });
    if (alive.current) onProposed(cr);
  });
  return (
    <form ref={ref} aria-label={`Remove a rule between properties from ${label(cls.iri)}`} className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save.run(true); }}>
      <h2 className="text-lg font-semibold">Remove a rule from “{label(cls.iri)}”</h2>
      <p className="text-sm">{text}</p>
      <p className="text-sm text-muted">Data will no longer be checked for this. {PROPOSED}</p>
      <Reason value={reason} onChange={setReason} />
      <InlineError error={save.error} />
      <SaveButtons cancel={onCancel} save={() => void save.run(false)} pending={save.pending} disabled={false} />
    </form>
  );
}
