import type { IncomingMessage, ServerResponse } from 'node:http';
import type express from 'express';
import { config } from './config.js';
import { setKeepAlive } from './keepAlive.js';
import type { StartupTask } from './startup.js';
import { databaseUrl } from './databaseUrl.js';

/**
 * Concord as a Vercel function (step 5; built by scripts/vercel-build.mjs). Every request reaches this handler, on
 * whichever instance Vercel picks. Unlike the VM's src/index.ts there is no start: the first request on an instance
 * opens the database and builds the app, and start-up work (src/startup.ts) runs once per deployment, on whichever
 * instance gets there first, after that request's response.
 *
 * It needs Postgres. With no DATABASE_URL it would fall back to a SQLite file on the temporary disk, a database of
 * its own per instance that vanishes, so it refuses instead.
 */
/**
 * Paths under /.well-known/ that Concord serves (src/oauth.ts, src/app.ts). Crawlers and agent directories ask for
 * many others (mcp.json, openapi.json, ai-plugin.json...): those get a 404 without the database, which Vercel's CDN
 * then keeps. A new /.well-known/ route must be added here, or it would be answered 404 and cached.
 */
const SERVED_WELL_KNOWN = /^\/\.well-known\/(oauth-authorization-server|oauth-protected-resource|openai-apps-challenge)(\/|$)/;

/**
 * Answers that need nothing stored, given before (and without) opening the database. Neon's free plan has 100 compute
 * hours a month and its database sleeps only after 5 idle minutes, so a request that opened it for nothing, every few
 * minutes, kept it awake until the month's hours ran out (December 2026). These are what bots ask for most: an MCP
 * client or directory check with no token, which can only get the sign-in challenge, and discovery files we don't have.
 * Anything else goes on to the app.
 */
async function withoutDatabase(): Promise<express.Express> {
  const [{ default: expressApp }, oauth] = await Promise.all([import('express'), import('./oauth.js')]);
  const app = expressApp();
  app.disable('x-powered-by');
  app.all('/mcp', (req, res, next) => {
    if (oauth.hasBearerToken(req)) return next();
    const origin = oauth.publicOrigin(req);
    if (!origin) return oauth.refuseUnknownOrigin(res);
    oauth.signInChallenge(res, origin, 'missing');
  });
  // Middleware, not a GET route: Express would answer other methods on a matching route itself, and OPTIONS (a
  // browser's CORS preflight for the OAuth discovery files) must reach the app's CORS handling.
  app.use((req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !req.path.startsWith('/.well-known/') || SERVED_WELL_KNOWN.test(req.path)) return next();
    res.set('Cache-Control', 'public, max-age=3600, s-maxage=86400').status(404).json({ error: 'Not found' });
  });
  return app;
}

/** How often a warm instance tries start-up tasks that haven't finished again. */
export const STARTUP_RETRY_MS = 60_000;

export function createHandler(opts: {
  waitUntil: (work: Promise<unknown>) => void;
  /** Tests: other start-up tasks, and how soon to try unfinished ones again. */
  startupTasks?: () => Promise<StartupTask[]>;
  startupRetryMs?: number;
}) {
  setKeepAlive(opts.waitUntil);
  let ready: Promise<express.Express> | undefined;
  const boot = async () => {
    if (!databaseUrl()) throw new Error('DATABASE_URL is not set: Concord on Vercel needs Postgres.');
    if (config.ontologyStore !== 'db') throw new Error('ONTOLOGY_STORE must be db on Vercel: there is no lasting disk for git repositories.');
    const [{ openDb }, { importVerified }, { createApp }] = await Promise.all([import('./db.js'), import('./migrate/index.js'), import('./app.js')]);
    await openDb();
    // As on the VM: an imported database is served only once its import was verified (docs/cutover.md).
    if (!config.readOnly && !(await importVerified())) throw new Error('This database has ontologies but no verified import: run src/migrate/cli.ts verify (docs/cutover.md).');
    if (!config.readOnly) startup();
    return createApp();
  };
  // Start-up work runs after the first request on an instance, and again after later requests (at most every
  // STARTUP_RETRY_MS) until every task has recorded that it is done for this deployment: a task that failed is
  // retried on a warm instance too, not only when a new one starts.
  let startupDone = false;
  let nextStartup = 0;
  const startup = () => {
    if (startupDone || config.readOnly || Date.now() < nextStartup) return;
    nextStartup = Date.now() + (opts.startupRetryMs ?? STARTUP_RETRY_MS);
    opts.waitUntil(
      (async () => {
        const { defaultStartupTasks, runStartupTasks, unfinishedTasks } = await import('./startup.js');
        const tasks = await (opts.startupTasks ?? defaultStartupTasks)();
        await runStartupTasks(tasks);
        startupDone = (await unfinishedTasks(tasks)).length === 0;
      })().catch((err) => console.error('[startup]', err)),
    );
  };
  let lite: Promise<express.Express> | undefined;
  const serve = async (req: IncomingMessage, res: ServerResponse) => {
    let app: express.Express;
    try {
      app = await (ready ??= boot());
    } catch (err) {
      ready = undefined; // the next request tries again (the database may have been asleep)
      console.error('[vercel] could not start', err);
      res.statusCode = 503;
      res.setHeader('content-type', 'application/json');
      res.setHeader('retry-after', '5');
      return void res.end(JSON.stringify({ error: 'Concord is starting up or its database is unreachable. Try again in a moment.' }));
    }
    startup();
    app(req as express.Request, res as express.Response);
  };
  return async (req: IncomingMessage, res: ServerResponse) => {
    let first: express.Express;
    try {
      first = await (lite ??= withoutDatabase());
    } catch (err) {
      lite = undefined;
      console.error('[vercel] could not load the answers that need no database', err);
      return serve(req, res);
    }
    first(req as express.Request, res as express.Response, () => void serve(req, res));
  };
}
