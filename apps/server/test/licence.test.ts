import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';

/** An ontology with no licence: starting it, releasing it and what the public then reads (docs/features.md). */

const app = createApp();
beforeAll(async () => { await openDb(); });
const file = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix v: <${ns}> .
v:Visit a owl:Class ; rdfs:label "visit"@en ; skos:definition "An occasion when a person went somewhere."@en .`;

it('is started, changed, and released with no licence, which its public page and files say', async () => {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: `Licence ${Date.now()}`, role: 'steward' });
  const body = { title: `Unlicensed ${Date.now()}`, description: 'Places people visited.', prefix: 'v', governanceTemplate: 'solo-maintainer', turtle: file(`https://example.org/unlicensed${Date.now()}#`) };
  const refused = await agent.post('/api/ontologies').send(body);
  expect(refused.status).toBe(400);
  expect(refused.body.error).toMatch(/or say that it has none or that you don’t know/);
  expect((await agent.post('/api/ontologies').send({ ...body, licenseStatus: 'perhaps' })).status).toBe(400);
  const { id, slug } = (await agent.post('/api/ontologies').send({ ...body, licenseStatus: 'none' }).expect(201)).body;

  // A missing licence is advice, so changes still merge.
  const cr = (await agent.post(`/api/ontologies/${id}/change-requests`).send({ title: 'Trips', description: 'Why.', submit: true, ops: [{ op: 'addClass', localName: 'Trip', label: 'trip', definition: 'A journey to several places.' }] })).body;
  expect(cr.validation.lint.find((i: { code: string }) => i.code === 'header-license-not-stated')).toMatchObject({ severity: 'warning' });
  expect((await agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round ?? 1 })).body.status).toBe('merged');

  const release = (await agent.post(`/api/ontologies/${id}/releases`).send({}).expect(201)).body;
  expect((await agent.post(`/api/releases/${release.id}/publish`).send({ version: release.version })).body.status).toBe('published');
  const page = await request(app).get(`/def/${slug}/${release.version}`).set('Accept', 'text/html');
  expect(page.text).toContain('None stated. You can read this ontology, but nobody has said that you may copy');
  expect(page.text).not.toContain('"license"');
  const ttl = (await request(app).get(`/def/${slug}/${release.version}.ttl`)).text;
  expect(ttl).toContain('dcterms:rights <http://spdx.org/rdf/terms#none>');
  expect(ttl).not.toContain('dcterms:license');
}, 60_000);
