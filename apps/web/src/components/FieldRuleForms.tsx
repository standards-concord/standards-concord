import { useState } from 'react';
import type { ChangeOp, ChangeRequestDetail } from '@concord/shared';
import type { ClassView, FieldRule, FieldTest, RuleMessage, RuleStrength } from '@concord/core/types';
import { type Comparison, MAX_GROUP, MAX_TYPES, fieldRuleKey, fieldRuleProperties, fieldRuleText, keptAs, linkedTest, namesValues } from '@concord/core/field-rules';
import { TEXT_ANNOTATIONS } from '@concord/core/term-rules';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { ruleWords } from '../lib/ontology';
import { cannotCompare, goTogether, holdsOne, inBoth, inOrder, isComplete, linkedGroups, opposedTypes, propertyGroups, typeChoices, writtenProblem } from '../lib/fieldRuleChoices';
import { eitherProperties } from '../lib/valueKinds';
import { useOntology } from '../pages/ontology/Layout';
import { Field, InlineError, Select } from './ui';
import { ANY_TEXT_NAMES, COMMENT, Choices, type Half, LABEL, PropertySelect, ValueFields, half, testOf } from './FieldRuleParts';
import { ComparedFrom, LinkNotes, LinkedValueFields } from './LinkedRuleFields';
import { Reason, SaveButtons, useFormLifetime } from './CodeLists';
import { MessageFields, STRENGTHS, blankMessage, drafts, messagesKey, twice, written } from './ClassRules';
import { PROPOSED } from './DefineTerms';

const KINDS = [['compare', 'Compare one property with another, here or on a linked record'], ['group', 'How many of several properties are given'], ['condition', 'When one property is given or has a value, ask something of another'], ['linked', 'Which values a linked record can have'], ['types', 'Which types a record states']] as const;
const COMPARE = [['lessThan', 'be before, or less than'], ['lessThanOrEquals', 'not be after, or more than'], ['equals', 'be the same as'], ['disjoint', 'be different from']] as const;
const COUNT = [['atLeastOne', 'At least one'], ['exactlyOne', 'Exactly one'], ['atMostOne', 'No more than one']] as const;
const WHEN = [['given', 'is given'], ['notGiven', 'is not given'], ['oneOf', 'is one of these']] as const;
const THEN = [['given', 'must be given'], ['notGiven', 'must not be given'], ['oneOf', 'must be one of these'], ['includes', 'must include one of these'], ['excludes', 'must not include any of these']] as const;
const TYPES = [['includes', 'It must also state these types'], ['excludes', 'It must not state these types']] as const;

/** `other` is the other half. Both can be about one property when they say which of its values go together. */
function HalfFields({ first, value, test, groups, other, kept, onChange }: { first: boolean; value: Half; test: FieldTest; groups: { own: string[]; other: string[] }; other: Half; kept?: FieldTest; onChange: (h: Half) => void }) {
  const names = namesValues(value);
  const same = !!value.property && value.property === other.property;
  const together = first ? goTogether(value, other) : other.is === 'oneOf';
  /** What can be asked: of the values of a text any thing can have, nothing, and of one property only which of its values go together. */
  const can = (is: Half['is']) => !(namesValues({ property: '', is }) && TEXT_ANNOTATIONS.has(value.property)) && (!same || (first ? is === 'oneOf' : is === 'includes' || is === 'excludes'));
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
      {names && <ValueFields value={value} test={test} kept={kept} onChange={onChange} />}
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
  const asked = change?.kind === 'linked' ? change : undefined;
  const [link, setLink] = useState(compared?.link ?? asked?.link ?? '');
  const [there, setThere] = useState<Half>(() => (asked ? half(linkedTest(asked)) : { ...half(), is: 'oneOf' }));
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
  const third = testOf(there, v, label);
  const rule: FieldRule | undefined = kind === 'compare' ? { kind, property, compare, other, ...(link && { link }), ...strength } : kind === 'linked' ? { kind, link, property: third.property, values: third.values ?? [], ...(third.datatype && { datatype: third.datatype }), ...strength } : kind === 'group' ? { kind, count, properties: members, ...strength } : kind === 'condition' ? { kind, when: first, then: second, ...strength } : kind === 'types' ? { kind, is: states, types, ...strength } : undefined;
  const complete = !!rule && isComplete(rule);
  const clash = kind === 'condition' ? inBoth(first, second) : [];
  const alone = kind === 'condition' && complete && first.property === second.property && holdsOne(v, cls, first.property);
  const badValue = (kind === 'condition' ? [first, second] : kind === 'linked' ? [third] : []).some((t) => t.datatype && t.values?.some((x) => writtenProblem(x, t.datatype)));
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
      <p className="text-sm text-muted">A rule about several properties or values of the same {label(cls.iri)}, such as a start date before an end date, about a record it links to, or about the types it states. {PROPOSED}</p>
      <Field label="Kind of rule" hint={kind ? undefined : 'To say which values of one property go together, or never do, choose the kind that starts with “When”.'}>
        <Select required value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="">Choose a kind</option>
          {KINDS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}
        </Select>
      </Field>
      {kind === 'compare' && (
        <>
        <ComparedFrom cls={cls} link={link} onChange={(to) => { setLink(to); setProperty(''); }} />
        <div className="grid gap-3 sm:grid-cols-3">
          <PropertySelect name={link ? 'Property of the linked record' : 'Property'} value={property} groups={link ? linkedGroups(v, cls, link, label) : groups} allow={(iri) => !inOrder(v, iri)} onChange={setProperty} />
          <Field label="Must"><Select value={compare} onChange={(e) => setCompare(e.target.value as Comparison)}>{COMPARE.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</Select></Field>
          <PropertySelect name={link ? `Property of this ${label(cls.iri)}` : 'Other property'} value={other} groups={groups} allow={(iri) => (!!link || iri !== property) && !(property && cannotCompare(v, compare, property, iri))} onChange={setOther} />
        </div>
        {link && <LinkNotes cls={cls} link={link} compare={compare} />}
        </>
      )}
      {kind === 'linked' && <LinkedValueFields cls={cls} link={link} value={there} kept={asked} onLink={(to) => { setLink(to); setThere({ ...half(), is: 'oneOf' }); }} onChange={setThere} />}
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
      <MessageFields value={messages} onChange={setMessages} example={kind === 'group' ? 'Give an email address or a phone number.' : kind === 'types' ? (states === 'includes' ? 'Name both types, not only the narrower one.' : 'Leave out the general type.') : kind === 'linked' ? 'The application has to be approved first.' : 'The end date has to be after the start date.'} />
      <div role="status" className="space-y-1 text-sm text-muted">
        {complete && <p>In words: <strong className="font-medium text-fg">{text}</strong>.</p>}
        {listed && <p>It will be listed as “{fieldRuleText(listed, words)}”, which means the same.</p>}
        {complete && (kind === 'compare' && compare === 'equals') && <p>{link ? `If the linked record gives its value, this ${label(cls.iri)} has to give the same.` : 'If one of the two is given, the other has to be too.'}</p>}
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
