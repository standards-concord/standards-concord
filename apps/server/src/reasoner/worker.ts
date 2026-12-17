/**
 * Runs the OWL reasoner (sparq), the structural checks alone, or sparq's whole class hierarchy (for comparing versions), off the main thread.
 * Messages: { id, turtle, mode, fault? } → { id, result | error }. A fault (tests only) makes the job
 * never answer ('hang'), stop the worker ('exit') or report a failure ('throw'); it is ignored
 * unless the worker runs under the test runner (VITEST is set).
 */
import { parentPort } from 'node:worker_threads';
import { hierarchyOverTurtle, reasonOverTurtle, structuralOverTurtle } from '@concord/core/reasoner';

type Job = { id: number; turtle: string; mode: 'owl' | 'structural' | 'hierarchy'; fault?: 'hang' | 'exit' | 'throw' };

const testing = process.env.VITEST !== undefined;

parentPort!.on('message', async ({ id, turtle, mode, fault: requested }: Job) => {
  const fault = testing ? requested : undefined;
  if (fault === 'hang') return;
  if (fault === 'exit') process.exit(3);
  try {
    if (fault === 'throw') throw new Error('injected test failure');
    const result = mode === 'structural' ? await structuralOverTurtle(turtle) : mode === 'hierarchy' ? await hierarchyOverTurtle(turtle) : await reasonOverTurtle(turtle);
    parentPort!.postMessage({ id, result });
  } catch (e) {
    parentPort!.postMessage({ id, error: (e as Error).message ?? String(e) });
  }
});
