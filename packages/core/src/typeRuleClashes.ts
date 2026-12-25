/** Rules about types that a class has together with the classes above it (docs/rules-between-fields.md, "The types a record states"). */
import type { ClassView } from './types.js';

export interface TypeRuleClash { cls: string; type: string; /** The class whose rule asks for the type, and the one whose rule forbids it. */ asks: string; forbids: string }

/** Musts that ask a record both to state a type and not to, where at least one comes from a broader class. Told once, of the broadest class that has both. */
export function typeRuleClashes(classes: ClassView[]): TypeRuleClash[] {
  const byIri = new Map(classes.map((k) => [k.iri, k]));
  const musts = (k: ClassView) => (k.fieldRules ?? []).flatMap((r) => (r.kind === 'types' && !r.strength ? r.types.map((type) => ({ type, is: r.is, cls: k.iri })) : []));
  if (!classes.some((k) => musts(k).length)) return [];
  const known = new Map<string, TypeRuleClash[]>();
  const above = (k: ClassView): ClassView[] => {
    const seen = new Set([k.iri]);
    for (const iri of seen) for (const s of byIri.get(iri)?.superClasses ?? []) seen.add(s);
    return [...seen].flatMap((iri) => byIri.get(iri) ?? []);
  };
  const clashesOf = (k: ClassView): TypeRuleClash[] => {
    if (!known.has(k.iri)) {
      const held = above(k).flatMap(musts);
      known.set(k.iri, held.filter((a) => a.is === 'includes').flatMap((a) => held.filter((b) => b.is === 'excludes' && b.type === a.type).map((b) => ({ cls: k.iri, type: a.type, asks: a.cls, forbids: b.cls }))));
    }
    return known.get(k.iri)!;
  };
  return classes.flatMap((k) => {
    // A class that is a kind of itself by way of others is above and below them, and is told of all the same.
    const told = above(k).filter((x) => x !== k && !above(x).includes(k)).flatMap(clashesOf);
    return clashesOf(k).filter((c) => !told.some((x) => x.type === c.type && x.asks === c.asks && x.forbids === c.forbids));
  });
}
