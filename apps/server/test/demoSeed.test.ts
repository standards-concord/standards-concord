import type { ActivityItem, OntologyProject, UseCase, User } from '@concord/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { get, list, openDb, put, remove } from '../src/db.js';
import { addReview, createChangeRequest, getCR, tick } from '../src/services/changeRequests.js';
import { createFederation, federationDetail, findFederation } from '../src/services/federations.js';
import { createInvite, lookupInvite } from '../src/services/invites.js';
import { createProject, setRoles, updateProject } from '../src/services/ontologies.js';
import { ontologyStore } from '../src/services/ontologyStore.js';
import { DEMO_SLUG, resetAll, seedDemo } from '../src/services/simulation.js';
import { createUseCase } from '../src/services/useCases.js';
import { createSession, createUser, sessionUser } from '../src/services/users.js';
import { clock, DAY_MS } from '../src/clock.js';

/**
 * Review r1 of step 5: seeding the demo took an existing demo ontology as a finished seed, but most of the seed is
 * written after the ontology. A function stopped part way (Vercel) left a partial demo that every later start-up
 * took as done. The seed now records that it is under way, and a seed cut short is cleared and run again. Review r2:
 * clearing it emptied the whole database (accounts, feedback, the import marker); now only the unfinished demo goes.
 */
const demo = async () => (await list<OntologyProject>('ontologies')).find((o) => o.slug === DEMO_SLUG);

beforeAll(async () => {
  await openDb();
});

describe('seeding the demo', () => {
  it('seeds once, and a finished demo is left as it is', async () => {
    const first = await seedDemo();
    expect(first?.slug).toBe(DEMO_SLUG);
    expect(await get('kv', 'demo-seed-state')).toMatchObject({ state: 'done' });
    expect((await seedDemo())?.id).toBe(first?.id);
    // Future activity was reported in the demo. The seed advances 17 of its 21 shifted days;
    // keep its entire history before the shared clock, which seeding must never advance.
    const activity = await list<ActivityItem>('activity', first!.id);
    expect(activity.length).toBeGreaterThan(0);
    expect(activity.every((a) => Date.parse(a.at) < clock.now().getTime())).toBe(true);
    expect(clock.offsetMs).toBe(0);
  });

  it('clears a seed cut short and seeds the demo again, whole', async () => {
    const before = await demo();
    const useCases = (await list<UseCase>('useCases', before!.id)).length;
    expect(useCases).toBeGreaterThan(0);
    // As a function stopped part way would leave it: the ontology there, the rest of the seed missing.
    for (const u of (await list<UseCase>('useCases', before!.id)).slice(1)) await remove('useCases', u.id);
    await put('kv', { id: 'demo-seed-state', state: 'seeding' });
    // Review r2 of step 5: clearing used to wipe the whole database. Saved meanwhile, and all kept now:
    const someone = await createUser({ name: 'Signed in meanwhile', provider: 'demo', subject: 'seed-meanwhile' });
    await put('feedback', { id: 'fb-meanwhile', testerId: someone.id, createdAt: new Date().toISOString(), answers: {} });
    await put('privateFiles', { id: `${someone.id}/notes.txt`, body: 'mine' });
    await put('kv', { id: 'ontology-import', verifiedAt: 'kept' });
    await put('kv', { id: 'lease:startup', holder: 'another instance', until: Date.now() + 60_000 });
    const personas = (await list<User>('users')).filter((u) => u.simulated).map((u) => u.id).sort();
    // Review r3 of step 5: reviews and votes are kept under a change request's or release's id, not the
    // ontology's, so they were left behind, orphaned, when the unfinished demo was cleared.
    const parents = [...(await list<{ id: string }>('changeRequests', before!.id)), ...(await list<{ id: string }>('releases', before!.id))].map((d) => d.id);
    const children = async () => (await Promise.all(parents.flatMap((p) => [list<{ id: string }>('reviews', p), list<{ id: string }>('votes', p)]))).flat();
    expect((await children()).length).toBeGreaterThan(0);

    const again = await seedDemo();
    expect(again?.id).not.toBe(before?.id);
    expect((await list<UseCase>('useCases', again!.id)).length).toBe(useCases);
    expect(await list<UseCase>('useCases', before!.id)).toEqual([]);
    expect((await list<UseCase>('useCases')).filter((u) => u.ontologyId === before!.id)).toEqual([]);
    expect((await list<OntologyProject>('ontologies')).filter((o) => o.slug === DEMO_SLUG)).toHaveLength(1);
    expect(await get('kv', 'demo-seed-state')).toMatchObject({ state: 'done' });
    expect(await children()).toEqual([]);
    expect(await get('users', someone.id)).toBeTruthy();
    expect(await get('feedback', 'fb-meanwhile')).toBeTruthy();
    expect(await get('privateFiles', `${someone.id}/notes.txt`)).toBeTruthy();
    expect(await get('kv', 'ontology-import')).toMatchObject({ verifiedAt: 'kept' });
    expect(await get('kv', 'lease:startup')).toMatchObject({ holder: 'another instance' });
    // The personas are reused, not made again.
    expect((await list<User>('users')).filter((u) => u.simulated).map((u) => u.id).sort()).toEqual(personas);
  });

  // It used to refuse (a 500 for everyone opening the demo) once any group had an ontology of its own.
  it('seeds an unfinished demo again when other groups have ontologies, and leaves theirs alone', async () => {
    const owner = await createUser({ name: 'Seed Test Owner', provider: 'demo', subject: 'seed-owner' });
    const mine = await createProject({ title: 'Someone else’s ontology', description: 'Kept.', prefix: 'mine', domain: 'tests', governanceTemplate: 'working-group' } as never, owner);
    await put('kv', { id: 'demo-seed-state', state: 'seeding' });
    const before = (await demo())!;
    expect((await seedDemo())?.id).not.toBe(before.id);
    expect(await get('ontologies', mine.id)).toEqual(mine);
    expect(await ontologyStore.log(mine)).not.toEqual([]);
    expect(await get('ontologies', before.id)).toBeUndefined();
    expect(await get('kv', 'demo-seed-state')).toMatchObject({ state: 'done' });
  });

  it('never clears an ontology of someone else’s that has the demo’s address', async () => {
    const now = (await demo())!;
    await put('ontologies', { ...now, demo: undefined });
    await put('kv', { id: 'demo-seed-state', state: 'seeding' });
    await expect(seedDemo()).rejects.toThrow(/not the demo/);
    expect(await get('ontologies', now.id)).toBeTruthy();
    await put('ontologies', now);
    await put('kv', { id: 'demo-seed-state', state: 'done' });
  });

  // Seeding runs three weeks back, and used to run the governance tick for every ontology on that clock: another
  // group's approved change was put back in review, with that written in its history three weeks ago.
  it('leaves another group’s approved change approved while it seeds', async () => {
    const owner = await createUser({ name: 'Approved Owner', provider: 'demo', subject: 'approved-owner' });
    const [a, b] = [await createUser({ name: 'Approver A', provider: 'demo', subject: 'approver-a' }), await createUser({ name: 'Approver B', provider: 'demo', subject: 'approver-b' })];
    const mine = await createProject({ title: 'Approved, not merged', description: 'Left alone.', prefix: 'apr', domain: 'tests', governanceTemplate: 'steward-led' } as never, owner);
    const { minor } = mine.governance.changes;
    await updateProject({ ...mine, governance: { ...mine.governance, changes: { ...mine.governance.changes, minor: { ...minor, approverRoles: ['reviewer'], minApprovals: 2, reviewPeriodDays: 1, autoMerge: false, vote: undefined } } } });
    for (const u of [a, b]) await setRoles(mine.id, u.id, ['reviewer']);
    const cr = await createChangeRequest(mine, owner, { title: 'Add a rota', description: '', kind: 'feature', origin: { type: 'direct' }, ops: [{ op: 'addClass', localName: 'Rota', label: 'rota', definition: 'A list of who is on duty when.' }], submit: true });
    for (const u of [a, b]) await addReview(await getCR(cr.id), u, 'approve', undefined, 1);
    await clock.withShift(2 * DAY_MS, () => tick(mine.id));
    const approved = await getCR(cr.id);
    expect(approved.status).toBe('approved');
    await resetAll();
    expect(await getCR(cr.id)).toEqual(approved);
  });

  // Resetting the demo used to empty the whole database: every real group's ontology, history, record and account.
  it('resetting the demo clears and seeds only the demo, and leaves other groups as they were', async () => {
    const owner = await createUser({ name: 'Group Owner', provider: 'demo', subject: 'reset-owner' });
    const mine = await createProject({ title: 'A real group’s ontology', description: 'Must survive.', prefix: 'real', domain: 'tests', governanceTemplate: 'steward-led' } as never, owner);
    const source = await createUseCase(mine, owner, { source: 'form', status: 'triage', visibility: 'private', sections: { name: 'Ours' } });
    const cr = await createChangeRequest(mine, owner, { title: 'Add a thing', description: 'We need it.', kind: 'feature', origin: { type: 'direct' }, ops: [{ op: 'addClass', localName: 'Thing', label: 'thing', definition: 'A thing the group describes.' }] });
    const { link } = await createInvite(mine.id, owner, { roles: ['editor'] });
    const history = await ontologyStore.log(mine);
    const session = await createSession(owner.id, 'demo');
    const old = (await demo())!;
    await setRoles(old.id, owner.id, ['editor']);
    const oldInvite = await createInvite(old.id, (await list<User>('users')).find((u) => u.name === 'Priya Shah')!, { roles: ['editor'] });
    const stale = await createChangeRequest(old, owner, { title: 'Made in the demo', description: 'Goes with it.', kind: 'feature', origin: { type: 'direct' }, ops: [] });
    const fed = await createFederation(owner, { title: 'Ours and the demo', members: [{ ontologyId: mine.id, version: 'draft' }, { ontologyId: old.id, version: '1.0.0' }] });
    const snapshot = async () => ({
      users: (await list<User>('users')).map((u) => u.id).sort(),
      rows: await Promise.all((['ontologies', 'useCases', 'changeRequests', 'invites', 'memberships', 'activity'] as const).map(async (c) => JSON.stringify((await list<{ id: string; ontologyId?: string }>(c)).filter((d) => d.ontologyId === mine.id || d.id === mine.id)))),
    });
    const before = await snapshot();

    const next = await resetAll();

    expect(next?.slug).toBe(DEMO_SLUG);
    expect(next?.id).not.toBe(old.id);
    expect(await get('kv', 'demo-seed-state')).toEqual({ id: 'demo-seed-state', state: 'done' });
    // Nothing of the old demo is left.
    expect(await get('ontologies', old.id)).toBeUndefined();
    expect(await get('changeRequests', stale.id)).toBeUndefined();
    expect((await list<{ id: string }>('kv')).filter((d) => d.id.includes(old.id))).toEqual([]);
    await expect(lookupInvite(oldInvite.link.split('/join/')[1])).rejects.toMatchObject({ status: 404 });
    expect((await list<{ userId: string }>('memberships', next!.id)).some((m) => m.userId === owner.id)).toBe(false);
    // The group's work is exactly as it was.
    expect(await snapshot()).toEqual(before);
    expect(await get('useCases', source.id)).toBeTruthy();
    expect(await get('changeRequests', cr.id)).toBeTruthy();
    expect(await ontologyStore.log(mine)).toEqual(history);
    expect((await lookupInvite(link.split('/join/')[1])).status).toBe(200);
    expect((await sessionUser(session))?.id).toBe(owner.id);
    // A federation with the demo in it follows the new one, so its page still opens.
    const now = await federationDetail(await findFederation(fed.id), owner);
    expect(now.members.map((m) => [m.ontologyId, m.version])).toEqual([[mine.id, 'draft'], [next!.id, '1.0.0']]);
  });

  it('does not reset an ontology of someone else’s that has the demo’s address', async () => {
    const now = (await demo())!;
    await put('ontologies', { ...now, demo: undefined });
    await expect(resetAll()).rejects.toMatchObject({ status: 409 });
    expect(await get('ontologies', now.id)).toBeTruthy();
    await put('ontologies', now);
  });
});
