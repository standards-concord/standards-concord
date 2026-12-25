/** Rules about types that a class has together with the classes above it (docs/rules-between-fields.md, "The types a record states"). */
import type { ClassView } from './types.js';

export interface TypeRuleClash { cls: string; type: string; /** The class whose rule asks for the type, and the one whose rule forbids it. */ asks: string; forbids: string }

/** Musts that ask a record both to state a type and not to, where at least one comes from a broader class. Told once, of the broadest class that has both. */
export function typeRuleClashes(classes: ClassView[]): TypeRuleClash[] {
  const byIri = new Map(classes.map((k) => [k.iri, k]));
  const below = new Map<string, string[]>();
  for (const k of classes) for (const s of k.superClasses) if (byIri.has(s)) (below.get(s) ?? below.set(s, []).get(s)!).push(k.iri);
  const reach = (from: string, next: (iri: string) => string[]) => {
    const seen = new Set([from]);
    for (const iri of seen) for (const x of next(iri)) if (byIri.has(x)) seen.add(x);
    return seen;
  };
  const up = (iri: string) => byIri.get(iri)!.superClasses;
  const down = (iri: string) => below.get(iri) ?? [];
  // For each type that some rules ask for and others forbid: the classes that hold each such rule, their own or a broader class's.
  type Held = { cls: string; by: Set<string> };
  const rules = new Map<string, { includes: Held[]; excludes: Held[] }>();
  const reached = new Map<string, Set<string>>();
  for (const k of classes) for (const r of k.fieldRules ?? []) if (r.kind === 'types' && !r.strength) for (const type of r.types) {
    if (!reached.has(k.iri)) reached.set(k.iri, reach(k.iri, down));
    if (!rules.has(type)) rules.set(type, { includes: [], excludes: [] });
    rules.get(type)![r.is].push({ cls: k.iri, by: reached.get(k.iri)! });
  }
  const cycles = new Map<string, Set<string>>();
  /** The class, with those that are above and below it at once. A class that is a kind of itself by way of others is told of all the same. */
  const cycleOf = (iri: string) => {
    if (!cycles.has(iri)) { const under = reach(iri, down); cycles.set(iri, new Set([...reach(iri, up)].filter((x) => under.has(x)))); }
    return cycles.get(iri)!;
  };
  const out = new Map<string, TypeRuleClash[]>();
  for (const [type, { includes, excludes }] of rules) for (const a of includes) for (const b of excludes) {
    const both = (iri: string) => a.by.has(iri) && b.by.has(iri);
    for (const cls of a.by) {
      // What a class holds, those below it hold as well. So if any broader class has both, one right above it does.
      if (!b.by.has(cls) || [...cycleOf(cls)].some((x) => up(x).some((s) => byIri.has(s) && both(s) && !cycleOf(cls).has(s)))) continue;
      out.set(cls, [...(out.get(cls) ?? []), { cls, type, asks: a.cls, forbids: b.cls }]);
    }
  }
  return classes.flatMap((k) => out.get(k.iri) ?? []);
}
