import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGithubStub } from '../../../e2e/github-stub.mjs';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { get, openDb, put } from '../src/db.js';
import type { OntologyProject } from '@concord/shared';
import { sweepW3id } from '../src/services/w3id.js';

// A w3id.org name of an ontology's own: chosen when it is created, asked for by its owner from their own GitHub
// account (Concord only builds the link), and marked working once w3id.org sends it to the ontology's page.
const stub = createGithubStub();
let app: Express;
let base: string;
let n = 0;
beforeAll(async () => {
  base = await stub.listen();
  process.env.W3ID_RAW_URL = `${base}/__w3id/raw`;
  process.env.W3ID_RESOLVER_URL = `${base}/__w3id/r`;
  await openDb();
  app = createApp();
});
afterAll(() => {
  delete process.env.W3ID_RAW_URL;
  delete process.env.W3ID_RESOLVER_URL;
  stub.server.close();
});

async function person(name = `W3id ${++n} ${Date.now()}`) {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name, role: 'steward' }).expect(200);
  return agent;
}
const fresh = () => `plots${++n}x${Date.now().toString(36)}`;
const create = (agent: Awaited<ReturnType<typeof person>>, body: object) => agent.post('/api/ontologies').send({ title: `Plots ${n}`, description: 'Who rents which plot.', prefix: 'pl', ...body });

describe('a w3id.org name of its own', () => {
  it('says whether a name is free, taken there, taken here, or not a name', async () => {
    const owner = await person();
    const check = async (name: string) => (await owner.get(`/api/w3id/check?name=${name}`).expect(200)).body;
    const name = fresh();
    expect(await check(name)).toEqual({ state: 'free' });
    expect((await check('dpv')).state).toBe('taken');
    expect((await check('Plots!')).state).toBe('invalid');
    expect((await check('concord')).state).toBe('invalid');
    await create(owner, { w3idName: name }).expect(201);
    expect(await check(name)).toMatchObject({ state: 'taken', message: expect.stringContaining('Another ontology on Concord') });
    // Each answer asks GitHub, so only for people who are signed in.
    await request(app).get(`/api/w3id/check?name=${fresh()}`).expect(401);
  });

  it('gives a new ontology that address, and refuses a name that is taken or malformed', async () => {
    const owner = await person();
    const name = fresh();
    const made = (await create(owner, { w3idName: name.toUpperCase() }).expect(201)).body;
    expect(made).toMatchObject({ ontologyIRI: `https://w3id.org/${name}`, namespace: `https://w3id.org/${name}#`, w3id: { state: 'not-asked' } });
    expect((await create(owner, { w3idName: 'dpv' })).status).toBe(409);
    expect((await create(owner, { w3idName: 'a' })).status).toBe(400);
    expect((await create(owner, { w3idName: fresh(), namespace: 'https://example.org/x#' })).status).toBe(400);
  });

  it('lets only an owner prepare the request, which names them and opens GitHub’s new-file page', async () => {
    const owner = await person('Ana Lima');
    const name = fresh();
    const o = (await create(owner, { w3idName: name }).expect(201)).body;
    const asked = await owner.post(`/api/ontologies/${o.id}/w3id/request`).send({ github: 'ana-lima' }).expect(200);
    // Preparing it sends nothing: it used to be recorded as asked here, before the owner had opened GitHub at all.
    expect(asked.body).toMatchObject({ name, file: `ids/${name}/.htaccess`, w3id: { state: 'not-asked' } });
    const sent = await owner.post(`/api/ontologies/${o.id}/w3id/request`).send({ github: 'ana-lima', sent: true }).expect(200);
    expect(sent.body).toMatchObject({ w3id: { state: 'asked', githubUser: 'ana-lima', askedAt: expect.any(String) } });
    expect(asked.body.rules).toContain('# Ana Lima\n# GitHub username: ana-lima');
    expect(asked.body.rules).not.toMatch(/^Options/m);
    const url = new URL(asked.body.url);
    expect(`${url.origin}${url.pathname}`).toBe('https://github.com/perma-id/w3id.org/new/master');
    expect(url.searchParams.get('filename')).toBe(`ids/${name}/.htaccess`);
    expect(url.searchParams.get('value')).toBe(asked.body.rules);
    expect(url.searchParams.get('message')).toContain(`Add /${name}/`);

    expect((await owner.post(`/api/ontologies/${o.id}/w3id/request`).send({ github: 'not a user!' })).status).toBe(400);
    const outsider = await person();
    expect((await outsider.post(`/api/ontologies/${o.id}/w3id/request`).send({ github: 'someone' })).status).toBe(403);
    expect((await outsider.post(`/api/ontologies/${o.id}/w3id/check`)).status).toBe(403);
    expect((await request(app).post(`/api/ontologies/${o.id}/w3id/request`).send({ github: 'someone' })).status).toBe(401);
    // Signed out, the ontology is listed without the maintainer's GitHub name.
    const listed = (await request(app).get(`/api/ontologies/${o.id}`).expect(200)).body;
    expect(listed.w3id).toMatchObject({ state: 'asked' });
    expect(listed.w3id.githubUser).toBeUndefined();
    // An ontology under Concord's own address has nothing to ask for.
    const shared = (await create(owner, {}).expect(201)).body;
    expect((await owner.post(`/api/ontologies/${shared.id}/w3id/request`).send({ github: 'ana-lima' })).status).toBe(400);
    // Nor has one brought in with a w3id.org address its makers set up (it used to offer to ask for DPV's).
    const turtle = `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix x: <https://w3id.org/${fresh()}#> .
x:Plot a owl:Class ; rdfs:label "plot"@en ; skos:definition "A piece of land someone rents."@en .`;
    const imported = (await create(owner, { turtle, license: 'https://creativecommons.org/licenses/by/4.0/' }).expect(201)).body;
    expect(imported.w3id).toBeUndefined();
    expect((await owner.post(`/api/ontologies/${imported.id}/w3id/request`).send({ github: 'ana-lima' })).status).toBe(400);
    expect((await owner.post(`/api/ontologies/${imported.id}/w3id/check`)).status).toBe(400);
  });

  it('marks the address working once w3id.org sends it to the ontology’s page, and not before', async () => {
    const owner = await person();
    const name = fresh();
    const o = (await create(owner, { w3idName: name }).expect(201)).body;
    expect((await owner.post(`/api/ontologies/${o.id}/w3id/check`).expect(200)).body.w3id).toMatchObject({ state: 'not-asked', checkedAt: expect.any(String) });
    // Merged, but pointing somewhere else: not this ontology's page.
    await fetch(`${base}/__w3id/merge`, { method: 'POST', body: JSON.stringify({ name, target: 'https://example.org/elsewhere' }) });
    expect((await owner.post(`/api/ontologies/${o.id}/w3id/check`).expect(200)).body.w3id.state).toBe('not-asked');
    await fetch(`${base}/__w3id/merge`, { method: 'POST', body: JSON.stringify({ name, target: `${config.publicUrl}/def/${o.slug}` }) });
    // The scheduled sweep tries it at most every half hour, so a check just now waits; asking again doesn't.
    await sweepW3id();
    expect((await owner.get(`/api/ontologies/${o.id}`).expect(200)).body.w3id.state).toBe('not-asked');
    const live = (await owner.post(`/api/ontologies/${o.id}/w3id/check`).expect(200)).body.w3id;
    expect(live).toMatchObject({ state: 'live', liveAt: expect.any(String) });
  });

  it('follows w3id.org’s added slash, and the half-hourly sweep marks an asked-for address working', async () => {
    const owner = await person();
    const name = fresh();
    const o = (await create(owner, { w3idName: name }).expect(201)).body;
    await owner.post(`/api/ontologies/${o.id}/w3id/request`).send({ github: 'plots', sent: true }).expect(200);
    // The stand-in, like w3id.org, sends /<name> to /<name>/ first; the address used to never count as working.
    await fetch(`${base}/__w3id/merge`, { method: 'POST', body: JSON.stringify({ name, target: `${config.publicUrl}/def/${o.slug}` }) });
    const first = await fetch(`${base}/__w3id/r/${name}`, { redirect: 'manual' });
    expect(first.status).toBe(301);
    // Last tried over half an hour ago, so the sweep tries it now.
    const p = (await get<OntologyProject>('ontologies', o.id))!;
    await put('ontologies', { ...p, w3id: { ...p.w3id!, checkedAt: new Date(Date.now() - 31 * 60_000).toISOString() } });
    await sweepW3id();
    expect((await owner.get(`/api/ontologies/${o.id}`).expect(200)).body.w3id).toMatchObject({ state: 'live' });
  });
});
