import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Meeting, OntologyProject, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { get, openDb } from '../src/db.js';
import { createProject, setRoles } from '../src/services/ontologies.js';
import { createSession, createUser } from '../src/services/users.js';

/**
 * W3C-style minutes through the API: what the scribe marked is kept on the meeting and comes first in the summary,
 * the analysis adds only what wasn't marked, and only whoever added the minutes (or runs calls) changes their link.
 */

const app = createApp();
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../e2e/fixtures/minutes');
const fixture = (name: string) => readFileSync(path.join(fixtures, name), 'utf8');
const person = (name: string) => createUser({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}.${randomUUID().slice(0, 4)}@mail.example`, provider: 'github', subject: randomUUID() });
let project: OntologyProject;
let owner: User, uploader: User, editor: User, member: User;
let server: http.Server;
let origin = '';

beforeAll(async () => {
  await openDb();
  [owner, uploader, editor, member] = [await person('Olive Owner'), await person('Una Uploader'), await person('Eda Editor'), await person('Mo Member')];
  project = await createProject({ title: 'Harbour', description: 'Harbour data.', prefix: 'hb', governanceTemplate: 'steward-led' }, owner);
  await setRoles(project.id, uploader.id, ['member']);
  await setRoles(project.id, member.id, ['member']);
  await setRoles(project.id, editor.id, ['editor']);
  server = http.createServer((req, res) => {
    if (req.url === '/hdcg-minutes.html') return void res.writeHead(200, { 'content-type': 'text/html' }).end(fixture('scribe.html'));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.MINUTES_IMPORT_TEST_ORIGIN = origin;
}, 120_000);
afterAll(() => {
  delete process.env.MINUTES_IMPORT_TEST_ORIGIN;
  server.close();
});

async function as(u: User | undefined, method: 'get' | 'post' | 'patch' | 'put', p: string, body?: object) {
  const r = request(app)[method](`/api${p}`).set('Cookie', u ? `concord_session=${await createSession(u.id, 'github')}` : '');
  return body ? await r.send(body) : await r;
}
async function analysed(id: string): Promise<Meeting> {
  for (let i = 0; i < 200; i++) {
    const m = (await get<Meeting>('meetings', id))!;
    if (m.analysis && m.status === 'analysed') return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('never analysed');
}

describe('uploading W3C-style minutes', () => {
  it('keeps what the scribe marked, first, and adds only what was said but not marked', async () => {
    const res = await as(uploader, 'post', `/ontologies/${project.id}/meetings/upload`, { transcript: fixture('rrsagent.txt') });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const m = await analysed(res.body.id);
    // The title and date come from the minutes when nobody gave them.
    expect(m.title).toBe('Harbour Data CG call');
    expect(m.heldOn).toBe('2026-12-09');
    expect(m.source).toBe('upload');
    expect(m.minutes?.chairs).toEqual(['Ada Quill']);
    expect(m.transcript.filter((l) => l.mark).length).toBeGreaterThan(5);
    const a = m.analysis!;
    expect(a.fromMinutes).toEqual({ decisions: 1, actions: 2 });
    expect(a.decisions[0]).toBe('berth length is recorded in metres');
    // The offline reading finds the unmarked agreement, and doesn't repeat the marked one.
    expect(a.decisions.slice(1).join('\n')).toMatch(/agreed to record lengths in metres/);
    expect(a.decisions.filter((d) => /recorded in metres/i.test(d))).toHaveLength(1);
    expect(a.actions![0]).toEqual({ action: 'Chloé to write the conversion guide for old records', owner: 'Chloé' });
  });

  it('reads ordinary minutes as before', async () => {
    const res = await as(uploader, 'post', `/ontologies/${project.id}/meetings/upload`, { title: 'Plain', transcript: fixture('plain-minutes.txt') });
    const m = await analysed(res.body.id);
    expect(m.minutes).toBeUndefined();
    expect(m.analysis!.fromMinutes).toBeUndefined();
    expect(m.transcript.some((l) => l.mark)).toBe(false);
  });

  it('works the marks out again when a marked line is taken out', async () => {
    const res = await as(uploader, 'post', `/ontologies/${project.id}/meetings/upload`, { transcript: fixture('rrsagent.txt') });
    const m = await analysed(res.body.id);
    const index = m.transcript.findIndex((l) => l.mark === 'decision');
    const edit = await as(uploader, 'patch', `/meetings/${m.id}`, { lines: [{ index, was: m.transcript[index].text, remove: true }] });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    const again = await analysed(m.id);
    expect(again.minutes!.decisions).toEqual([]);
    expect(again.analysis!.fromMinutes!.decisions).toBe(0);
    expect(again.minutes!.actions[0].line).toBe(again.transcript.findIndex((l) => l.mark === 'action'));
  });
});

describe('adding minutes by link', () => {
  it('fetches them, and dates and names the meeting from them', async () => {
    const res = await as(member, 'post', `/ontologies/${project.id}/meetings/import`, { url: `${origin}/hdcg-minutes.html` });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const m = await analysed(res.body.id);
    expect(m.title).toBe('Harbour Data CG call');
    expect(m.heldOn).toBe('2026-12-09');
    expect(m.minutes?.format).toBe('scribe-html');
    expect(m.minutes?.sourceUrl).toBe(`${origin}/hdcg-minutes.html`);
    // The minutes' own persistent address is the one to cite.
    expect(m.minutes?.minutesUrl).toBe('https://example.github.io/harbour-vocab/meetings/meeting-2026-12-09');
  });

  it('refuses other addresses, and people who aren’t signed in', async () => {
    const bad = await as(member, 'post', `/ontologies/${project.id}/meetings/import`, { url: 'https://example.org/minutes.html' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/Concord can read minutes from w3.org/);
    expect((await as(undefined, 'post', `/ontologies/${project.id}/meetings/import`, { url: `${origin}/hdcg-minutes.html` })).status).toBe(401);
  });

  it('stops one person after 20 an hour', async () => {
    const busy = await person('Bea Busy');
    await setRoles(project.id, busy.id, ['member']);
    const tries = [];
    for (let i = 0; i < 21; i++) tries.push((await as(busy, 'post', `/ontologies/${project.id}/meetings/import`, { url: 'https://example.org/minutes.html' })).status);
    expect(tries.slice(0, 20).every((s) => s === 400)).toBe(true);
    expect(tries[20]).toBe(429);
  });
});

describe('the link to the published minutes', () => {
  it('is changed by whoever added the minutes and by people who run calls, nobody else', async () => {
    const res = await as(uploader, 'post', `/ontologies/${project.id}/meetings/upload`, { transcript: fixture('scribe-text.txt') });
    const m = await analysed(res.body.id);
    const url = 'https://www.w3.org/2026/12/09-hdcg-minutes.html';
    expect((await as(member, 'put', `/meetings/${m.id}/minutes-link`, { url })).status).toBe(403);
    const mine = await as(uploader, 'put', `/meetings/${m.id}/minutes-link`, { url });
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(mine.body.minutes.minutesUrl).toBe(url);
    const theirs = await as(editor, 'put', `/meetings/${m.id}/minutes-link`, { url: '' });
    expect(theirs.status).toBe(200);
    expect(theirs.body.minutes.minutesUrl).toBeUndefined();
    expect((await as(uploader, 'put', `/meetings/${m.id}/minutes-link`, { url: 'javascript:alert(1)' })).status).toBe(400);
  });
});
