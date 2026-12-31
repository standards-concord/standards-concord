import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ConnectedApp, PendingAppChecks } from '@concord/shared';
// The same stand-in GitHub the browser tests use.
import { createGithubStub } from '../../../e2e/github-stub.mjs';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { get as getDoc, openDb, put } from '../src/db.js';
import { getAppDoc, type AppDoc } from '../src/services/appChecks.js';
import { dispatchIfNeeded, nudgeRuns } from '../src/services/appGithub.js';
import { githubAppSettings, installationToken, mustSettings, readState, signState, signedByGithub } from '../src/services/githubApp.js';
import { seedDemo } from '../src/services/simulation.js';

const app = createApp();
type Agent = ReturnType<typeof request.agent>;
const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const SECRET = 'unit-test-webhook-secret';
const stub = createGithubStub({ appId: '77', publicKey: keys.publicKey, clientId: 'Iv1.unit', clientSecret: 'unit-client-secret', callbackUrl: `${config.webUrl}/api/github-app/setup` });
let base = '';
let demoId = '';
const ENV = ['GITHUB_APP_ID', 'GITHUB_APP_SLUG', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_WEBHOOK_SECRET', 'GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET', 'GITHUB_APP_API_URL', 'GITHUB_APP_WEB_URL', 'GITHUB_OIDC_ISSUER'];

interface StubState {
  checks: { repo: string; head_sha: string; name: string; conclusion: string; status: string; details_url: string; external_id: string; output: { title: string; summary: string } }[];
  repositoryLookups: string[][];
  dispatches: { repo: string; ref: string; inputs?: { apps?: string } }[];
  tokenRequests: { repoIds: string[]; permissions: Record<string, string> }[];
  revoked: string[];
  installations: { id: string; repos: string[] }[];
  repos: { id: string; full_name: string; files: Record<string, Record<string, string>>; pulls: { number: number; head: string }[] }[];
}
const state = async () => (await (await fetch(`${base}/__app`)).json()) as StubState;
const nextInstall = async (repos: string[], readOnly: string[] = []) => ((await (await fetch(`${base}/__app/next-install`, { method: 'POST', body: JSON.stringify({ repos, readOnly }) })).json()) as { repos: { id: string }[] }).repos;
const oidc = async (claims: Record<string, string>) => ((await (await fetch(`${base}/__oidc/token?${new URLSearchParams(claims)}`)).json()) as { value: string }).value;

async function login(name: string, role = 'reviewer'): Promise<Agent> {
  const agent = request.agent(app);
  expect((await agent.post('/api/auth/demo').send({ name, role })).status).toBe(200);
  return agent;
}
let n = 0;
async function newApp(agent: Agent, repo?: string, ontologyId = demoId): Promise<ConnectedApp> {
  const res = await agent.post(`/api/ontologies/${ontologyId}/apps`).send({ name: `App ${++n}`, repo });
  expect(res.status, res.text).toBe(201);
  return res.body as ConnectedApp;
}

/** Start installing as `agent`, go through the stand-in's install page, and come back to Concord's callback. */
async function install(agent: Agent, appId: string, tweak?: (q: URLSearchParams) => void, as: Agent = agent) {
  const started = await agent.post(`/api/apps/${appId}/github/install`);
  expect(started.status, started.text).toBe(200);
  const page = await fetch(started.body.url, { redirect: 'manual' });
  const back = new URL(page.headers.get('location')!);
  tweak?.(back.searchParams);
  const res = await as.get(`/api/github-app/setup?${back.searchParams}`);
  expect(res.status, res.text).toBe(303);
  return new URL(res.headers.location);
}

const doc = (id: string) => getDoc<AppDoc>('apps', id);
const runsIn = async (repo: string) => (await state()).dispatches.filter((d) => d.repo === repo).length;
const session = async (appId: string, repository: string) => request(app).post('/api/app-checks/session').send({ app: appId, oidc: await oidc({ audience: `concord-app-check:${appId}`, repository }) });
const asRun = (token: string) => request(app).get('/api/app-checks/pending').set('Authorization', `Bearer ${token}`);
const checksIn = async (repo: string) => (await state()).checks.filter((c) => c.repo === repo);
const sha = 'ae7d620265d939ece116abdfef782059ba007de2';

async function startModel(agent: Agent) {
  const iri = `https://example.org/app-model${++n}`;
  const turtle = `@prefix owl: <http://www.w3.org/2002/07/owl#> .
    @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
    @prefix skos: <http://www.w3.org/2004/02/skos/core#> .
    @prefix x: <${iri}#> .
    <${iri}> a owl:Ontology ; owl:versionInfo "2.0.0" .
    x:Entry a owl:Class ; rdfs:label "entry"@en ; skos:definition "A journal entry."@en .`;
  const made = await agent.post('/api/ontologies').send({ title: `Journal ${n}`, description: 'A journal.', prefix: `jo${n}`, governanceTemplate: 'solo-maintainer', turtle, license: 'https://creativecommons.org/licenses/by/4.0/' });
  expect(made.status, made.text).toBe(201);
  return made.body as { id: string; slug: string; ontologyIRI: string };
}

async function verifiedDraft(a: ConnectedApp, outcome = 'passed') {
  const repository = a.repo;
  assert(repository);
  const proof = () => oidc({ audience: `concord-app-check:${a.id}`, repository, sha });
  const session = await request(app).post('/api/app-checks/session').send({ app: a.id, oidc: await proof() });
  expect(session.status).toBe(200);
  const { token } = session.body;
  const pending = (await asRun(token)).body as PendingAppChecks;
  const send = (data: object) => request(app).post('/api/app-checks').set('Authorization', `Bearer ${token}`).send({ attempt: pending.attempt, commit: sha, summary: 'private test output', ...data });
  const baseline = await send({ target: 'baseline', revision: pending.baseline.revision, outcome, oidc: await proof() });
  expect(baseline.status).toBe(200);
  return { send, pending, keys: baseline.body.runKeys as Record<string, string> };
}

/** A linked app whose repository has the workflow on main, and whose last run was long enough ago. */
async function readyToRun(agent: Agent, repo: string) {
  const l = await linked(agent, repo);
  const pr = await agent.post(`/api/apps/${l.app.id}/github/workflow-pr`);
  expect(pr.status, pr.text).toBe(200);
  await fetch(`${base}/__app/merge`, { method: 'POST', body: JSON.stringify({ repo, number: pr.body.app.github.workflowPr.number }) });
  const d = (await doc(l.app.id))!;
  await put('apps', { ...d, github: { ...d.github!, fingerprint: 'old', dispatchAt: Date.now() - 10 * 60 * 1000, retryAt: undefined } }, d.ontologyId);
  return l;
}

async function linked(agent: Agent, repo: string) {
  const [{ id: repoId }] = await nextInstall([repo]);
  const a = await newApp(agent, repo);
  const back = await install(agent, a.id);
  expect(back.searchParams.get('github'), back.toString()).toBe('connected');
  return { app: a, repoId, installationId: (await doc(a.id))!.github!.installationId };
}

function signed(event: string, payload: unknown, secret = SECRET) {
  const body = JSON.stringify(payload);
  return request(app)
    .post('/api/github-app/webhook')
    .set('content-type', 'application/json')
    .set('x-github-event', event)
    .set('x-hub-signature-256', `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`)
    .send(body);
}

beforeAll(async () => {
  base = await stub.listen();
  Object.assign(process.env, {
    GITHUB_APP_ID: '77',
    GITHUB_APP_SLUG: 'concord-unit',
    // Escaped newlines, as some env files need: the server reads both.
    GITHUB_APP_PRIVATE_KEY: keys.privateKey.replace(/\n/g, '\\n'),
    GITHUB_APP_WEBHOOK_SECRET: SECRET,
    GITHUB_APP_CLIENT_ID: 'Iv1.unit',
    GITHUB_APP_CLIENT_SECRET: 'unit-client-secret',
    GITHUB_APP_API_URL: base,
    GITHUB_APP_WEB_URL: base,
    GITHUB_OIDC_ISSUER: base,
  });
  await openDb();
  demoId = (await seedDemo())!.id;
});

afterAll(() => {
  stub.server.close();
  for (const k of ENV) delete process.env[k];
});

describe('the Concord GitHub App', () => {
  it('is off unless every setting is there, and reads the key raw, with escaped newlines, or base64', () => {
    expect(githubAppSettings()).toBeTruthy();
    const key = process.env.GITHUB_APP_PRIVATE_KEY;
    process.env.GITHUB_APP_PRIVATE_KEY = Buffer.from(keys.privateKey).toString('base64');
    expect(githubAppSettings()?.privateKey.asymmetricKeyType).toBe('rsa');
    process.env.GITHUB_APP_PRIVATE_KEY = 'not a key';
    expect(githubAppSettings()).toBeUndefined();
    process.env.GITHUB_APP_PRIVATE_KEY = key;
    delete process.env.GITHUB_APP_CLIENT_SECRET;
    expect(githubAppSettings()).toBeUndefined();
    process.env.GITHUB_APP_CLIENT_SECRET = 'unit-client-secret';
  });

  it('signs the install state, and refuses one that was changed or has expired', () => {
    const s = githubAppSettings()!;
    const st = signState(s, { a: 'app_1', o: 'ont_1', u: 'usr_1' });
    expect(readState(s, st)).toMatchObject({ a: 'app_1', o: 'ont_1', u: 'usr_1' });
    const [body, mac] = st.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), a: 'app_2' })).toString('base64url');
    expect(readState(s, `${forged}.${mac}`)).toBeUndefined();
    const old = Buffer.from(JSON.stringify({ a: 'app_1', o: 'ont_1', u: 'usr_1', e: Math.floor(Date.now() / 1000) - 1 })).toString('base64url');
    const oldMac = createHmac('sha256', s.clientSecret).update(`concord-github-app-state\n${old}`).digest('base64url');
    expect(readState(s, `${old}.${oldMac}`)).toBeUndefined();
  });

  it('accepts GitHub’s published webhook test vector only for the exact payload', () => {
    const s = { ...mustSettings(), webhookSecret: "It's a Secret to Everybody" };
    const signature = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';
    expect(signedByGithub(s, Buffer.from('Hello, World!'), signature)).toBe(true);
    expect(signedByGithub(s, Buffer.from('Hello, World!\n'), signature)).toBe(false);
  });

  it('links the repository the installer can see, pins its id, and revokes the installer’s token', async () => {
    const owner = await login('Linker');
    const { app: a, repoId } = await linked(owner, 'example/linked');
    const d = (await doc(a.id))!;
    expect(d.github).toMatchObject({ repo: 'example/linked', repoId });
    expect(d.repo).toBe('example/linked');
    expect((await state()).revoked.length).toBeGreaterThan(0);
    // What the page gets leaves out the installation and bookkeeping.
    const listed = ((await owner.get(`/api/ontologies/${demoId}/apps`)).body as ConnectedApp[]).find((x) => x.id === a.id)!;
    expect(Object.keys(listed.github!).sort()).toEqual(['linkedAt', 'repo']);
  });

  // GitHub's OAuth callback promises a code and state, not an installation id. A second
  // repository in an existing installation used to send its owner through installation again.
  it('finds the installation by repository and reuses it after a fresh sign-in', async () => {
    const owner = await login('Two repositories');
    const repos = ['team/first', 'team/second', 'team/read-only'];
    const ids = await nextInstall(repos, [repos[2]]);
    const first = await newApp(owner, repos[0]);
    expect((await install(owner, first.id, (q) => q.delete('installation_id'))).searchParams.get('github')).toBe('connected');
    const second = await newApp(owner, repos[1]);
    const url = new URL((await owner.post(`/api/apps/${second.id}/github/install`)).body.url);
    expect(url.pathname).toBe('/login/oauth/authorize');
    expect((await install(owner, second.id)).searchParams.get('github')).toBe('connected');
    const installationId = (await getAppDoc(first.id)).github?.installationId;
    assert(installationId);
    expect((await getAppDoc(second.id)).github).toMatchObject({ installationId, repoId: ids[1].id });
    const third = await newApp(owner, repos[2]);
    expect((await install(owner, third.id)).searchParams.get('github_error')).toMatch(/can’t push/);
    expect((await getAppDoc(third.id)).github).toBeUndefined();
    expect((await state()).installations.filter((i) => i.repos.includes(repos[0]))).toHaveLength(1);
  });

  it('uses the one installation the user can see if the callback omits its id and no repository was named', async () => {
    const owner = await login('Just one');
    await nextInstall(['team/only']);
    const a = await newApp(owner);
    expect((await install(owner, a.id, (q) => q.delete('installation_id'))).searchParams.get('github')).toBe('connected');
    expect((await getAppDoc(a.id)).github?.repo).toBe('team/only');
  });

  it('explains when an organisation must approve an installation before connecting', async () => {
    const owner = await login('Waiting');
    await nextInstall(['team/approval']);
    const a = await newApp(owner, 'team/approval');
    const back = await install(owner, a.id, (q) => {
      q.set('setup_action', 'request');
      q.delete('code');
      q.delete('installation_id');
    });
    expect(back.searchParams.get('github_error')).toMatch(/approve/);
    expect((await getAppDoc(a.id)).github).toBeUndefined();
  });

  // An installation id in the redirect is just a number: it must be one the installer can see.
  it('won’t link an installation the installer can’t see, or finish for someone else', async () => {
    const owner = await login('Careful owner');
    await nextInstall(['example/mine']);
    const a = await newApp(owner, 'example/mine');
    const forged = await install(owner, a.id, (q) => q.set('installation_id', '1'));
    expect(forged.searchParams.get('github_error')).toMatch(/isn’t one your GitHub account can see/);
    expect((await doc(a.id))!.github).toBeUndefined();

    const other = await login('Someone else');
    const back = await install(owner, a.id, undefined, other);
    expect(back.searchParams.get('github_error')).toMatch(/signed in as someone else/);
    const noCode = await install(owner, a.id, (q) => q.delete('code'));
    expect(noCode.searchParams.get('github_error')).toMatch(/Request user authorization/);
    expect((await doc(a.id))!.github).toBeUndefined();
    // Only the app's owner can start connecting it.
    expect((await other.post(`/api/apps/${a.id}/github/install`)).status).toBe(403);
  });

  it('needs the app’s repository to be in the installation', async () => {
    const owner = await login('Wrong repo');
    await nextInstall(['example/not-this-one']);
    const a = await newApp(owner, 'example/this-one');
    const back = await install(owner, a.id);
    expect(back.searchParams.get('github_error')).toMatch(/doesn’t include example\/this-one/);
  });

  // Seeing a repository isn't controlling it: an installation (say, on an organisation) can
  // cover repositories the person connecting may only read. Linking used to need only that they
  // could see it, which let a read-only collaborator start workflows and push a branch there.
  it('won’t link a repository the installer can see but can’t push to', async () => {
    const owner = await login('Read-only collaborator');
    await nextInstall(['example/read-only'], ['example/read-only']);
    const a = await newApp(owner, 'example/read-only');
    const back = await install(owner, a.id);
    expect(back.searchParams.get('github_error')).toMatch(/can’t push to it/);
    expect((await doc(a.id))!.github).toBeUndefined();
    expect((await owner.post(`/api/apps/${a.id}/github/workflow-pr`)).status).toBe(409);
  });

  // Reconnecting an app to another repository used to keep the old repository's run tokens
  // working, so runs there could still read proposed changes and report results.
  it('reconnecting to another repository stops the old repository’s run tokens working', async () => {
    const owner = await login('Mover');
    const { app: a } = await linked(owner, 'example/move-from');
    const old = await session(a.id, 'example/move-from');
    expect(old.status, old.text).toBe(200);
    expect((await asRun(old.body.token)).status).toBe(200);
    expect((await owner.patch(`/api/apps/${a.id}`).send({ repo: 'example/move-to' })).status).toBe(200);
    await nextInstall(['example/move-to']);
    expect((await install(owner, a.id)).searchParams.get('github')).toBe('connected');
    expect((await doc(a.id))!.github!.repo).toBe('example/move-to');
    expect((await asRun(old.body.token)).status).toBe(401);
    // Runs in the new repository sign in as before.
    const fresh = await session(a.id, 'example/move-to');
    expect(fresh.status, fresh.text).toBe(200);
    expect((await asRun(fresh.body.token)).status).toBe(200);
  });

  // Only the last ten run tokens used to be kept, so with a run every two minutes a job still
  // running lost its sign-in after about twenty minutes, long before its six hours were up.
  it('keeps every run token that hasn’t run out, however many runs sign in', async () => {
    const owner = await login('Busy app');
    const { app: a } = await linked(owner, 'example/busy');
    const tokens: string[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await session(a.id, 'example/busy');
      expect(res.status, res.text).toBe(200);
      tokens.push(res.body.token);
    }
    for (const t of [tokens[0], tokens[11]]) expect((await asRun(t)).status).toBe(200);

    // Past 500 at once, a new run is asked to wait, and its proof from GitHub isn't used up.
    const d = (await doc(a.id))!;
    const filler = Array.from({ length: 500 - d.runTokens!.length }, (_, i) => ({ hash: `filler-${i}`, until: Date.now() + 60 * 60 * 1000, repoId: d.github!.repoId }));
    await put('apps', { ...d, runTokens: [...d.runTokens!, ...filler] }, d.ontologyId);
    const proof = await oidc({ audience: `concord-app-check:${a.id}`, repository: 'example/busy' });
    const full = await request(app).post('/api/app-checks/session').send({ app: a.id, oidc: proof });
    expect(full.status, full.text).toBe(429);
    expect((await asRun(tokens[0])).status).toBe(200);
    const room = (await doc(a.id))!;
    await put('apps', { ...room, runTokens: room.runTokens!.filter((t) => !t.hash.startsWith('filler-')) }, room.ontologyId);
    expect((await request(app).post('/api/app-checks/session').send({ app: a.id, oidc: proof })).status).toBe(200);
  });

  it('a run in the linked repository trades GitHub’s proof for a run token, once', async () => {
    const owner = await login('Runner');
    const { app: a } = await linked(owner, 'example/runner');
    const audience = `concord-app-check:${a.id}`;
    const proof = await oidc({ audience, repository: 'example/runner' });
    const res = await request(app).post('/api/app-checks/session').send({ app: a.id, oidc: proof });
    expect(res.status, res.text).toBe(200);
    expect(res.body.token).toMatch(/^cnr_/);
    expect((await request(app).get('/api/app-checks/pending').set('Authorization', `Bearer ${res.body.token}`)).status).toBe(200);
    // The same proof can't be used twice, nor one from another repository (by id, not name), nor one for another app.
    expect((await request(app).post('/api/app-checks/session').send({ app: a.id, oidc: proof })).status).toBe(400);
    expect((await request(app).post('/api/app-checks/session').send({ app: a.id, oidc: await oidc({ audience, repository: 'example/runner', repository_id: '5' }) })).status).toBe(403);
    expect((await request(app).post('/api/app-checks/session').send({ app: a.id, oidc: await oidc({ audience: 'concord-app-check:app_other', repository: 'example/runner' }) })).status).toBe(400);
    // An expired run token stops working.
    const d = (await doc(a.id))!;
    await put('apps', { ...d, runTokens: d.runTokens!.map((t) => ({ ...t, until: Date.now() - 1 })) }, d.ontologyId);
    expect((await request(app).get('/api/app-checks/pending').set('Authorization', `Bearer ${res.body.token}`)).status).toBe(401);
    // An app connected with only a token can't sign in this way.
    const plain = await newApp(owner, 'example/plain');
    expect((await request(app).post('/api/app-checks/session').send({ app: plain.id, oidc: await oidc({ audience: `concord-app-check:${plain.id}`, repository: 'example/plain' }) })).status).toBe(401);
  });

  // The branch and workflow file are shared. A second app used to replace the first one.
  it('connects the pinned models once, opens one workflow PR and dispatches just the changed package', async () => {
    const owner = await login('Package owner', 'steward');
    const other = await login('Other member');
    const repo = 'example/workspace';
    const first = await startModel(owner);
    const second = await startModel(owner);
    const models = [first, second].map((p) => ({ ontology: p.ontologyIRI, directory: `packages/${p.slug}`, pin: `packages/${p.slug}/codegen/concord.json` }));
    const files = { '.github/concord.json': JSON.stringify({ models, test: 'node repo-only.mjs' }) };
    await fetch(`${base}/__app/next-install`, { method: 'POST', body: JSON.stringify({ repos: [repo], defaultBranch: 'stable', files }) });
    const a = await newApp(owner, repo, first.id);
    const url = `/api/apps/${a.id}/github/models`;
    expect((await owner.post(url)).status).toBe(409);
    expect((await install(owner, a.id)).searchParams.get('github')).toBe('connected');
    expect((await other.post(url)).status).toBe(403);
    const linked = await owner.post(url);
    expect(linked.status, linked.text).toBe(200);
    const list = async () => (await owner.get(`/api/ontologies/${second.id}/apps`)).body as ConnectedApp[];
    const [b] = await list();
    const ids = [a.id, b.id];
    expect(linked.body.github.models).toEqual(ids);
    expect(b).toMatchObject({ name: a.name, ownerId: a.ownerId, repo, github: { repo, models: ids }, autopilot: { enabled: false } });
    expect(b).not.toHaveProperty('token');
    expect(JSON.stringify(linked.body)).not.toMatch(/installationId|repoId|tokenHash|repo-only/);
    expect((await state()).tokenRequests.at(-1)?.permissions).toEqual({ contents: 'read' });
    expect((await owner.post(url)).body.github.models).toEqual(ids);
    expect(await list()).toHaveLength(1);
    expect((await session(b.id, repo)).status).toBe(200);
    expect((await session(b.id, 'other/consumer')).status).toBe(403);

    const pr = (id: string) => owner.post(`/api/apps/${id}/github/workflow-pr`);
    const opened = await pr(a.id);
    expect(opened.status, opened.text).toBe(200);
    const { number } = opened.body.app.github.workflowPr;
    expect((await list())[0].github?.workflowPr?.number).toBe(number);
    expect((await pr(b.id)).body.app.github.workflowPr.number).toBe(number);
    const saved = (await state()).repos.find((r) => r.full_name === repo);
    assert(saved);
    const yaml = saved.files['concord/app-checks']['.github/workflows/concord.yml'];
    expect(yaml).toContain(JSON.stringify(ids));
    expect(yaml).not.toMatch(/repo-only|secrets\./);
    expect(saved.pulls).toHaveLength(1);
    await fetch(`${base}/__app/merge`, { method: 'POST', body: JSON.stringify({ repo, number }) });
    const link = (await getAppDoc(a.id)).github;
    assert(link);
    const { installationId, repoId } = link;
    const merged = { action: 'closed', installation: { id: Number(installationId) }, repository: { id: Number(repoId) }, pull_request: { number, merged: true, merge_commit_sha: sha, head: { ref: 'concord/app-checks' } } };
    expect((await signed('pull_request', merged)).body.apps).toBe(2);
    const dispatches = async () => (await state()).dispatches.filter((d) => d.repo === repo);
    await expect.poll(dispatches, { timeout: 10_000 }).toHaveLength(1);
    const apps = (await dispatches())[0].inputs?.apps;
    assert(apps);
    expect(JSON.parse(apps).sort()).toEqual([...ids].sort());
    expect((await signed('pull_request', merged)).body.apps).toBe(0);
    await expect.poll(async () => (await doc(b.id))?.github?.lastDispatch?.ok, { timeout: 10_000 }).toBe(true);
    const later = Date.now() + 5 * 60_000;
    for (const id of ids) expect(await dispatchIfNeeded(id, later)).toBe('skipped');
    const proposal = await owner.post(`/api/ontologies/${second.id}/change-requests`).send({ title: 'Add pages', description: 'Pages.', submit: true, ops: [{ op: 'addClass', localName: 'Page', label: 'page', definition: 'A page in a journal.' }] });
    expect(proposal.status, proposal.text).toBe(201);
    expect(await dispatchIfNeeded(b.id, later)).toBe('started');
    expect((await dispatches()).at(-1)).toMatchObject({ ref: 'stable', inputs: { apps: JSON.stringify([b.id]) } });
    expect(await runsIn(repo)).toBe(2);
    expect((await pr(a.id)).body.alreadyThere).toBe(true);

    const draft = await owner.post(`/api/ontologies/${first.id}/releases`).send({});
    expect((await owner.post(`/api/releases/${draft.body.id}/publish`).send({})).status).toBe(200);
    await expect.poll(async () => (await checksIn(repo))[0]?.output.summary, { timeout: 10_000 }).toContain(models[0].pin);
    expect((await checksIn(repo))[0].output.summary).not.toContain(models[1].pin);
  });

  it('rejects missing, duplicate, unknown and unsafe model entries without a partial connection', async () => {
    const owner = await login('Invalid config', 'steward');
    const repo = 'example/invalid-models';
    const first = await startModel(owner);
    const second = await startModel(owner);
    await nextInstall([repo]);
    const a = await newApp(owner, repo, first.id);
    await install(owner, a.id);
    const sync = () => owner.post(`/api/apps/${a.id}/github/models`);
    expect((await sync()).status).toBe(409);
    const entry = { ontology: first.ontologyIRI };
    const b = { ontology: second.ontologyIRI };
    const write = (models: object[]) => fetch(`${base}/__app/next-install`, { method: 'POST', body: JSON.stringify({ repos: [repo], files: { '.github/concord.json': JSON.stringify({ test: 'pnpm test', models }) } }) });
    for (const [models, status] of [
      [[], 400], [[entry, entry], 400], [[b], 409], [[entry, { ...b, pin: '../file' }], 400],
      [[entry, b, { ontology: 'https://example.org/missing' }], 409],
    ] as [object[], number][]) {
      await write(models);
      expect((await sync()).status).toBe(status);
    }
    expect((await doc(a.id))?.github?.models).toBeUndefined();
    expect((await owner.get(`/api/ontologies/${second.id}/apps`)).body).toHaveLength(0);
    await write([entry, b]);
    const synced = await sync();
    const secondId = synced.body.github.models[1];
    const run = await session(secondId, repo);
    expect(run.status).toBe(200);
    await write([entry]);
    expect((await sync()).body.github.models).toEqual([a.id]);
    expect((await doc(secondId))?.github).toBeUndefined();
    expect((await asRun(run.body.token)).status).toBe(401);
  });

  it('does not replace another model’s single-app workflow with the next one', async () => {
    const owner = await login('Existing workflow', 'steward');
    const repo = 'example/two-pins';
    const { app: a } = await linked(owner, repo);
    const b = await newApp(owner, repo, (await startModel(owner)).id);
    await install(owner, b.id);
    expect((await owner.post(`/api/apps/${a.id}/github/workflow-pr`)).status).toBe(200);
    const second = await owner.post(`/api/apps/${b.id}/github/workflow-pr`);
    expect(second.status).toBe(409);
    expect(second.body.error).toContain('.github/concord.json');
    const saved = (await state()).repos.find((r) => r.full_name === repo);
    assert(saved);
    expect(saved.files['concord/app-checks']['.github/workflows/concord.yml']).toContain(a.id);
  });

  // Publishing a model used to tell none of its app repositories.
  it('notifies each linked repository on its default branch only for a published release', async () => {
    const owner = await login('Model steward', 'steward');
    const other = await login('Model reader');
    const model = await startModel(owner);
    const repos = ['team/consumer', 'team/other-app'];
    const [first, second] = await nextInstall(repos);
    for (const repo of repos) {
      const a = await newApp(owner, repo, model.id);
      expect((await install(owner, a.id)).searchParams.get('github')).toBe('connected');
    }
    const draft = await owner.post(`/api/ontologies/${model.id}/releases`).send({ notes: 'Release the model.' });
    expect(draft.status, draft.text).toBe(201);
    const publish = (agent: Agent) => agent.post(`/api/releases/${draft.body.id}/publish`).send({});
    expect((await publish(other)).status).toBe(403);
    for (const repo of repos) expect(await checksIn(repo)).toHaveLength(0);
    const done = await publish(owner);
    expect(done.status, done.text).toBe(200);
    const version = done.body.version;
    expect(version).toBe('2.1.0');
    const url = `${config.publicUrl}/def/${model.slug}/${version}`;
    for (const repo of repos) {
      await expect.poll(() => checksIn(repo), { timeout: 10_000 }).toHaveLength(1);
      const [check] = await checksIn(repo);
      expect(check).toMatchObject({ details_url: url, status: 'completed', conclusion: 'neutral', head_sha: expect.stringMatching(/^[a-f0-9]{40}$/) });
      expect(check.name).toContain(model.slug);
      expect(check.output.title).toContain(version);
      expect(check.output.summary).toContain(`${url}.ttl`);
      expect(check.output.summary).toContain(`${url}.shacl.ttl`);
      expect(check.output.summary).toMatch(/pin.*regenerate/i);
    }
    for (const { id } of [first, second]) {
      const requests = (await state()).tokenRequests.filter((t) => t.repoIds.includes(id));
      expect(requests).toContainEqual(expect.objectContaining({ repoIds: [id], permissions: { contents: 'read', checks: 'write' } }));
    }
    expect((await publish(owner)).status).toBe(409);
    for (const repo of repos) expect(await checksIn(repo)).toHaveLength(1);
  });

  it('keeps a release notice on the same commit after a lost reply, even if the default branch moves', async () => {
    const owner = await login('Release retry', 'steward');
    const repo = 'team/news';
    const model = await startModel(owner);
    const chooseHead = (head: string) => fetch(`${base}/__app/next-install`, { method: 'POST', body: JSON.stringify({ repos: [repo], defaultBranch: 'stable/models', head }) });
    await chooseHead(sha);
    const a = await newApp(owner, repo, model.id);
    expect((await install(owner, a.id)).searchParams.get('github')).toBe('connected');
    await fetch(`${base}/__app/next-check`, { method: 'POST', body: JSON.stringify({ fail: 503, create: true }) });
    const draft = await owner.post(`/api/ontologies/${model.id}/releases`).send({});
    expect((await owner.post(`/api/releases/${draft.body.id}/publish`).send({})).status).toBe(200);
    await expect.poll(async () => (await getAppDoc(a.id)).github?.lastCheck?.message, { timeout: 10_000 }).toMatch(/retry/i);
    expect((await checksIn(repo))[0]).toMatchObject({ head_sha: sha });
    await chooseHead('1'.repeat(40));
    const { sweepGithubChecks } = await import('../src/services/githubChecks.js');
    await sweepGithubChecks(Date.now() + 20 * 60_000);
    expect((await getAppDoc(a.id)).github?.lastCheck?.url).toContain('/runs/');
    expect(await checksIn(repo)).toHaveLength(1);
  });

  it('waits for publication approval and drops a queued notice if the repository was unlinked', async () => {
    const owner = await login('Approval', 'steward');
    const model = await startModel(owner);
    const hold = { id: `public-hold:${model.id}`, ontologyId: model.id, versions: ['draft'], since: new Date().toISOString() };
    await put('kv', hold);
    const repos = ['team/still-linked', 'team/no-longer-linked'];
    await nextInstall(repos);
    const apps = [];
    for (const repo of repos) {
      const a = await newApp(owner, repo, model.id);
      expect((await install(owner, a.id)).searchParams.get('github')).toBe('connected');
      apps.push(a);
    }
    const draft = await owner.post(`/api/ontologies/${model.id}/releases`).send({});
    expect((await owner.post(`/api/releases/${draft.body.id}/publish`).send({})).status).toBe(200);
    const { sweepGithubChecks } = await import('../src/services/githubChecks.js');
    await sweepGithubChecks(Date.now() + 10 * 60_000);
    for (const repo of repos) expect(await checksIn(repo)).toHaveLength(0);
    expect((await owner.delete(`/api/apps/${apps[1].id}/github`)).status).toBe(200);
    await put('kv', { ...hold, versions: [] });
    await sweepGithubChecks(Date.now() + 20 * 60_000);
    expect(await checksIn(repos[0])).toHaveLength(1);
    expect(await checksIn(repos[1])).toHaveLength(0);
  });

  // A green Actions job used to be the only thing on GitHub, even when the model broke the app.
  it('posts verified results on the app commit with a link to the change, without private output or duplicate reports', async () => {
    const owner = await login('Check runner');
    const repo = 'example/results';
    const { app: a, repoId, installationId } = await linked(owner, repo);
    const { send, pending, keys } = await verifiedDraft(a);
    const cr = pending.targets[0];
    const body = { target: cr.changeRequestId, revision: cr.revision, outcome: 'failed', runKey: keys[cr.changeRequestId] };
    const failed = await send(body);
    expect(failed.body.check).toMatchObject({ verified: true, commit: sha, outcome: 'failed' });
    expect((await send(body)).body.replay).toBe(true);
    await expect.poll(() => checksIn(repo)).toHaveLength(2);
    const checks = await checksIn(repo);
    expect(checks).toContainEqual(expect.objectContaining({ head_sha: sha, status: 'completed', conclusion: 'success', details_url: `${config.webUrl}/o/${demoId}/apps` }));
    const result = checks.find((c) => c.conclusion === 'failure');
    assert(result);
    expect(result).toMatchObject({ head_sha: sha, status: 'completed', details_url: `${config.webUrl}${cr.page}?view=checks` });
    expect(result.name).toContain(`#${cr.number}`);
    expect(result.name).toContain(pending.ontology.slug);
    expect(result.output.summary).toContain(cr.revision);
    expect(JSON.stringify(checks)).not.toContain('private test output');
    expect((await state()).tokenRequests.filter((r) => r.repoIds.includes(repoId))).toContainEqual({ installationId, repoIds: [repoId], permissions: { checks: 'write' } });
    await verifiedDraft(a, 'error');
    await expect.poll(() => checksIn(repo)).toHaveLength(3);
    expect((await checksIn(repo)).at(-1)).toMatchObject({ conclusion: 'action_required' });
  });

  it('never posts an unverified, owner-simulated, stale or wrong-repository result on GitHub', async () => {
    const owner = await login('Proof required');
    const repo = 'example/check-origin';
    const { app: a } = await linked(owner, repo);
    assert(a.token);
    const p = (await asRun(a.token)).body as PendingAppChecks;
    const data = { target: 'baseline', attempt: p.attempt, revision: p.baseline.revision, outcome: 'passed', commit: sha };
    const send = (body: object) => request(app).post('/api/app-checks').set('Authorization', `Bearer ${a.token}`).send(body);
    const proof = { audience: `concord-app-check:${a.id}`, repository: repo, sha };
    expect((await send({ ...data, oidc: await oidc({ ...proof, repository_id: '88' }) })).status).toBe(400);
    expect((await send(data)).body.verified).toBe(false);
    const fresh = (await asRun(a.token)).body as PendingAppChecks;
    expect((await owner.post('/api/app-checks').send({ ...data, attempt: fresh.attempt, appId: a.id })).body.verified).toBe(true);
    expect((await send({ ...data, oidc: await oidc(proof) })).body.stale).toBe(true);
    expect(await checksIn(repo)).toEqual([]);
  });

  it('keeps Concord’s result if GitHub loses the reply and finds the posted check before retrying', async () => {
    const owner = await login('Retry a check');
    const repo = 'example/uncertain';
    const { app: a } = await linked(owner, repo);
    await fetch(`${base}/__app/next-check`, { method: 'POST', body: JSON.stringify({ fail: 503, create: true }) });
    await verifiedDraft(a, 'failed');
    expect((await getAppDoc(a.id)).baseline).toMatchObject({ outcome: 'failed', verified: true });
    await expect.poll(async () => (await getAppDoc(a.id)).github?.lastCheck?.message).toMatch(/retry/i);
    const { sweepGithubChecks } = await import('../src/services/githubChecks.js');
    const later = Date.now() + 20 * 60_000;
    await Promise.all([sweepGithubChecks(later), sweepGithubChecks(later)]);
    expect((await getAppDoc(a.id)).github?.lastCheck?.url).toContain('/runs/');
    expect(await checksIn(repo)).toHaveLength(1);
  });

  // A slow draft delivery used to hide the link to a later, failed proposal.
  it('keeps the latest reported check linked when an earlier delivery finishes last', async () => {
    const owner = await login('Last result');
    const repo = 'example/last-check';
    const { app: a } = await linked(owner, repo);
    await fetch(`${base}/__app/next-check`, { method: 'POST', body: JSON.stringify({ fail: 503 }) });
    const { send, pending, keys } = await verifiedDraft(a);
    await expect.poll(async () => (await getAppDoc(a.id)).github?.lastCheck?.message).toMatch(/retry/i);
    const cr = pending.targets[0];
    expect((await send({ target: cr.changeRequestId, revision: cr.revision, outcome: 'failed', runKey: keys[cr.changeRequestId] })).status).toBe(200);
    const latest = async () => (await getAppDoc(a.id)).github?.lastCheck?.url;
    await expect.poll(latest).toContain('/runs/');
    const failed = await latest();
    const { sweepGithubChecks } = await import('../src/services/githubChecks.js');
    await sweepGithubChecks(Date.now() + 20 * 60_000);
    expect(await checksIn(repo)).toHaveLength(2);
    expect(await latest()).toBe(failed);
  });

  it('the stand-in enforces the installation, repository, Checks permission and completed check fields', async () => {
    const owner = await login('Scoped checks');
    const repo = 'example/scoped';
    const { repoId, installationId } = await linked(owner, repo);
    const settings = mustSettings();
    const post = async (path: string, token: string, body: object) =>
      (await fetch(`${base}/repos/${path}/check-runs`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status;
    const read = await installationToken(settings, installationId, repoId, { checks: 'read' });
    const write = await installationToken(settings, installationId, repoId, { checks: 'write' });
    const body = { head_sha: sha, name: 'Checks', status: 'completed', conclusion: 'failure' };
    expect(await post(repo, read, body)).toBe(403);
    expect(await post('team/first', write, body)).toBe(404);
    expect(await post(repo, write, { ...body, conclusion: undefined })).toBe(422);
    expect(await post(repo, write, { ...body, output: { title: 'Missing summary' } })).toBe(422);
    expect(await post(repo, write, { ...body, head_sha: 'main' })).toBe(422);
    expect(await checksIn(repo)).toEqual([]);
  });

  // The stand-in used to accept a dispatch with unknown inputs and a workflow with no trigger.
  it('checks the dispatch trigger and inputs and signs jobs for the dispatched commit', async () => {
    const owner = await login('Runner', 'steward');
    const repo = 'example/job';
    const { repoId, installationId } = await linked(owner, repo);
    const token = await installationToken(mustSettings(), installationId, repoId, { actions: 'write' });
    const setFile = (yaml: string) => fetch(`${base}/__app/next-install`, { method: 'POST', body: JSON.stringify({ repos: [repo], head: sha, files: { '.github/workflows/concord.yml': yaml } }) });
    const dispatch = (more = {}) => fetch(`${base}/repos/${repo}/actions/workflows/concord.yml/dispatches`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ ref: 'main', ...more }) });
    await setFile('on: [push]');
    expect((await dispatch()).status).toBe(422);
    await setFile('on:\n  workflow_dispatch:\n    inputs:\n      apps:\n        type: string\njobs:\n  concord:\n    permissions:\n      id-token: write\n');
    expect((await dispatch({ inputs: { unknown: 'x' } })).status).toBe(422);
    expect((await dispatch({ ref: 'missing' })).status).toBe(422);
    expect((await dispatch()).status).toBe(204);
    const accepted = await dispatch({ return_run_details: true, inputs: { apps: '[]' } });
    expect(accepted.status).toBe(200);
    const { workflow_run_id: runId } = await accepted.json() as { workflow_run_id: number };
    const job = stub.issueJob(runId);
    const url = `${job.url}?audience=concord-app-check:app_x&sha=wrong&repository=other/app`;
    expect((await fetch(url)).status).toBe(401);
    const response = await fetch(url, { headers: { authorization: `Bearer ${job.token}` } });
    const proof = (await response.json() as { value: string }).value;
    const claims = JSON.parse(Buffer.from(proof.split('.')[1], 'base64url').toString());
    expect(claims).toMatchObject({ repository: repo, repository_id: repoId, sha, aud: 'concord-app-check:app_x', event_name: 'workflow_dispatch', run_id: String(runId), workflow_ref: `${repo}/.github/workflows/concord.yml@refs/heads/main` });
    expect(claims).not.toHaveProperty('job_workflow_ref');
    expect(JSON.stringify(await state())).not.toContain(job.token);
  });

  // GitHub times out the webhook if Concord waits for a slow workflow dispatch.
  it('acknowledges a merge even when GitHub holds the dispatch open', async () => {
    const owner = await login('Slow dispatch', 'steward');
    const repo = 'example/slow-dispatch';
    const { repoId, installationId } = await readyToRun(owner, repo);
    await fetch(`${base}/__app/hold`, { method: 'POST', body: JSON.stringify({ hold: true }) });
    try {
      const reply = await signed('pull_request', { action: 'closed', installation: { id: Number(installationId) }, repository: { id: Number(repoId) }, pull_request: { number: 8, merged: true, merge_commit_sha: sha, head: { ref: 'concord/app-checks' } } }).timeout({ response: 8_000 });
      expect(reply.body).toEqual({ handled: true, apps: 1 });
      expect(await runsIn(repo)).toBe(0);
      expect((await (await fetch(`${base}/__app`)).json() as { held: number }).held).toBe(1);
    } finally {
      await fetch(`${base}/__app/hold`, { method: 'POST', body: JSON.stringify({ hold: false }) });
      await fetch(`${base}/__app/release`, { method: 'POST' });
    }
    await expect.poll(() => runsIn(repo)).toBe(1);
  }, 15_000);

  it('starts one run for each new thing to test, with a token for just that repository and Actions', async () => {
    const owner = await login('Dispatcher');
    const { app: a, repoId } = await linked(owner, 'example/dispatch');
    // No workflow yet: GitHub refuses, Concord says why and waits before asking again.
    expect(await dispatchIfNeeded(a.id)).toBe('failed');
    expect((await doc(a.id))!.github!.lastDispatch).toMatchObject({ ok: false, message: expect.stringMatching(/no \.github\/workflows\/concord\.yml on main/) });
    expect(await dispatchIfNeeded(a.id)).toBe('skipped');

    // Concord opens the pull request; merging it and telling Concord starts a run.
    const pr = await owner.post(`/api/apps/${a.id}/github/workflow-pr`);
    expect(pr.status, pr.text).toBe(200);
    expect(pr.body.app.github.workflowPr.number).toBeGreaterThan(0);
    const again = await owner.post(`/api/apps/${a.id}/github/workflow-pr`);
    expect(again.body.app.github.workflowPr.number).toBe(pr.body.app.github.workflowPr.number);
    const onGithub = (await state()).repos.find((r) => r.full_name === 'example/dispatch')!;
    expect(onGithub.pulls).toHaveLength(1);
    expect(onGithub.files['concord/app-checks']['.github/workflows/concord.yml']).toContain(`app: "${a.id}"`);
    expect(onGithub.files['concord/app-checks']['.github/workflows/concord.yml']).toContain(`concord-url: "${config.webUrl}"`);
    await fetch(`${base}/__app/merge`, { method: 'POST', body: JSON.stringify({ repo: 'example/dispatch', number: pr.body.app.github.workflowPr.number }) });
    // Merged: there's nothing left to add.
    expect((await owner.post(`/api/apps/${a.id}/github/workflow-pr`)).body.alreadyThere).toBe(true);
    const installationId = (await doc(a.id))!.github!.installationId;
    const mergedEvent = { action: 'closed', installation: { id: Number(installationId) }, repository: { id: Number(repoId) }, pull_request: { number: pr.body.app.github.workflowPr.number, merged: true, merge_commit_sha: 'abc123', head: { ref: 'concord/app-checks' } } };
    const merged = await signed('pull_request', mergedEvent);
    expect(merged.status, merged.text).toBe(200);
    const runs = () => runsIn('example/dispatch');
    expect(await runs()).toBe(1);
    // GitHub redelivers the same merge (or sends it twice), with something new to test meanwhile.
    // Each delivery used to reset the wait and start another run straight away.
    const now = (await doc(a.id))!;
    await put('apps', { ...now, github: { ...now.github!, fingerprint: 'changed since' } }, now.ontologyId);
    expect((await signed('pull_request', mergedEvent)).body).toEqual({ handled: true, apps: 0 });
    await Promise.all([signed('pull_request', mergedEvent), signed('pull_request', mergedEvent)]);
    expect(await runs()).toBe(1);
    await put('apps', { ...(await doc(a.id))!, github: { ...(await doc(a.id))!.github!, fingerprint: now.github!.fingerprint } }, now.ontologyId);
    expect((await state()).tokenRequests.filter((t) => t.repoIds[0] === repoId).map((t) => t.permissions)).toContainEqual({ actions: 'write' });
    expect((await state()).repositoryLookups).toContainEqual([repoId]);

    // Nothing new to test: no new run. Something new, but within two minutes of the last: wait.
    expect(await dispatchIfNeeded(a.id)).toBe('skipped');
    const d = (await doc(a.id))!;
    await put('apps', { ...d, github: { ...d.github!, fingerprint: 'something older' } }, d.ontologyId);
    expect(await dispatchIfNeeded(a.id)).toBe('skipped');
    // Two processes deciding at once start one run between them.
    const later = Date.now() + 3 * 60 * 1000;
    const both = await Promise.all([dispatchIfNeeded(a.id, later), dispatchIfNeeded(a.id, later)]);
    expect(both.sort()).toEqual(['skipped', 'started']);
    expect(await runs()).toBe(2);
  });

  // Only the latest merge used to be remembered, so merge A, then merge B, then A delivered again
  // started another run.
  it('each merge of the workflow pull request starts one run, however often or late GitHub delivers it', async () => {
    const owner = await login('Merges');
    const { app: a, repoId, installationId } = await readyToRun(owner, 'example/merges');
    const deliver = async (sha: string) =>
      (await signed('pull_request', { action: 'closed', installation: { id: Number(installationId) }, repository: { id: Number(repoId) }, pull_request: { number: 1, merged: true, merge_commit_sha: sha, head: { ref: 'concord/app-checks' } } })).body.apps as number;
    expect(await deliver('merge-a')).toBe(1);
    expect(await runsIn('example/merges')).toBe(1);
    expect(await deliver('merge-b')).toBe(1);
    expect(await runsIn('example/merges')).toBe(2);
    expect(await deliver('merge-a')).toBe(0);
    expect(await deliver('merge-b')).toBe(0);
    // Two deliveries of a new merge at once: one of them acts on it.
    expect((await Promise.all([deliver('merge-c'), deliver('merge-c')])).sort()).toEqual([0, 1]);
    expect(await runsIn('example/merges')).toBe(3);
    expect((await doc(a.id))!.github!.pending).toBeUndefined();
  });

  // A run for the old workflow that GitHub accepted after the workflow pull request was merged
  // used to be recorded as the run for what was there now, so the merged workflow never ran.
  it('a merge while a run is being started still gets its own run', async () => {
    const owner = await login('Overlap');
    const { app: a, repoId, installationId } = await readyToRun(owner, 'example/overlap');
    await fetch(`${base}/__app/hold`, { method: 'POST', body: JSON.stringify({ hold: true }) });
    let earlier!: Promise<string>;
    try {
      earlier = dispatchIfNeeded(a.id);
      await expect.poll(async () => ((await (await fetch(`${base}/__app`)).json()) as { held: number }).held).toBe(1);
      const merged = await signed('pull_request', { action: 'closed', installation: { id: Number(installationId) }, repository: { id: Number(repoId) }, pull_request: { number: 7, merged: true, merge_commit_sha: 'overlap', head: { ref: 'concord/app-checks' } } });
      // Its run waits for the one already being started.
      expect(merged.body).toEqual({ handled: true, apps: 1 });
      expect(await runsIn('example/overlap')).toBe(0);
    } finally {
      await fetch(`${base}/__app/hold`, { method: 'POST', body: JSON.stringify({ hold: false }) });
      await fetch(`${base}/__app/release`, { method: 'POST' });
    }
    expect(await earlier).toBe('started');
    expect(await runsIn('example/overlap')).toBe(2);
    const l = (await doc(a.id))!.github!;
    expect(l.pending).toBeUndefined();
    expect(await dispatchIfNeeded(a.id, Date.now() + 10 * 60 * 1000)).toBe('skipped');
  });

  it('while GitHub is being asked, the run isn’t recorded as done, and a claim left that way runs out', async () => {
    const owner = await login('In flight');
    const { app: a } = await readyToRun(owner, 'example/in-flight');
    const t = Date.now();
    await fetch(`${base}/__app/hold`, { method: 'POST', body: JSON.stringify({ hold: true }) });
    let first!: Promise<string>;
    try {
      first = dispatchIfNeeded(a.id, t);
      await expect.poll(async () => ((await (await fetch(`${base}/__app`)).json()) as { held: number }).held).toBe(1);
      const l = (await doc(a.id))!.github!;
      expect(l.fingerprint).toBe('old');
      expect(l.pending).toMatchObject({ until: t + 5 * 60 * 1000 });
      expect(await dispatchIfNeeded(a.id, t + 60 * 1000)).toBe('skipped');
      // That process never comes back (say it was stopped): five minutes on, another starts the run.
      await fetch(`${base}/__app/hold`, { method: 'POST', body: JSON.stringify({ hold: false }) });
      expect(await dispatchIfNeeded(a.id, t + 6 * 60 * 1000)).toBe('started');
      expect(await runsIn('example/in-flight')).toBe(1);
      expect((await doc(a.id))!.github!.fingerprint).not.toBe('old');
    } finally {
      await fetch(`${base}/__app/hold`, { method: 'POST', body: JSON.stringify({ hold: false }) });
      await fetch(`${base}/__app/release`, { method: 'POST' });
    }
    await first;
  });

  // The decision to start a run used to be saved as done before GitHub was asked, so a process
  // that stopped in between left it looking done, and no run was ever started for it.
  it('a claim to start a run that was never finished runs out, and the run starts after all', async () => {
    const owner = await login('Interrupted');
    const { app: a } = await readyToRun(owner, 'example/interrupted');
    const d = (await doc(a.id))!;
    const t = Date.now();
    // A process claimed the run, then stopped before asking GitHub.
    await put('apps', { ...d, github: { ...d.github!, pending: { fingerprint: 'whatever it saw', until: t + 5 * 60 * 1000 }, dispatchAt: t - 10 * 60 * 1000 } }, d.ontologyId);
    expect(await dispatchIfNeeded(a.id, t)).toBe('skipped');
    expect(await runsIn('example/interrupted')).toBe(0);
    expect(await dispatchIfNeeded(a.id, t + 6 * 60 * 1000)).toBe('started');
    expect(await runsIn('example/interrupted')).toBe(1);
    const after = (await doc(a.id))!.github!;
    expect(after.pending).toBeUndefined();
    expect(after.fingerprint).not.toBe('old');
    // Done now: nothing new, so no more runs.
    expect(await dispatchIfNeeded(a.id, t + 20 * 60 * 1000)).toBe('skipped');
  });

  // Runs used to keep being started after the app's owner left the ontology, using up the
  // repository's Actions minutes on runs that could no longer sign in.
  it('starts no runs once the app’s owner has left the ontology', async () => {
    const owner = await login('Leaver');
    const { app: a } = await readyToRun(owner, 'example/leaver');
    const personas = (await request(app).get('/api/personas')).body as { id: string; name: string }[];
    const priya = request.agent(app);
    await priya.post('/api/auth/demo').send({ userId: personas.find((p) => p.name === 'Priya Shah')!.id });
    const removed = await priya.delete(`/api/ontologies/${demoId}/members/${(await doc(a.id))!.ownerId}`);
    expect(removed.status, removed.text).toBe(204);
    expect(await dispatchIfNeeded(a.id)).toBe('skipped');
    await nudgeRuns(demoId);
    expect(await runsIn('example/leaver')).toBe(0);
  });

  it('proposing a change starts runs for apps connected through GitHub', async () => {
    const owner = await login('Proposer', 'editor');
    const { app: a } = await linked(owner, 'example/proposals');
    // The workflow is already there, and the last run was long enough ago.
    const d = (await doc(a.id))!;
    await put('apps', { ...d, github: { ...d.github!, fingerprint: 'old', dispatchAt: Date.now() - 10 * 60 * 1000 } }, d.ontologyId);
    // Put the workflow on main as merging the pull request would.
    const pr = await owner.post(`/api/apps/${a.id}/github/workflow-pr`);
    await fetch(`${base}/__app/merge`, { method: 'POST', body: JSON.stringify({ repo: 'example/proposals', number: pr.body.app.github.workflowPr.number }) });
    const before = (await state()).dispatches.filter((x) => x.repo === 'example/proposals').length;
    const created = await owner.post(`/api/ontologies/${demoId}/change-requests`).send({
      title: 'Note who to contact',
      description: 'People want a contact.',
      kind: 'feature',
      ops: [{ op: 'addDatatypeProperty', localName: 'contactNote', label: 'contact note', definition: 'A short note on who volunteers can contact about a volunteering opportunity and how.', domain: ['https://w3id.org/odi/volunteering#VolunteeringOpportunity'], range: ['http://www.w3.org/2001/XMLSchema#string'] }],
    });
    expect(created.status, created.text).toBe(201);
    expect((await owner.post(`/api/change-requests/${created.body.id}/submit`)).body.status).toBe('review');
    await expect.poll(async () => (await state()).dispatches.filter((x) => x.repo === 'example/proposals').length).toBe(before + 1);
    // nudgeRuns on its own finds nothing new.
    await nudgeRuns(demoId);
    expect((await state()).dispatches.filter((x) => x.repo === 'example/proposals').length).toBe(before + 1);
  });

  it('webhooks: only signed deliveries count; uninstalling, suspending or removing the repository act on the linked apps', async () => {
    const owner = await login('Webhooked');
    const one = await linked(owner, 'example/hook-one');
    expect((await signed('installation', { action: 'deleted', installation: { id: Number(one.installationId) } }, 'wrong')).status).toBe(401);
    expect((await request(app).post('/api/github-app/webhook').set('x-github-event', 'installation').send({ action: 'deleted', installation: { id: 1 } })).status).toBe(401);
    expect((await doc(one.app.id))!.github).toBeTruthy();

    expect((await signed('installation', { action: 'suspend', installation: { id: Number(one.installationId) } })).body).toEqual({ handled: true, apps: 1 });
    expect((await doc(one.app.id))!.github!.suspended).toBe(true);
    expect(await dispatchIfNeeded(one.app.id)).toBe('skipped');
    await signed('installation', { action: 'unsuspend', installation: { id: Number(one.installationId) } });
    expect((await doc(one.app.id))!.github!.suspended).toBeUndefined();

    expect((await signed('installation_repositories', { action: 'removed', installation: { id: Number(one.installationId) }, repositories_removed: [{ id: Number(one.repoId) }] })).body).toEqual({ handled: true, apps: 1 });
    expect((await doc(one.app.id))!.github).toBeUndefined();

    const two = await linked(owner, 'example/hook-two');
    expect((await signed('installation', { action: 'deleted', installation: { id: Number(two.installationId) } })).body).toEqual({ handled: true, apps: 1 });
    expect((await doc(two.app.id))!.github).toBeUndefined();
    expect((await signed('star', { action: 'created', installation: { id: 1 } })).body).toEqual({ handled: false, apps: 0 });
  });

  it('the owner can stop using GitHub; the app token keeps working', async () => {
    const owner = await login('Unlinker');
    const a = await newApp(owner, 'example/unlink');
    await nextInstall(['example/unlink']);
    await install(owner, a.id);
    const res = await owner.delete(`/api/apps/${a.id}/github`);
    expect(res.status, res.text).toBe(200);
    expect(res.body.github).toBeUndefined();
    expect((await request(app).get('/api/app-checks/pending').set('Authorization', `Bearer ${a.token}`)).status).toBe(200);
  });

  it('is off without its settings: the token route is all there is', async () => {
    const id = process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_ID;
    try {
      expect((await request(app).get('/api/github-app')).body).toEqual({ enabled: false });
      const owner = await login('No app here');
      const a = await newApp(owner);
      expect((await owner.post(`/api/apps/${a.id}/github/install`)).status).toBe(404);
      expect((await signed('installation', { action: 'deleted', installation: { id: 1 } })).status).toBe(404);
    } finally {
      process.env.GITHUB_APP_ID = id;
    }
    expect((await request(app).get('/api/github-app')).body).toEqual({ enabled: true, url: `${base}/apps/concord-unit` });
  });
});

describe('the GitHub Action, for an app connected through the Concord GitHub App', () => {
  let concord: http.Server;
  let proxy: http.Server;
  let viaProxy = '';
  /** Session replies the proxy has thrown away (after Concord handled them), and how many to throw away. */
  let lost = 0;
  let toLose = 0;
  /** How a reply is lost: thrown away whole (a 502), or cut off partway through its body. */
  let how: 'whole' | 'cut' = 'whole';
  beforeAll(async () => {
    concord = app.listen(0);
    await new Promise((r) => concord.once('listening', r));
    const target = `http://127.0.0.1:${(concord.address() as AddressInfo).port}`;
    // Between the action and Concord: passes everything on, but can lose a reply on the way back.
    proxy = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const headers: Record<string, string> = {};
      for (const h of ['authorization', 'content-type', 'accept']) if (req.headers[h]) headers[h] = String(req.headers[h]);
      const r = await fetch(`${target}${req.url}`, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
      const body = Buffer.from(await r.arrayBuffer());
      if (req.url?.startsWith('/api/app-checks/session') && lost < toLose) {
        lost++;
        if (how === 'cut') {
          res.writeHead(502, { 'content-type': 'text/html', 'content-length': '1000' });
          res.write('<html>Bad gat');
          setTimeout(() => res.socket?.destroy(), 50);
        } else res.writeHead(502).end('Bad gateway');
        return;
      }
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'text/plain' }).end(body);
    });
    proxy.listen(0);
    await new Promise((r) => proxy.once('listening', r));
    viaProxy = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    proxy.close();
    concord.close();
  });

  const runAction = (env: Record<string, string>) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const script = path.resolve(import.meta.dirname, '../../../actions/app-check/run.mjs');
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'concord-gh-app-'));
      const child = spawn(process.execPath, [script], { cwd, env: { PATH: process.env.PATH!, CONCORD_URL: viaProxy, ...env } });
      let out = '';
      child.stdout.on('data', (c) => (out += c));
      child.stderr.on('data', (c) => (out += c));
      child.on('close', (code) => resolve({ code, out }));
    });

  // Every try at signing in used to send the same proof from GitHub. If Concord used it up but its
  // reply was lost, the retry was refused as "already used" and the whole run failed.
  it('signs in with GitHub’s proof and no token, asking GitHub for a fresh proof when a reply is lost', async () => {
    const owner = await login('Action runner');
    const repo = 'example/action-run';
    const { app: a } = await linked(owner, repo);
    lost = 0;
    toLose = 1;
    how = 'whole';
    const res = await runAction({
      CONCORD_APP: a.id,
      CONCORD_TEST_COMMAND: 'node -e ""',
      CONCORD_MAX_CHANGES: '100',
      CONCORD_COMMIT: 'f00dfeed',
      // GitHub Actions' OIDC endpoint (the stand-in), as a job with `id-token: write` gets it.
      ACTIONS_ID_TOKEN_REQUEST_URL: `${base}/__oidc/token?repository=${repo}`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'job-request-token',
    });
    expect(res.code, res.out).toBe(0);
    expect(lost).toBe(1);
    // Concord issued a run token for the lost reply and another for the retry.
    expect((await doc(a.id))!.runTokens).toHaveLength(2);
    expect(res.out).toMatch(/GitHub vouched for this run/);
    expect((await doc(a.id))!.baseline).toMatchObject({ outcome: 'passed', verified: true });
  }, 60_000);

  // A reply cut off partway through its body used to end the run, instead of being tried again.
  it('signs in after all when a reply is cut off partway through', async () => {
    const owner = await login('Cut-off runner');
    const repo = 'example/action-cut';
    const { app: a } = await linked(owner, repo);
    lost = 0;
    toLose = 1;
    how = 'cut';
    const res = await runAction({
      CONCORD_APP: a.id,
      CONCORD_TEST_COMMAND: 'node -e ""',
      CONCORD_MAX_CHANGES: '100',
      CONCORD_COMMIT: 'f00dfeed',
      ACTIONS_ID_TOKEN_REQUEST_URL: `${base}/__oidc/token?repository=${repo}`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'job-request-token',
    });
    expect(res.code, res.out).toBe(0);
    expect(lost).toBe(1);
    expect((await doc(a.id))!.runTokens).toHaveLength(2);
  }, 60_000);

  // Losing the second OIDC proof used to let a job pass without any verified check.
  it('fails the job when GitHub can sign it in but cannot verify the result', async () => {
    const repo = 'example/second-proof';
    const { app: a } = await linked(await login('Second proof'), repo);
    let remaining = 1;
    const issuer = http.createServer(async (req, res) => {
      if (!remaining--) return res.writeHead(403).end();
      const audience = new URL(req.url ?? '/', base).searchParams.get('audience');
      if (!audience) return res.writeHead(400).end();
      res.end(JSON.stringify({ value: await oidc({ audience, repository: repo, sha }) }));
    });
    await new Promise<void>((resolve) => issuer.listen(0, '127.0.0.1', resolve));
    try {
      const res = await runAction({
        CONCORD_APP: a.id, CONCORD_TEST_COMMAND: 'node -e ""', GITHUB_SHA: sha,
        ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${(issuer.address() as AddressInfo).port}/token`,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'job-request-token',
      });
      expect(res.code, res.out).toBe(1);
      expect(res.out).toMatch(/verify the result/);
      expect((await getAppDoc(a.id)).baseline).toBeUndefined();
      expect(await checksIn(repo)).toHaveLength(0);
    } finally {
      issuer.close();
    }
  });

  it('without a proof from GitHub, says how to give the job one', async () => {
    const owner = await login('No id-token');
    const { app: a } = await linked(owner, 'example/no-id-token');
    const res = await runAction({ CONCORD_APP: a.id, CONCORD_TEST_COMMAND: 'node -e ""' });
    expect(res.code).not.toBe(0);
    expect(res.out).toMatch(/id-token: write/);
  });
});
