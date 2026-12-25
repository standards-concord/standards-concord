/** Rules about a linked record (docs/rules-between-fields.md), for the formats that have a name for each property: JSON Schema and Rust. */
import type { DataModel, DataProperty } from './dataModel.js';
import { type LinkedRule, linkedTest } from './linkedRules.js';
import { rustString } from './rust.js';
import { orderOf } from './fieldRules.js';
import { NS } from './ns.js';

/** What the property of the linked record is in the data. Undefined unless every class that has it calls it the same and holds the same kind of value in it. */
export function linkedProperty(model: DataModel, rule: LinkedRule): DataProperty | undefined {
  const all = model.classes.flatMap((c) => c.properties.filter((p) => p.path === rule.property));
  const alike = (p: DataProperty) => p.name === all[0].name && p.kind === all[0].kind && p.datatype === all[0].datatype;
  if (!all.length || !all.every(alike)) return undefined;
  // The name has to mean this property wherever a record has it.
  return model.classes.some((c) => c.properties.some((p) => p.name === all[0].name && p.path !== rule.property)) ? undefined : all[0];
}

/** Written into the Rust file only when a rule needs it, so that the other files stay as they were. */
export const RUST_LINKED = `/// Values of the records that links lead to, for the rules about them.
mod linked {
    use super::concord::{Link, Record};
    use serde::Serialize;
    use serde_json::Value;

    /// What the linked records say. One that is given by its address can't be seen from here, so it says nothing.
    pub fn values<'a, T: Record + Serialize + 'a>(links: impl Iterator<Item = &'a Link<T>>, name: &str) -> Vec<Value> {
        links
            .filter_map(|l| match l { Link::Record(r) => serde_json::to_value(r).ok(), Link::Address(_) => None })
            .flat_map(|r| match r.get(name) { None => vec![], Some(Value::Array(list)) => list.clone(), Some(v) => vec![v.clone()] })
            .collect()
    }
    /// The values of a property of this record, in the same form.
    pub fn own<'a, T: Serialize + 'a>(values: impl Iterator<Item = &'a T>) -> Vec<Value> {
        values.filter_map(|v| serde_json::to_value(v).ok()).collect()
    }
    /// A value as it is written.
    pub fn text(v: &Value) -> String {
        match v { Value::String(s) => s.clone(), v => v.to_string() }
    }
    /// The address that a value is, or that a record written in place has.
    pub fn address(v: &Value) -> Option<String> {
        match v { Value::String(s) => Some(s.clone()), v => v.get("@id").and_then(Value::as_str).map(str::to_owned) }
    }
    pub fn same(a: &[Option<String>], b: &[Option<String>]) -> bool {
        a.is_empty() || a.iter().all(|x| x.is_some() && b.contains(x)) && b.iter().all(|x| x.is_some() && a.contains(x))
    }
    pub fn share(a: &[Option<String>], b: &[Option<String>]) -> bool {
        a.iter().any(|x| x.is_some() && b.contains(x))
    }
}
`;

/** Whether a rule about a linked record holds, in Rust. Undefined when the types can't tell. `links` and `own` go through this record's values. */
export function rustLinked(model: DataModel, rule: LinkedRule, link: DataProperty, links: string, other?: { p: DataProperty; values: string }): string | undefined {
  if (link.kind === 'code') return 'true';
  const there = link.kind === 'link' ? linkedProperty(model, rule) : undefined;
  if (!there || there.kind === 'any' || there.kind === 'either') return undefined;
  const values = `linked::values(${links}, ${rustString(there.name)})`;
  if (rule.kind === 'linked') {
    const { values: asked, datatype } = linkedTest(rule);
    if ((there.kind === 'literal') !== !!datatype) return `${values}.is_empty()`;
    if (datatype && there.datatype !== datatype && !(orderOf(datatype) === 'number' && orderOf(there.datatype) === 'number')) return undefined;
    const one = !datatype ? `[${asked!.map(rustString).join(', ')}].iter().any(|x| linked::address(v).as_deref() == Some(*x))`
      : orderOf(datatype) === 'number' ? `[${asked!.map(rustString).join(', ')}].iter().any(|x| concord::order(&linked::text(v), x).is_eq())`
      : `[${asked!.map(rustString).join(', ')}].contains(&linked::text(v).as_str())`;
    return `${values}.iter().all(|v| ${one})`;
  }
  const { p } = other!;
  const own = `linked::own(${other!.values})`;
  if (rule.compare === 'lessThan' || rule.compare === 'lessThanOrEquals') {
    const [a, b] = [orderOf(there.datatype), orderOf(p.datatype)];
    if (there.kind !== 'literal' || p.kind !== 'literal' || !a || a !== b) return undefined;
    const is = rule.compare === 'lessThan' ? 'is_lt()' : 'is_le()';
    const test = a === 'number' ? `concord::order(&linked::text(a), &linked::text(b)).${is}` : `concord::when(&linked::text(a), &linked::text(b)).is_some_and(|o| o.${is})`;
    return `{ let own = ${own}; ${values}.iter().all(|a| own.iter().all(|b| ${test})) }`;
  }
  const addresses = (x: DataProperty) => x.kind === 'link' || x.kind === 'code';
  const as = addresses(there) && addresses(p) ? 'linked::address' : there.kind === 'literal' && p.kind === 'literal' && there.datatype === p.datatype && p.datatype !== NS.rdf + 'langString' ? '|v| Some(linked::text(v))' : undefined;
  if (!as) return undefined;
  const keys = (list: string) => `&${list}.iter().map(${as}).collect::<Vec<_>>()`;
  return rule.compare === 'equals' ? `linked::same(${keys(values)}, ${keys(own)})` : `!linked::share(${keys(values)}, ${keys(own)})`;
}
