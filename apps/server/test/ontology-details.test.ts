import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import type { Role } from '@concord/shared';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { seedDemo } from '../src/services/simulation.js';
import { findProject, getProject, setRoles } from '../src/services/ontologies.js';
import { ontologyStore } from '../src/services/ontologyStore.js';
import { ontologyIriBase } from '../src/config.js';

const app = createApp();
beforeAll(async () => { await openDb(); await seedDemo(); });
async function setup() {
  const owner = request.agent(app);
  const login = await owner.post('/api/auth/demo').send({ name: `Details ${Math.random()}`, role: 'steward' });
  const made = await owner.post('/api/ontologies').send({ title: `Details ${Math.random()}`, description: 'Original description', prefix: 'dt', domain: 'Original subject' });
  expect(made.status).toBe(201);
  return { owner, userId: login.body.user.id as string, o: made.body };
}

it.each(['owner', 'steward'] as Role[])('%s can edit listing details without changing the ontology header or its addresses', async (role) => {
  const { owner, userId, o } = await setup();
  const p = await getProject(o.id);
  const before = await (await ontologyStore.working(p)).toTurtle();
  const head = await ontologyStore.head(p);
  await setRoles(o.id, userId, [role]);
  const saved = await owner.patch(`/api/ontologies/${o.id}`).send({ title: '  A clearer title  ', description: '  A clearer description  ', domain: '  Data exchange  ', prefix: 'evil', namespace: 'https://example.org/evil#', slug: 'evil', ontologyIRI: 'https://example.org/evil', ownerIds: [], unknown: true });
  expect(saved.status).toBe(200);
  expect(saved.body).toMatchObject({ id: o.id, title: 'A clearer title', description: 'A clearer description', domain: 'Data exchange', prefix: o.prefix, namespace: o.namespace, slug: o.slug, ontologyIRI: o.ontologyIRI, ownerIds: o.ownerIds, stats: { releases: 0 } });
  expect(await (await ontologyStore.working(await getProject(o.id))).toTurtle()).toBe(before);
  expect(await ontologyStore.head(p)).toBe(head);
  const feed = await owner.get(`/api/activity?ontologyId=${o.id}`);
  expect(feed.status).toBe(200);
  expect(feed.body.some((a: { message: string }) => a.message === 'changed the title to “A clearer title”')).toBe(true);
  expect((await owner.patch(`/api/ontologies/${o.id}`).send({ domain: '' })).body.domain).toBe('');
});

it.each(['editor', 'contributor', 'reviewer', 'member', 'odi', 'agent'] as Role[])('%s cannot edit ontology details', async (role) => {
  const { owner, userId, o } = await setup();
  await setRoles(o.id, userId, [role]);
  expect((await owner.patch(`/api/ontologies/${o.id}`).send({ title: 'Refused' })).status).toBe(403);
  expect((await getProject(o.id)).title).toBe(o.title);
});

it('requires a session and membership, validates trimmed titles and text, and ignores unknown fields', async () => {
  const { owner, o } = await setup();
  expect((await request(app).patch(`/api/ontologies/${o.id}`).send({ title: 'No session' })).status).toBe(401);
  const outsider = request.agent(app);
  await outsider.post('/api/auth/demo').send({ name: `Outside ${Math.random()}`, role: 'steward' });
  expect((await outsider.patch(`/api/ontologies/${o.id}`).send({ title: 'No role here' })).status).toBe(403);
  for (const title of ['', '   ', 'a'.repeat(201), 123, null]) expect((await owner.patch(`/api/ontologies/${o.id}`).send({ title })).status).toBe(400);
  expect((await owner.patch(`/api/ontologies/${o.id}`).send({ title: `  ${'a'.repeat(200)}  ` })).status).toBe(200);
  expect((await owner.patch(`/api/ontologies/${o.id}`).send({ title: 'x' })).status).toBe(200);
  for (const body of [{ description: null }, { description: 2 }, { domain: [] }]) expect((await owner.patch(`/api/ontologies/${o.id}`).send(body)).status).toBe(400);
  // Creation has no per-field description limit; editing accepts the same long text.
  const description = 'd'.repeat(20_001);
  expect((await owner.patch(`/api/ontologies/${o.id}`).send({ description })).body.description).toBe(description);
  expect((await owner.patch(`/api/ontologies/${o.id}`).send({ prefix: 'ignored', unknown: 'ignored' })).body).toMatchObject({ title: 'x', prefix: o.prefix, description });
  expect((await owner.patch(`/api/ontologies/${o.id}`).send({ description: '' })).body.description).toBe('');
});

it('a new ontology defers its two address checks and a released ontology keeps its usual checks', async () => {
  const { owner, o } = await setup();
  const fresh = await owner.get(`/api/ontologies/${o.id}/validation`);
  expect(fresh.status).toBe(200);
  for (const id of ['A1-rdf', 'A1-html']) expect(fresh.body.fair.checks.find((c: { id: string }) => c.id === id)).toMatchObject({ status: 'not-checked', message: 'Checked once the first version is published.' });
  const demo = (await findProject('volunteering'))!;
  const released = await owner.get(`/api/ontologies/${demo.id}/validation`);
  expect(released.status).toBe(200);
  for (const id of ['A1-rdf', 'A1-html']) expect(released.body.fair.checks.find((c: { id: string }) => c.id === id)).toMatchObject({ status: 'not-checked', message: 'not checked: the IRI was not looked up' });
  const publicSummary = await request(app).get(`/api/ontologies/${o.id}`);
  expect(publicSummary.body.stats).not.toHaveProperty('activeUseCases');
});

it('refuses to create an ontology without a description', async () => {
  // The description goes into the ontology file's header, and a header without one fails every later
  // change's checks. The dialog asked for it but the API accepted a blank one.
  const owner = request.agent(app);
  await owner.post('/api/auth/demo').send({ name: `Blank ${Math.random()}`, role: 'steward' });
  for (const description of [undefined, '', '   ']) {
    const refused = await owner.post('/api/ontologies').send({ title: `Blank ${Math.random()}`, prefix: 'bl', description });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('description is required');
  }
  // Requiring one must not add a length limit that editing does not have.
  const long = await owner.post('/api/ontologies').send({ title: `Long ${Math.random()}`, prefix: 'lg', description: 'd'.repeat(20_001) });
  expect(long.status).toBe(201);
});

// New ontologies used to get https://w3id.org/odi/<slug>, a w3id.org directory that belongs to an unrelated
// project, so their IRIs never reached Concord. They now default to Concord's own w3id.org/concord directory.
it('gives a new ontology an IRI under w3id.org/concord unless its owner chooses a namespace', async () => {
  const { o } = await setup();
  expect(o.ontologyIRI).toBe(`https://w3id.org/concord/${o.slug}`);
  expect(o.namespace).toBe(`https://w3id.org/concord/${o.slug}#`);
  const page = await request(app).get(`/def/${o.slug}`).set('Accept', 'text/turtle');
  expect(page.status).toBe(200);
  expect(page.text).toContain(`<https://w3id.org/concord/${o.slug}>`);
  expect(page.text).not.toContain('w3id.org/odi');
  // The shared w3id.org/concord directory covers it, so the page offers no per-ontology redirect to add.
  const html = await request(app).get(`/def/${o.slug}`).set('Accept', 'text/html');
  expect(html.text).toContain('redirects every ontology made with Concord to its page on standards-concord.vercel.app');
  expect(html.text).not.toContain('Redirect rules');

  const owner = request.agent(app);
  await owner.post('/api/auth/demo').send({ name: `Own namespace ${Math.random()}`, role: 'steward' });
  const own = await owner.post('/api/ontologies').send({ title: `Own namespace ${Math.random()}`, description: 'Chooses its own.', prefix: 'on', namespace: 'https://example.org/own/' });
  expect(own.status).toBe(201);
  expect(own.body).toMatchObject({ ontologyIRI: 'https://example.org/own', namespace: 'https://example.org/own/' });
});

it('never gives an ontology the slug alpha, which Concord’s tester vocabulary uses under the same base', async () => {
  const owner = request.agent(app);
  await owner.post('/api/auth/demo').send({ name: `Alpha ${Math.random()}`, role: 'steward' });
  const made = await owner.post('/api/ontologies').send({ title: 'Alpha', description: 'Named like the tester vocabulary.', prefix: 'al' });
  expect(made.status).toBe(201);
  expect(made.body.slug).not.toBe('alpha');
  expect(made.body.ontologyIRI).not.toBe('https://w3id.org/concord/alpha');
});

it('reads ONTOLOGY_IRI_BASE as an absolute http(s) IRI, with Concord’s w3id.org directory when unset or empty', () => {
  expect(ontologyIriBase(undefined)).toBe('https://w3id.org/concord');
  // An empty value used to give relative IRIs such as /my-ontology.
  expect(ontologyIriBase('')).toBe('https://w3id.org/concord');
  expect(ontologyIriBase('  ')).toBe('https://w3id.org/concord');
  expect(ontologyIriBase('https://standards.example.org/def/')).toBe('https://standards.example.org/def');
  for (const bad of ['standards.example.org/def', '/def', 'urn:x', 'ftp://example.org/def', 'https://example.org/def?x=1', 'https://example.org/def#'])
    expect(() => ontologyIriBase(bad), bad).toThrow(/ONTOLOGY_IRI_BASE/);
});
