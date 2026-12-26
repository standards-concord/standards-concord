/**
 * Rules between fields in LinkML. How many of several, and conditions, are LinkML class rules, which its JSON Schema
 * generator reads. LinkML can't compare two slots, say which types a record states, or say that a rule is only advice, so an `owl_field_rules`
 * annotation holds every rule in full, and that is what Concord reads back.
 */
import type { FieldRule, FieldTest } from './types.js';
import { type FieldRuleWords, fieldRuleText, mapFieldRule, orderOf } from './fieldRules.js';
import { NS } from './ns.js';

type Obj = Record<string, unknown>;

export interface LinkmlNames {
  slot: (property: string) => string;
  /** Whether a record can have several values for it, which LinkML then holds in a list. */
  many: (property: string) => boolean;
  /** A code's name among an enumeration's permissible values. */
  code: (iri: string) => string;
}

function isOne(t: FieldTest, n: LinkmlNames): Obj {
  const one = (v: string): Obj => {
    if (!t.datatype) return { equals_string: n.code(v) };
    if (orderOf(t.datatype) !== 'number' || !Number.isFinite(Number(v))) return { equals_string: v };
    return Number.isSafeInteger(Number(v)) ? { equals_number: Number(v) } : { minimum_value: Number(v), maximum_value: Number(v) };
  };
  return t.values!.length === 1 ? one(t.values![0]) : { any_of: t.values!.map(one) };
}

const conditions = (slots: Record<string, Obj>): Obj => ({ slot_conditions: slots });
const PRESENT = { value_presence: 'PRESENT' };
const presence = (t: FieldTest): Obj => ({ value_presence: t.is === 'notGiven' ? 'ABSENT' : 'PRESENT' });

/** The musts that LinkML can say, as class rules. */
export function linkmlRules(rules: FieldRule[], n: LinkmlNames, words: FieldRuleWords): Obj[] {
  return rules.filter((r) => !r.strength && r.kind !== 'compare' && r.kind !== 'types' && r.kind !== 'linked').map((r): Obj => {
    const description = fieldRuleText(r, words);
    if (r.kind === 'group') {
      const given = (...ps: string[]) => conditions(Object.fromEntries(ps.map((p) => [n.slot(p), PRESENT])));
      const ps = r.properties;
      return { description, postconditions: r.count === 'atMostOne'
        ? { none_of: ps.flatMap((a, i) => ps.slice(i + 1).map((b) => given(a, b))) }
        : { [r.count === 'atLeastOne' ? 'any_of' : 'exactly_one_of']: ps.map((p) => given(p)) } };
    }
    if (r.kind !== 'condition') throw new Error('unreachable');
    const { when, then } = r;
    const [a, b] = [n.slot(when.property), n.slot(then.property)];
    const has = (t: FieldTest): Obj => (n.many(t.property) ? { has_member: isOne(t, n) } : { ...PRESENT, ...isOne(t, n) });
    return {
      description,
      preconditions: conditions({ [a]: when.is !== 'oneOf' ? presence(when) : has(when) }),
      postconditions: then.is === 'excludes' ? { none_of: [conditions({ [b]: has(then) })] } : then.is === 'includes' ? conditions({ [b]: has(then) }) : conditions({ [b]: { ...presence(then), ...(then.is !== 'oneOf' ? {} : n.many(then.property) ? { all_members: isOne(then, n) } : isOne(then, n)) } }),
    };
  });
}

export const fieldRulesNote = (rules: FieldRule[], curie: (iri: string) => string): string => JSON.stringify(rules.map((r) => mapFieldRule(r, (i) => (i.startsWith(NS.xsd) ? `xsd:${i.slice(NS.xsd.length)}` : curie(i)))));
