import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DemoAccountInfo, OntologyProject, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { openDb, put } from '../src/db.js';
import { createProject, rolesFor, setRoles } from '../src/services/ontologies.js';
import { transferOwnership } from '../src/services/ownership.js';
import { createSession, createUser } from '../src/services/users.js';

const app = createApp();
const user = (name: string, provider: 'github' | 'demo') => createUser({ name, provider, subject: randomUUID() });
const cookie = async (u: User, method: 'github' | 'demo' = 'demo') => `concord_session=${await createSession(u.id, method)}`;
const group = (title: string, owner: User) => createProject({ title, prefix: 'da', description: 'A group.' }, owner);

let real: User, demo: User, persona: User;
let realGroup: OntologyProject, demoGroup: OntologyProject;
beforeAll(async () => {
  await openDb();
  real = await user('Real Owner', 'github');
  demo = await user('Demo Owner', 'demo');
  persona = await put('users', { ...await user('Sim Member', 'demo'), simulated: true });
  realGroup = await group('Real group', real);
  demoGroup = await group('Demo group', demo);
});
const setMember = async (p: OntologyProject, as: User, who: User, roles: string[]) =>
  await request(app).put(`/api/ontologies/${p.id}/members/${who.id}`).set('Cookie', await cookie(as)).send({ roles });

describe('simulated members and groups with a real owner', () => {
  // A simulated member could be given a role in a real group, and then anyone trying the demo could vote in it.
  it('refuses to add one, or to hand it the group', async () => {
    const res = await setMember(realGroup, real, persona, ['member']);
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('simulated member');
    expect(await rolesFor(realGroup.id, persona.id)).toEqual([]);
    await expect(transferOwnership(realGroup.id, real, persona.id)).rejects.toMatchObject({ status: 403 });
  });

  it('still lets a group take roles away from one it already has, but not give it more', async () => {
    await setRoles(realGroup.id, persona.id, ['reviewer', 'member']);
    expect((await setMember(realGroup, real, persona, ['reviewer', 'member', 'steward'])).status).toBe(403);
    expect((await setMember(realGroup, real, persona, ['member'])).status).toBe(200);
    expect(await rolesFor(realGroup.id, persona.id)).toEqual(['member']);
    expect((await request(app).delete(`/api/ontologies/${realGroup.id}/members/${persona.id}`).set('Cookie', await cookie(real))).status).toBe(204);
  });

  it('allows real people in a real group, and simulated members in a demo one', async () => {
    expect((await setMember(realGroup, real, demo, ['reviewer'])).status).toBe(200);
    expect((await setMember(demoGroup, demo, persona, ['reviewer'])).status).toBe(200);
    const theDemo = { ...await group('A demo to play', real), demo: true };
    await put('ontologies', theDemo);
    expect((await setMember(theDemo, real, persona, ['reviewer'])).status).toBe(200);
  });

  it('tells the page which kind of group it is', async () => {
    const detail = async (p: OntologyProject) => (await request(app).get(`/api/ontologies/${p.id}`).set('Cookie', await cookie(demo))).body as { realOwner?: boolean };
    expect((await detail(realGroup)).realOwner).toBe(true);
    expect((await detail(demoGroup)).realOwner).toBeUndefined();
  });
});

describe('what signing out of a demo account loses', () => {
  const ask = async (c?: string) => (await request(app).get('/api/session/demo-account').set('Cookie', c ?? '')).body as DemoAccountInfo;

  it('lists the ontologies a demo account owns or belongs to, leaving out plain membership of the demo', async () => {
    const theDemo = await group('The demo', real);
    await put('ontologies', { ...theDemo, demo: true });
    await setRoles(theDemo.id, demo.id, ['contributor']);
    await setRoles(realGroup.id, demo.id, ['reviewer']);
    const info = await ask(await cookie(demo));
    expect(info.name).toBe('Demo Owner');
    expect(info.ontologies).toHaveLength(2);
    expect(info.ontologies).toEqual(expect.arrayContaining([{ id: demoGroup.id, title: 'Demo group', owner: true }, { id: realGroup.id, title: 'Real group', owner: false }]));
  });

  it('has nothing to say about an account someone can sign in to again, or nobody', async () => {
    expect(await ask(await cookie(real, 'github'))).toEqual({ ontologies: [] });
    expect(await ask()).toEqual({ ontologies: [] });
  });

  it('finds the demo account behind a simulated member being played', async () => {
    const agent = request.agent(app);
    await agent.post('/api/auth/demo').send({ name: 'Player' });
    const me = (await agent.get('/api/session')).body.user as User;
    const mine = await group('Player’s group', me);
    await agent.post('/api/auth/demo').send({ userId: persona.id });
    expect((await agent.get('/api/session/demo-account')).body).toEqual({ name: 'Player', ontologies: [{ id: mine.id, title: 'Player’s group', owner: true }] });
    // The persona alone has nothing of its own to lose.
    expect(await ask(await cookie(persona))).toEqual({ ontologies: [] });
  });
});
