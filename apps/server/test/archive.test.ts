import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { OntologySummary, Role, WaitingItem } from '@concord/shared';
import { createApp } from '../src/app.js';
import { openDb, put } from '../src/db.js';
import { createChangeRequest } from '../src/services/changeRequests.js';
import { getProject } from '../src/services/ontologies.js';
import { getUser } from '../src/services/users.js';

/** An ontology a group has finished with could only be left as it was, in everyone's list and open to changes. */
let app: Express;
beforeAll(async () => {
  await openDb();
  app = createApp();
});

let n = 0;
async function person(name: string) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/demo').send({ name: `${name} ${++n}`, role: 'contributor' });
  expect(res.status).toBe(200);
  return { agent, id: res.body.user.id as string };
}

const addClass = (word: string) => ({ title: `Add ${word}`, description: 'Why.', submit: true, ops: [{ op: 'addClass', localName: word, label: word.toLowerCase(), definition: `What the group means by ${word}.` }] });

async function group(governanceTemplate = 'solo-maintainer') {
  const owner = await person('Owner');
  const o = (await owner.agent.post('/api/ontologies').send({ title: `Finished ${n}`, description: 'Test.', prefix: `fi${n}`, governanceTemplate }).expect(201)).body as OntologySummary;
  const add = async (name: string, roles: Role[]) => {
    const p = await person(name);
    await owner.agent.put(`/api/ontologies/${o.id}/members/${p.id}`).send({ roles }).expect(200);
    return p;
  };
  const url = `/api/ontologies/${o.id}`;
  const propose = async (word: string) => (await owner.agent.post(`${url}/change-requests`).send(addClass(word)).expect(201)).body;
  const merge = async (word: string) => {
    const cr = await propose(word);
    await owner.agent.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: 1 }).expect(200);
    return cr;
  };
  return { o, url, owner, add, propose, merge };
}

describe('an archived ontology', () => {
  it('stays readable, takes nothing new, and is as it was once restored', async () => {
    const g = await group();
    const steward = await g.add('Steward', ['steward']);
    await g.merge('Shift');
    const release = (await g.owner.agent.post(`${g.url}/releases`).send({}).expect(201)).body;
    await g.owner.agent.post(`/api/releases/${release.id}/publish`).send({}).expect(200);
    const merged = await g.merge('Rota');
    const uc = (await g.owner.agent.post(`${g.url}/interviews`).send({})).body;

    await steward.agent.post(`${g.url}/archive`).send({}).expect(403);
    const archived = (await g.owner.agent.post(`${g.url}/archive`).send({}).expect(200)).body as OntologySummary;
    expect(archived.stage).toBe('archived');
    expect(archived.archivedAt).toBeTruthy();

    // Read as before, by anyone.
    expect((await request(app).get(g.url).expect(200)).body.stage).toBe('archived');
    const page = await request(app).get(`/def/${g.o.slug}/${release.version}`).set('accept', 'text/html').expect(200);
    expect(page.text).toContain('This standard is archived');
    expect(page.text).not.toContain('/-/report');
    await request(app).get(`/def/${g.o.slug}/${release.version}.ttl`).expect(200);
    expect((await request(app).get('/def').set('accept', 'text/html')).text).toContain('Archived');

    // Nothing new, whichever way it is asked: by the ontology's address, its slug, or something that belongs to it.
    const refused = [
      g.owner.agent.post(`${g.url}/change-requests`).send(addClass('Trade')),
      g.owner.agent.post(`/api/ontologies/${g.o.slug}/change-requests`).send(addClass('Trade')),
      g.owner.agent.post(`${g.url}/releases`).send({}),
      g.owner.agent.patch(g.url).send({ title: 'Renamed' }),
      g.owner.agent.put(`${g.url}/governance`).send({ policy: g.o.governance }),
      g.owner.agent.post(`${g.url}/forks`).send({ name: 'Mine' }),
      g.owner.agent.post(`/api/change-requests/${merged.id}/reviews`).send({ decision: 'comment', comment: 'Hm.', round: 1 }),
      // The router takes these addresses too.
      g.owner.agent.patch(`/api/Ontologies/${g.o.id}`).send({ title: 'Renamed' }),
      g.owner.agent.post(`/api/change-requests/${merged.id.replace('_', '%5F')}/reviews`).send({ decision: 'comment', comment: 'Hm.', round: 1 }),
      ...(uc.id ? [g.owner.agent.post(`/api/interviews/${uc.id}/messages`).send({ text: 'Hello' })] : []),
    ];
    for (const r of await Promise.all(refused)) {
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body.error).toContain('is archived');
    }
    expect((await g.owner.agent.post('/api/ontologies/%ZZ/releases').send({})).status).toBe(400);
    // Agents and meetings propose without going through those addresses.
    await expect(createChangeRequest(await getProject(g.o.id), (await getUser(g.owner.id))!, { title: 'Add Trade', description: 'Why.', ops: [{ op: 'addClass', localName: 'Trade', label: 'trade', definition: 'What someone does.' }], submit: true } as never)).rejects.toThrow('is archived');
    // The merged change waiting for a release asks nobody to publish it.
    expect(((await g.owner.agent.get('/api/me/waiting')).body as WaitingItem[]).filter((w) => w.ontologyId === g.o.id)).toEqual([]);

    // Someone can still leave.
    await steward.agent.delete(`${g.url}/members/${steward.id}`).expect((r) => expect(r.status).toBeLessThan(300));

    await g.owner.agent.delete(`${g.url}/archive`).expect(200);
    const back = (await g.owner.agent.get(g.url).expect(200)).body as OntologySummary;
    expect(back.archivedAt).toBeUndefined();
    expect(back.stage).toBe('released');
    await g.propose('Trade');
  });

  it('is not made while something is still being decided', async () => {
    const g = await group();
    const cr = await g.propose('Shift');
    const no = await g.owner.agent.post(`${g.url}/archive`).send({}).expect(409);
    expect(no.body.error).toBe('A change request is still being decided. Finish or withdraw it first.');
    await g.owner.agent.post(`/api/change-requests/${cr.id}/withdraw`).send({}).expect(200);
    // Nobody could tell a bot that is in a call to leave.
    const call = (bot: object) => put('meetings', { id: `mtg_${n}`, ontologyId: g.o.id, title: 'Call', status: 'live', source: 'google-meet-bot', transcript: [], bot, createdAt: '2026-01-01T00:00:00Z' } as never, g.o.id);
    await call({ provider: 'simulated', status: 'in-call' });
    expect((await g.owner.agent.post(`${g.url}/archive`).send({}).expect(409)).body.error).toContain('End the meeting first');
    // One that never got in, or a call still to come, doesn't stand in the way.
    await call({ provider: 'simulated', status: 'error' });
    await g.owner.agent.post(`${g.url}/archive`).send({}).expect(200);
  });
});
