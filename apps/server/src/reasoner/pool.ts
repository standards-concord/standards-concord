/**
 * The server's OWL reasoner: sparq in one long-lived worker thread, so neither the reasoning
 * nor the hierarchy reduction blocks the event loop. Jobs run one at a time.
 *
 * A job that fails, or runs past REASONER_TIMEOUT_MS (the worker is then replaced), falls back
 * to the structural checks, also in the worker and with their own limit
 * (REASONER_STRUCTURAL_TIMEOUT_MS), as the HermiT path did. Either way it is no verdict
 * (available: false), so validation fails closed. If the structural checks can't finish
 * either, or a worker can't even start, the result says nothing was checked (engine 'none')
 * and is not consistent. reasonInWorker never rejects.
 */
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { ClassHierarchy, OntologyGraph } from '@concord/core';
import type { ReasonerResult } from '@concord/core/types';

const TIMEOUT_MS = Number(process.env.REASONER_TIMEOUT_MS ?? 60_000);
const STRUCTURAL_TIMEOUT_MS = Number(process.env.REASONER_STRUCTURAL_TIMEOUT_MS ?? 20_000);

type Mode = 'owl' | 'structural' | 'hierarchy';
type Outcome<R = ReasonerResult> = { result: R } | { error: string };
/** Tests only: make a job never answer, have its worker exit, or have it report a failure. */
export type TestFault = 'hang' | 'exit' | 'throw';
const createWorker = (url: URL): Worker => new Worker(url);
/** Under the test runner only (VITEST is set); elsewhere faults and the factory below are ignored. */
const testing = () => process.env.VITEST !== undefined;
/** Tests only: how workers are created (honoured only under the test runner), and how many have been. */
export const poolTesting = { createWorker, spawned: 0 };
type Pending = { resolve: (o: Outcome<unknown>) => void; worker: Worker };
let worker: Worker | undefined;
const pending = new Map<number, Pending>();
let nextId = 1;
let tail: Promise<unknown> = Promise.resolve();

/** Fails the jobs running on worker w (only that worker's: a replaced worker exits after its successor has started). */
function failJobsOn(w: Worker, error: string) {
  for (const [id, p] of pending) if (p.worker === w) { pending.delete(id); p.resolve({ error }); }
}

function spawn(): Worker {
  const w = (testing() ? poolTesting.createWorker : createWorker)(new URL('./worker.boot.mjs', import.meta.url));
  poolTesting.spawned++;
  w.on('message', ({ id, result, error }: { id: number; result?: unknown; error?: string }) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    p.resolve(result ? { result } : { error: `failed: ${error}` });
  });
  w.on('error', (e: Error) => { if (worker === w) worker = undefined; failJobsOn(w, `crashed: ${e.message}`); });
  w.on('exit', (code) => { if (worker === w) worker = undefined; failJobsOn(w, `stopped (exit ${code})`); });
  // Held only while a job is waiting (see runIn), so an idle reasoner never keeps the server or
  // a test process alive. Unref after the listeners: adding a 'message' listener refs again.
  w.unref();
  return w;
}

const duration = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);

/** Runs one job in the worker; on timeout the worker is stopped and replaced. Never rejects. */
function runIn<R = ReasonerResult>(turtle: string, mode: Mode, timeoutMs: number, fault?: TestFault): Promise<Outcome<R>> {
  let w: Worker;
  try {
    w = worker ??= spawn();
  } catch (e) {
    return Promise.resolve({ error: `could not start: ${(e as Error).message ?? String(e)}` });
  }
  const id = nextId++;
  return new Promise<Outcome<R>>((resolve) => {
    const timer = setTimeout(() => {
      if (!pending.delete(id)) return;
      w.unref();
      if (worker === w) worker = undefined;
      void w.terminate();
      resolve({ error: `took longer than ${duration(timeoutMs)} and was stopped` });
    }, timeoutMs);
    timer.unref();
    pending.set(id, { worker: w, resolve: (o) => { clearTimeout(timer); if (pending.size === 0) w.unref(); resolve(o as Outcome<R>); } });
    w.ref();
    try {
      w.postMessage({ id, turtle, mode, fault });
    } catch (e) {
      // Remove the job before settling it, so the "nothing pending" check lets the worker go.
      const p = pending.get(id);
      pending.delete(id);
      p?.resolve({ error: `could not be sent the job: ${(e as Error).message ?? String(e)}` });
    }
  });
}

type Faults = { owl?: TestFault; structural?: TestFault };

/** No verdict at all: nothing could be checked, so it is not consistent (callers fail closed). */
function nothingChecked(error: string, durationMs: number): ReasonerResult {
  return {
    engine: 'none',
    available: false,
    checked: 'none',
    consistent: false,
    unsatisfiable: [],
    inferredSubClassOf: [],
    explanation: 'Neither the OWL reasoner nor the structural checks could finish, so nothing is known about whether the ontology is consistent.',
    error,
    durationMs,
  };
}

async function run(turtle: string, timeoutMs: number, structuralTimeoutMs: number, faults: Faults, elapsed: () => number): Promise<ReasonerResult> {
  const owl = await runIn(turtle, 'owl', timeoutMs, faults.owl);
  if ('result' in owl) return owl.result;
  const error = `the OWL reasoner ${owl.error}`;
  const structural = await runIn(turtle, 'structural', structuralTimeoutMs, faults.structural);
  if ('result' in structural) return { ...structural.result, available: false, checked: 'none', error, durationMs: elapsed() };
  return nothingChecked(`${error}; the structural checks ${structural.error}`, elapsed());
}

/** OWL 2 DL reasoning (sparq) in the reasoner worker, with the structural fallback; queued so one job runs at a time. */
export function reasonInWorker(
  graph: OntologyGraph,
  opts: {
    timeoutMs?: number;
    structuralTimeoutMs?: number;
    /** Tests only (ignored unless VITEST is set): faults to inject into the OWL job and the structural fallback, so each failure is certain rather than a race. */
    faults?: Faults;
  } = {},
): Promise<ReasonerResult> {
  const job = tail.then(async () => {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    try {
      const turtle = await graph.toTurtle();
      return await run(turtle, opts.timeoutMs ?? TIMEOUT_MS, opts.structuralTimeoutMs ?? STRUCTURAL_TIMEOUT_MS, testing() ? (opts.faults ?? {}) : {}, elapsed);
    } catch (e) {
      // Nothing above should throw, but if it does the answer is still "nothing was checked", never a rejection a caller might paper over.
      return nothingChecked(`the reasoner could not run: ${(e as Error).message ?? String(e)}`, elapsed());
    }
  });
  tail = job;
  return job;
}

/**
 * Recent hierarchies by the hash of the Turtle they were computed from: the draft before a change and the last
 * release are asked for again and again. Answers sparq itself gave are kept, undecided ones included (its work budget
 * is deterministic, so they would recur). Answers it never gave are not: a timeout, a failed worker, or an ontology
 * that could not be loaded into it (no check time). Bounded by the pairs held, each entry counting as one more, since
 * one ontology can entail millions and an undecided answer holds none.
 */
export class HierarchyCache {
  private readonly entries = new Map<string, ClassHierarchy>();
  private held = 0;
  constructor(private readonly maxWeight = 4_000_000) {}
  private static weight(h: ClassHierarchy) { return h.subsumptions.length + 1; }
  get size() { return this.entries.size; }
  get weight() { return this.held; }
  remember(key: string, h: ClassHierarchy) {
    if (h.status === 'unknown' && h.checkMs === undefined) return;
    if (this.entries.has(key)) return;
    this.entries.set(key, h);
    this.held += HierarchyCache.weight(h);
    for (const [k, old] of this.entries) {
      if (this.held <= this.maxWeight || k === key) break;
      this.entries.delete(k);
      this.held -= HierarchyCache.weight(old);
    }
  }
  recall(key: string) {
    const hit = this.entries.get(key);
    if (hit) { this.entries.delete(key); this.entries.set(key, hit); }
    return hit;
  }
}
const hierarchies = new HierarchyCache();
/** A hierarchy job's own time limit, shorter than validation's: when it runs out the level is left to the rules. */
const HIERARCHY_TIMEOUT_MS = Number(process.env.REASONER_HIERARCHY_TIMEOUT_MS ?? 20_000);
/** Tests only (honoured under VITEST): a fault for every hierarchy job, and a time limit for them. */
export const hierarchyTesting: { fault?: TestFault; timeoutMs?: number } = {};

/**
 * Every subsumption the ontology entails between named classes (core entailedHierarchy), worked out in the reasoner
 * worker, one job at a time with the other reasoning. A cached answer is returned without queueing. Never rejects: a
 * job that fails or runs past its time limit answers status 'unknown' with the reason, so the entailment comparison
 * notes it and leaves the level to the rules.
 */
export async function hierarchyInWorker(graph: OntologyGraph, opts: { timeoutMs?: number; fault?: TestFault } = {}): Promise<ClassHierarchy> {
  const unknown = (reason: string): ClassHierarchy => ({ status: 'unknown', reason, unsatisfiable: [], subsumptions: [] });
  let turtle: string;
  try {
    turtle = await graph.toTurtle();
  } catch (e) {
    return unknown(`the ontology could not be written out for the reasoner: ${(e as Error).message ?? String(e)}`);
  }
  const key = createHash('sha256').update(turtle).digest('base64url');
  const hit = hierarchies.recall(key);
  if (hit) return hit;
  const fault = testing() ? (opts.fault ?? hierarchyTesting.fault) : undefined;
  const timeoutMs = opts.timeoutMs ?? (testing() ? hierarchyTesting.timeoutMs : undefined) ?? HIERARCHY_TIMEOUT_MS;
  const job = tail.then(async (): Promise<ClassHierarchy> => {
    try {
      const again = hierarchies.recall(key);
      if (again) return again;
      const out = await runIn<ClassHierarchy>(turtle, 'hierarchy', timeoutMs, fault);
      if ('error' in out) return unknown(`the reasoner ${out.error}`);
      hierarchies.remember(key, out.result);
      return out.result;
    } catch (e) {
      return unknown(`the reasoner could not run: ${(e as Error).message ?? String(e)}`);
    }
  });
  tail = job;
  return job;
}
