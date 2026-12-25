import type { TurtleDoc } from './turtleDoc';

/** Problems found in the values of a property whose order matters: they are in a list, not on the record itself. */

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
type Triple = TurtleDoc['triples'][number];

/** The property at the start of a path to the values or places of a list, `( p [ zeroOrMorePath rdf:rest ] rdf:first )`. */
export function listedProperty(path: { kind: string; value: string }[]): string | undefined {
  const [property, step] = path;
  return property?.kind === 'iri' && step?.kind === 'blank' ? property.value : undefined;
}

/** What the text gives as the values of the lists that start at these triples, each as the triple that has it. */
export function valuesInLists(heads: Triple[], of: (node: Triple['o']['term']) => Triple[]): Triple[] {
  const out: Triple[] = [];
  const seen = new Set<Triple>();
  for (const todo = [...heads]; todo.length; ) {
    const at = todo.shift()!;
    if (seen.has(at)) continue;
    seen.add(at);
    for (const t of of(at.o.term)) {
      if (t.p.term.value === `${RDF}first`) out.push(t);
      else if (t.p.term.value === `${RDF}rest`) todo.push(t);
    }
  }
  return out;
}
