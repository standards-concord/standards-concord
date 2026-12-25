import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { openDb, remove } from '../src/db.js';
import { refreshReleasePages } from '../src/public/routes.js';
import { ontologyStore } from '../src/services/ontologyStore.js';
import { findProject } from '../src/services/ontologies.js';
import { seedDemo } from '../src/services/simulation.js';

/** Formats that can't be written, as for an old release that a newer format has no way to say. */
const broken = vi.hoisted(() => new Set<string>());
vi.mock('@concord/core', async (original) => {
  const core = await original<typeof import('@concord/core')>();
  return { ...core, serialize: (...args: Parameters<typeof core.serialize>) => (broken.has(args[1]) ? Promise.reject(new Error('no way to say this')) : core.serialize(...args)) };
});

// One server for the file, so the addresses in what it serves stay the same.
const app = createApp().listen(0);
const VERSION = '/def/volunteering/1.0.0';
const FILES = ['ontology.schema.json', 'ontology.context.jsonld'];

beforeAll(async () => {
  await openDb();
  await seedDemo();
});

afterAll(() => { app.close(); });

const get = (path: string, accept?: string) => (accept ? request(app).get(path).set('Accept', accept) : request(app).get(path));
const check = (doc: unknown) => request(app).post(VERSION).set('Content-Type', 'application/ld+json').send(JSON.stringify(doc));

describe('JSON Schema and JSON-LD context at the ontology address', () => {
  it('serves both by extension, and the schema by content type', async () => {
    const schema = await get(`${VERSION}.schema.json`);
    expect(schema.status).toBe(200);
    expect(schema.headers['content-type']).toMatch(/^application\/schema\+json/);
    const body = JSON.parse(schema.text);
    expect(body.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(body.$id).toMatch(/\/def\/volunteering\/1\.0\.0\.schema\.json$/);
    expect(body.$defs.VolunteeringOpportunity.properties).toHaveProperty('hasRole');
    expect((await get(VERSION, 'application/schema+json')).text).toBe(schema.text);
    expect((await get(VERSION)).headers.link).toContain('type="application/schema+json"');

    const context = await get(`${VERSION}.context.jsonld`);
    expect(context.headers['content-type']).toMatch(/^application\/ld\+json/);
    expect(JSON.parse(context.text)['@context'].VolunteeringOpportunity).toBeTruthy();
    // Plain JSON-LD is still the ontology itself.
    expect((await get(VERSION, 'application/ld+json')).text).toMatch(/owl#Ontology|owl:Ontology/);
  });

  it('serves the Rust types by extension', async () => {
    const rust = await get(`${VERSION}.rs`);
    expect(rust.status).toBe(200);
    expect(rust.headers['content-type']).toMatch(/^text\/rust/);
    expect(rust.text).toContain('pub struct VolunteeringOpportunity {');
    expect(rust.text).toMatch(/pub const CONTEXT: &str = "[^"]*\/def\/volunteering\/1\.0\.0\.context\.jsonld";/);
    expect((await get(VERSION)).headers.link).toContain('type="text/rust"');
  });

  it('checks a document that names this version’s own context, and the schema agrees', async () => {
    const context = `http://127.0.0.1:${(app.address() as AddressInfo).port}${VERSION}.context.jsonld`;
    const good = {
      '@context': context, '@id': 'https://example.org/opp', '@type': 'VolunteeringOpportunity', title: ['Park clean-up'],
      offeredBy: [{ '@id': 'https://example.org/org', '@type': 'Organisation' }], hasRole: [{ '@id': 'https://example.org/role', '@type': 'Role' }],
    };
    const ajv = new Ajv2020({ allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(JSON.parse((await get(`${VERSION}.schema.json`)).text));
    expect((await check(good)).body).toMatchObject({ conforms: true });
    expect(validate(good), JSON.stringify(validate.errors)).toBe(true);
    // The example in the documentation too.
    const documented = JSON.parse(/```json\n([\s\S]*?)```/.exec(fs.readFileSync(new URL('../../../docs/json-schema.md', import.meta.url), 'utf8'))![1]);
    expect(validate(documented), JSON.stringify(validate.errors)).toBe(true);
    expect((await check({ ...documented, '@context': context })).body).toMatchObject({ conforms: true, terms: [] });
    const { hasRole: _, ...bad } = good;
    expect((await check(bad)).body).toMatchObject({ conforms: false });
    expect(validate(bad)).toBe(false);
    // The files stored with a release name the site's own address, which may not be the one the data is sent to.
    expect((await check({ ...good, '@context': `${config.publicUrl}${VERSION}.context.jsonld` })).body).toMatchObject({ conforms: true });
  });

  it('still fetches no other context', async () => {
    for (const url of ['https://example.org/other.jsonld', `${config.publicUrl}/def/other/1.0.0.context.jsonld`]) {
      const res = await check({ '@context': url, '@type': 'Role' });
      expect(res.status, url).toBe(400);
      expect(res.body.error, url).toMatch(/Remote JSON-LD contexts are not fetched/);
    }
  });

  // A release made before these formats existed has no such files, and its page links to them.
  it('adds the files to a release that was published without them, and changes nothing else', async () => {
    const project = (await findProject('volunteering'))!;
    const read = (name: string) => ontologyStore.readReleaseFile(project, '1.0.0', name);
    const original = await Promise.all(FILES.map(read));
    expect(original.every(Boolean)).toBe(true);
    const turtle = await read('ontology.ttl');
    await ontologyStore.updateReleaseFiles(project, { '1.0.0': Object.fromEntries(FILES.map((f) => [f, null])) }, 'test: an older release');
    expect(await read(FILES[0])).toBeUndefined();
    await remove('kv', 'public-pages');
    expect(await refreshReleasePages()).toBe(true);
    expect(await Promise.all(FILES.map(read))).toEqual(original);
    expect(await read('ontology.ttl')).toBe(turtle);
  });

  // One format that could not be written used to leave the release's page as it was, and to be tried again at every start.
  it('refreshes a release’s page even if one of the files can’t be written', async () => {
    const project = (await findProject('volunteering'))!;
    const read = (name: string) => ontologyStore.readReleaseFile(project, '1.0.0', name);
    const before = await Promise.all(FILES.map(read));
    await ontologyStore.updateReleaseFiles(project, { '1.0.0': Object.fromEntries(FILES.map((f) => [f, null])) }, 'test: an older release');
    await remove('kv', 'public-pages');
    broken.add('jsonschema');
    try {
      expect(await refreshReleasePages()).toBe(true);
      expect(await Promise.all(FILES.map(read))).toEqual([undefined, before[1]]);
    } finally { broken.clear(); }
    await remove('kv', 'public-pages');
    await refreshReleasePages();
    expect(await Promise.all(FILES.map(read))).toEqual(before);
  });

  it('offers both in the app', async () => {
    const id = ((await get('/api/ontologies')).body as { slug: string; id: string }[]).find((o) => o.slug === 'volunteering')!.id;
    expect((await get(`/api/ontologies/${id}/source?format=jsonschema`)).headers['content-type']).toMatch(/schema\+json/);
    expect(JSON.parse((await get(`/api/ontologies/${id}/source?format=context`)).text)).toHaveProperty('@context');
  });
});
