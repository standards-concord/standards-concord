import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { IssueCommentDraft, Meeting, OntologyProject, Role } from '@concord/shared';
// The same stand-in GitHub the browser tests use.
import { createGithubStub } from '../../../e2e/github-stub.mjs';
import { createApp } from '../src/app.js';
import { get, openDb, put } from '../src/db.js';
import { llm } from '../src/llm/provider.js';
import { seedDemo } from '../src/services/simulation.js';

// Posting a meeting's comments on the GitHub issues it discussed, through the "Concord minutes" App. Owners and
// stewards connect a repository they can triage; those who run calls prepare, edit and post each comment; a post
// Concord didn't hear back about is never posted again by itself. Off unless MINUTES_COMMENTS is on.
const app = createApp();
type Agent = ReturnType<typeof request.agent>;
const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const APP_ID = '91';
const stub = createGithubStub({ appId: APP_ID, publicKey: keys.publicKey, clientId: 'Iv1.minutes', clientSecret: 'minutes-client-secret', callbackUrl: 'http://concord.test/api/github-app/setup' });
let base = '';
const ENV = ['MINUTES_COMMENTS', 'GITHUB_MINUTES_APP_ID', 'GITHUB_MINUTES_APP_SLUG', 'GITHUB_MINUTES_APP_PRIVATE_KEY', 'GITHUB_MINUTES_APP_CLIENT_ID', 'GITHUB_MINUTES_APP_CLIENT_SECRET', 'GITHUB_APP_API_URL', 'GITHUB_APP_WEB_URL'];
const REPO = 'example/harbour-vocab';
const minutes = readFileSync(new URL('../../../e2e/fixtures/minutes/scribe.html', import.meta.url), 'utf8');

beforeAll(async () => {
  base = await stub.listen();
  Object.assign(process.env, {
    MINUTES_COMMENTS: 'on',
    GITHUB_MINUTES_APP_ID: APP_ID,
    GITHUB_MINUTES_APP_SLUG: 'concord-minutes',
    GITHUB_MINUTES_APP_PRIVATE_KEY: keys.privateKey,
    GITHUB_MINUTES_APP_CLIENT_ID: 'Iv1.minutes',
    GITHUB_MINUTES_APP_CLIENT_SECRET: 'minutes-client-secret',
    GITHUB_APP_API_URL: base,
    GITHUB_APP_WEB_URL: base,
  });
  await openDb();
  await seedDemo();
});
afterAll(() => {
  stub.server.close();
  for (const k of ENV) delete process.env[k];
});

let n = 0;
async function person(): Promise<{ agent: Agent; id: string }> {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/demo').send({ name: `Harbour person ${++n} ${Date.now()}`, role: 'contributor' }).expect(200);
  return { agent, id: res.body.user.id as string };
}
async function group() {
  const owner = await person();
  const o = (await owner.agent.post('/api/ontologies').send({ title: `Harbour ${++n}`, description: 'Berths.', prefix: `hb${n}` }).expect(201)).body as OntologyProject;
  const add = async (roles: Role[]) => {
    const p = await person();
    await owner.agent.put(`/api/ontologies/${o.id}/members/${p.id}`).send({ roles }).expect(200);
    return p;
  };
  return { owner, o, add };
}
const control = (path: string, body: object) => fetch(`${base}/__app/${path}`, { method: 'POST', body: JSON.stringify(body) });
const stubComments = async () => ((await (await fetch(`${base}/__app`)).json()) as { comments: { id: number; repo: string; number: number; body: string }[] }).comments;

/** Connect `repo` as `agent`: through the install page (or the sign-in, when installed already) and back. */
async function connect(agent: Agent, ontologyId: string, repo = REPO, meetingId?: string) {
  const started = await agent.post(`/api/ontologies/${ontologyId}/issue-repos`).send({ repo, meetingId });
  expect(started.status, started.text).toBe(200);
  const page = await fetch(started.body.url, { redirect: 'manual' });
  const back = new URL(page.headers.get('location')!);
  expect(back.pathname).toBe('/api/github-minutes/setup');
  const res = await agent.get(`/api/github-minutes/setup?${back.searchParams}`);
  expect(res.status, res.text).toBe(303);
  return { started: started.body.url as string, back: new URL(res.headers.location) };
}
async function meeting(agent: Agent, ontologyId: string) {
  return (await agent.post(`/api/ontologies/${ontologyId}/meetings/upload`).send({ transcript: minutes }).expect(201)).body as Meeting;
}
const draft = (m: Meeting, number: number) => m.issueComments!.find((d) => d.number === number)!;
/** Post (or update) as the page does: with the revision and the text it showed. */
const post = (agent: Agent, m: Meeting, number: number, extra: object = {}) => agent.post(at(m.id, number, '/post')).send({ rev: draft(m, number).rev, shown: draft(m, number).body, ...extra });
const update = (agent: Agent, m: Meeting, number: number) => agent.post(at(m.id, number, '/update')).send({ rev: draft(m, number).rev, shown: draft(m, number).current ?? draft(m, number).body });
const reread = async (agent: Agent, m: Meeting) => (await agent.get(`/api/meetings/${m.id}`).expect(200)).body as Meeting;
const at = (mid: string, number: number, rest = '') => `/api/meetings/${mid}/issue-comments/${REPO}/${number}${rest}`;

describe('connecting a repository', () => {
  it('an owner installs the App and comes back connected; once installed, only the sign-in is needed', async () => {
    const { owner, o } = await group();
    await control('next-install', { repos: [REPO] });
    const { started, back } = await connect(owner.agent, o.id, REPO, 'mtg_1');
    expect(new URL(started).pathname).toBe('/apps/concord-minutes/installations/new');
    expect(back.pathname).toBe(`/o/${o.id}/meetings/mtg_1`);
    expect(back.searchParams.get('github_minutes')).toBe(REPO);
    expect((await get<OntologyProject>('ontologies', o.id))!.issueRepos).toEqual([expect.objectContaining({ repo: REPO, repoId: expect.any(String), installationId: expect.any(String), linkedBy: owner.id })]);

    // Another ontology, same repository: GitHub has it installed already.
    const second = await group();
    const again = await connect(second.owner.agent, second.o.id);
    expect(new URL(again.started).pathname).toBe('/login/oauth/authorize');
    expect(again.back.searchParams.get('github_minutes')).toBe(REPO);
  });

  it('refuses an installation that may not write to issues, and a person who can only read the repository', async () => {
    const { owner, o } = await group();
    await control('next-install', { repos: ['example/no-issues'], permissions: { contents: 'read', metadata: 'read' } });
    const a = await connect(owner.agent, o.id, 'example/no-issues');
    expect(a.back.searchParams.get('github_minutes_error')).toBe('no-issues');
    await control('next-install', { repos: ['example/read-only'], readOnly: ['example/read-only'] });
    const b = await connect(owner.agent, o.id, 'example/read-only');
    expect(b.back.searchParams.get('github_minutes_error')).toBe('cant-triage');
    expect((await get<OntologyProject>('ontologies', o.id))!.issueRepos ?? []).toEqual([]);
  });

  it('only owners and stewards connect; editors see the list; others see nothing', async () => {
    const { owner, o, add } = await group();
    const editor = await add(['editor']);
    const contributor = await add(['contributor']);
    expect((await editor.agent.post(`/api/ontologies/${o.id}/issue-repos`).send({ repo: REPO })).status).toBe(403);
    expect((await contributor.agent.get(`/api/ontologies/${o.id}/issue-repos`)).status).toBe(403);
    expect((await editor.agent.get(`/api/ontologies/${o.id}/issue-repos`)).status).toBe(200);
    expect((await owner.agent.post(`/api/ontologies/${o.id}/issue-repos`).send({ repo: 'not a repo' })).status).toBe(400);
  });

  it('a state signed for someone else is refused', async () => {
    const { owner, o, add } = await group();
    const steward = await add(['steward']);
    await control('next-install', { repos: [REPO] });
    const started = await owner.agent.post(`/api/ontologies/${o.id}/issue-repos`).send({ repo: REPO }).expect(200);
    const back = new URL((await fetch(started.body.url, { redirect: 'manual' })).headers.get('location')!);
    const res = await steward.agent.get(`/api/github-minutes/setup?${back.searchParams}`).expect(303);
    expect(new URL(res.headers.location).searchParams.get('github_minutes_error')).toBe('someone-else');
  });
});

describe('preparing and posting', () => {
  async function ready() {
    const g = await group();
    await control('next-install', { repos: [REPO] });
    expect((await connect(g.owner.agent, g.o.id)).back.searchParams.get('github_minutes')).toBe(REPO);
    const m = await meeting(g.owner.agent, g.o.id);
    const prepared = (await g.owner.agent.post(`/api/meetings/${m.id}/issue-comments/prepare`).expect(200)).body as Meeting;
    return { ...g, m: prepared };
  }
  const ours = async (m: Meeting, number: number) => (await stubComments()).filter((x) => x.number === number && x.body.includes(m.id));

  it('drafts a comment per issue, with what the minutes marked and a summary marked as drafted by AI', async () => {
    const { m } = await ready();
    expect(m.issueComments!.map((d) => d.number)).toEqual([12, 15, 16]);
    const d = draft(m, 12);
    expect(d.status).toBe('draft');
    expect(d.body.startsWith(d.base)).toBe(true);
    expect(d.base).toMatch(/Resolved: berth length is recorded in metres/);
    // The offline stand-in's summary, said as drafted by AI.
    expect(d.summary).toMatch(/^Discussed by \d+ (people|person) over \d+ lines?\./);
    expect(d.body).toContain(`**Summary of the discussion** (drafted by AI): ${d.summary}`);
    expect(d.ai).toBeTruthy();
  });

  it('posts one comment with the approver, a link back and Concord’s mark, with a token for that repository’s issues only, and never twice', async () => {
    const { owner, m } = await ready();
    const d = draft(m, 12);
    const r0 = await post(owner.agent, m, 12);
    expect(r0.status, r0.text).toBe(200);
    const p = draft(r0.body, 12);
    expect(p.status).toBe('posted');
    expect(p.posted!.url).toMatch(/issues\/12#issuecomment-/);
    const [c] = await ours(m, 12);
    expect(c.body).toContain(d.base);
    expect(c.body).toMatch(/approved by Harbour person/);
    expect(c.body).toContain(`<!-- concord-minutes ${m.id} -->`);
    expect(c.body).toMatch(/\(drafted by AI, checked by Harbour person/);
    const asked = ((await (await fetch(`${base}/__app`)).json()) as { tokenRequests: { repoIds: string[]; permissions: Record<string, string> }[] }).tokenRequests.at(-1)!;
    expect(asked.permissions).toEqual({ issues: 'write' });
    expect(asked.repoIds).toHaveLength(1);
    expect((await post(owner.agent, r0.body, 12)).status).toBe(409);
    expect(await ours(m, 12)).toHaveLength(1);
  });

  it('two presses at once post it once', async () => {
    const { owner, m } = await ready();
    const [a, b] = await Promise.all([post(owner.agent, m, 12), post(owner.agent, m, 12)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await ours(m, 12)).toHaveLength(1);
  });

  it('refuses to post text other than what the person was shown, or without saying which version they saw', async () => {
    const { owner, m } = await ready();
    expect((await post(owner.agent, m, 12, { shown: 'Something else' })).status).toBe(409);
    expect((await owner.agent.post(at(m.id, 12, '/post')).send({ shown: draft(m, 12).body })).status).toBe(400);
    expect((await owner.agent.post(at(m.id, 12, '/post')).send({ rev: draft(m, 12).rev })).status).toBe(400);
    expect(await ours(m, 12)).toHaveLength(0);
  });

  it('posts the edited text, refuses a stale edit, and an empty edit goes back to the minutes', async () => {
    const { owner, m } = await ready();
    const d = draft(m, 15);
    expect((await owner.agent.put(at(m.id, 15)).send({ body: 'Old', rev: d.rev + 5 })).status).toBe(409);
    const edited = draft((await owner.agent.put(at(m.id, 15)).send({ body: 'We will reopen the fuel dock question in January.', rev: d.rev }).expect(200)).body, 15);
    expect(edited.edited).toBeTruthy();
    const reset = draft((await owner.agent.put(at(m.id, 15)).send({ body: '', rev: edited.rev }).expect(200)).body, 15);
    expect(reset.edited).toBeUndefined();
    expect(reset.body).toBe(d.body);
    const again = (await owner.agent.put(at(m.id, 15)).send({ body: 'Back in January.', rev: reset.rev }).expect(200)).body as Meeting;
    await post(owner.agent, again, 15).expect(200);
    const [c] = await ours(m, 15);
    expect(c.body.startsWith('Back in January.')).toBe(true);
    // The edit dropped the AI summary's heading, but the comment still says AI drafted part of it.
    expect(c.body).toMatch(/_Part of this comment was drafted by AI and checked by Harbour person/);
  });

  it('takes the AI summary out when asked, and says so only while it is there', async () => {
    const { owner, m } = await ready();
    const d = draft(m, 16);
    const out = draft((await owner.agent.put(at(m.id, 16)).send({ rev: d.rev, removeSummary: true }).expect(200)).body, 16);
    expect(out.summary).toBeUndefined();
    expect(out.ai).toBeUndefined();
    expect(out.body).toBe(out.base);
    // An edited summary can't be taken out by Concord: the person does it by hand.
    const e = draft(m, 15);
    const edited = draft((await owner.agent.put(at(m.id, 15)).send({ body: e.body.replace('Discussed', 'Talked about'), rev: e.rev }).expect(200)).body, 15);
    expect((await owner.agent.put(at(m.id, 15)).send({ rev: edited.rev, removeSummary: true })).status).toBe(409);
  });

  it('neutralises an unclosed HTML comment and mentions in names', async () => {
    const { owner, m } = await ready();
    const d = draft(m, 12);
    const saved = (await owner.agent.put(at(m.id, 12)).send({ body: 'Look here <!-- and then nothing', rev: d.rev }).expect(200)).body as Meeting;
    await post(owner.agent, saved, 12).expect(200);
    const [c] = await ours(m, 12);
    expect(c.body).toContain('Look here &lt;!-- and then nothing');
    expect(c.body.match(/<!--/g)).toHaveLength(1);
  });

  it('a post GitHub didn’t answer is “may be posted”: never posted again by itself, found by its mark, or posted again on request', async () => {
    const { owner, m } = await ready();
    // Other people's older comments fill more than a page: Concord looks only from just before its own post.
    await control('others-comments', { repo: REPO, number: 12, count: 150, before: 60 * 60_000 });
    await control('next-comment', { fail: 502, create: true });
    expect((await post(owner.agent, m, 12)).status).toBe(502);
    let now = await reread(owner.agent, m);
    expect(draft(now, 12).status).toBe('uncertain');
    expect((await post(owner.agent, now, 12)).status).toBe(409);
    expect((await owner.agent.put(at(m.id, 12)).send({ body: 'x', rev: draft(now, 12).rev })).status).toBe(409);
    const { found, complete } = (await owner.agent.get(at(m.id, 12, '/candidates')).expect(200)).body as { found: { id: string }[]; complete: boolean };
    expect(found).toHaveLength(1);
    expect(complete).toBe(true);
    const queries = ((await (await fetch(`${base}/__app`)).json()) as { commentQueries: string[] }).commentQueries;
    expect(queries.at(-1)).toMatch(/since=/);
    now = (await owner.agent.post(at(m.id, 12, '/found')).send({ commentId: found[0].id, rev: draft(now, 12).rev }).expect(200)).body;
    expect(draft(now, 12).status).toBe('posted');
    expect(await ours(m, 12)).toHaveLength(1);

    // Another that never reached GitHub: the person says it isn't there, and it is posted.
    await control('next-comment', { fail: 503 });
    await post(owner.agent, now, 15);
    now = await reread(owner.agent, m);
    expect(draft(now, 15).status).toBe('uncertain');
    now = (await post(owner.agent, now, 15, { again: true }).expect(200)).body;
    expect(draft(now, 15).status).toBe('posted');
  });

  it('a claim that lapsed (the server stopped mid-post) is “may be posted”, and a lapsed update stays posted', async () => {
    const { owner, m } = await ready();
    const stored = (await get<Meeting>('meetings', m.id))!;
    const lapsed = { token: 'gone', until: Date.now() - 1000 };
    stored.issueComments = stored.issueComments!.map((d) =>
      d.number === 12 ? { ...d, status: 'posting' as const, postClaim: lapsed } : d.number === 15 ? { ...d, status: 'posting' as const, postClaim: lapsed, posted: { commentId: '1', url: 'https://github.com/x', at: '2026-12-01T00:00:00Z', by: owner.id, bodyHash: '', baseHash: '' } } : d,
    );
    await put('meetings', stored, stored.ontologyId);
    const now = await reread(owner.agent, m);
    expect(draft(now, 12)).toMatchObject({ status: 'uncertain' });
    expect(draft(now, 12).postClaim).toBeUndefined();
    expect(draft(now, 15).status).toBe('posted');
    // Never posted by itself; only when the person says it isn't there.
    expect((await post(owner.agent, now, 12)).status).toBe(409);
    expect((await post(owner.agent, now, 12, { again: true })).status).toBe(200);
    expect(await ours(m, 12)).toHaveLength(1);
  });

  it('a comment GitHub refused can be posted again; a pull request is refused before posting', async () => {
    const { owner, m } = await ready();
    await control('next-comment', { fail: 422 });
    expect((await post(owner.agent, m, 12)).status).toBe(409);
    let now = await reread(owner.agent, m);
    expect(draft(now, 12).status).toBe('failed');
    now = (await post(owner.agent, now, 12).expect(200)).body;
    expect(draft(now, 12).status).toBe('posted');

    await control('issue', { repo: REPO, number: 16, pull_request: true });
    const pr = await post(owner.agent, now, 16);
    expect(pr.status).toBe(409);
    expect(pr.body.error ?? pr.text).toMatch(/pull request/);
    await control('issue', { repo: REPO, number: 16 });
    expect(await ours(m, 16)).toHaveLength(0);
  });

  it('GitHub asking to slow down isn’t “may be posted”: nothing was sent, and the repository waits', async () => {
    const { owner, m } = await ready();
    await control('next-comment', { fail: 403, rateLimit: true });
    expect((await post(owner.agent, m, 12)).status).toBe(429);
    let now = await reread(owner.agent, m);
    expect(draft(now, 12).status).toBe('failed');
    // Paused: the next is refused without asking GitHub.
    const again = await post(owner.agent, now, 12);
    expect(again.status).toBe(429);
    expect(again.body.error ?? again.text).toMatch(/slow down/);
    expect(await ours(m, 12)).toHaveLength(0);
    // The connection isn't lost for it.
    const p = (await get<OntologyProject>('ontologies', m.ontologyId))!;
    expect(p.issueRepos![0].lost).toBeUndefined();
    // Once the pause is over, it goes.
    await put('kv', { id: `icrate:${p.issueRepos![0].repoId}`, at: [] });
    now = await reread(owner.agent, m);
    await post(owner.agent, now, 12).expect(200);
  });

  it('stops at 30 comments an hour on a repository', async () => {
    const { owner, m } = await ready();
    const p = (await get<OntologyProject>('ontologies', m.ontologyId))!;
    const id = `icrate:${p.issueRepos![0].repoId}`;
    await put('kv', { id, at: Array.from({ length: 30 }, (_, i) => Date.now() - 60_000 - i) });
    const res = await post(owner.agent, m, 12);
    expect(res.status).toBe(429);
    expect(draft(await reread(owner.agent, m), 12).status).toBe('failed');
    await put('kv', { id, at: [] });
  });

  it('the App taken off the repository marks the connection lost', async () => {
    const { owner, o, m } = await ready();
    await control('uninstall', { repo: REPO });
    const res = await post(owner.agent, m, 12);
    expect(res.status).toBe(409);
    expect(res.body.error ?? res.text).toMatch(/can no longer post/);
    const repos = (await owner.agent.get(`/api/ontologies/${o.id}/issue-repos`).expect(200)).body as { lost?: string }[];
    expect(repos[0].lost).toBeTruthy();
    // Put back for the tests after this one.
    await control('next-install', { repos: [REPO] });
    await fetch(`${base}/apps/concord-minutes/installations/new`, { redirect: 'manual' });
  });

  it('a comment deleted on GitHub becomes a draft again when updated; the minutes changing offers an update', async () => {
    const { owner, m } = await ready();
    let now = (await post(owner.agent, m, 12).expect(200)).body as Meeting;
    // The published minutes move: the comment's link changes.
    await owner.agent.put(`/api/meetings/${m.id}/minutes-link`).send({ url: 'https://www.w3.org/2026/12/09-hdcg-minutes-final.html' }).expect(200);
    now = await reread(owner.agent, m);
    expect(draft(now, 12).minutesChanged).toBe(true);
    now = (await update(owner.agent, now, 12).expect(200)).body;
    const [c] = await ours(m, 12);
    expect(c.body).toContain('09-hdcg-minutes-final.html');
    expect(draft(now, 12).minutesChanged).toBeUndefined();

    await control('delete-comment', { id: c.id });
    now = (await update(owner.agent, now, 12).expect(200)).body;
    expect(draft(now, 12).status).toBe('draft');
  });

  it('a failed update keeps offering the update; a “may be posted” comment is sent again as it was, whatever the minutes say now', async () => {
    const { owner, add, m } = await ready();
    let now = (await post(owner.agent, m, 12).expect(200)).body as Meeting;
    await owner.agent.put(`/api/meetings/${m.id}/minutes-link`).send({ url: 'https://www.w3.org/2026/12/09-hdcg-minutes-v2.html' }).expect(200);
    now = await reread(owner.agent, m);
    await control('next-comment', { fail: 502 });
    expect((await update(owner.agent, now, 12)).status).toBe(502);
    now = await reread(owner.agent, m);
    expect(draft(now, 12)).toMatchObject({ status: 'posted', minutesChanged: true });

    // Uncertain, then the minutes move again: "post it again" sends what was tried the first time.
    await control('next-comment', { fail: 502 });
    expect((await post(owner.agent, now, 15)).status).toBe(502);
    await owner.agent.put(`/api/meetings/${m.id}/minutes-link`).send({ url: 'https://www.w3.org/2026/12/09-hdcg-minutes-v3.html' }).expect(200);
    now = await reread(owner.agent, m);
    expect(draft(now, 15).status).toBe('uncertain');
    await post(owner.agent, now, 15, { again: true }).expect(200);
    expect((await ours(m, 15))[0].body).toContain('09-hdcg-minutes-v2.html');

    // A lapsed update still shows the posted link to the rest of the group.
    const member = await add(['reviewer']);
    const stored = (await get<Meeting>('meetings', m.id))!;
    stored.issueComments = stored.issueComments!.map((d) => (d.number === 12 ? { ...d, status: 'posting' as const, postClaim: { token: 'gone', until: Date.now() - 1000 } } : d));
    await put('meetings', stored, stored.ontologyId);
    const seen = (await member.agent.get(`/api/meetings/${m.id}`).expect(200)).body as Meeting;
    expect(seen.issueComments!.map((d) => d.number).sort()).toEqual([12, 15]);
    // So does one whose update is still with GitHub (it used to vanish while "posting").
    stored.issueComments = stored.issueComments!.map((d) => (d.number === 12 ? { ...d, postClaim: { token: 'live', until: Date.now() + 60_000 } } : d));
    await put('meetings', stored, stored.ontologyId);
    const during = (await member.agent.get(`/api/meetings/${m.id}`).expect(200)).body as Meeting;
    expect(during.issueComments!.map((d) => d.number).sort()).toEqual([12, 15]);
    expect(draft(during, 12).posted?.url).toBeTruthy();
  });

  // Used to save summaries drafted from lines that were taken out while the model was writing.
  it('Prepare refuses, and saves nothing, when the transcript changes while the summaries are being written', async () => {
    const { owner, o } = await group();
    const m = await meeting(owner.agent, o.id);
    const real = llm.json.bind(llm);
    const spy = vi.spyOn(llm, 'json').mockImplementationOnce(async (req) => {
      const stored = (await get<Meeting>('meetings', m.id))!;
      await put('meetings', { ...stored, transcript: stored.transcript.slice(0, -1) }, stored.ontologyId);
      return await real(req);
    });
    try {
      const res = await owner.agent.post(`/api/meetings/${m.id}/issue-comments/prepare`);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/Press Prepare comments again/);
      expect((await get<Meeting>('meetings', m.id))!.issueComments ?? []).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(((await owner.agent.post(`/api/meetings/${m.id}/issue-comments/prepare`).expect(200)).body as Meeting).issueComments!.length).toBe(3);
  });

  it('a line taken out of the transcript drops the summary drafted from it, and flags an edited draft', async () => {
    const { owner, m } = await ready();
    const e = draft(m, 15);
    await owner.agent.put(at(m.id, 15)).send({ body: 'Kept by hand.', rev: e.rev }).expect(200);
    const i = m.transcript.findIndex((l) => !l.mark);
    await owner.agent.patch(`/api/meetings/${m.id}`).send({ lines: [{ index: i, was: m.transcript[i].text, remove: true }], keepUseCases: true }).expect(200);
    const now = (await get<Meeting>('meetings', m.id))!;
    expect(now.issueComments!.map((d) => d.number)).toEqual([15]);
    expect(draft(now, 15).transcriptChanged).toBe(true);
  });

  it('others in the group see only what was posted and where; they can’t prepare, edit, post or connect', async () => {
    const { owner, o, add, m } = await ready();
    // A reviewer is in the group (contributors don't see its calls).
    const member = await add(['reviewer']);
    await post(owner.agent, m, 12).expect(200);
    const seen = (await member.agent.get(`/api/meetings/${m.id}`).expect(200)).body as Meeting;
    expect(seen.issueComments).toEqual([expect.objectContaining({ number: 12, status: 'posted', body: '', posted: expect.objectContaining({ url: expect.stringMatching(/issuecomment/) }) })]);
    expect((seen.issueComments![0] as IssueCommentDraft).posted!.by).toBe('');
    for (const [method, path] of [
      ['post', `/api/meetings/${m.id}/issue-comments/prepare`],
      ['put', at(m.id, 15)],
      ['post', at(m.id, 15, '/post')],
      ['post', at(m.id, 15, '/found')],
      ['get', at(m.id, 15, '/candidates')],
      ['get', `/api/ontologies/${o.id}/issue-repos`],
      ['post', `/api/ontologies/${o.id}/issue-repos`],
    ] as const)
      expect((await member.agent[method](path).send({ body: 'x', rev: 1, shown: 'x', repo: REPO })).status, path).toBe(403);
    // Nor do they learn where comments go from the ontology itself.
    expect((await member.agent.get(`/api/ontologies/${o.id}`).expect(200)).body.issueRepos).toBeUndefined();
  });

  it('owners and stewards disconnect; editors can’t', async () => {
    const { owner, o, add } = await ready();
    const editor = await add(['editor']);
    const [r] = (await owner.agent.get(`/api/ontologies/${o.id}/issue-repos`).expect(200)).body as { repoId: string }[];
    expect((await editor.agent.delete(`/api/ontologies/${o.id}/issue-repos/${r.repoId}`)).status).toBe(403);
    await owner.agent.delete(`/api/ontologies/${o.id}/issue-repos/${r.repoId}`).expect(200);
    expect((await owner.agent.get(`/api/ontologies/${o.id}/issue-repos`).expect(200)).body).toEqual([]);
  });

  it('a repository nobody connected can’t be posted on', async () => {
    const { owner, o } = await group();
    const m = await meeting(owner.agent, o.id);
    const prepared = (await owner.agent.post(`/api/meetings/${m.id}/issue-comments/prepare`).expect(200)).body as Meeting;
    const res = await post(owner.agent, prepared, 12);
    expect(res.status).toBe(409);
    expect(res.body.error ?? res.text).toMatch(/isn’t connected/);
  });
});

describe('who may connect', () => {
  it('a forged or tampered state is refused', async () => {
    const { owner, o } = await group();
    await control('next-install', { repos: [REPO] });
    const started = await owner.agent.post(`/api/ontologies/${o.id}/issue-repos`).send({ repo: REPO }).expect(200);
    const back = new URL((await fetch(started.body.url, { redirect: 'manual' })).headers.get('location')!);
    const state = back.searchParams.get('state')!;
    const [body, mac] = state.split('.');
    const forged = `${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), r: 'example/other' })).toString('base64url')}.${mac}`;
    back.searchParams.set('state', forged);
    expect((await owner.agent.get(`/api/github-minutes/setup?${back.searchParams}`)).status).toBe(400);
  });

  it('a simulated persona and the demo ontology can’t connect', async () => {
    const agent = request.agent(app);
    const personas = (await agent.get('/api/personas').expect(200)).body as { id: string; name: string }[];
    const priya = personas.find((p) => /Priya/.test(p.name))!;
    await agent.post('/api/auth/demo').send({ userId: priya.id }).expect(200);
    const demo = ((await agent.get('/api/ontologies').expect(200)).body as { id: string; demo?: boolean }[]).find((x) => x.demo)!;
    expect((await agent.post(`/api/ontologies/${demo.id}/issue-repos`).send({ repo: REPO })).status).toBe(403);
  });
});

describe('switched off', () => {
  it('answers 404 everywhere and says it is off', async () => {
    const { owner, o } = await group();
    const m = await meeting(owner.agent, o.id);
    process.env.MINUTES_COMMENTS = '';
    try {
      expect((await owner.agent.get('/api/github-minutes').expect(200)).body).toEqual({ enabled: false });
      for (const [method, path] of [
        ['post', `/api/meetings/${m.id}/issue-comments/prepare`],
        ['put', at(m.id, 12)],
        ['post', at(m.id, 12, '/post')],
        ['post', at(m.id, 12, '/update')],
        ['post', at(m.id, 12, '/found')],
        ['get', at(m.id, 12, '/candidates')],
        ['get', `/api/ontologies/${o.id}/issue-repos`],
        ['post', `/api/ontologies/${o.id}/issue-repos`],
        ['delete', `/api/ontologies/${o.id}/issue-repos/1`],
        ['get', '/api/github-minutes/setup?state=x'],
      ] as const)
        expect((await owner.agent[method](path).send({ rev: 1, shown: 'x', repo: REPO })).status, path).toBe(404);
    } finally {
      process.env.MINUTES_COMMENTS = 'on';
    }
  });
});
