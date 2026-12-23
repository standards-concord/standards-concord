import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import viteConfig from '../../web/vite.config.js';
import { config as middlewareConfig } from '../../../middleware.js';

const serverPaths = ['/def', '/def/', '/def.jsonld', '/def.ttl', '/def/volunteering'];

describe('public catalogue routing', () => {
  it('proxies the catalogue, both formats and ontology pages in Vite dev and preview', () => {
    // The dev proxy used to match only /def/, leaving /def in the app shell.
    const proxy = viteConfig.server!.proxy!;
    for (const url of serverPaths) expect(Object.keys(proxy).some((key) => key.startsWith('^') && new RegExp(key).test(url)), url).toBe(true);
    expect(Object.keys(proxy).some((key) => key.startsWith('^') && new RegExp(key).test('/definitions'))).toBe(false);
    // Vite matches against the URL with its query string: a link with one used to fall through to the app shell.
    for (const url of ['/def?utm_source=link', '/def.jsonld?download=1', '/def.ttl?download=1']) expect(Object.keys(proxy).some((key) => key.startsWith('^') && new RegExp(key).test(url)), url).toBe(true);
    for (const url of ['/definitions?x=1', '/def.txt', '/def.ttlx']) expect(Object.keys(proxy).some((key) => key.startsWith('^') && new RegExp(key).test(url)), url).toBe(false);
    // Vite preview inherits server.proxy unless overridden.
    expect(viteConfig.preview?.proxy).toBeUndefined();
  });

  it('matches the catalogue and its files in the backend deployment middleware', () => {
    expect(middlewareConfig.matcher).toContain('/def/:path*');
    expect(middlewareConfig.matcher).toContain('/def.jsonld');
    expect(middlewareConfig.matcher).toContain('/def.ttl');
  });

  it('sends private feeds to the server everywhere: Vite, the middleware, and both kinds of Vercel deployment', async () => {
    const url = '/feeds/secret.atom';
    expect(Object.keys(viteConfig.server!.proxy!).some((key) => key.startsWith('^') && new RegExp(key).test(url))).toBe(true);
    expect(middlewareConfig.matcher).toContain('/feeds/:path*');
    const rewrite = JSON.parse(fs.readFileSync(new URL('../../../vercel.json', import.meta.url), 'utf8')).rewrites[0].source as string;
    expect(new RegExp(`^${rewrite}$`).test(url)).toBe(false);
    expect(new RegExp(`^${rewrite}$`).test('/o/feeds')).toBe(true);
    const { API_PATHS } = await import(new URL('../../../scripts/vercel-output.mjs', import.meta.url).href);
    expect(new RegExp(API_PATHS).test(url)).toBe(true);
  });

  it('always leaves catalogue navigations to the network instead of the offline app shell', () => {
    const callbacks = new Map<string, (event: unknown) => void>();
    const origin = 'https://concord.example';
    const source = fs.readFileSync(new URL('../../web/sw/sw.js', import.meta.url), 'utf8');
    vm.runInNewContext(source, {
      self: { __CONCORD_VERSION__: 'test', __CONCORD_FILES__: [], location: { origin }, addEventListener: (event: string, fn: (event: unknown) => void) => callbacks.set(event, fn) },
      URL,
      fetch: () => Promise.resolve({ ok: true }),
    });
    for (const url of [...serverPaths, '/feeds/secret.atom', '/definitions']) {
      const respondWith = vi.fn();
      callbacks.get('fetch')!({ request: { method: 'GET', mode: 'navigate', url: origin + url }, respondWith });
      expect(respondWith.mock.calls.length, url).toBe(url === '/definitions' ? 1 : 0);
    }
  });
});
