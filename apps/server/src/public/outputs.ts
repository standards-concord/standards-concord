import { serialize, type OntologyGraph, type OutputFormat } from '@concord/core';

/**
 * What a version says in each format, kept for a while. Anyone can ask for these files without signing in, and writing the
 * JSON Schema or the Rust types of an ontology with thousands of classes keeps the server busy for seconds. The
 * graph of a version, or of the draft at one commit, is never changed, so what was written from it stays true.
 */

/** Characters kept over all ontologies together. A longer text than this is written for each request. */
const MAX_KEPT = 40_000_000;

interface Output { graph: WeakRef<OntologyGraph>; key: string; text: Promise<string>; size: number }
let kept: Output[] = [];

export function writtenOutput(graph: OntologyGraph, format: OutputFormat, opts: { name: string; url: string }): Promise<string> {
  const key = `${format} ${opts.name} ${opts.url}`;
  const known = kept.find((o) => o.key === key && o.graph.deref() === graph);
  if (known) {
    kept = [...kept.filter((o) => o !== known), known];
    return known.text;
  }
  const output: Output = { graph: new WeakRef(graph), key, text: serialize(graph, format, opts), size: 0 };
  kept.push(output);
  output.text.then((text) => {
    output.size = text.length;
    kept = kept.filter((o) => o.graph.deref());
    let total = kept.reduce((sum, o) => sum + o.size, 0);
    // The one that nobody has asked for longest goes first.
    while (total > MAX_KEPT) total -= kept.shift()!.size;
  }, () => {
    kept = kept.filter((o) => o !== output);
  });
  return output.text;
}
