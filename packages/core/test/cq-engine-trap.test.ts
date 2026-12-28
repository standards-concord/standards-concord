import { describe, expect, it, vi } from 'vitest';
import { loadFixture } from './helpers.js';

// A query that traps inside the engine (out of memory, say) leaves the store borrowed, and freeing it
// then throws. That used to replace the question's own error and reject the whole run, so one bad
// question failed every question (and the SPARQL endpoint answered 500 instead of 400).
vi.mock('@sparq-org/sparq', async (importOriginal) => {
  const real = await importOriginal<typeof import('@sparq-org/sparq')>();
  const trapping = async () => {
    const store = await real.SparqStore.empty();
    return Object.assign(Object.create(store), {
      matchStream: () => store.matchStream(),
      addQuads: (q: Parameters<typeof store.addQuads>[0]) => store.addQuads(q),
      query: () => {
        throw new Error('RuntimeError: unreachable');
      },
      free: () => {
        throw new Error('attempted to take ownership of Rust value while it was borrowed');
      },
    });
  };
  return { ...real, SparqStore: Object.assign(Object.create(real.SparqStore), { empty: trapping, fromString: trapping }) };
});

describe('competency questions when the engine traps', () => {
  it('reports the trap as that question’s error and goes on with the rest', async () => {
    const { runCompetencyQuestions } = await import('../src/cq.js');
    const res = await runCompetencyQuestions(await loadFixture(), [
      { question: 'a', sparql: 'SELECT * WHERE { ?s ?p ?o }' },
      { question: 'b', sparql: 'ASK { ?s ?p ?o }' },
    ]);
    expect(res.map((r) => r.error)).toEqual(['RuntimeError: unreachable', 'RuntimeError: unreachable']);
  });
});
