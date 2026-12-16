import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// docs/lint-rules.md is the reviewer-facing list of every lint rule. It used to be
// possible to add a lint code without documenting it; and three source citations in
// LINT_REFERENCES named the wrong OBO principle or SKOS section. These tests keep the
// code, the docs and the citations in step.
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const source = read('../src/lint.ts');
const docs = read('../../../docs/lint-rules.md');

function codesInSource(): Set<string> {
  const codes = new Set([...source.matchAll(/push\((?:sev\([^)]*\)|'[a-z]+'), '([a-z0-9-]+)'/g)].map((m) => m[1]));
  for (const m of source.matchAll(/\['\w+', '(\w+)', '[\w:]+', '\w+'\]/g)) codes.add(`header-missing-${m[1]}`);
  return codes;
}

describe('lint rule documentation', () => {
  it('docs/lint-rules.md lists every lint code and no others', () => {
    const inCode = codesInSource();
    const inDocs = new Set([...docs.matchAll(/^\| `([a-zA-Z0-9-]+)` \|/gm)].map((m) => m[1]));
    expect(inCode.size).toBeGreaterThan(40);
    expect([...inCode].filter((c) => !inDocs.has(c)).sort()).toEqual([]);
    expect([...inDocs].filter((c) => !inCode.has(c)).sort()).toEqual([]);
  });

  it('cites the right OBO principle and SKOS section', () => {
    // OBO principle 13 is notification of changes and 10 is collaboration; obsoletion is principle 19.
    expect(source).not.toMatch(/OBO principle 1[03]\b/);
    expect(source).toMatch(/deprecated: 'OBO principle 19/);
    // SKOS prefLabel rules (S14) are in §5 Lexical Labels, not §3.5.
    expect(source).not.toMatch(/SKOS Reference §3\.5/);
  });
});
