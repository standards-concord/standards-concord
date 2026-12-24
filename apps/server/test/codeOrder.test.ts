import request from 'supertest';
import type { ChangeOp } from '@concord/core/types';
import { beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';

/** The order of a code list (docs/features.md): proposing it, what readers get, and forks. */

const app = createApp();
type Agent = ReturnType<typeof request.agent>;
beforeAll(async () => { await openDb(); });

let n = 0;
async function setup() {
  const owner = request.agent(app);
  const u = `${Date.now()}x${++n}`;
  await owner.post('/api/auth/demo').send({ name: `Order ${u}`, role: 'steward' });
  const ns = `https://example.org/order${u}#`;
  const { id, slug } = (await owner.post('/api/ontologies').send({ title: `Order ${u}`, description: 'Orders.', prefix: 'o', namespace: ns, governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/',
    turtle: `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix o: <${ns}> .
o:Order a owl:Class ; rdfs:label "order"@en ; skos:definition "A request to buy something."@en .` }).expect(201)).body;
  const merge = async (agent: Agent, ops: object[]) => {
    const cr = (await agent.post(`/api/ontologies/${id}/change-requests`).send({ title: 'Edit', description: 'Edit.', submit: true, ops })).body;
    expect((await owner.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round ?? 1 })).body.status).toBe('merged');
  };
  const code = (localName: string): ChangeOp => ({ op: 'addConcept', scheme: `${ns}Statuses`, localName, label: `${localName} status`, definition: `The status ${localName}.` });
  await merge(owner, [{ op: 'addConceptScheme', localName: 'Statuses', label: 'statuses', definition: 'Where an order is.' }, ...['open', 'paid', 'lost'].map(code)]);
  const order = async (path = `/api/ontologies/${id}`) => (await owner.get(`${path}/terms/${encodeURIComponent(`${ns}Statuses`)}`)).body.term?.codeOrder?.map((c: string) => c.slice(ns.length));
  return { owner, id, slug, ns, merge, code, order };
}

it('is proposed through the code list editor, and used on the public page and in the agent skill', async () => {
  const { owner, id, slug, ns, code, merge } = await setup();
  const send = (body: object) => owner.post(`/api/ontologies/${id}/code-list-edits`).send(body);
  const op = { op: 'setCodeOrder', scheme: `${ns}Statuses`, order: ['open', 'paid', 'lost'].map((c) => ns + c), expect: null };
  expect((await send({ ops: [{ ...op, order: [] }] })).status).toBe(400);
  expect((await send({ ops: [{ ...op, order: [`${ns}Order`] }] })).body.error).toMatch(/is not in the code list/);
  const cr = (await send({ ops: [op], submit: true })).body;
  expect(cr).toMatchObject({ title: 'Change the order of the codes in “statuses”' });
  expect(cr.classification.level).toBe('patch');
  expect((await owner.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: 1 })).body.status).toBe('merged');
  expect((await send({ ops: [op] })).body.error).toMatch(/has changed since/);
  await merge(owner, [code('archived')]);
  for (const path of [`/def/${slug}/draft`, `/def/${slug}/draft/SKILL.md`]) {
    const text = (await request(app).get(path).set('Accept', 'text/html')).text;
    const at = ['open', 'paid', 'lost', 'archived'].map((c) => text.lastIndexOf(`${c} status`));
    expect(at, path).toEqual([...at].sort((a, b) => a - b));
    expect(at[0], path).toBeGreaterThan(0);
  }
});

it('comes through a fork, beside codes added upstream, and a clash is said about the list', async () => {
  const { owner, id, ns, code, merge } = await setup();
  const scheme = `${ns}Statuses`;
  const open = async (name: string) => { const res = await owner.post(`/api/ontologies/${id}/forks`).send({ name }); expect(res.status, JSON.stringify(res.body)).toBe(201); return `/api/ontologies/${id}/forks/${res.body.slug}`; };
  const edit = async (path: string, ops: ChangeOp[]) => { const res = await owner.post(`${path}/edits`).send({ ops }); expect(res.status, JSON.stringify(res.body)).toBe(200); return res.body; };
  const orderOf = (...codes: string[]): ChangeOp => ({ op: 'setCodeOrder', scheme, order: codes.map((c) => ns + c) });
  const ordered = await open('Ordered');
  await edit(ordered, [orderOf('open', 'paid', 'lost')]);
  expect((await owner.get(ordered)).body.terms).toEqual([expect.objectContaining({ iri: scheme, change: 'changed' })]);
  await merge(owner, [code('archived')]);
  expect((await owner.post(`${ordered}/sync`)).body).toMatchObject({ synced: true, conflicts: [] });
  // Both add a code to a list that has an order: neither is in the other's way.
  await merge(owner, [orderOf('open', 'paid', 'lost', 'archived')]);
  const adds = await open('Adds');
  await edit(adds, [code('sent')]);
  await merge(owner, [code('returned')]);
  expect((await owner.post(`${adds}/sync`)).body).toMatchObject({ synced: true, conflicts: [] });
  // Two orders of the same codes can't both stand.
  const clash = await open('Clash');
  await edit(clash, [orderOf('lost', 'open', 'paid', 'archived', 'returned')]);
  await merge(owner, [orderOf('paid', 'open', 'lost', 'archived', 'returned')]);
  const sync = (await owner.post(`${clash}/sync`)).body;
  expect(sync.synced).toBe(false);
  expect(sync.conflicts).toEqual([expect.objectContaining({ iri: scheme })]);
});
