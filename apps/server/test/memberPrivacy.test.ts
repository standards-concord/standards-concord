import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { createProject } from '../src/services/ontologies.js';
import { createSession, createUser } from '../src/services/users.js';

// Every member's whole account went out with an ontology's details: their email address and which Google or GitHub
// account they sign in with, to anyone with an account (and a demo account takes one click).
it('gives other people a member’s name and picture, never their email address or sign-ins', async () => {
  await openDb();
  const owner = await createUser({ name: 'Private Person', provider: 'github', subject: 'gh-subject-771', email: 'private.person@example.org' });
  const p = await createProject({ title: 'Members', prefix: 'mem', description: 'Who is in it' }, owner);
  const stranger = await createUser({ name: 'Stranger', provider: 'demo', subject: 'stranger-771' });
  for (const u of [stranger, owner]) {
    const res = await request(createApp()).get(`/api/ontologies/${p.id}`).set('Cookie', `concord_session=${await createSession(u.id)}`).expect(200);
    expect(res.body.members).toHaveLength(1);
    expect(res.body.members[0].user).toMatchObject({ id: owner.id, name: 'Private Person' });
    expect(res.text).not.toContain('private.person@example.org');
    expect(res.text).not.toContain('gh-subject-771');
    expect(res.body.members[0].user).not.toHaveProperty('webId');
  }
});
