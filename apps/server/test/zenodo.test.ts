import { generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OntologyProject, Release } from '@concord/shared';
// The same stand-in the browser tests use: it plays DataCite, where Zenodo registers its DOIs.
import { createGithubStub } from '../../../e2e/github-stub.mjs';
import { createApp } from '../src/app.js';
import { clock } from '../src/clock.js';
import { get, list, openDb, put } from '../src/db.js';
import { findProject } from '../src/services/ontologies.js';
import { seedDemo } from '../src/services/simulation.js';
import { checkDois, DOI_LOOK_FOR_MS, findZenodoDoi, normaliseDoi, sweepDois } from '../src/services/zenodo.js';

// DOIs through Zenodo: an owner says they switched the repository on at zenodo.org, and Concord then finds each new
// version's DOI at DataCite and shows it; an owner or steward can add one by hand.
const app = createApp();
type Agent = ReturnType<typeof request.agent>;
const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const stub = createGithubStub({ appId: '79', publicKey: keys.publicKey, clientId: 'Iv1.doi', clientSecret: 'doi-secret', callbackUrl: 'http://concord.test/api/github-app/setup' });
let base = '';

beforeAll(async () => {
  base = await stub.listen();
  process.env.DATACITE_API_URL = `${base}/__datacite`;
  await openDb();
  await seedDemo();
});
afterAll(() => {
  stub.server.close();
  delete process.env.DATACITE_API_URL;
});

let n = 0;
async function person(role = 'steward'): Promise<Agent> {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: `DOI person ${++n} ${Date.now()}`, role }).expect(200);
  return agent;
}
const mint = async (repo: string, version: string) => (await (await fetch(`${base}/__datacite/mint`, { method: 'POST', body: JSON.stringify({ repo, version }) })).json()) as { doi: string; conceptDoi: string };

/** An ontology of the owner's with a home on GitHub (set directly: the GitHub side is githubRepo.test.ts). */
async function withHome(owner: Agent) {
  const o = (await owner.post('/api/ontologies').send({ title: `Plots ${++n}`, description: 'Who rents which plot.', prefix: 'pd' }).expect(201)).body as OntologyProject;
  const repo = `plot-society/plots-${n}-${Date.now()}`;
  await put<OntologyProject>('ontologies', { ...(await get<OntologyProject>('ontologies', o.id))!, github: { repo, branch: 'main', path: '', repoId: String(1000 + n), installationId: '1' } });
  return { o, repo };
}
async function published(ontologyId: string, version: string, publishedAt = clock.iso()) {
  const r: Release = { id: `rel_doi_${++n}`, ontologyId, version, level: 'minor', status: 'published', changeRequestIds: [], notes: '', versionIRI: `https://example.org/v/${version}`, createdBy: 'x', createdAt: publishedAt, publishedAt, statusSince: publishedAt };
  return await put('releases', r, ontologyId);
}

describe('DOIs through Zenodo', () => {
  it('finds a version’s DOI and the all-versions DOI the way Zenodo registers them, and nothing before it archived', async () => {
    const repo = `plot-society/find-${Date.now()}`;
    expect(await findZenodoDoi(repo, '1.0.0')).toBeUndefined();
    const first = await mint(repo, '1.0.0');
    const second = await mint(repo, '1.1.0');
    expect(await findZenodoDoi(repo, '1.0.0')).toEqual({ doi: first.doi, conceptDoi: first.conceptDoi });
    // The concept record names the newest tag too; the version's own DOI is still the one returned.
    expect(await findZenodoDoi(repo, '1.1.0')).toEqual({ doi: second.doi, conceptDoi: first.conceptDoi });
    // Names Concord didn't validate never reach the query.
    expect(await findZenodoDoi('plot-society/x" OR "y', '1.0.0')).toBeUndefined();
    expect(normaliseDoi('https://doi.org/10.5281/zenodo.123')).toBe('10.5281/zenodo.123');
    expect(normaliseDoi('doi: 10.1000/abc')).toBe('10.1000/abc');
    expect(normaliseDoi('zenodo 123')).toBeUndefined();
  });

  it('lets only an owner switch DOIs on, once the ontology has a home on GitHub', async () => {
    const owner = await person();
    const bare = (await owner.post('/api/ontologies').send({ title: `No home ${++n}`, description: 'x', prefix: 'nh' }).expect(201)).body as OntologyProject;
    expect((await owner.put(`/api/ontologies/${bare.id}/zenodo`).send({ on: true })).status).toBe(409);
    const { o } = await withHome(owner);
    const reader = await person('contributor');
    expect((await reader.put(`/api/ontologies/${o.id}/zenodo`).send({ on: true })).status).toBe(403);
    const on = await owner.put(`/api/ontologies/${o.id}/zenodo`).send({ on: true }).expect(200);
    expect(on.body.zenodo).toMatchObject({ on: true, since: expect.any(String) });
    expect((await owner.get(`/api/ontologies/${o.id}/github`).expect(200)).body.zenodo).toMatchObject({ on: true });
    // Switching on again keeps when it started; off keeps what was found.
    expect((await owner.put(`/api/ontologies/${o.id}/zenodo`).send({ on: true }).expect(200)).body.zenodo.since).toBe(on.body.zenodo.since);
    expect((await owner.put(`/api/ontologies/${o.id}/zenodo`).send({ on: false }).expect(200)).body.zenodo).toMatchObject({ on: false, since: on.body.zenodo.since });
  });

  it('stores each new version’s DOI once Zenodo has it, not for versions from before it was on, nor long after', async () => {
    const owner = await person();
    const { o, repo } = await withHome(owner);
    const before = await published(o.id, '0.1.0', new Date(clock.now().getTime() - 60_000).toISOString());
    await owner.put(`/api/ontologies/${o.id}/zenodo`).send({ on: true }).expect(200);
    const r = await published(o.id, '0.2.0');
    await mint(repo, '0.1.0');
    const project = () => get<OntologyProject>('ontologies', o.id).then((p) => p!);
    expect((await checkDois(await project())).found).toBe(0);
    const { doi, conceptDoi } = await mint(repo, '0.2.0');
    // Owners and stewards needn't wait for the sweep.
    expect((await owner.post(`/api/ontologies/${o.id}/zenodo/check`).expect(200)).body).toEqual({ found: 1, waiting: 0 });
    expect(await get<Release>('releases', r.id)).toMatchObject({ doi, doiAddedBy: 'zenodo' });
    expect((await get<Release>('releases', before.id))!.doi).toBeUndefined();
    expect((await project()).zenodo).toMatchObject({ conceptDoi });
    // Three days on, a version Zenodo never archived is no longer looked for.
    const late = await published(o.id, '0.3.0', new Date(clock.now().getTime() - DOI_LOOK_FOR_MS - 60_000).toISOString());
    await mint(repo, '0.3.0');
    expect((await checkDois(await project())).found).toBe(0);
    expect((await get<Release>('releases', late.id))!.doi).toBeUndefined();
    // The sweep looks each ontology up at most every half hour, then finds it.
    const fourth = await published(o.id, '0.4.0');
    await mint(repo, '0.4.0');
    expect(await sweepDois()).toBe(0);
    await put<OntologyProject>('ontologies', { ...(await project()), zenodo: { ...(await project()).zenodo!, checkedAt: new Date(Date.now() - 31 * 60_000).toISOString() } });
    expect(await sweepDois()).toBeGreaterThanOrEqual(1);
    expect((await get<Release>('releases', fourth.id))!.doi).toMatch(/^10\.5281\/zenodo\./);
  });

  it('takes no stranger’s record for the version: only one of the repository’s own concept, once that is known', async () => {
    const repo = `plot-society/strangers-${Date.now()}`;
    const ours = await mint(repo, '1.0.0');
    // Someone uploads a record of their own to Zenodo naming the same tag: a different concept.
    await fetch(`${base}/__datacite/mint`, { method: 'POST', body: JSON.stringify({ repo: `${repo}-copy`, version: '1.0.0', tagOf: repo }) });
    expect(await findZenodoDoi(repo, '1.0.0', ours.conceptDoi)).toEqual({ doi: ours.doi, conceptDoi: ours.conceptDoi });
    // Not knowing the concept yet, two concepts for one tag are too many to choose from.
    expect(await findZenodoDoi(repo, '1.0.0')).toBeUndefined();
  });

  it('forgets Zenodo when the ontology stops publishing to GitHub', async () => {
    const owner = await person();
    const { o } = await withHome(owner);
    await owner.put(`/api/ontologies/${o.id}/zenodo`).send({ on: true }).expect(200);
    await owner.delete(`/api/ontologies/${o.id}/github`).expect(200);
    expect((await get<OntologyProject>('ontologies', o.id))!.zenodo).toBeUndefined();
  });

  it('lets owners and stewards add a version’s DOI by hand, and nobody else', async () => {
    const owner = await person();
    const { o } = await withHome(owner);
    const r = await published(o.id, '1.0.0');
    const reader = await person('contributor');
    expect((await reader.put(`/api/ontologies/${o.id}/releases/${r.id}/doi`).send({ doi: '10.5281/zenodo.1' })).status).toBe(403);
    // A steward who isn't an owner may add one, and look up DOIs, but not switch DOIs on.
    const link = (await owner.post(`/api/ontologies/${o.id}/invites`).send({ roles: ['steward'] }).expect(201)).body.link as string;
    const steward = await person('reviewer');
    await steward.post(`/api/invites/${link.split('/join/')[1]}/accept`).send({}).expect(200);
    expect((await steward.put(`/api/ontologies/${o.id}/releases/${r.id}/doi`).send({ doi: '10.5281/zenodo.76' }).expect(200)).body.doi).toBe('10.5281/zenodo.76');
    await steward.post(`/api/ontologies/${o.id}/zenodo/check`).expect(200);
    expect((await steward.put(`/api/ontologies/${o.id}/zenodo`).send({ on: true })).status).toBe(403);
    expect((await owner.put(`/api/ontologies/${o.id}/releases/${r.id}/doi`).send({ doi: '10.5281/zenodo.{1}' })).status).toBe(400);
    expect((await owner.put(`/api/ontologies/${o.id}/releases/${r.id}/doi`).send({ doi: 'not a doi' })).status).toBe(400);
    const set = await owner.put(`/api/ontologies/${o.id}/releases/${r.id}/doi`).send({ doi: 'https://doi.org/10.5281/zenodo.77' }).expect(200);
    expect(set.body).toMatchObject({ doi: '10.5281/zenodo.77', doiAddedBy: 'hand' });
    expect((await owner.put(`/api/ontologies/${o.id}/releases/${r.id}/doi`).send({ doi: null }).expect(200)).body.doi).toBeUndefined();
    // Another ontology's version can't be reached through this one.
    const other = await withHome(owner);
    expect((await owner.put(`/api/ontologies/${other.o.id}/releases/${r.id}/doi`).send({ doi: '10.5281/zenodo.78' })).status).toBe(404);
  });

  it('puts a version’s DOI in its citation, its CITATION.cff and its page’s JSON-LD', async () => {
    const demo = (await findProject('volunteering'))!;
    const release = (await list<Release>('releases', demo.id)).filter((r) => r.status === 'published').sort((a, b) => (a.publishedAt! < b.publishedAt! ? 1 : -1))[0];
    await put('releases', { ...release, doi: '10.5281/zenodo.4242', doiAddedBy: 'hand' as const }, demo.id);
    const cff = parse((await request(app).get(`/def/volunteering/${release.version}/CITATION.cff`).expect(200)).text);
    expect(cff.doi).toBe('10.5281/zenodo.4242');
    const page = (await request(app).get(`/def/volunteering/${release.version}`).set('Accept', 'text/html').expect(200)).text;
    expect(page).toContain('DOI: <a href="https://doi.org/10.5281/zenodo.4242"');
    expect(page).toContain('doi = {10.5281/zenodo.4242}');
    expect(page).toContain('"sameAs":"https://doi.org/10.5281/zenodo.4242"');
  });
});
