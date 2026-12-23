// AUTHORED-BY Claude Opus 5.6
import { Router, type Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { config } from '../config.js';
import { clientIp } from '../oauth.js';
import { DbRateStore } from '../rateLimitStore.js';
import { feedFor, renderFeed } from '../services/waitingFeed.js';

/** GET /feeds/<secret>.atom: one person's private feed (services/waitingFeed.ts). No session is read. */
export function feedRoutes(): Router {
  const r = Router();
  r.use((_req, res, next) => {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
    next();
  });
  r.use(
    rateLimit({
      windowMs: 60_000,
      limit: 60,
      ...(config.sharedLimits ? { store: new DbRateStore('feeds') } : {}),
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: (req) => ipKeyGenerator(clientIp(req as Request)),
      validate: { trustProxy: false, xForwardedForHeader: false },
      message: { error: 'Too many requests. Try again in a minute.' },
    }),
  );
  r.get('/:file', async (req, res) => {
    const feed = await feedFor(/^(.*)\.atom$/.exec(String(req.params.file))?.[1] ?? '');
    if (!feed) return void res.status(404).type('text/plain').send('This feed address doesn’t work. It may have been replaced or turned off in Concord.');
    res.type('application/atom+xml').send(await renderFeed(feed));
  });
  r.use((_req, res) => void res.status(404).type('text/plain').send('Not found'));
  return r;
}
