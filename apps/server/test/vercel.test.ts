import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Request } from 'express';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { detached, openDb } from '../src/db.js';
import { setKeepAlive } from '../src/keepAlive.js';
import { background } from '../src/services/botLifecycle.js';
import { clientIp, publicOrigin } from '../src/oauth.js';
import { createHandler } from '../src/vercel.js';

/**
 * Concord as a Vercel function (step 5d): the entry the build packages (apps/server/vercel-entry.mjs), Vercel's
 * request size limit, and what a function can trust about a request that only Vercel's edge can reach it with.
 */

// The test database, opened first: the handler's own openDb then finds it open, wherever DATABASE_URL points.
beforeAll(async () => {
  await openDb();
});
const env = { ...process.env };
const cfg = { ontologyStore: config.ontologyStore, bodyLimits: config.bodyLimits };
afterEach(() => {
  process.env = { ...env };
  Object.assign(config, cfg);
});

/** The handler on a real port, as Vercel's launcher would call it. */
const serve = async (handler: ReturnType<typeof createHandler>) => {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, r));
  return { url: `http://localhost:${(server.address() as AddressInfo).port}`, close: () => new Promise((r) => server.close(r)) };
};

describe('the Vercel function', () => {
  it('refuses to start without Postgres, saying so, and tries again on the next request', async () => {
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRES_URL;
    const fn = await serve(createHandler({ waitUntil: () => undefined }));
    try {
      const first = await fetch(`${fn.url}/healthz`);
      expect(first.status).toBe(503);
      expect(first.headers.get('retry-after')).toBe('5');
      expect((await first.json()).error).toMatch(/starting up or its database is unreachable/);
      // Configured since (or the database woke up): the same instance starts on the next request.
      process.env.DATABASE_URL = 'postgres://configured.example/concord';
      (config as { ontologyStore: string }).ontologyStore = 'db';
      const second = await fetch(`${fn.url}/healthz`);
      expect(second.status).toBe(200);
    } finally {
      await fn.close();
    }
  });

  it('refuses the git store, which needs a lasting disk', async () => {
    process.env.DATABASE_URL = 'postgres://configured.example/concord';
    (config as { ontologyStore: string }).ontologyStore = 'git';
    const fn = await serve(createHandler({ waitUntil: () => undefined }));
    try {
      expect((await fetch(`${fn.url}/healthz`)).status).toBe(503);
    } finally {
      await fn.close();
    }
  });

  it('serves the API and runs start-up work after the response, on Vercel’s waitUntil', async () => {
    process.env.DATABASE_URL = 'postgres://configured.example/concord'; // the test database is already open
    (config as { ontologyStore: string }).ontologyStore = 'db';
    const kept: Promise<unknown>[] = [];
    const fn = await serve(createHandler({ waitUntil: (p) => void kept.push(p) }));
    try {
      const res = await fetch(`${fn.url}/api/session`);
      expect(res.status).toBe(200);
      expect(kept.length).toBeGreaterThan(0);
      await Promise.all(kept);
      // Started once per instance: a second request starts nothing more.
      const before = kept.length;
      await fetch(`${fn.url}/healthz`);
      expect(kept.length).toBe(before);
    } finally {
      await fn.close();
    }
  });
});

describe('start-up work on a warm instance', () => {
  // Review r1 of step 5: start-up tasks ran only when an instance started, so one that failed waited for a new
  // instance, which a busy warm one may not see for hours. Later requests now try unfinished tasks again.
  it('tries a start-up task that failed again on a later request, until it is done', async () => {
    process.env.DATABASE_URL = 'postgres://configured.example/concord';
    (config as { ontologyStore: string }).ontologyStore = 'db';
    const name = `flaky-${Date.now()}`;
    let runs = 0;
    const tasks = async () => [{ name, run: async () => (++runs === 1 ? false : true) }];
    const kept: Promise<unknown>[] = [];
    const fn = await serve(createHandler({ waitUntil: (p) => void kept.push(p), startupTasks: tasks, startupRetryMs: 0 }));
    try {
      const settled = async () => {
        while (kept.length) await Promise.all(kept.splice(0));
      };
      // Each request on this one instance tries again (another test's start-up work may hold the lease at first).
      const until = async (n: number) => {
        for (let i = 0; i < 400 && runs < n; i++) {
          await fetch(`${fn.url}/healthz`);
          await settled();
          if (runs < n) await new Promise((r) => setTimeout(r, 25));
        }
      };
      await until(1);
      expect(runs).toBe(1);
      await until(2);
      expect(runs).toBe(2);
      // Done now: later requests start nothing.
      for (let i = 0; i < 3; i++) {
        await fetch(`${fn.url}/healthz`);
        await settled();
      }
      expect(runs).toBe(2);
    } finally {
      await fn.close();
    }
  });
});

describe('work that outlives its request', () => {
  // A function instance can be frozen as soon as its response is sent. Work started and not awaited (a pod mirror,
  // drafting requirements, a request to Recall.ai) is handed to Vercel's waitUntil, which keeps it running.
  it('hands background work to waitUntil, and never a failure the caller already handles', async () => {
    const kept: Promise<unknown>[] = [];
    setKeepAlive((p) => void kept.push(p));
    try {
      await detached(async () => 'mirrored');
      await background(Promise.resolve('analysed'));
      const failing = detached(async () => {
        throw new Error('pod unreachable');
      });
      await expect(failing).rejects.toThrow('pod unreachable');
      expect(kept).toHaveLength(3);
      await expect(Promise.all(kept)).resolves.toBeDefined(); // the platform's copy never rejects
    } finally {
      setKeepAlive(() => undefined);
    }
  });

  // Review r1 of step 5: GitHub nudges and the rest of a feedback summary's posting (after the few seconds a
  // tester waits) were started and dropped, so a frozen instance could cut a post to GitHub off part way.
  it('hands GitHub nudges and an unfinished feedback summary post to waitUntil too', async () => {
    const { nudgeRunsSoon } = await import('../src/services/appGithub.js');
    const { processWithin } = await import('../src/services/feedbackIssues.js');
    const kept: Promise<unknown>[] = [];
    setKeepAlive((p) => void kept.push(p));
    try {
      nudgeRunsSoon('no-such-ontology');
      expect(kept).toHaveLength(1);
      await processWithin('no-such-feedback', 1);
      expect(kept).toHaveLength(2);
      await Promise.all(kept);
    } finally {
      setKeepAlive(() => undefined);
    }
  });
});

describe('request size on Vercel', () => {
  // Vercel refuses request bodies over 4.5 MB before Concord sees them. Under that, Concord's own limit (4 MB
  // there) answers with a message a person can act on, not "request entity too large".
  it('refuses a body over the limit with a message that says what the limit is', async () => {
    (config as { bodyLimits: typeof config.bodyLimits }).bodyLimits = { json: '4mb', audio: '4mb' };
    const { createApp } = await import('../src/app.js');
    const app = createApp();
    const big = JSON.stringify({ text: 'x'.repeat(4.2 * 1024 * 1024) });
    const res = await request(app).post('/api/feedback').set('content-type', 'application/json').send(big);
    expect(res.status).toBe(413);
    expect(res.body.error).toBe("That's too large to send (the limit is 4 MB).");
    const clip = await request(app).post('/api/transcribe').set('content-type', 'audio/webm').send(Buffer.alloc(4.2 * 1024 * 1024));
    expect(clip.status).toBe(413);
  });
});

describe('what a Vercel function trusts about a request', () => {
  const req = (headers: Record<string, string>) => ({ headers, header: (n: string) => headers[n.toLowerCase()], ip: '10.0.0.1' }) as unknown as Request;

  it('uses the domain the request was made to (a preview or a new custom domain) and the visitor’s address from Vercel', () => {
    process.env.VERCEL = '1';
    delete process.env.CONCORD_PROXY_SECRET;
    const r = req({ host: 'standards-concord-git-step5-jeswr1.vercel.app', 'x-real-ip': '203.0.113.7' });
    expect(publicOrigin(r)).toBe('https://standards-concord-git-step5-jeswr1.vercel.app');
    expect(clientIp(r)).toBe('203.0.113.7');
  });

  it('on a server reached directly (the VM), still believes neither', () => {
    delete process.env.VERCEL;
    process.env.CONCORD_PROXY_SECRET = 'a-secret-only-the-middleware-knows';
    const r = req({ host: 'anything.example', 'x-real-ip': '203.0.113.7' });
    expect(publicOrigin(r)).toBeUndefined();
    expect(clientIp(r)).toBe('10.0.0.1');
  });
});

describe('requests answered without the database', () => {
  // December 2026 outage: Neon's free plan stops a database for the rest of the month after 100 compute hours, and
  // it only sleeps after 5 idle minutes. Every request opened the database first, even a crawler asking every few
  // seconds for discovery files Concord doesn't have and MCP directories checking /mcp is up once a minute, so it
  // never slept, used the month's hours by the 20th, and the site was down until the plan changed. These answers
  // need nothing stored, so they no longer open (or wake) the database.
  const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'directory-check', version: '1' } } };
  const post = (url: string, headers: Record<string, string> = {}) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(initialize) });

  it('answers an MCP client without a token, and probes for discovery files Concord has none of, with the database unreachable', async () => {
    delete process.env.DATABASE_URL; // so anything that opens the database gets the 503
    delete process.env.POSTGRES_URL;
    const fn = await serve(createHandler({ waitUntil: () => undefined }));
    try {
      const mcp = await post(`${fn.url}/mcp`);
      expect(mcp.status).toBe(401);
      expect(mcp.headers.get('www-authenticate')).toMatch(/^Bearer resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"$/);
      expect((await mcp.json()).error.message).toMatch(/^Sign in to connect/);
      expect((await fetch(`${fn.url}/mcp`)).status).toBe(401);
      for (const path of ['/.well-known/mcp.json', '/.well-known/openapi.json', '/.well-known/ai-plugin.json']) {
        const res = await fetch(`${fn.url}${path}`);
        expect(res.status, path).toBe(404);
        // Vercel's CDN keeps the answer, so repeats don't reach the function at all.
        expect(res.headers.get('cache-control'), path).toMatch(/s-maxage=\d+/);
      }
      // Anything else still needs the database, and still says it can't reach it.
      expect((await post(`${fn.url}/mcp`, { authorization: 'Bearer some-token' })).status).toBe(503);
      expect((await fetch(`${fn.url}/.well-known/oauth-protected-resource/mcp`)).status).toBe(503);
      expect((await fetch(`${fn.url}/api/session`)).status).toBe(503);
    } finally {
      await fn.close();
    }
  });

  // Review r1: the 404 for unknown /.well-known/ files was a GET route, so Express answered OPTIONS on every
  // /.well-known/ path itself, and a browser MCP client's CORS preflight for the OAuth discovery files got no CORS headers.
  it('leaves the CORS preflight for the OAuth discovery files to the app', async () => {
    process.env.DATABASE_URL = 'postgres://configured.example/concord'; // the test database is already open
    (config as { ontologyStore: string }).ontologyStore = 'db';
    const fn = await serve(createHandler({ waitUntil: () => undefined }));
    try {
      for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server']) {
        const res = await fetch(`${fn.url}${path}`, {
          method: 'OPTIONS',
          headers: { origin: 'https://inspector.example', 'access-control-request-method': 'GET', 'access-control-request-headers': 'mcp-protocol-version' },
        });
        expect(res.status, path).toBe(204);
        expect(res.headers.get('access-control-allow-origin'), path).toBe('*');
      }
    } finally {
      await fn.close();
    }
  });

  it('gives an MCP client without a token the same sign-in challenge the app does', async () => {
    const { createApp } = await import('../src/app.js');
    const full = await request(createApp()).post('/mcp').set('accept', 'application/json, text/event-stream').send(initialize);
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRES_URL;
    const fn = await serve(createHandler({ waitUntil: () => undefined }));
    try {
      const host = new URL(fn.url).host;
      // The same Host header, so both build the same metadata URL.
      const fullAtHost = await request(createApp()).post('/mcp').set('host', host).set('accept', 'application/json, text/event-stream').send(initialize);
      const lite = await post(`${fn.url}/mcp`);
      expect(full.status).toBe(401);
      expect(lite.status).toBe(fullAtHost.status);
      expect(lite.headers.get('www-authenticate')).toBe(fullAtHost.headers['www-authenticate']);
      expect(await lite.json()).toEqual(fullAtHost.body);
    } finally {
      await fn.close();
    }
  });
});
