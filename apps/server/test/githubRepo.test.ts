import { createHmac, generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OntologyProject } from '@concord/shared';
// The same stand-in GitHub the browser tests use.
import { createGithubStub } from '../../../e2e/github-stub.mjs';
import { createApp } from '../src/app.js';
import { get, openDb, put } from '../src/db.js';
import { enqueueGitHubPublish, githubPublishJob, runGitHubPublish } from '../src/services/githubOutbox.js';
import { placeholderReadme } from '../src/services/githubRepo.js';
import { seedDemo } from '../src/services/simulation.js';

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
  await seedDemo();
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

  it('connects an empty repository the person can push to, or one left half set up, and refuses one they can only read or another ontology’s', async () => {
    const owner = await person();
    const o = await ontology(owner);
    // One they can only read.
    await nextInstall({ repos: [`plot-society/readonly-${n}`], readOnly: [`plot-society/readonly-${n}`], account: { login: 'plot-society', type: 'Organization' } });
    const ro = await connect(owner, o.id, { mode: 'existing', name: `readonly-${n}` });
    expect(ro.searchParams.get('github_error')).toMatch(/can’t push to it/);
    // Not in the installation at all.
    await nextInstall({ account: { login: 'plot-society', type: 'Organization' } });
    const missing = await connect(owner, o.id, { mode: 'existing', name: `nowhere-${n}` });
    expect(missing.searchParams.get('github_error')).toMatch(/doesn’t include plot-society\/nowhere-/);
    // An empty one they have.
    const empty = `empty-${n}`;
    await nextInstall({ repos: [`plot-society/${empty}`], empty: [`plot-society/${empty}`], account: { login: 'plot-society', type: 'Organization' } });
    expect((await connect(owner, o.id, { mode: 'existing', name: empty })).searchParams.get('github')).toBe('connected');
    expect((await get<OntologyProject>('ontologies', o.id))!.github).toMatchObject({ repo: `plot-society/${empty}`, seed: 'main-head' });
    // Stopped, then set up again on the same repository, which holds only the placeholder: it is still the seed.
    await owner.delete(`/api/ontologies/${o.id}/github`).expect(200);
    await nextInstall({ repos: [`plot-society/${empty}`], account: { login: 'plot-society', type: 'Organization' } });
    expect((await connect(owner, o.id, { mode: 'existing', name: empty })).searchParams.get('github')).toBe('connected');
    expect((await get<OntologyProject>('ontologies', o.id))!.github).toMatchObject({ repo: `plot-society/${empty}`, seed: 'main-head' });
    // Another ontology can't take it.
    const other = await ontology(owner);
    await nextInstall({ repos: [`plot-society/${empty}`], account: { login: 'plot-society', type: 'Organization' } });
    expect((await connect(owner, other.id, { mode: 'existing', name: empty })).searchParams.get('github_error')).toMatch(/already the home of another ontology/);
    // Nor one another ontology publishes to by hand, without GitHub's id.
    const byHand = await ontology(owner);
    await put<OntologyProject>('ontologies', { ...(await get<OntologyProject>('ontologies', byHand.id))!, github: { repo: `Plot-Society/hand-${n}`, branch: 'main', path: '' } });
    await nextInstall({ repos: [`plot-society/hand-${n}`], account: { login: 'plot-society', type: 'Organization' } });
    expect((await connect(owner, other.id, { mode: 'existing', name: `hand-${n}` })).searchParams.get('github_error')).toMatch(/already the home of another ontology/);
  });

  it('makes a personal repository only in the account of the person installing', async () => {
    const owner = await person();
    const o = await ontology(owner);
    // The stand-in's person is the installation's account, so their own account works.
    await nextInstall({ account: { login: `keeper-${n}`, type: 'User' } });
    expect((await connect(owner, o.id, { mode: 'new', name: `mine-${n}` })).searchParams.get('github')).toBe('connected');
    expect((await get<OntologyProject>('ontologies', o.id))!.github!.repo).toBe(`keeper-${n}/mine-${n}`);
    // Someone else's personal account (GitHub would make it in the installer's own): refused, nothing made.
    const other = await ontology(owner);
    const name = `theirs-${n}`;
    await nextInstall({ account: { login: `someone-${n}`, type: 'User' }, installer: `keeper-${n}` });
    expect((await connect(owner, other.id, { mode: 'new', name })).searchParams.get('github_error')).toMatch(/only create a repository in your own account or an organisation/);
    expect((await stubState()).repos.some((r) => r.full_name.endsWith(`/${name}`))).toBe(false);
    // An organisation where they may not create repositories.
    await nextInstall({ account: { login: 'plot-society', type: 'Organization' }, cannotCreate: true });
    expect((await connect(owner, other.id, { mode: 'new', name })).searchParams.get('github_error')).toMatch(/didn’t let you create a repository in plot-society/);
  });

  it('refuses a simulated working-group member, and the demo ontology', async () => {
    const agent = request.agent(app);
    const personas = (await agent.get('/api/personas')).body as { id: string; name: string }[];
    await agent.post('/api/auth/demo').send({ userId: personas.find((p) => p.name.startsWith('Priya'))!.id }).expect(200);
    const demo = ((await agent.get('/api/ontologies')).body as OntologyProject[]).find((o) => o.demo)!;
    const res = await agent.post(`/api/ontologies/${demo.id}/github/connect`).send({ mode: 'new' });
    expect(res.status).toBe(403);
    expect(res.body.error ?? res.text).toMatch(/Sign in as yourself/);
  });

  it('lets owners and stewards try publishing again, not other members', async () => {
    const owner = await person();
    const o = await ontology(owner);
    await nextInstall({ account: { login: 'plot-society', type: 'Organization' } });
    const repoName = `retry-${n}`;
    await connect(owner, o.id, { mode: 'new', name: repoName });
    const join = async (role: string) => {
      const link = (await owner.post(`/api/ontologies/${o.id}/invites`).send({ roles: [role] }).expect(201)).body.link as string;
      const member = await person('reviewer');
      await member.post(`/api/invites/${link.split('/join/')[1]}/accept`).send({}).expect(200);
      return member;
    };
    expect((await owner.post(`/api/ontologies/${o.id}/github/retry`)).status).toBe(200);
    expect((await (await join('steward')).post(`/api/ontologies/${o.id}/github/retry`)).status).toBe(200);
    const editor = await join('editor');
    expect((await editor.post(`/api/ontologies/${o.id}/github/retry`)).status).toBe(403);
    expect((await editor.post(`/api/ontologies/${o.id}/github/connect`).send({ mode: 'new' })).status).toBe(403);
    // Anyone signed in sees where it is published.
    expect((await editor.get(`/api/ontologies/${o.id}/github`).expect(200)).body.repo.name).toBe(`plot-society/${repoName}`);
  });

  it('publishes with a token for that one repository, stops when GitHub won’t give one, and when the home is lost', async () => {
    const owner = await person();
    const o = await ontology(owner);
    await nextInstall({ account: { login: 'plot-society', type: 'Organization' } });
    await connect(owner, o.id, { mode: 'new', name: `outbox-${n}` });
    const g = (await get<OntologyProject>('ontologies', o.id))!.github!;
    const project = (await get<OntologyProject>('ontologies', o.id))!;
    await enqueueGitHubPublish(project, { id: `rel_none_${n}`, commit: 'a'.repeat(40) });
    await runGitHubPublish(o.id, { api: base });
    expect((await stubState()).tokenRequests.at(-1)).toEqual({ installationId: g.installationId, repoIds: [g.repoId], permissions: { contents: 'write' } });
    // No minted token in what members are shown.
    expect((await githubPublishJob(o.id))?.reason ?? '').not.toMatch(/ghs_/);

    // GitHub refuses a token (the App was removed and the news didn't come): it stops and says why, not every 5 minutes.
    await put<OntologyProject>('ontologies', { ...(await get<OntologyProject>('ontologies', o.id))!, github: { ...g, installationId: '999999' } });
    await enqueueGitHubPublish((await get<OntologyProject>('ontologies', o.id))!, { id: `rel_none_${n}`, commit: 'b'.repeat(40) });
    await runGitHubPublish(o.id, { api: base });
    expect(await githubPublishJob(o.id)).toMatchObject({ status: 'quarantined', reason: expect.stringMatching(/GitHub didn’t let Concord publishing into plot-society\/outbox-.+ \(404\)/) });
    // Fixed, an owner presses Try again: the stopped job starts again.
    await put<OntologyProject>('ontologies', { ...(await get<OntologyProject>('ontologies', o.id))!, github: g });
    await owner.post(`/api/ontologies/${o.id}/github/retry`).expect(200);
    const restarted = await githubPublishJob(o.id);
    expect(restarted?.status).toBe('pending');
    expect(restarted?.reason).toBeUndefined();

    // Lost: nothing more is sent, with the reason.
    await put<OntologyProject>('ontologies', { ...(await get<OntologyProject>('ontologies', o.id))!, github: { ...g, lost: 'uninstalled' } });
    await enqueueGitHubPublish((await get<OntologyProject>('ontologies', o.id))!, { id: `rel_none_${n}`, commit: 'c'.repeat(40) });
    const asked = (await stubState()).tokenRequests.length;
    await runGitHubPublish(o.id, { api: base });
    expect(await githubPublishJob(o.id)).toMatchObject({ status: 'cancelled', reason: 'Concord publishing was uninstalled on GitHub' });
    expect((await stubState()).tokenRequests.length).toBe(asked);
  });

  it('follows GitHub’s news: removed from the app, uninstalled, a renamed account, and a renamed repository takes its publish job along', async () => {
    const deliver = (event: string, payload: object) => {
      const body = JSON.stringify(payload);
      return request(app).post('/api/github-publish/webhook').set('content-type', 'application/json').set('x-github-event', event).set('x-hub-signature-256', `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`).send(body).expect(200);
    };
    const owner = await person();
    const home = async (name: string) => {
      const o = await ontology(owner);
      await nextInstall({ account: { login: 'plot-society', type: 'Organization' } });
      await connect(owner, o.id, { mode: 'new', name });
      return { o, g: (await get<OntologyProject>('ontologies', o.id))!.github! };
    };
    const a = await home(`news-a-${n}`);
    await deliver('installation_repositories', { action: 'removed', installation: { id: Number(a.g.installationId) }, repositories_removed: [{ id: Number(a.g.repoId) }] });
    expect((await get<OntologyProject>('ontologies', a.o.id))!.github!.lost).toBe('removed');
    const b = await home(`news-b-${n}`);
    await deliver('installation', { action: 'deleted', installation: { id: Number(b.g.installationId) } });
    expect((await get<OntologyProject>('ontologies', b.o.id))!.github!.lost).toBe('uninstalled');
    const cName = `news-c-${n}`;
    const c = await home(cName);
    await deliver('installation_target', { action: 'renamed', installation: { id: Number(c.g.installationId) }, account: { login: 'plot-club' }, changes: { login: { from: 'plot-society' } } });
    expect((await get<OntologyProject>('ontologies', c.o.id))!.github!.repo).toBe(`plot-club/${cName}`);
    // A job waiting to publish follows the rename, so it isn't dropped as being for another repository.
    const d = await home(`news-d-${n}`);
    await enqueueGitHubPublish((await get<OntologyProject>('ontologies', d.o.id))!, { id: `rel_none_${n}`, commit: 'd'.repeat(40) });
    await deliver('repository', { action: 'renamed', installation: { id: Number(d.g.installationId) }, repository: { id: Number(d.g.repoId), full_name: `plot-society/renamed-d-${n}` } });
    expect((await githubPublishJob(d.o.id))?.repo).toBe(`plot-society/renamed-d-${n}`);
    // Moved to another account where the App is installed: that installation's news and tokens from now on.
    await deliver('repository', { action: 'transferred', installation: { id: 424242 }, repository: { id: Number(d.g.repoId), full_name: `plot-club/renamed-d-${n}` } });
    expect((await get<OntologyProject>('ontologies', d.o.id))!.github).toMatchObject({ repo: `plot-club/renamed-d-${n}`, installationId: '424242' });
    expect((await githubPublishJob(d.o.id))?.repo).toBe(`plot-club/renamed-d-${n}`);
    await deliver('repository', { action: 'renamed', installation: { id: 424242 }, repository: { id: Number(d.g.repoId), full_name: `plot-society/renamed-d-${n}` } });
    // Delivered twice, it changes nothing more.
    await deliver('repository', { action: 'renamed', installation: { id: Number(d.g.installationId) }, repository: { id: Number(d.g.repoId), full_name: `plot-society/renamed-d-${n}` } });
    expect((await get<OntologyProject>('ontologies', d.o.id))!.github).toMatchObject({ repo: `plot-society/renamed-d-${n}`, repoId: d.g.repoId, installationId: '424242' });
  });
});
