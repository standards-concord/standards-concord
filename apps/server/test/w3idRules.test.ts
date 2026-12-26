import { describe, expect, it } from 'vitest';
import { persistentIdRules } from '../src/public/w3id.js';

const BASE = 'https://standards-concord.vercel.app';

describe('w3id.org redirect rules', () => {
  // The rules used to start with `Options +FollowSymLinks`, which w3id.org's rules ask people not to add, and named
  // no maintainer, which w3id.org requires; a pull request made from them would have been sent back.
  it('the redirect rules have no Options line and name a maintainer, as w3id.org asks', () => {
    const out = persistentIdRules({ ontologyIRI: 'https://w3id.org/plots', slug: 'plots', title: 'Allotment\nplots' }, BASE, { name: 'Ana Lima', github: 'ana' })!;
    expect(out.file).toBe('ids/plots/.htaccess');
    const lines = out.rules.split('\n');
    expect(lines.filter((l) => /^\s*Options\b/i.test(l))).toEqual([]);
    expect(lines.filter((l) => /^\s*Header\b/i.test(l))).toEqual([]);
    expect(out.rules).not.toMatch(/R=301/);
    expect(lines).toContain('RewriteEngine on');
    expect(lines).toContain(`RewriteRule ^$ ${BASE}/def/plots [R=303,L]`);
    expect(lines).toContain(`RewriteRule ^(.+)$ ${BASE}/def/plots/$1 [R=303,L]`);
    expect(lines).toContain('# GitHub username: ana');
    expect(lines).toContain('# Ana Lima');
    // A title with a line break stays inside its comment.
    expect(lines).toContain('# Persistent IRIs for Allotment plots, developed with Concord.');
    expect(lines.every((l) => l === '' || l.startsWith('#') || /^Rewrite(Engine|Rule) /.test(l))).toBe(true);
    expect(out.rules.endsWith('\n') && !out.rules.endsWith('\n\n')).toBe(true);
    expect(lines.some((l) => / $/.test(l))).toBe(false);
  });

  it('leaves the maintainer for the person to fill in when Concord does not know them', () => {
    const out = persistentIdRules({ ontologyIRI: 'https://w3id.org/plots', slug: 'plots' }, BASE)!;
    expect(out.rules).toContain('# GitHub username: <your GitHub username>');
  });

  it('needs no rules of its own under Concord’s shared w3id.org/concord directory, and none for other hosts', () => {
    expect(persistentIdRules({ ontologyIRI: 'https://w3id.org/concord/plots', slug: 'plots' }, BASE)).toMatchObject({ shared: true, rules: '' });
    expect(persistentIdRules({ ontologyIRI: 'https://example.org/plots', slug: 'plots' }, BASE)).toBeUndefined();
  });
});
