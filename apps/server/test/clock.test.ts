import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ActivityItem, OntologyProject, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { ontologyOf } from '../src/clockScope.js';
import { advanceOntologyClock, clock, DAY_MS, nowFor, onOntologyClock, ontologyOffset, syncClock } from '../src/clock.js';
import { config } from '../src/config.js';
import { get, openDb, put, remove } from '../src/db.js';
import { addReview, createChangeRequest, getCR } from '../src/services/changeRequests.js';
import { createProject, setRoles } from '../src/services/ontologies.js';
import { listReleases } from '../src/services/releases.js';
import { advanceClock, DEMO_SLUG, seedDemo } from '../src/services/simulation.js';
import { resetKick, scheduleAfterRequests, scheduledIdle, useJobs } from '../src/services/scheduler.js';
import { createSession, createUser, listActivity, logActivity } from '../src/services/users.js';
import { waitingFor } from '../src/services/waiting.js';

/**
 * Each ontology has a clock of its own. One used to serve the whole server, so anyone trying the demo could end a real
 * group's review periods and votes, and have its releases published with a date in the future.
 */
const app = createApp();
const person = (name: string, provider: 'github' | 'demo' = 'demo') => createUser({ name, provider, subject: randomUUID() });
const as = async (u: User) => {
  const cookie = `concord_session=${await createSession(u.id)}`;
  return {
    get: (path: string) => request(app).get(path).set('Cookie', cookie),
    post: (path: string, body: object = {}) => request(app).post(path).set('Cookie', cookie).send(body),
  };
};
const group = (owner: User) => createProject({ title: `Clock ${randomUUID()}`, prefix: 'clk', description: 'A group with its own clock' }, owner);
const near = (iso: string | Date, ms: number) => Math.abs(new Date(iso).getTime() - ms) < 60_000;

beforeAll(async () => {
  await openDb();
  await seedDemo();
});
afterEach(async () => {
  await remove('kv', 'governance-clock');
  await syncClock();
});

/** A change that everyone needed has approved, waiting out the rest of its review period, after which it merges by itself. */
async function waitingChange(owner: User) {
  const p = await group(owner);
  const [editor, ...reviewers] = [await person('Editor'), await person('Reviewer'), await person('Second Reviewer')];
  await setRoles(p.id, editor.id, ['editor']);
  for (const r of reviewers) await setRoles(p.id, r.id, ['reviewer']);
  const cr = await createChangeRequest(p, editor, {
    title: 'Add Rota',
    description: '',
    kind: 'feature',
    origin: { type: 'direct' },
    ops: [{ op: 'addClass', localName: 'Rota', label: 'Rota', definition: 'A list of who is on duty when.' }],
    submit: true,
  });
  for (const r of reviewers) await addReview(cr, r, 'approve', undefined, cr.round ?? 1);
  return { p, cr: await getCR(cr.id) };
}

describe('one group’s clock', () => {
  it('moves only that group: a visitor fast-forwarding the demo leaves everyone else’s review periods running', async () => {
    const { p, cr } = await waitingChange(await person('Real Owner', 'github'));
    expect(cr.status).toBe('review');
    const visitor = await as(await person('Visitor'));
    const moved = await visitor.post('/api/simulation/clock', { advanceDays: 30 });
    expect(moved.status).toBe(200);
    expect(near(moved.body.now, Date.now() + 30 * DAY_MS)).toBe(true);
    expect((await getCR(cr.id)).status).toBe('review');
    expect(await listReleases(p.id)).toEqual([]);
    const seen = (await visitor.get(`/api/change-requests/${cr.id}`)).body;
    expect(seen.governance.reviewPeriodOver).toBeFalsy();
  });

  it('does end the review of the group it belongs to, and dates what follows on that clock', async () => {
    const owner = await person('Trying It');
    const { p, cr } = await waitingChange(owner);
    const res = await (await as(owner)).post('/api/simulation/clock', { advanceDays: 10, ontologyId: p.slug });
    expect(res.body).toMatchObject({ ontologyId: p.id, clockOffsetMs: 10 * DAY_MS });
    const after = await getCR(cr.id);
    expect(after.status).toBe('merged');
    expect(near(after.statusSince, Date.now() + 10 * DAY_MS)).toBe(true);
  });

  it('applies to requests about it, whichever address they use, and to nothing else', async () => {
    const owner = await person('Two Groups');
    const [a, b] = [await group(owner), await group(owner)];
    const me = await as(owner);
    await advanceClock(5, a.id);
    const day = 5 * DAY_MS;
    for (const [p, ahead] of [[a, day], [b, 0]] as const) {
      const invite = await me.post(`/api/ontologies/${p.slug}/invites`, { roles: ['reviewer'], expiresInDays: 7, maxUses: 1 });
      expect(invite.status).toBe(201);
      expect(near(invite.body.createdAt ?? invite.body.invite.createdAt, Date.now() + ahead)).toBe(true);
      const cr = await createChangeRequest(p, owner, { title: 'x', description: '', kind: 'feature', origin: { type: 'direct' }, ops: [] });
      expect(near(cr.createdAt, Date.now() + ahead)).toBe(true);
      const withdrawn = await me.post(`/api/change-requests/${cr.id}/withdraw`);
      expect(near(withdrawn.body.statusSince, Date.now() + ahead)).toBe(true);
      const summary = (await me.get(`/api/ontologies/${p.id}`)).body;
      expect(summary.clockOffsetMs).toBe(ahead || undefined);
    }
    expect(near((await me.get('/api/session')).body.now, Date.now())).toBe(true);
  });

  it('finds the ontology a request names, and none for the rest', async () => {
    const owner = await person('Finder');
    const p = await group(owner);
    const cr = await createChangeRequest(p, owner, { title: 'x', description: '', kind: 'feature', origin: { type: 'direct' }, ops: [] });
    for (const path of [`/api/ontologies/${p.id}`, `/api/ontologies/${p.slug}/releases`, `/def/${p.slug}/latest`, `/api/change-requests/${cr.id}/votes`]) expect(await ontologyOf(path)).toBe(p.id);
    for (const path of ['/api/ontologies', '/api/session', '/api/change-requests/none', '/api/constructor/x', '/api/ontologies/%E0%A4%A', '/people/x']) expect(await ontologyOf(path)).toBeUndefined();
  });
});

describe('who may fast-forward', () => {
  it('refuses a group run by a real person, by anyone: its dates are a record', async () => {
    const owner = await person('Real Owner', 'github');
    const p = await group(owner);
    for (const u of [owner, await person('Visitor')]) {
      const agent = await as(u);
      expect((await agent.post('/api/simulation/clock', { advanceDays: 1, ontologyId: p.id })).status).toBe(403);
      expect((await agent.post('/api/simulation/step', { ontologyId: p.id })).status).toBe(403);
      expect((await agent.get(`/api/ontologies/${p.id}`)).body.canFastForward).toBeUndefined();
    }
    expect(ontologyOffset(p.id)).toBe(0);
  });

  it('lets those running a group of demo accounts, not its other members or strangers', async () => {
    const [owner, member, stranger] = [await person('Owner'), await person('Member'), await person('Stranger')];
    const p = await group(owner);
    await setRoles(p.id, member.id, ['member']);
    for (const u of [member, stranger]) expect((await (await as(u)).post('/api/simulation/clock', { advanceDays: 1, ontologyId: p.id })).status).toBe(403);
    expect((await (await as(owner)).post('/api/simulation/clock', { advanceDays: 1, ontologyId: p.id })).status).toBe(200);
    expect((await (await as(owner)).get(`/api/ontologies/${p.id}`)).body).toMatchObject({ canFastForward: true, clockOffsetMs: DAY_MS });
    // A real person taking part as owner ends it.
    await setRoles(p.id, (await person('Joined', 'github')).id, ['owner']);
    expect((await (await as(owner)).post('/api/simulation/clock', { advanceDays: 1, ontologyId: p.id })).status).toBe(403);
  });
});

describe('lists across ontologies', () => {
  it('are in real time, so a fast-forwarded one doesn’t come before everyone else’s', async () => {
    const owner = await person('Reader');
    const [ahead, other] = [await group(owner), await group(owner)];
    await advanceClock(20, ahead.id);
    const first = await onOntologyClock(ahead.id, () => logActivity({ ontologyId: ahead.id, actorId: owner.id, type: 'note', message: 'fast-forwarded' }));
    await new Promise((r) => setTimeout(r, 5));
    const second = await logActivity({ ontologyId: other.id, actorId: owner.id, type: 'note', message: 'today' });
    expect(near(first.at, Date.now() + 20 * DAY_MS)).toBe(true);
    const all = (await listActivity(undefined, 100)).filter((a: ActivityItem) => a.id === first.id || a.id === second.id);
    expect(all.map((a) => a.message)).toEqual(['today', 'fast-forwarded']);
    expect(near(all[1].at, Date.now())).toBe(true);
    expect((await listActivity(ahead.id))[0].at).toBe(first.at);
  });

  it('say how long is really left before a deadline', async () => {
    const owner = await person('Owner');
    const p = await group(owner);
    const reviewer = await person('Reviewer');
    await setRoles(p.id, reviewer.id, ['reviewer']);
    await advanceClock(20, p.id);
    const cr = await createChangeRequest(p, owner, { title: 'Add Shift', description: '', kind: 'feature', origin: { type: 'direct' }, ops: [{ op: 'addClass', localName: 'Shift', label: 'Shift', definition: 'A period on duty.' }], submit: true });
    const [item] = (await waitingFor(reviewer)).filter((w) => w.link.endsWith(cr.id));
    expect(near(item.since, Date.now())).toBe(true);
    if (item.deadline) expect(Date.parse(item.deadline)).toBeLessThan(Date.now() + 15 * DAY_MS);
  });
});

describe('the clocks across server instances', () => {
  it('answers each request on the clocks as another instance last moved them', async () => {
    const p = await group(await person('Elsewhere'));
    await put('kv', { id: 'governance-clock', offsets: { [p.id]: 3 * DAY_MS } });
    expect((await request(app).get(`/api/ontologies/${p.id}`)).body.clockOffsetMs).toBe(3 * DAY_MS);
    await advanceOntologyClock(p.id, DAY_MS);
    expect(await get('kv', 'governance-clock')).toMatchObject({ offsets: { [p.id]: 4 * DAY_MS } });
  });

  it('gives a server that had one shared clock separate ones: real groups go back to real time', async () => {
    const [demo, tried, real] = [(await seedDemo())!, await group(await person('Demo Only')), await group(await person('Real', 'github'))];
    expect(demo.slug).toBe(DEMO_SLUG);
    await put('kv', { id: 'governance-clock', offsetMs: 9 * DAY_MS });
    await syncClock();
    expect([demo, tried, real].map((p: OntologyProject) => ontologyOffset(p.id) / DAY_MS)).toEqual([9, 9, 0]);
    // Saved, so it happens once: a group that is taken over by a real person later isn't moved again.
    expect(await get('kv', 'governance-clock')).toMatchObject({ offsets: { [demo.id]: 9 * DAY_MS } });
    expect(await get('kv', 'governance-clock')).not.toHaveProperty('offsetMs');
  });

  it('reads a shared clock on a read-only server without writing', async () => {
    const [tried, real] = [await group(await person('Demo Only')), await group(await person('Real', 'github'))];
    await put('kv', { id: 'governance-clock', offsetMs: 9 * DAY_MS });
    config.readOnly = true;
    try {
      await syncClock();
    } finally {
      config.readOnly = false;
    }
    expect([tried, real].map((p) => ontologyOffset(p.id) / DAY_MS)).toEqual([9, 0]);
    expect(await get('kv', 'governance-clock')).toEqual({ id: 'governance-clock', offsetMs: 9 * DAY_MS });
  });

  // Work due is looked for after a request, and ran on the clock of whichever ontology that request was about.
  it('runs scheduled work on real time, whatever the request before it was about', async () => {
    const p = await group(await person('Ahead'));
    await put('kv', { id: 'governance-clock', offsets: { [p.id]: 9 * DAY_MS } });
    await syncClock();
    const seen: number[] = [];
    const restore = useJobs([{ name: 'look', every: 0, run: async () => void seen.push(clock.now().getTime()) }]);
    try {
      resetKick();
      const res = new EventEmitter();
      onOntologyClock(p.id, () => scheduleAfterRequests({} as never, res as never, () => {}));
      onOntologyClock(p.id, () => res.emit('finish'));
      await scheduledIdle();
    } finally {
      restore();
    }
    expect(seen).toHaveLength(1);
    expect(near(new Date(seen[0]), Date.now())).toBe(true);
  });

  it('seeds on a clock of its own, which nothing else sees', async () => {
    const p = await group(await person('Meanwhile'));
    const outside: number[] = [];
    const inside = await clock.withShift(-21 * DAY_MS, async () => {
      const start = clock.now().getTime();
      // Work on an ontology inside a seed keeps the seed's shift.
      await onOntologyClock(p.id, async () => clock.advance(2 * DAY_MS));
      return clock.now().getTime() - start;
    });
    outside.push(clock.now().getTime() - Date.now(), nowFor(p.id).getTime() - Date.now());
    expect(Math.round(inside / DAY_MS)).toBe(2);
    for (const ms of outside) expect(Math.abs(ms)).toBeLessThan(1000);
  });
});
