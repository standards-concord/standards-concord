import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';

let app: Express;
beforeAll(async () => {
  await openDb();
  app = createApp();
});

it('an ontology started empty takes an address of its own, and only one its terms can live under', async () => {
  const agent = request.agent(app);
  await agent.post('/api/auth/demo').send({ name: 'Namer', role: 'steward' }).expect(200);
  const create = (namespace?: string) => agent.post('/api/ontologies').send({ title: 'Address', prefix: 'ad', description: 'Test.', namespace });
  for (const [typed, stored] of [['https://example.org/one', 'https://example.org/one#'], ['https://example.org/two/', 'https://example.org/two/'], ['urn:example:three:', 'urn:example:three:']])
    expect((await create(typed).expect(201)).body.namespace).toBe(stored);
  expect((await create().expect(201)).body.namespace).toMatch(/^https:\/\/w3id\.org\/concord\/address.*#$/);
  // Stored for good, so what the finished address would be is what counts.
  for (const bad of ['one', 'https://example.org/a#b', 'https://example.org/v?x=1', 'https://example.org/a b#']) expect((await create(bad)).status, bad).toBe(400);
  // However it is written, it is still theirs: another ontology importing it here would have got this one instead.
  for (const theirs of ['https://schema.org', 'http://schema.org/', 'HTTPS://Schema.org/', 'http://purl.org/dc/terms', 'http://www.w3.org/2004/02/skos/core/'])
    expect((await create(theirs)).body.error, theirs).toContain('belongs to a published vocabulary');
  // Addresses under Concord's own base come from the short name: typing one could take another ontology's, or alpha's.
  for (const ours of ['https://w3id.org/concord/alpha#', 'http://W3ID.org/concord/someone-else/', 'https://w3id.org/concord#'])
    expect((await create(ours)).body.error, ours).toContain('are made by Concord');
  await create('https://w3id.org/concordia#').expect(201);
  for (const taken of ['https://example.org/one#', 'http://example.org/one/', 'https://EXAMPLE.org/one']) expect((await create(taken)).status, taken).toBe(409);
  await create('https://example.org/One').expect(201);
});
