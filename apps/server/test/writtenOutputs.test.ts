import { OntologyGraph } from '@concord/core';
import { describe, expect, it } from 'vitest';
import { writtenOutput } from '../src/public/outputs.js';

const graph = () => OntologyGraph.empty({ iri: 'https://example.org/e', namespace: 'https://example.org/e#', prefix: 'e', title: 'Example', description: 'Nothing.', creators: ['A'] });

describe('the files of a version that anyone can ask for', () => {
  it('are written once for a version, format and address, so that asking again costs nothing', async () => {
    const g = graph();
    const opts = { name: 'e', url: 'https://hub.example/def/e/1.0.0' };
    const first = writtenOutput(g, 'rust', opts);
    // Also while the first is still being written.
    expect(writtenOutput(g, 'rust', opts)).toBe(first);
    expect(await first).toContain('1.0.0.context.jsonld');
    expect(writtenOutput(g, 'rust', opts)).toBe(first);
    expect(await writtenOutput(g, 'rust', { ...opts, url: 'https://hub.example/def/e/draft' })).toContain('draft.context.jsonld');
    expect(writtenOutput(g, 'jsonschema', opts)).not.toBe(first);
    // A draft that changed is another graph.
    expect(writtenOutput(graph(), 'rust', opts)).not.toBe(first);
  });
});
