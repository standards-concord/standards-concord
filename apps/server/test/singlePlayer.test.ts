import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import type { GovernanceTemplateId } from '@concord/shared';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';

/** One person looking after an ontology: starting from a file they have, and approving their own changes. */

const app = createApp();
let n = 0;
beforeAll(async () => { await openDb(); });
async function person(role: string) {
  const agent = request.agent(app);
  const { body } = await agent.post('/api/auth/demo').send({ name: `Solo ${++n} ${Date.now()}`, role });
  return { agent, id: body.user.id as string };
}
const turtle = (ns: string) => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix x: <${ns}> .
x:Entry a owl:Class ; rdfs:label "entry"@en ; skos:definition "Something a person writes in a journal."@en .`;
async function make(agent: Awaited<ReturnType<typeof person>>['agent'], governanceTemplate: GovernanceTemplateId) {
  const ns = `https://example.org/solo${++n}#`;
  const made = await agent.post('/api/ontologies').send({ title: `Solo ${n}`, description: 'A journal.', prefix: `so${n}`, governanceTemplate, turtle: turtle(ns), license: 'https://creativecommons.org/licenses/by/4.0/' });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect(made.body.namespace).toBe(ns);
  return { id: made.body.id as string, ns };
}
const propose = async (agent: Awaited<ReturnType<typeof person>>['agent'], id: string, ops: object[]) => {
  const r = await agent.post(`/api/ontologies/${id}/change-requests`).send({ title: 'A change', description: 'Why.', submit: true, ops });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; round?: number };
};
const approve = (agent: Awaited<ReturnType<typeof person>>['agent'], cr: { id: string; round?: number }) =>
  agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round ?? 1 });

it('an owner can approve, merge and release their own changes under Solo maintainer, a reworded definition included', async () => {
  const owner = await person('steward');
  const { id, ns } = await make(owner.agent, 'solo-maintainer');
  const added = await propose(owner.agent, id, [{ op: 'addClass', localName: 'Notebook', label: 'notebook', definition: 'A collection of entries.' }]);
  expect((await approve(owner.agent, added)).body.status).toBe('merged');
  // Reworded definitions ask for a confirmation from someone else under every other policy.
  const reworded = await propose(owner.agent, id, [{ op: 'updateAnnotations', iri: `${ns}Notebook`, set: { definition: 'A bound set of journal entries.' } }]);
  expect((await approve(owner.agent, reworded)).body.status).toBe('merged');
  const draft = await owner.agent.post(`/api/ontologies/${id}/releases`).send({});
  expect(draft.status, JSON.stringify(draft.body)).toBe(201);
  const published = await owner.agent.post(`/api/releases/${draft.body.id}/publish`).send({});
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  // What the file brought in is in the release, along with the changes.
  const ttl = await request(app).get(`/def/${published.body.slug ?? (await owner.agent.get(`/api/ontologies/${id}`)).body.slug}/${published.body.version}.ttl`);
  expect(ttl.text).toMatch(/Something a person writes in a journal/);
  expect(ttl.text).toMatch(/A bound set of journal entries/);
});

it('someone else’s change still waits for the owner, and their own approval does not count', async () => {
  const owner = await person('steward');
  const { id } = await make(owner.agent, 'solo-maintainer');
  const other = await person('contributor');
  const cr = await propose(other.agent, id, [{ op: 'addClass', localName: 'Page', label: 'page', definition: 'A side of a sheet in a notebook.' }]);
  await approve(other.agent, cr);
  expect((await owner.agent.get(`/api/change-requests/${cr.id}`)).body.status).toBe('review');
  expect((await approve(owner.agent, cr)).body.status).toBe('merged');
});

it('under Steward-led the author’s approval still does not count', async () => {
  const owner = await person('steward');
  const { id } = await make(owner.agent, 'steward-led');
  const cr = await propose(owner.agent, id, [{ op: 'addClass', localName: 'Page', label: 'page', definition: 'A side of a sheet in a notebook.' }]);
  await approve(owner.agent, cr);
  expect((await owner.agent.get(`/api/change-requests/${cr.id}`)).body.status).toBe('review');
});

it('refuses a file it can’t start from, and an address another ontology here already uses', async () => {
  const owner = await person('steward');
  const send = (text: string, extra = {}) => owner.agent.post('/api/ontologies').send({ title: 'Again', description: 'Again.', prefix: 'again', turtle: text, license: 'https://creativecommons.org/licenses/by/4.0/', ...extra });
  const bad = await send('nonsense');
  expect(bad.status).toBe(400);
  expect(bad.body.error).toMatch(/couldn't be read/);
  const { ns } = await make(owner.agent, 'solo-maintainer');
  const clash = await send(turtle(ns));
  expect(clash.status).toBe(409);
  expect(clash.body.error).toMatch(/already uses/);
  expect((await request(app).post('/api/ontologies').send({ title: 'x', description: 'x', prefix: 'x', turtle: turtle('https://example.org/none#') })).status).toBe(401);
});
