/**
 * A JSON-LD context for data that follows the ontology. It gives the JSON names of the generated TypeScript classes
 * (`hasSkill`, `Volunteer`) their addresses, so that a plain JSON record means the RDF that the SHACL shapes check.
 *
 * A property that allows one value holds that value, and any other holds a list. JSON-LD takes the order of a JSON list to
 * mean nothing, unless the property's values are in an order (docs/ordered-lists.md). Two classes can use one name for
 * different properties, or count or type the same property differently, so what a class has to say differently is in a
 * context of its own, which JSON-LD applies to records of that type.
 */
import { type DataModel, type DataProperty, dataModel } from './dataModel.js';
import type { OntologyGraph } from './graph.js';
import { NS } from './ns.js';

type TermDefinition = Record<string, unknown>;

/** JSON-LD reads and writes these as JSON's own numbers, text, true and false, so nothing has to say what they are. */
const NATIVE = new Set([NS.xsd + 'string', NS.xsd + 'integer', NS.xsd + 'boolean', NS.rdf + 'langString']);

/** A property that takes links or text gets no `@type`, as each value says what it is: `{ "@id": … }`, or text, a number and so on. */
function termFor(p: DataProperty): TermDefinition {
  const type = p.kind === 'link' || p.kind === 'code' ? '@id' : p.datatype && !NATIVE.has(p.datatype) ? p.datatype : undefined;
  return { '@id': p.path, ...(type && { '@type': type }), ...(p.many && { '@container': p.ordered ? '@list' : '@set' }) };
}

/** The context's terms, and the properties whose name means something else on some class. */
export function contextTerms(model: DataModel): { context: Record<string, unknown>; renamed: Set<string> } {
  const classNames = new Set(model.classes.map((c) => c.name));
  const uses = new Map<string, Map<string, number>>();
  for (const c of model.classes) for (const p of c.properties) {
    const said = JSON.stringify(termFor(p));
    const of = uses.get(p.name) ?? new Map<string, number>();
    uses.set(p.name, of.set(said, (of.get(said) ?? 0) + 1));
  }
  const shared = new Map<string, string>();
  // The definition most classes agree on is everyone's; the first of them when it is a draw.
  for (const [name, of] of uses) if (!classNames.has(name)) shared.set(name, [...of].reduce((a, b) => (b[1] > a[1] ? b : a))[0]);
  const renamed = new Set<string>();
  const context: Record<string, unknown> = { '@version': 1.1 };
  for (const c of model.classes) {
    const own = c.properties.filter((p) => JSON.stringify(termFor(p)) !== shared.get(p.name));
    for (const p of own) {
      const mine = termFor(p);
      const other = shared.has(p.name) ? (JSON.parse(shared.get(p.name)!) as TermDefinition) : {};
      if (other['@id'] !== mine['@id'] || other['@type'] !== mine['@type']) for (const t of [mine, other]) if (t['@id']) renamed.add(t['@id'] as string);
    }
    context[c.name] = { '@id': c.iri, ...(own.length && { '@context': Object.fromEntries(own.map((p) => [p.name, termFor(p)])) }) };
  }
  for (const [name, said] of [...shared].sort(([a], [b]) => (a < b ? -1 : 1))) context[name] = JSON.parse(said);
  return { context, renamed };
}

export function toDataContext(graph: OntologyGraph): string {
  return `${JSON.stringify({ '@context': contextTerms(dataModel(graph)).context }, null, 2)}\n`;
}
