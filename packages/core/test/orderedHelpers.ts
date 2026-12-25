import { type Quad, Store, type Term } from 'n3';
import { DataFactory } from 'n3';
import { readList } from '../src/rdf.js';

export { ORDERED } from '../src/orderedLists.js';

/** The values in each RDF list that a property has, in order. */
export function readListsForTest(quads: Quad[], property: string): string[][] {
  const s = new Store(quads);
  return s.getQuads(null, DataFactory.namedNode(property), null, null).map((q) => (readList(s, q.object as Term) ?? []).map((t) => t.value));
}
