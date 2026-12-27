import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import type { GovernanceTemplateId } from '@concord/shared';
import { createApp } from '../src/app.js';
import { openDb, put, remove } from '../src/db.js';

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
  // Used to be checked only for a file, so an empty ontology could claim an address another one answers for.
  const empty = await owner.agent.post('/api/ontologies').send({ title: 'Again', description: 'Again.', prefix: 'again', namespace: ns });
  expect(empty.status).toBe(409);
  // Nor can an address made from a title be one that somebody typed.
  const slug = `typed-address-${++n}-${Date.now()}`;
  // Typed in the form it is refused outright now; a file can still bring one.
  expect((await owner.agent.post('/api/ontologies').send({ title: 'Typed', description: 'x', prefix: 'ty', namespace: `https://w3id.org/concord/${slug}#` })).status).toBe(400);
  const typed = await send(turtle(`https://w3id.org/concord/${slug}#`), { title: 'Typed' });
  expect(typed.status).toBe(201);
  const titled = await owner.agent.post('/api/ontologies').send({ title: slug, description: 'x', prefix: 'ti' });
  expect(titled.status).toBe(201);
  expect(titled.body.namespace).toBe(`https://w3id.org/concord/${slug}-2#`);
  expect((await request(app).post('/api/ontologies').send({ title: 'x', description: 'x', prefix: 'x', turtle: turtle('https://example.org/none#') })).status).toBe(401);
});

it.each(['https://example.org/my journal#', 'https://example.org/a"b#', 'javascript:alert(1)#', 'journal#', 'https://#'])('refuses the namespace %s, and the list of ontologies still works', async (namespace) => {
  // The first of these used to be saved, and then the ontology list and the public catalogue failed for everyone.
  const owner = await person('steward');
  const made = await owner.agent.post('/api/ontologies').send({ title: 'Bad address', description: 'x', prefix: 'bad', namespace });
  expect(made.status).toBe(400);
  expect((await owner.agent.get('/api/ontologies')).status).toBe(200);
  expect((await request(app).get('/def')).status).toBe(200);
});

// Looking for a free address read every ontology's namespace, so one incomplete record stopped anyone starting another.
it('an ontology can be started when a stored one has no namespace', async () => {
  const { agent } = await person('steward');
  const incomplete = { id: `ont_incomplete${++n}`, slug: `incomplete${n}`, title: 'Incomplete' };
  await put('ontologies', incomplete);
  try {
    const made = await agent.post('/api/ontologies').send({ title: `Solo ${++n}`, description: 'A journal.', prefix: `so${n}`, governanceTemplate: 'solo-maintainer' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
  } finally {
    await remove('ontologies', incomplete.id);
  }
});

it('an imported file with mistakes in it can still be changed, keeps its own title and prefix, and its version is counted on from', async () => {
  // Used to send every change to Needs work for errors the file came with, and to release 0.1.0 after the file's 2.3.0.
  const owner = await person('steward');
  const ns = `https://example.org/legacy${++n}#`;
  const file = `${turtle(ns)}
@prefix dcterms: <http://purl.org/dc/terms/> . @prefix vann: <http://purl.org/vocab/vann/> .
<${ns.slice(0, -1)}> a owl:Ontology ; dcterms:title "Real title"@en ; vann:preferredNamespacePrefix "real${n}" ; owl:versionInfo "2.3.0" ; owl:versionIRI <${ns.slice(0, -1)}/v/2.3.0> .
x:has_part a owl:ObjectProperty ; rdfs:comment "No definition, and an underscore."@en .`;
  const made = await owner.agent.post('/api/ontologies').send({ title: 'Typed title', description: 'Typed.', prefix: 'typed', governanceTemplate: 'solo-maintainer', turtle: file, license: 'https://creativecommons.org/licenses/by/4.0/' });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect(made.body).toMatchObject({ title: 'Real title', prefix: `real${n}`, description: 'Typed.' });
  const cr = await propose(owner.agent, made.body.id, [{ op: 'addClass', localName: 'Notebook', label: 'notebook', definition: 'A collection of entries.' }]);
  expect((await approve(owner.agent, cr)).body.status).toBe('merged');
  const draft = await owner.agent.post(`/api/ontologies/${made.body.id}/releases`).send({});
  expect(draft.body.version).toBe('2.4.0');
  expect((await owner.agent.post(`/api/releases/${draft.body.id}/publish`).send({})).status).toBe(200);
  const ttl = await request(app).get(`/def/${made.body.slug}/2.4.0.ttl`);
  expect(ttl.text).toMatch(/owl:priorVersion <[^>]*\/v\/2\.3\.0>/);
  // A file that got lost on the way doesn't quietly make an empty ontology.
  for (const lost of ['', 3, null]) expect((await owner.agent.post('/api/ontologies').send({ title: 'Lost', description: 'Lost.', prefix: 'lost', turtle: lost })).status).toBe(400);
});

// Used to be refused with "There are no merged changes waiting to be released" until something was changed.
it('an ontology started from a file can be released as it is, following on from the version in the file', async () => {
  const owner = await person('steward');
  const start = async (versionInfo: string) => {
    const ns = `https://example.org/as-is${++n}#`;
    const file = `${turtle(ns)}\n<${ns.slice(0, -1)}> a owl:Ontology ${versionInfo}.`;
    const made = await owner.agent.post('/api/ontologies').send({ title: `As is ${n}`, description: 'As is.', prefix: `as${n}`, governanceTemplate: 'solo-maintainer', turtle: file, license: 'https://creativecommons.org/licenses/by/4.0/' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body as { id: string; slug: string };
  };
  const release = async (id: string) => {
    const plan = (await owner.agent.get(`/api/ontologies/${id}/releases/next`)).body;
    const draft = await owner.agent.post(`/api/ontologies/${id}/releases`).send({});
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const published = await owner.agent.post(`/api/releases/${draft.body.id}/publish`).send({});
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    return { plan, published: published.body };
  };
  const two = await start('; owl:versionInfo "2.0.0" ');
  const a = await release(two.id);
  expect(a.plan).toMatchObject({ asImported: true, version: '2.1.0', level: 'minor' });
  expect(a.published).toMatchObject({ version: '2.1.0', status: 'published', changeRequestIds: [] });
  expect(a.published.notes).toMatch(/as it was in the file it was started from, which said it was version 2\.0\.0/);
  expect((await owner.agent.get(`/api/releases/${a.published.id}`)).body.approvalSource).toBe('recorded');
  expect((await request(app).get(`/def/${two.slug}/2.1.0.ttl`)).text).toMatch(/Something a person writes in a journal/);
  // Once: with that published and nothing merged since, there is nothing more to release.
  expect((await owner.agent.get(`/api/ontologies/${two.id}/releases/next`)).body.asImported).toBeUndefined();
  expect((await owner.agent.post(`/api/ontologies/${two.id}/releases`).send({})).status).toBe(409);

  const b = await release((await start('')).id);
  expect(b.published).toMatchObject({ version: '0.1.0', level: 'minor' });

  // A change merged while the draft waits goes into it.
  const three = await start('; owl:versionInfo "3.0.0" ');
  const draft = (await owner.agent.post(`/api/ontologies/${three.id}/releases`).send({})).body;
  await approve(owner.agent, await propose(owner.agent, three.id, [{ op: 'addClass', localName: 'Notebook', label: 'notebook', definition: 'A collection of entries.' }]));
  const published = (await owner.agent.post(`/api/releases/${draft.id}/publish`).send({})).body;
  expect(published).toMatchObject({ version: '3.1.0', level: 'minor' });
  expect(published.changeRequestIds).toHaveLength(1);

  // An empty ontology has nothing in it to release.
  const empty = await owner.agent.post('/api/ontologies').send({ title: `Empty ${n}`, description: 'Empty.', prefix: `em${n}`, governanceTemplate: 'solo-maintainer' });
  expect((await owner.agent.post(`/api/ontologies/${empty.body.id}/releases`).send({})).status).toBe(409);
});

it('an imported ontology that says its version still goes to the vote that new terms need', async () => {
  const owner = await person('steward');
  const ns = `https://example.org/voted${++n}#`;
  const made = await owner.agent.post('/api/ontologies').send({ title: `Voted ${n}`, description: 'Voted.', prefix: `vo${n}`, governanceTemplate: 'membership-vote', turtle: `${turtle(ns)}\n<${ns.slice(0, -1)}> a owl:Ontology ; owl:versionInfo "2.0.0" .`, license: 'https://creativecommons.org/licenses/by/4.0/' });
  // A small change merged first doesn't make the release a small one.
  const other = await person('contributor');
  const reworded = await propose(other.agent, made.body.id, [{ op: 'updateAnnotations', iri: `${ns}Entry`, set: { comment: 'Kept private.' } }]);
  await approve(owner.agent, reworded);
  expect((await owner.agent.get(`/api/change-requests/${reworded.id}`)).body).toMatchObject({ status: 'merged', classification: { level: 'patch' } });
  const draft = await owner.agent.post(`/api/ontologies/${made.body.id}/releases`).send({});
  expect(draft.body, JSON.stringify(draft.body)).toMatchObject({ status: 'voting', version: '2.1.0' });
  expect((await owner.agent.post(`/api/releases/${draft.body.id}/publish`).send({})).status).toBe(409);
});

const agentRelease = async (owner: Awaited<ReturnType<typeof person>>, ontology: string) => {
  const { token } = (await owner.agent.post('/api/agent-tokens').send({ name: 'Agent' })).body;
  return async (args: object) => {
    const res = await request(app).post('/mcp').set('Authorization', `Bearer ${token}`).set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'release_ontology', arguments: { ontology, ...args } } });
    const { result } = JSON.parse(res.text.includes('data:') ? res.text.split('\n').find((l) => l.startsWith('data:'))!.slice(5) : res.text);
    return { error: !!result.isError, text: result.content[0].text as string };
  };
};

it('an agent’s release waits for the vote the policy asks for', async () => {
  const owner = await person('steward');
  const ns = `https://example.org/agent-voted${++n}#`;
  const made = await owner.agent.post('/api/ontologies').send({ title: `Agent voted ${n}`, description: 'Voted.', prefix: `av${n}`, governanceTemplate: 'membership-vote', turtle: turtle(ns), license: 'https://creativecommons.org/licenses/by/4.0/' });
  const release = await agentRelease(owner, made.body.id);
  const { version } = JSON.parse((await release({})).text);
  const other = await person('contributor');
  expect(await (await agentRelease(other, made.body.id))({ version })).toMatchObject({ error: true, text: expect.stringMatching(/steward|owner/i) });
  expect(JSON.parse((await release({ version })).text)).toMatchObject({ status: 'voting', version });
  // Asked again before the vote has passed, it doesn't publish or start another ballot.
  expect(await release({ version })).toMatchObject({ error: true, text: expect.stringMatching(/Not ready to publish/) });
  const [ballot, ...more] = (await owner.agent.get(`/api/ontologies/${made.body.id}/releases`)).body;
  expect(more).toEqual([]);
  await owner.agent.post(`/api/releases/${ballot.id}/votes`).send({ choice: 'yes' });
  await owner.agent.post('/api/simulation/clock').send({ days: 60 });
  // Concord publishes it itself once the vote has passed.
  expect(await release({ version })).toMatchObject({ error: true, text: expect.stringMatching(/Nothing has been merged since version/) });
  expect((await owner.agent.get(`/api/releases/${ballot.id}`)).body).toMatchObject({ status: 'published', version });
});

it('an agent’s release never replaces notes a person wrote', async () => {
  const owner = await person('steward');
  const { id } = await make(owner.agent, 'solo-maintainer');
  const add = async (localName: string) => approve(owner.agent, await propose(owner.agent, id, [{ op: 'addClass', localName, label: localName.toLowerCase(), definition: `A ${localName} of a notebook.` }]));
  await add('Cover');
  const drafted = await owner.agent.post(`/api/ontologies/${id}/releases`).send({ notes: 'Written by hand.' });
  await add('Spine');
  const release = await agentRelease(owner, id);
  const plan = JSON.parse((await release({})).text);
  expect(plan.alreadyDrafted).toMatchObject({ status: 'draft', notes: 'Written by hand.', notesWrittenByHand: true, sameChanges: false });
  for (const args of [{}, { notes: 'By the agent.' }]) expect(await release({ version: plan.version, ...args })).toMatchObject({ error: true, text: expect.stringMatching(/Somebody wrote the notes/) });
  expect((await owner.agent.get(`/api/releases/${drafted.body.id}`)).body).toMatchObject({ status: 'draft', notes: 'Written by hand.' });
});
