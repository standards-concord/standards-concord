import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GovernancePolicy } from '@concord/shared';
import { createApp } from '../src/app.js';
import { clock } from '../src/clock.js';
import { openDb } from '../src/db.js';
import { template } from '../src/services/governance.js';
import { advanceClock, seedDemo } from '../src/services/simulation.js';

/**
 * Releases under the W3C Working Group template (0.61.0), driven through the API and the governance tick: drafted
 * automatically, a one-week Call for Consensus, a No turns it into a Working Group vote, published as soon as the
 * decision passes. Each test makes its own ontology; the shared clock only moves forward.
 */

const app = createApp();
type Agent = ReturnType<typeof request.agent>;
let n = 0;

async function person(role: string): Promise<{ agent: Agent; id: string }> {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/demo').send({ name: `W3C releases ${role} ${++n}`, role });
  expect(res.status).toBe(200);
  return { agent, id: res.body.user.id };
}

/** An ontology with one merged minor change waiting to be released, then switched to the W3C template. */
async function merged() {
  const chair = await person('steward');
  const created = await chair.agent.post('/api/ontologies').send({ title: `W3C releases ${++n}`, description: 'A vocabulary for testing W3C releases.', prefix: `wr${n}`, governanceTemplate: 'steward-led' });
  expect(created.status).toBe(201);
  const id: string = created.body.id;
  const quick = structuredClone(created.body.governance) as GovernancePolicy;
  quick.changes.minor = { ...quick.changes.minor, approverRoles: ['editor'], minApprovals: 1, reviewPeriodDays: 0, vetoRoles: [], autoMerge: true, lazyConsensus: false, vote: undefined };
  quick.automation.autoDraftRelease = false;
  expect((await chair.agent.put(`/api/ontologies/${id}/governance`).send({ policy: quick })).status).toBe(200);
  const author = await person('editor');
  const editor = await person('editor');
  const participant = await person('member');
  for (const [p, roles] of [[author, ['editor', 'member']], [editor, ['editor', 'member']], [participant, ['member']]] as const)
    expect((await chair.agent.put(`/api/ontologies/${id}/members/${p.id}`).send({ roles })).status).toBe(200);
  const cr = await author.agent.post(`/api/ontologies/${id}/change-requests`).send({
    title: 'Add shifts', description: 'Coordinators plan in shifts.', kind: 'feature',
    ops: [{ op: 'addClass', localName: `Shift${n}`, label: `shift ${n}`, definition: 'A period of time a volunteer is scheduled to work.' }],
  });
  expect(cr.body.classification.level).toBe('minor');
  await author.agent.post(`/api/change-requests/${cr.body.id}/submit`);
  const approved = await editor.agent.post(`/api/change-requests/${cr.body.id}/reviews`).send({ decision: 'approve', round: 1 });
  expect(approved.body.status).toBe('merged');
  expect((await chair.agent.put(`/api/ontologies/${id}/governance`).send({ policy: template('w3c-process') })).status).toBe(200);
  const releases = async () => (await chair.agent.get(`/api/ontologies/${id}/releases`)).body as { id: string; status: string; version: string }[];
  const version = async () => (await chair.agent.get(`/api/ontologies/${id}`)).body.currentVersion as string;
  return { id, chair, author, editor, participant, releases, version };
}

beforeAll(async () => {
  openDb();
  await seedDemo();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('W3C Working Group releases', () => {
  // Review of PR #39: a release voted down was redrafted on the next tick with a fresh call, and passed on silence.
  it('does not redraft a release the Working Group voted down, so it cannot pass on silence the second time', async () => {
    const o = await merged();
    const before = await o.version();
    await advanceClock(0.01, o.id);
    const [release] = await o.releases();
    expect(release.status).toBe('voting');
    const no = await o.participant.agent.post(`/api/releases/${release.id}/votes`).send({ choice: 'no' });
    expect(no.body.governance).toMatchObject({ outcome: 'voting', vote: { no: 1 } });
    await advanceClock(15, o.id);
    expect((await o.releases()).map((r) => r.status)).toEqual(['rejected']);
    await advanceClock(8, o.id);
    expect((await o.releases()).map((r) => r.status)).toEqual(['rejected']);
    expect(await o.version()).toBe(before);
    // A Chair can put it to the group again.
    const again = await o.chair.agent.post(`/api/ontologies/${o.id}/releases`).expect(201);
    expect(again.body).toMatchObject({ status: 'voting', governance: { outcome: 'review' } });
    const feed = ((await o.chair.agent.get(`/api/activity?ontologyId=${o.id}`)).body as { message: string }[]).map((a) => a.message);
    expect(feed).toContainEqual(expect.stringMatching(/^call for consensus opened on release .* \(7 days; a No opens a vote\)$/));
    expect(feed).toContainEqual(expect.stringMatching(/^an objection put release .* to a vote \(14 days from the call, 51% in favour needed\)$/));
  });

  // Review of PR #39 round 2: a release with a mandatory vote that nobody joined was rejected and re-balloted for ever.
  it('does not re-ballot a voted-down release with a mandatory vote either', async () => {
    const o = await merged();
    const policy = template('w3c-process');
    policy.releases.minor = { ...policy.releases.minor, lazyConsensus: false, vote: { voterRoles: ['member', 'editor', 'steward'], threshold: 0.51, quorum: 0, durationDays: 7 } };
    expect((await o.chair.agent.put(`/api/ontologies/${o.id}/governance`).send({ policy })).status).toBe(200);
    await advanceClock(0.01, o.id);
    expect((await o.releases()).map((r) => r.status)).toEqual(['voting']);
    await advanceClock(8, o.id);
    expect((await o.releases()).map((r) => r.status)).toEqual(['rejected']);
    await advanceClock(8, o.id);
    expect((await o.releases()).map((r) => r.status)).toEqual(['rejected']);
  });

  // Review of PR #39: a No cast after the week ended (before the tick published the release) reopened it as a vote.
  it('refuses a No after the Call for Consensus has ended, and publishes the release on the next tick', async () => {
    const o = await merged();
    await advanceClock(0.01, o.id);
    const [release] = await o.releases();
    const open = (await o.chair.agent.get(`/api/releases/${release.id}`)).body;
    vi.spyOn(clock, 'now').mockReturnValue(new Date(Date.parse(open.governance.reviewPeriodEndsAt) + 1000));
    const late = await o.participant.agent.post(`/api/releases/${release.id}/votes`).send({ choice: 'no' }).expect(409);
    expect(late.body.error).toMatch(/call for consensus on this release has ended/i);
    vi.restoreAllMocks();
    await advanceClock(8, o.id);
    expect((await o.releases())[0]).toMatchObject({ id: release.id, status: 'published' });
    expect(await o.version()).toBe(release.version);
  });

  it('goes back to acceptance on silence when the only No is withdrawn, and publishes once the week is over', async () => {
    const o = await merged();
    await advanceClock(0.01, o.id);
    const [release] = await o.releases();
    await o.participant.agent.post(`/api/releases/${release.id}/votes`).send({ choice: 'no' }).expect(200);
    await advanceClock(8, o.id);
    expect((await o.releases())[0].status).toBe('voting');
    const withdrawn = await o.participant.agent.post(`/api/releases/${release.id}/votes`).send({ choice: 'abstain' }).expect(200);
    expect(withdrawn.body.status).toBe('published');
    expect(await o.version()).toBe(release.version);
  });

  it('publishes a release as soon as a vote after an objection passes with every voter in', async () => {
    const o = await merged();
    await advanceClock(0.01, o.id);
    const [release] = await o.releases();
    const path = `/api/releases/${release.id}/votes`;
    await o.participant.agent.post(path).send({ choice: 'no' }).expect(200);
    for (const p of [o.author, o.editor]) expect((await p.agent.post(path).send({ choice: 'yes' })).body.status).toBe('voting');
    // The Chair's yes is the last eligible vote: 3 of 4 in favour.
    expect((await o.chair.agent.post(path).send({ choice: 'yes' })).body.status).toBe('published');
  });
});
