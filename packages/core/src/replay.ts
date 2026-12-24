/** Replaying many edits, each on what those before it left, as a fork does when the ontology it came from moves on. */
import type { ChangeOp } from './types.js';
import type { OntologyGraph } from './graph.js';
import { applyChangeOps, ChangeOpError, type ChangeContext } from './changes.js';

export interface ReplayStep {
  /** The terms the edit touched. */
  touched: string[];
  /** Why the edit could not be applied. It was left out, and the next went on from the one before it. */
  error?: string;
}

/**
 * The same as applying the edits one call at a time, leaving out those that fail, but with one copy of the graph for
 * all of them instead of one for each (a copy takes far longer than an edit). Only a failed edit costs another copy.
 * `after` sees the graph as each edit leaves it; it must not change or keep it. If an edit later in the list fails, it
 * is called again for some of those before.
 */
export function replayOps(graph: OntologyGraph, ops: ChangeOp[], ctx: ChangeContext = {}, after?: (i: number, graph: OntologyGraph) => void): { graph: OntologyGraph; steps: ReplayStep[] } {
  const steps: ReplayStep[] = [];
  let g = graph;
  for (let from = 0; from < ops.length; ) {
    const run = (batch: ChangeOp[]) => applyChangeOps(g, batch, ctx, (i, touched, now) => { steps[from + i] = { touched }; after?.(from + i, now); }).graph;
    try {
      g = run(ops.slice(from));
      break;
    } catch (e) {
      if (!(e instanceof ChangeOpError)) throw e;
      if (e.opIndex) g = run(ops.slice(from, from + e.opIndex));
      steps[from + e.opIndex] = { touched: [], error: e.message.replace(/^op #\d+: /, '') };
      from += e.opIndex + 1;
    }
  }
  return { graph: g, steps };
}
