import { createHmac, generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OntologyProject } from '@concord/shared';
// The same stand-in GitHub the browser tests use.
import { createGithubStub } from '../../../e2e/github-stub.mjs';
import { createApp } from '../src/app.js';
import { get, openDb } from '../src/db.js';
import { placeholderReadme } from '../src/services/githubRepo.js';

// A home on GitHub for an ontology, through the "Concord publishing" App: an owner picks the account on GitHub, and
// Concord creates the repository there with their own token, puts the placeholder README in it (the commit the
// first publish replaces), and keeps GitHub's ids. Only an owner may, and only for a repository they control.
const app = createApp();
type Agent = ReturnType<typeof request.agent>;
const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const SECRET = 'unit-publish-webhook-secret';
const stub = createGithubStub({ appId: '78', publicKey: keys.publicKey, clientId: 'Iv1.publish', clientSecret: 'publish-client-secret', callbackUrl: 'http://concord.test/api/github-app/setup' });
let base = '';
const ENV = ['GITHUB_PUBLISH_APP_ID', 'GITHUB_PUBLISH_APP_SLUG', 'GITHUB_PUBLISH_APP_PRIVATE_KEY', 'GITHUB_PUBLISH_APP_WEBHOOK_SECRET', 'GITHUB_PUBLISH_APP_CLIENT_ID', 'GITHUB_PUBLISH_APP_CLIENT_SECRET', 'GITHUB_APP_API_URL', 'GITHUB_APP_WEB_URL'];

beforeAll(async () => {
  base = await stub.listen();
  Object.assign(process.env, {
    GITHUB_PUBLISH_APP_ID: '78',
    GITHUB_PUBLISH_APP_SLUG: 'concord-publishing',
    GITHUB_PUBLISH_APP_PRIVATE_KEY: keys.privateKey,
    GITHUB_PUBLISH_APP_WEBHOOK_SECRET: SECRET,
    GITHUB_PUBLISH_APP_CLIENT_ID: 'Iv1.publish',
    GITHUB_PUBLISH_APP_CLIENT_SECRET: 'publish-client-secret',
    GITHUB_APP_API_URL: base,
    GITHUB_APP_WEB_URL: base,
  });
  await openDb();
});
afterAll(() => {
  stub.server.close();
  for (const k of ENV) delete process.env[k];
});

let n = 0;
async function person(role = 'steward'): Promise<Agent> {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: `Repo owner ${++n} ${Date.now()}`, role }).expect(200);
  return agent;
}
async function ontology(owner: Agent) {
  return (await owner.post('/api/ontologies').send({ title: `Plots ${++n} ${Date.now()}`, description: 'Who rents which plot.', prefix: 'pl' }).expect(201)).body as OntologyProject;
}
const nextInstall = (body: object) => fetch(`${base}/__app/next-install`, { method: 'POST', body: JSON.stringify({ repos: [], ...body }) });
const stubState = async () => (await (await fetch(`${base}/__app`)).json()) as { repos: { full_name: string; description?: string; private?: boolean; files: Record<string, Record<string, string>> }[]; revoked: string[]; tokenRequests: { repoIds: string[]; permissions: Record<string, string> }[] };

/** Start as `agent`, go through the stand-in's install page, and come back to Concord's callback. */
async function connect(agent: Agent, id: string, body: object, tweak?: (q: URLSearchParams) => void) {
  const started = await agent.post(`/api/ontologies/${id}/github/connect`).send(body);
  expect(started.status, started.text).toBe(200);
  const page = await fetch(started.body.url, { redirect: 'manual' });
  const back = new URL(page.headers.get('location')!);
  expect(back.pathname).toBe('/api/github-publish/setup');
  tweak?.(back.searchParams);
  const res = await agent.get(`/api/github-publish/setup?${back.searchParams}`);
  expect(res.status, res.text).toBe(303);
  return new URL(res.headers.location);
}

describe('a home on GitHub', () => {
  it('creates a new repository in the chosen organisation, with only the placeholder README, and keeps GitHub’s ids', async () => {
    const owner = await person();
    const o = await ontology(owner);
    await nextInstall({ account: { login: 'plot-society', type: 'Organization' } });
    const back = await connect(owner, o.id, { mode: 'new', name: `plots-${n}` });
    expect(back.searchParams.get('github')).toBe('connected');
    const saved = (await get<OntologyProject>('ontologies', o.id))!;
    expect(saved.github).toMatchObject({ repo: `plot-society/plots-${n}`, branch: 'main', repoId: expect.any(String), installationId: expect.any(String), seed: 'main-head' });
    const made = (await stubState()).repos.find((r) => r.full_name === `plot-society/plots-${n}`)!;
    expect(made).toMatchObject({ description: o.title, private: false });
    expect(made.files.main).toEqual({ 'README.md': placeholderReadme(o) });
    // The person's token was used for that and revoked; the App's token covered that one repository, contents only.
    expect((await stubState()).revoked.length).toBeGreaterThan(0);
    expect((await stubState()).tokenRequests.at(-1)).toEqual({ installationId: saved.github!.installationId, repoIds: [saved.github!.repoId], permissions: { contents: 'write' } });
    const home = (await owner.get(`/api/ontologies/${o.id}/github`).expect(200)).body;
    expect(home).toMatchObject({ enabled: true, repo: { name: `plot-society/plots-${n}`, throughApp: true } });
  });

  it('refuses a name that is taken, a repository with someone else’s files, and someone who isn’t an owner', async () => {
    const owner = await person();
    const o = await ontology(owner);
    await nextInstall({ account: { login: 'plot-society', type: 'Organization' } });
    await connect(owner, o.id, { mode: 'new', name: `taken-${n}` });
    const other = await ontology(owner);
    await nextInstall({ account: { login: 'plot-society', type: 'Organization' } });
    const taken = await connect(owner, other.id, { mode: 'new', name: `taken-${n - 1}` });
    expect(taken.searchParams.get('github_error')).toMatch(/already a repository called plot-society\/taken-/);
    // An existing repository with history Concord didn't make.
    await nextInstall({ repos: [`plot-society/theirs-${n}`], account: { login: 'plot-society', type: 'Organization' } });
    const theirs = await connect(owner, other.id, { mode: 'existing', name: `theirs-${n}` });
    expect(theirs.searchParams.get('github_error')).toMatch(/has files Concord didn’t put there/);
    expect((await get<OntologyProject>('ontologies', other.id))!.github).toBeUndefined();
    // Someone who can read the ontology but doesn't own it.
    const reader = await person('contributor');
    expect((await reader.post(`/api/ontologies/${o.id}/github/connect`).send({ mode: 'new' })).status).toBe(403);
    expect((await reader.delete(`/api/ontologies/${o.id}/github`)).status).toBe(403);
    // A state signed for one person can't be finished by another.
    const started = await owner.post(`/api/ontologies/${other.id}/github/connect`).send({ mode: 'new', name: `x-${n}` });
    const back = new URL((await fetch(started.body.url, { redirect: 'manual' })).headers.get('location')!);
    const stolen = await reader.get(`/api/github-publish/setup?${back.searchParams}`);
    expect(new URL(stolen.headers.location).searchParams.get('github_error')).toMatch(/signed in as someone else/);
    // A forged state is refused outright.
    expect((await owner.get('/api/github-publish/setup?state=forged.mac&installation_id=1&code=x')).status).toBe(400);
  });

  it('says an organisation’s owner must approve, and follows a renamed repository; stops when it is deleted', async () => {
    const owner = await person();
    const o = await ontology(owner);
    await nextInstall({ account: { login: 'plot-society', type: 'Organization' } });
    const asked = await connect(owner, o.id, { mode: 'new', name: `approve-${n}` }, (q) => q.set('setup_action', 'request'));
    expect(asked.searchParams.get('github_error')).toMatch(/owner of that organisation has to approve/);
    await nextInstall({ account: { login: 'plot-society', type: 'Organization' } });
    await connect(owner, o.id, { mode: 'new', name: `rename-${n}` });
    const g = (await get<OntologyProject>('ontologies', o.id))!.github!;
    const deliver = (event: string, payload: object) => {
      const body = JSON.stringify(payload);
      return request(app).post('/api/github-publish/webhook').set('content-type', 'application/json').set('x-github-event', event).set('x-hub-signature-256', `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`).send(body);
    };
    await deliver('repository', { action: 'renamed', installation: { id: Number(g.installationId) }, repository: { id: Number(g.repoId), full_name: `plot-society/renamed-${n}` } }).expect(200);
    expect((await get<OntologyProject>('ontologies', o.id))!.github).toMatchObject({ repo: `plot-society/renamed-${n}`, repoId: g.repoId });
    await deliver('repository', { action: 'deleted', installation: { id: Number(g.installationId) }, repository: { id: Number(g.repoId) } }).expect(200);
    expect((await get<OntologyProject>('ontologies', o.id))!.github!.lost).toBe('deleted');
    // Unsigned deliveries are refused.
    await request(app).post('/api/github-publish/webhook').set('content-type', 'application/json').set('x-github-event', 'repository').send('{}').expect(401);
    // Stopping: the link goes; the repository stays on GitHub.
    await owner.delete(`/api/ontologies/${o.id}/github`).expect(200);
    expect((await get<OntologyProject>('ontologies', o.id))!.github).toBeUndefined();
  });
});
