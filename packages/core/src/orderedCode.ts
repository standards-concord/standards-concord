/**
 * Generated accessors for a property whose values are kept in an order (docs/ordered-lists.md): an array, read from the
 * RDF list in the data and written as one. The converter has no lists, so it is given a property with several values,
 * whose accessor is replaced here.
 */
import { NS } from './ns.js';
import { LIST_MESSAGE } from './orderedLists.js';

/** Where the last of a call's arguments starts: brackets and strings can have commas in them. */
function lastArgument(args: string): number {
  let depth = 0;
  let at = 0;
  for (const m of args.matchAll(/"(?:[^"\\]|\\.)*"|=>|[([{<]|[)\]}>]|, /g)) {
    if (/^[([{<]$/.test(m[0])) depth++;
    else if (/^[)\]}>]$/.test(m[0])) depth--;
    else if (m[0] === ', ' && !depth) at = m.index;
  }
  return at;
}

/** Puts an array over a list in place of one property's set of values. */
export function withOrder(text: string, name: string, path: string): string {
  const head = `  get ${name}(): Set<`;
  const start = text.indexOf(head);
  const call = `> {\n    return SetFrom.subjectPredicate(this, ${JSON.stringify(path)}, `;
  const open = text.indexOf(call, start);
  const end = text.indexOf(');\n  }', open);
  if (start < 0 || open < 0 || end < 0) throw new Error(`no accessor to put <${path}>'s list in`);
  const type = text.slice(start + head.length, open);
  const mappings = text.slice(open + call.length, end);
  const split = lastArgument(mappings);
  const about = `<${type}>(this, ${JSON.stringify(path)}, `;
  return `${text.slice(0, start)}${[
    `  get ${name}(): readonly ${type.includes('|') ? `(${type})` : type}[] {`,
    `    return listOf${about}${mappings.slice(0, split)});`,
    '  }',
    '',
    `  set ${name}(value: Iterable<${type}>) {`,
    `    setListOf${about}value, ${mappings.slice(split + 2)});`,
    '  }',
  ].join('\n')}${text.slice(end + ');\n  }'.length)}`;
}

/** Types from @rdfjs/types that only these helpers need. */
export const ORDERED_TYPES = ['DataFactory', 'NamedNode', 'Quad', 'Term'];

/** What every such accessor uses. */
export const ORDERED_HELPERS = `/** Reads the values of a property whose values are kept in order, from the RDF list in the data. Without one there are no values. To change them, set the property to a new array. */
function listOf<T>(node: TermWrapper, property: string, as: ITermAsValueMapping<T>): readonly T[] {
  const { dataset, factory } = node;
  const [first, rest] = [factory.namedNode("${NS.rdf}first"), factory.namedNode("${NS.rdf}rest")];
  const objects = (s: unknown, p: NamedNode): Term[] => [...dataset.match(s as never, p)].map((q) => q.object as Term);
  const wrong = () => new TypeError(\`<\${property}> of \${node.value}: ${LIST_MESSAGE}\`);
  const heads = objects(node, factory.namedNode(property));
  if (heads.length > 1) throw wrong();
  const out: T[] = [];
  const seen = new Set<string>();
  for (let at = heads[0]; at && at.value !== "${NS.rdf}nil"; ) {
    const [values, next] = [objects(at, first), objects(at, rest)];
    if (at.termType === "Literal" || seen.has(at.value) || values.length !== 1 || next.length !== 1) throw wrong();
    seen.add(at.value);
    out.push(as(new TermWrapper(values[0], dataset, factory)));
    at = next[0];
  }
  return out;
}

/** Writes the values of a property as one RDF list, in place of the list that was there. */
function setListOf<T>(node: TermWrapper, property: string, value: Iterable<T>, from: ITermFromValueMapping<T>): void {
  const { dataset, factory } = node;
  const p = factory.namedNode(property);
  const [first, rest, nil] = ["first", "rest", "nil"].map((name) => factory.namedNode("${NS.rdf}" + name));
  const terms = [...value].map((x) => from(x, factory));
  for (const old of [...dataset.match(node as never, p)]) {
    dataset.delete(old);
    // Another record may have the same list, which then stays as it is.
    for (let at = old.object as Term; at.termType === "BlankNode" && dataset.match(undefined, undefined, at as never).size === 0; ) {
      const next = [...dataset.match(at as never, rest)][0]?.object as Term | undefined;
      for (const q of [...dataset.match(at as never, first), ...dataset.match(at as never, rest)]) dataset.delete(q);
      if (!next) break;
      at = next;
    }
  }
  const places = terms.map(() => factory.blankNode());
  const add = (s: unknown, q: NamedNode, o: unknown) => dataset.add(factory.quad(s as never, q, o as never) as Quad);
  add(node, p, places[0] ?? nil);
  terms.forEach((x, i) => {
    add(places[i], first, x);
    add(places[i], rest, places[i + 1] ?? nil);
  });
}`;
