import { readFileSync } from 'node:fs';
import { APP_RELEASES } from '@concord/shared';
import { matchPath } from 'react-router';
import { expect, it } from 'vitest';

// The notes of 0.75.0 sent testers to /o/<id>/classes, which is not a page.
it('sends testers to pages that exist, from the notes of every release', () => {
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const paths = [...app.matchAll(/<Route path="([^"*]+)"/g)].map((m) => (m[1].startsWith('/') ? m[1] : `/o/:id/${m[1]}`));
  expect(paths).toContain('/o/:id/browse');
  // The server's own pages (apps/server/src/public/routes.ts): the catalogue and each ontology's public page.
  paths.push('/def', '/def/:slug', '/def/:slug/:version');
  const lost = APP_RELEASES.flatMap((r) => r.changes).filter((c) => c.to && !paths.some((p) => matchPath(p, c.to!.replace('{o}', '/o/x').replace(/[?#].*$/, ''))));
  expect(lost.map((c) => `${c.id}: ${c.to}`)).toEqual([]);
});
