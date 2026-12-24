/**
 * The order a code list's editors choose (docs/features.md, "An order of their own"). Each code has a place, `sh:order`,
 * and a list is in that order once all its codes have one. Until then it is sorted as it would be without. Kept free of
 * RDF code, as the web app uses it too.
 */
export interface Placed {
  iri: string;
  /** The code's place among the codes it shares a list with. */
  order?: number;
}

/** Whether these codes have a chosen order: every one has a place. */
export const isOrdered = (codes: Placed[]): boolean => codes.length > 0 && codes.every((c) => c.order !== undefined);

/** The codes in their chosen order, or as given when they have none. */
export function inCodeOrder<T extends Placed>(codes: T[]): T[] {
  return isOrdered(codes) ? [...codes].sort((a, b) => a.order! - b.order! || (a.iri < b.iri ? -1 : a.iri > b.iri ? 1 : 0)) : codes;
}

/** The order of `a` without what `b` lacks, to compare two orders of lists whose codes differ. */
export const shared = (a: string[], b: string[]) => { const has = new Set(b); return a.filter((x) => has.has(x)); };
export const sameOrder = (a: string[], b: string[]) => { const y = shared(b, a); return shared(a, b).every((x, i) => x === y[i]); };
