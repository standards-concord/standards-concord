/** Rules between the properties of a record (docs/rules-between-fields.md) in proposals from the AI and in descriptions of edits. */
import { type FieldRule, type FieldTest, type OntologyGraph, expandIRI, fieldRuleKey, fieldRuleText, mapFieldRule, namesValues } from '@concord/core';
import type { ChangeOp } from '@concord/core/types';
import type { ProposedFieldRule, ProposedTerm } from '../llm/schemas.js';

type Resolve = (name: string, kind: ProposedTerm['kind']) => string;

/** The rule a proposal means, or undefined if it leaves out something its kind needs. `holds` says what the values given for a property are: links to codes, or text, with its datatype when that has to be said. */
export function proposedFieldRule(x: ProposedFieldRule, r: Resolve, holds: (property: string, values: string[]) => { codes: boolean; datatype?: string }): FieldRule | undefined {
  const rest = { ...(x.strength && x.strength !== 'must' && { strength: x.strength }), ...(x.message?.trim() && { messages: [{ text: x.message, language: 'en' }] }) };
  const property = (p: string) => r(p, 'datatypeProperty');
  const test = (t: NonNullable<ProposedFieldRule['when']>): FieldTest => {
    const p = property(t.property);
    const { is } = t;
    if (!namesValues({ property: p, is })) return { property: p, is };
    const values = t.values ?? [];
    const kind = holds(p, values);
    if (!t.datatype && kind.codes) return { property: p, is: t.is, values: values.map((v) => r(v, 'individual')) };
    const datatype = t.datatype ? r(t.datatype, 'datatype') : kind.datatype;
    return { property: p, is: t.is, values, ...(datatype && { datatype }) };
  };
  if (x.kind === 'compare') return x.property && x.compare && x.other ? { kind: 'compare', property: property(x.property), compare: x.compare, other: property(x.other), ...(x.link && { link: r(x.link, 'objectProperty') }), ...rest } : undefined;
  if (x.kind === 'linked') {
    if (!x.link || !x.property || !x.values?.length) return undefined;
    const asked = test({ property: x.property, is: 'oneOf', values: x.values, datatype: undefined });
    return { kind: 'linked', link: r(x.link, 'objectProperty'), property: asked.property, values: asked.values!, ...(asked.datatype && { datatype: asked.datatype }), ...rest };
  }
  if (x.kind === 'group') return x.count && x.properties?.length ? { kind: 'group', count: x.count, properties: x.properties.map(property), ...rest } : undefined;
  if (x.kind === 'types') return x.states && x.types?.length ? { kind: 'types', is: x.states, types: x.types.map((t) => r(t, 'class')), ...rest } : undefined;
  return x.when && x.then ? { kind: 'condition', when: test(x.when), then: test(x.then), ...rest } : undefined;
}

/** Adds a class's rules between properties. One that is there already gets the new strength or message, and keeps the message it has otherwise. */
export function fieldRuleOps(graph: OntologyGraph, classIri: string, rules: FieldRule[]): ChangeOp[] {
  const full = (iri: string) => expandIRI(iri, graph.prefixes);
  const cls = graph.term(full(classIri));
  const held = (cls?.kind === 'class' && cls.fieldRules) || [];
  return rules.flatMap((rule): ChangeOp[] => {
    const key = fieldRuleKey(mapFieldRule(rule, full));
    const same = held.find((x) => fieldRuleKey(x) === key);
    if (!same) return [{ op: 'addFieldRule', classIri, rule }];
    const messages = rule.messages ? [...(same.messages ?? []).filter((m) => m.language !== 'en'), ...rule.messages] : same.messages;
    if (same.strength !== rule.strength) return [{ op: 'removeFieldRule', classIri, rule: same }, { op: 'addFieldRule', classIri, rule: { ...rule, ...(messages && { messages }) } }];
    return rule.messages ? [{ op: 'updateFieldRule', classIri, rule: same, set: { messages: messages! } }] : [];
  });
}

/** One line for an edit to a rule between properties. */
export function describeFieldRuleOp(op: Extract<ChangeOp, { op: 'addFieldRule' | 'removeFieldRule' | 'updateFieldRule' }>, compact: (iri: string) => string): string {
  const text = `“${fieldRuleText(op.rule, { label: compact, isTime: () => undefined })}”`;
  const said = (messages: FieldRule['messages']) => (messages ?? []).map((m) => `“${m.text}”${m.language && m.language !== 'en' ? ` (${m.language})` : ''}`).join(', ');
  if (op.op === 'removeFieldRule') return `Remove a rule from ${compact(op.classIri)}: ${text}`;
  if (op.op === 'addFieldRule') return `Add a rule to ${compact(op.classIri)}: ${text}${op.rule.messages?.length ? `; message: ${said(op.rule.messages)}` : ''}`;
  return `Change the rule ${text} of ${compact(op.classIri)}: ${op.set?.messages?.length ? `message: ${said(op.set.messages)}` : 'remove its message'}`;
}
