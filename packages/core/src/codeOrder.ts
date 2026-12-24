/** Setting and clearing the order of a code list (`setCodeOrder`). The places themselves are explained in codeSort.ts. */
import { NS } from './ns.js';
import { defaultGraph, nn, subjects, typedLit } from './rdf.js';
import { CODE_ORDER, type OntologyGraph, P } from './graph.js';
import { inCodeOrder, isOrdered, sameOrder, shared, type Placed } from './codeSort.js';

export const MAX_ORDERED = 5000;

const codesOf = (g: OntologyGraph, scheme: string): Placed[] =>
  subjects(g.store, P.inScheme, scheme).filter((t) => t.termType === 'NamedNode' && g.kindsOf(t.value).has('concept')).map((t) => t.value).sort().map((iri) => ({ iri, order: g.placeOf(iri) }));
const listsOf = (g: OntologyGraph, code: string) => g.conceptView(code).inScheme;

function place(g: OntologyGraph, code: string, order: number | undefined): void {
  for (const q of g.store.getQuads(nn(code), nn(CODE_ORDER), null, null)) g.store.removeQuad(q);
  if (order !== undefined) g.store.addQuad(nn(code), nn(CODE_ORDER), typedLit(String(order), NS.xsd + 'integer') as never, defaultGraph());
}

/** The list's codes in its chosen order, or undefined when it has none. */
export function chosenOrder(g: OntologyGraph, scheme: string): string[] | undefined {
  const codes = codesOf(g, scheme);
  return isOrdered(codes) ? inCodeOrder(codes).map((c) => c.iri) : undefined;
}

/** Whether the list had an order before `code` came into it: then the code goes last. */
export function placeLast(g: OntologyGraph, scheme: string, code: string): boolean {
  if (g.placeOf(code) !== undefined) return false;
  // Every new code of a long list asks this, so only its places are looked up, and the first code without one ends it.
  let last = 0;
  const others: string[] = [];
  for (const { value: iri, termType } of subjects(g.store, P.inScheme, scheme)) {
    if (iri === code || termType !== 'NamedNode') continue;
    const order = g.placeOf(iri);
    if (order === undefined && g.kindsOf(iri).has('concept')) return false;
    if (order === undefined) continue;
    others.push(iri);
    last = Math.max(last, order);
  }
  // One code borrowed from an ordered list doesn't make an order for this one.
  if (!others.length || (others.length === 1 && listsOf(g, others[0]).length > 1)) return false;
  place(g, code, Math.floor(last) + 1);
  return true;
}

/** Takes the place of a code away when none of its lists has an order any more. */
export function dropUnusedPlace(g: OntologyGraph, code: string): void {
  if (g.placeOf(code) !== undefined && !listsOf(g, code).some((l) => chosenOrder(g, l))) place(g, code, undefined);
}

/** Lists with an order of their own that share codes with these, directly or through one another. */
function linked(g: OntologyGraph, scheme: string, codes: string[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const todo = [...codes];
  for (const seen = new Set(todo); todo.length; ) {
    for (const list of listsOf(g, todo.pop()!)) {
      if (list === scheme || found.has(list)) continue;
      const order = chosenOrder(g, list);
      if (!order) continue;
      found.set(list, order);
      for (const c of order) if (!seen.has(c)) (seen.add(c), todo.push(c));
    }
  }
  return found;
}

/**
 * Puts a list's codes in this order, and keeps the order of every other list. A code has one place, whichever list it is
 * looked at in, so two lists can't have the same codes in opposite orders. Returns the lists that took this order on
 * because all their codes are in it. Throws what is wrong in plain words.
 */
export function setOrder(g: OntologyGraph, scheme: string, order: string[]): { late: string[]; followed: string[] } {
  const own = codesOf(g, scheme).map((c) => c.iri);
  if (!own.length) throw new Error(`the code list <${scheme}> has no codes to put in order`);
  if (order.length > MAX_ORDERED || own.length > MAX_ORDERED) throw new Error(`at most ${MAX_ORDERED} codes can be put in order`);
  if (new Set(order).size !== order.length) throw new Error('the order has a code in it twice');
  const has = new Set(own);
  const stray = order.find((c) => !has.has(c));
  if (stray) throw new Error(`<${stray}> is not in the code list <${scheme}>`);
  // Codes that came into the list since the order was proposed go last, as new codes do.
  const given = new Set(order);
  const late = (chosenOrder(g, scheme) ?? own).filter((c) => !given.has(c));
  const wanted = [...order, ...late];
  const others = linked(g, scheme, wanted);
  for (const [list, theirs] of others) if (!sameOrder(wanted, theirs)) {
    const mine = shared(wanted, theirs);
    const at = shared(theirs, wanted).findIndex((c, i) => c !== mine[i]);
    const [first, second] = [mine[at], shared(theirs, wanted)[at]];
    throw new Error(`the code list <${list}> has an order of its own in which <${second}> comes before <${first}>. A code has one place in every list it is in, so change that order too, or keep the two the same way round`);
  }
  const before = new Map([...new Set(wanted.flatMap((c) => listsOf(g, c)))].filter((l) => l !== scheme).map((l) => [l, !!chosenOrder(g, l)]));
  // One run of places that agrees with every list: each code waits for those before it, and this list's codes go first.
  const after = new Map<string, Set<string>>();
  const waits = new Map<string, number>();
  const chains = [wanted, ...others.values()];
  for (const chain of chains) for (const c of chain) if (!waits.has(c)) (waits.set(c, 0), after.set(c, new Set()));
  for (const chain of chains) chain.forEach((c, i) => {
    const next = chain[i + 1];
    if (next && !after.get(c)!.has(next)) (after.get(c)!.add(next), waits.set(next, waits.get(next)! + 1));
  });
  const run: string[] = [];
  for (const free = [...waits.keys()].filter((c) => !waits.get(c)); free.length; ) {
    const c = free.shift()!;
    run.push(c);
    for (const n of after.get(c)!) if (waits.set(n, waits.get(n)! - 1).get(n) === 0) free.push(n);
  }
  if (run.length < waits.size) throw new Error('this order goes against those of other code lists that share its codes. A code has one place in every list it is in');
  run.forEach((c, i) => place(g, c, i + 1));
  return { late, followed: [...before].filter(([l, was]) => !was && chosenOrder(g, l)).map(([l]) => l) };
}

/** Lets a list go back to having no order. Codes another ordered list needs keep their places, unless that is all of them. Returns the lists that lose theirs too. */
export function clearOrder(g: OntologyGraph, scheme: string): string[] {
  const codes = chosenOrder(g, scheme);
  if (!codes) throw new Error(`the code list <${scheme}> has no order of its own`);
  const lists = [...new Set(codes.flatMap((c) => listsOf(g, c)))].filter((l) => l !== scheme && chosenOrder(g, l));
  const needed = (c: string) => listsOf(g, c).some((l) => lists.includes(l));
  const free = codes.filter((c) => !needed(c));
  for (const c of free.length ? free : codes) place(g, c, undefined);
  return lists.filter((l) => !chosenOrder(g, l));
}
