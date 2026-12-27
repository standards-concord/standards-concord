import express, { type Express, type Router } from 'express';
import { requireUser } from '../auth.js';
import { HttpError } from '../db.js';
import { publishAppSettings, signedByGithub } from '../services/githubApp.js';
import { checkDoisNow, setReleaseDoi, setZenodo } from '../services/zenodo.js';
import { disconnectGithub, finishConnect, githubHome, githubPublishStatus, onPublishWebhook, retryPublish, startConnect } from '../services/githubRepo.js';

/** The "Concord publishing" App's webhook. Mounted ahead of the API's JSON parser: the signature is over the exact bytes. */
export function mountGithubPublishWebhook(app: Express) {
  app.post('/api/github-publish/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    const s = publishAppSettings();
    if (!s) throw new HttpError(404, 'Not found');
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!signedByGithub(s, body, req.get('x-hub-signature-256'))) throw new HttpError(401, 'Bad or missing signature');
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'The delivery isn’t JSON');
    }
    await onPublishWebhook(String(req.get('x-github-event') ?? ''), payload);
    res.set('Cache-Control', 'no-store').json({ ok: true });
  });
}

/** An ontology's home on GitHub: connecting it, what members see, Try again and Stop. */
export function mountGithubPublish(r: Router) {
  r.get('/github-publish', (_req, res) => res.json(githubPublishStatus()));
  // GitHub sends the owner back here, in their browser, signed in to Concord (or not).
  r.get('/github-publish/setup', async (req, res) => res.redirect(303, await finishConnect(req.query as Record<string, unknown>, req.user)));
  // Where it is published, for anyone signed in; only owners change it.
  r.get('/ontologies/:id/github', async (req, res) => res.json(await githubHome(String(req.params.id))));
  r.post('/ontologies/:id/github/connect', async (req, res) => res.json(await startConnect(String(req.params.id), requireUser(req), { mode: req.body?.mode, name: req.body?.name })));
  r.post('/ontologies/:id/github/retry', async (req, res) => res.json({ job: await retryPublish(String(req.params.id), requireUser(req)) }));
  // DOIs through Zenodo: owners say it is switched on; owners and stewards look up or add a version's DOI.
  r.put('/ontologies/:id/zenodo', async (req, res) => {
    const p = await setZenodo(String(req.params.id), requireUser(req), req.body?.on === true);
    res.json({ zenodo: p.zenodo });
  });
  r.post('/ontologies/:id/zenodo/check', async (req, res) => res.json(await checkDoisNow(String(req.params.id), requireUser(req))));
  r.put('/ontologies/:id/releases/:releaseId/doi', async (req, res) => res.json(await setReleaseDoi(String(req.params.id), String(req.params.releaseId), requireUser(req), req.body?.doi)));
  r.delete('/ontologies/:id/github', async (req, res) => {
    await disconnectGithub(String(req.params.id), requireUser(req));
    res.json({ ok: true });
  });
}
