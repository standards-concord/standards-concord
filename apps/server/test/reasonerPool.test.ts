import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { OntologyGraph } from '@concord/core';
import { HierarchyCache, hierarchyInWorker, poolTesting, reasonInWorker } from '../src/reasoner/pool.js';

const fixture = readFileSync(new URL('../../../packages/core/fixtures/volunteering.ttl', import.meta.url), 'utf8');
// An individual in two disjoint classes: inconsistent, and the structural checks can tell.
const inconsistent = `
  @prefix ex: <https://example.org/t#> . @prefix owl: <http://www.w3.org/2002/07/owl#> .
  ex:A a owl:Class ; owl:disjointWith ex:B . ex:B a owl:Class .
  ex:x a owl:NamedIndividual, ex:A, ex:B .`;

describe('reasoner worker pool', () => {
  it('computes the whole entailed class hierarchy in the worker, and reuses it for the same ontology', async () => {
    const g = await OntologyGraph.fromTurtle(fixture);
    const spawned = poolTesting.spawned;
    const h = await hierarchyInWorker(g);
    expect(h.status).toBe('complete');
    expect(h.subsumptions.length).toBeGreaterThan(0);
    const again = await hierarchyInWorker(await OntologyGraph.fromTurtle(fixture));
    expect(again).toBe(h);
    expect(poolTesting.spawned - spawned).toBeLessThanOrEqual(1);
  });

  // A hierarchy job that never answers must leave the level to the rules, not stall triage or claim a verdict.
  it('answers unknown, with the reason, when the hierarchy job runs too long', async () => {
    const g = await OntologyGraph.fromTurtle(inconsistent.replace('ex:x a', 'ex:y a'));
    const h = await hierarchyInWorker(g, { timeoutMs: 50, fault: 'hang' });
    expect(h).toMatchObject({ status: 'unknown', subsumptions: [] });
    expect(h.reason).toMatch(/took longer than/);
  });

  // A transient sparq failure on the last release used to be cached for good: it held no pairs, so it was never
  // evicted, and every later comparison against that release said it could not be made.
  it('keeps only answers sparq gave, and evicts undecided ones like any other', () => {
    const cache = new HierarchyCache(5);
    cache.remember('failed', { status: 'unknown', reason: 'sparq failed: boom', unsatisfiable: [], subsumptions: [] });
    expect(cache.recall('failed')).toBeUndefined();
    const budget = { status: 'unknown' as const, reason: 'ran out of its work budget', unsatisfiable: [], subsumptions: [], checkMs: 3 };
    cache.remember('budget', budget);
    expect(cache.recall('budget')).toBe(budget);
    cache.remember('pairs', { status: 'complete', unsatisfiable: [], subsumptions: [['a', 'b'], ['b', 'c'], ['a', 'c']], checkMs: 1 });
    expect(cache.weight).toBe(5);
    cache.remember('more', { status: 'complete', unsatisfiable: [], subsumptions: [], checkMs: 1 });
    expect(cache.recall('budget')).toBeUndefined();
    expect(cache.size).toBe(2);
    expect(cache.weight).toBe(5);
  });

  it('reasons in the worker, one job at a time, with the same result for each', async () => {
    const g = await OntologyGraph.fromTurtle(fixture);
    const [a, b] = await Promise.all([reasonInWorker(g), reasonInWorker(g)]);
    expect(a).toMatchObject({ engine: 'sparq', available: true, checked: 'complete', consistent: true, unsatisfiable: [] });
    expect(b.inferredSubClassOf).toEqual(a.inferredSubClassOf);
  });

  // A reasoner that never answers must not hold up a validation, and must not count as a pass.
  // It also used to take the next job down with it: the stopped worker's exit failed every
  // pending job, including the healthy one already queued on its replacement ("stopped (exit 1)").
  it('stops a job that runs too long and reports no verdict, and the next job in the same pool still gets one', async () => {
    const g = await OntologyGraph.fromTurtle(fixture);
    const [slow, next] = await Promise.all([reasonInWorker(g, { timeoutMs: 50, faults: { owl: 'hang' } }), reasonInWorker(g)]);
    expect(slow).toMatchObject({ available: false, checked: 'none' });
    expect(slow.error).toMatch(/took longer than/);
    expect(next.error).toBeUndefined();
    expect(next.checked).toBe('complete');
  });

  // Used to go wrong: after a timeout the pool answered "consistent, no unsatisfiable classes"
  // without checking anything, so a caller that accepts the structural fallback (the old HermiT
  // path ran it) took an inconsistent ontology for a consistent one.
  it('falls back to the structural checks, in a worker, when the OWL reasoner times out', async () => {
    const g = await OntologyGraph.fromTurtle(inconsistent);
    const r = await reasonInWorker(g, { timeoutMs: 50, faults: { owl: 'hang' } });
    expect(r).toMatchObject({ engine: 'structural', available: false, checked: 'none', consistent: false });
    expect(r.error).toMatch(/took longer than/);
  });

  // The structural checks can be slow too (about 17 s for a 1,000-class chain). They used to run on
  // the server's main thread and stall every other request; now they run in a worker with their own
  // time limit, and when that runs out too the result says nothing was checked and isn't consistent.
  it('answers at once when the structural checks also run too long, without blocking the main thread', async () => {
    const owl = 'http://www.w3.org/2002/07/owl#', rdfs = 'http://www.w3.org/2000/01/rdf-schema#', ex = 'https://example.org/chain#';
    const lines = [`<https://example.org/chain> a <${owl}Ontology> .`];
    for (let i = 0; i < 1000; i++) lines.push(`<${ex}C${i}> a <${owl}Class>${i ? ` ; <${rdfs}subClassOf> <${ex}C${i - 1}>` : ''} .`);
    const g = await OntologyGraph.fromTurtle(lines.join('\n'));
    // The longest the main thread went without running a 10 ms timer: blocked, that is the whole call.
    let last = performance.now(), longestGap = 0;
    const heartbeat = setInterval(() => {
      const now = performance.now();
      longestGap = Math.max(longestGap, now - last);
      last = now;
    }, 10);
    const t0 = performance.now();
    const r = await reasonInWorker(g, { timeoutMs: 20, structuralTimeoutMs: 50, faults: { owl: 'hang' } });
    const elapsed = performance.now() - t0;
    clearInterval(heartbeat);
    longestGap = Math.max(longestGap, performance.now() - last);
    expect(r).toMatchObject({ engine: 'none', available: false, checked: 'none', consistent: false, unsatisfiable: [] });
    expect(r.error).toMatch(/took longer than 20 ms.*structural checks took longer than 50 ms/);
    expect(elapsed).toBeLessThan(1000);
    // Run on the main thread, the structural checks would stall it for seconds. This used to count
    // the timer's ticks against the ideal rate (and later against an idle rate measured afterwards),
    // which failed whenever other test files ran side by side and took the CPU, blocked or not;
    // the longest single stall only goes wrong when something really holds the thread.
    expect(longestGap).toBeLessThan(500);
  });

  // The same gap as a timeout, for a crash: the worker dying mid-check must not read as "consistent".
  // The fallback must also run in a fresh worker, not the dead one.
  it('falls back to the structural checks in a fresh worker when the OWL worker crashes', async () => {
    const g = await OntologyGraph.fromTurtle(inconsistent);
    await reasonInWorker(g); // a live worker for the crash to take down
    const before = poolTesting.spawned;
    const r = await reasonInWorker(g, { faults: { owl: 'exit' } });
    expect(r).toMatchObject({ engine: 'structural', available: false, checked: 'none', consistent: false });
    expect(r.error).toMatch(/OWL reasoner stopped \(exit 3\)/);
    expect(poolTesting.spawned).toBe(before + 1);
  });

  it('falls back to the structural checks when the OWL reasoner reports a failure', async () => {
    const g = await OntologyGraph.fromTurtle(inconsistent);
    const r = await reasonInWorker(g, { faults: { owl: 'throw' } });
    expect(r).toMatchObject({ engine: 'structural', available: false, checked: 'none', consistent: false });
    expect(r.error).toMatch(/OWL reasoner failed: injected test failure/);
  });

  it('says nothing was checked, and is not consistent, when the structural checks fail too', async () => {
    const g = await OntologyGraph.fromTurtle(fixture);
    const r = await reasonInWorker(g, { faults: { owl: 'throw', structural: 'throw' } });
    expect(r).toMatchObject({ engine: 'none', available: false, checked: 'none', consistent: false, unsatisfiable: [] });
    expect(r.error).toMatch(/OWL reasoner failed: injected test failure; the structural checks failed: injected test failure/);
  });

  it('recovers after both workers crash: a fresh worker for each, no verdict, and the queued job still gets one', async () => {
    const g = await OntologyGraph.fromTurtle(fixture);
    await reasonInWorker(g);
    const before = poolTesting.spawned;
    const [crashed, next] = await Promise.all([reasonInWorker(g, { faults: { owl: 'exit', structural: 'exit' } }), reasonInWorker(g)]);
    expect(crashed).toMatchObject({ engine: 'none', available: false, checked: 'none', consistent: false });
    expect(crashed.error).toMatch(/OWL reasoner stopped \(exit 3\); the structural checks stopped \(exit 3\)/);
    expect(next).toMatchObject({ engine: 'sparq', available: true, checked: 'complete', consistent: true });
    expect(next.error).toBeUndefined();
    // One for the structural fallback after the OWL worker died, one for the queued job after that died too.
    expect(poolTesting.spawned).toBe(before + 2);
  });

  // Used to go wrong: a worker that couldn't start threw out of the fallback, so reasonInWorker
  // rejected, and the change-request code filled in its own consistent: true placeholder.
  it('says nothing was checked when a worker cannot start, and works again once it can', async () => {
    const g = await OntologyGraph.fromTurtle(fixture);
    const create = poolTesting.createWorker;
    poolTesting.createWorker = () => { throw new Error('no threads left'); };
    let r;
    try {
      r = await reasonInWorker(g, { faults: { owl: 'exit' } });
    } finally {
      poolTesting.createWorker = create;
    }
    expect(r).toMatchObject({ engine: 'none', available: false, checked: 'none', consistent: false });
    expect(r.error).toMatch(/structural checks could not start: no threads left/);
    const next = await reasonInWorker(g);
    expect(next).toMatchObject({ engine: 'sparq', checked: 'complete', consistent: true });
  });

  // Used to go wrong: when a job couldn't be sent, the job was settled before it was removed from
  // the pending list, so the "nothing pending" check never let the worker go and it kept the
  // process alive.
  it('lets the worker go when a job cannot be sent to it', async () => {
    const g = await OntologyGraph.fromTurtle(fixture);
    await reasonInWorker(g, { faults: { owl: 'exit', structural: 'exit' } }); // no live worker, so the next job spawns one
    const create = poolTesting.createWorker;
    const calls: string[] = [];
    let w: Worker | undefined;
    poolTesting.createWorker = (url) => {
      const made = new Worker(url);
      const ref = made.ref.bind(made), unref = made.unref.bind(made);
      made.ref = () => { calls.push('ref'); ref(); };
      made.unref = () => { calls.push('unref'); unref(); };
      made.postMessage = () => { throw new Error('could not clone'); };
      return (w = made);
    };
    let r;
    try {
      r = await reasonInWorker(g);
    } finally {
      poolTesting.createWorker = create;
    }
    expect(r).toMatchObject({ engine: 'none', consistent: false });
    expect(r.error).toMatch(/OWL reasoner could not be sent the job: could not clone/);
    expect(calls).toContain('ref');
    expect(calls.at(-1)).toBe('unref');
    await w!.terminate(); // its exit clears it from the pool, so the next job gets a working worker
    expect(await reasonInWorker(g)).toMatchObject({ checked: 'complete' });
  });
});

