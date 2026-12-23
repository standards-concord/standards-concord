import { randomUUID } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { OntologyProject, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { get, list, openDb, put } from '../src/db.js';
import { addReview, createChangeRequest, getCR, merge } from '../src/services/changeRequests.js';
import { acceptInvite, createInvite } from '../src/services/invites.js';
import { createProject, setRoles, updateProject } from '../src/services/ontologies.js';
import { draftRelease, publishRelease } from '../src/services/releases.js';
import { createUseCase, publishAnonymised, proposeAnonymised, withdrawUseCase } from '../src/services/useCases.js';
import { createSession, createUser, logActivity } from '../src/services/users.js';
import { zip } from '../src/zip.js';

/**
 * A group's record (use cases, changes, votes, decisions) lived only in the server's database: when it was down, or
 * gone, so was the group's work. "Download everything" gives it as one zip, which must say no more than the person
 * downloading may already see, and be safe for them to pass on.
 */

/** Reads a zip the way a tool does: from the directory at its end, checking each file's sizes and checksum. */
function unzip(buf: Buffer): Record<string, string> {
  const end = buf.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  const out: Record<string, string> = {};
  let at = buf.readUInt32LE(end + 16);
  for (let n = buf.readUInt16LE(end + 10); n > 0; n--) {
    expect(buf.readUInt32LE(at)).toBe(0x02014b50);
    const [method, crc, size, full, nameLength, local] = [buf.readUInt16LE(at + 10), buf.readUInt32LE(at + 16), buf.readUInt32LE(at + 20), buf.readUInt32LE(at + 24), buf.readUInt16LE(at + 28), buf.readUInt32LE(at + 42)];
    const name = buf.subarray(at + 46, at + 46 + nameLength).toString();
    expect(buf.readUInt32LE(local)).toBe(0x04034b50);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    const body = method === 8 ? inflateRawSync(data) : data;
    expect(body.length).toBe(full);
    expect(crc32(body)).toBe(crc);
    out[name] = body.toString();
    at += 46 + nameLength;
  }
  return out;
}

const app = createApp();
const person = (name: string) => createUser({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@mail.example`, provider: 'github', subject: randomUUID() });
const cookie = async (u: User) => `concord_session=${await createSession(u.id, 'github')}`;
const fetchRecord = async (u: User | undefined, id: string) =>
  await request(app).get(`/api/ontologies/${id}/record.zip`).set('Cookie', u ? await cookie(u) : '').buffer(true).parse((res, done) => {
    const parts: Buffer[] = [];
    res.on('data', (d: Buffer) => parts.push(d));
    res.on('end', () => done(null, Buffer.concat(parts)));
  });
async function recordOf(u: User) {
  const res = await fetchRecord(u, project.id);
  expect(res.status).toBe(200);
  const files = unzip(res.body as Buffer);
  return { files, all: Object.values(files).join('\n'), data: (name: string) => JSON.parse(files[`record/${name}.json`]) };
}

let project: OntologyProject;
let owner: User, member: User, contributor: User, outsider: User;
let secretOfInvite: string;
let hashes: string[];

beforeAll(async () => {
  await openDb();
  [owner, member, contributor, outsider] = [await person('Olive Owner'), await person('Max Member'), await person('Cora Contributor'), await person('Otis Outsider')];
  project = await createProject({ title: 'Kept standard', description: 'What a group keeps.', prefix: 'kept', governanceTemplate: 'steward-led' }, owner);
  project.governance.automation.autoDraftRelease = false;
  for (const rule of [...Object.values(project.governance.changes), ...Object.values(project.governance.releases)]) Object.assign(rule, { minApprovals: 1, reviewPeriodDays: 0, autoMerge: false, lazyConsensus: false, selfApproval: true, vote: undefined });
  await updateProject(project);
  await setRoles(project.id, contributor.id, ['contributor']);
  const { link } = await createInvite(project.id, owner, { roles: ['member', 'reviewer'], note: 'For Max' });
  secretOfInvite = link.split('/join/')[1];
  await acceptInvite(secretOfInvite, member);
  hashes = (await list<{ hash: string }>('invites', project.id)).map((i) => i.hash);

  const useCase = (u: User, name: string, visibility: 'public' | 'group' | 'private') => createUseCase(project, u, { source: 'form', status: 'triage', visibility, sections: { name, goal: `${name} goal` } });
  const open = await useCase(member, 'OPEN-CASE', 'public');
  await useCase(member, 'GROUP-CASE', 'group');
  await useCase(member, 'MEMBERS-PRIVATE-CASE', 'private');
  const gone = await useCase(contributor, 'WITHDRAWN-CASE', 'public');
  const original = await useCase(contributor, 'CONTRIBUTORS-PRIVATE-CASE', 'private');
  await proposeAnonymised(original, contributor);
  const { published: anonymous } = await publishAnonymised(original, contributor, { sections: { name: 'ANONYMOUS-CASE', goal: 'Somebody needs this.' }, competencyQuestions: [], terms: [], changes: [], warnings: [] });

  const change = async (title: string, localName: string, useCaseId: string) =>
    createChangeRequest(project, owner, { title, description: `${title} because.`, kind: 'feature', origin: { type: 'chat', useCaseId }, submit: true, ops: [{ op: 'addClass', localName, label: localName.toLowerCase(), definition: `What the group calls a ${localName}.` }] });
  const kept = await change('OPEN-CHANGE', 'Kept', open.id);
  await addReview(await getCR(kept.id), member, 'approve', 'REVIEW-WORDS');
  await addReview(await getCR(kept.id), owner, 'approve');
  expect((await merge(await getCR(kept.id), owner)).status).toBe('merged');
  await change('CHANGE-FROM-WITHDRAWN', 'Vanished', gone.id);
  const draft = await draftRelease((await get<OntologyProject>('ontologies', project.id))!, owner);
  expect((await publishRelease(draft, owner)).status).toBe('published');
  await withdrawUseCase(gone, contributor);
  await logActivity({ ontologyId: project.id, actorId: contributor.id, type: 'usecase.updated', message: 'touched the anonymous one', link: `/o/${project.id}/use-cases/${anonymous.id}` });
}, 120_000);

describe('downloading a group’s record', () => {
  it('is for people with a role in the ontology', async () => {
    expect((await fetchRecord(undefined, project.id)).status).toBe(401);
    expect((await fetchRecord(outsider, project.id)).status).toBe(403);
    expect((await fetchRecord(contributor, project.id)).status).toBe(200);
  });

  it('holds the ontology, its releases and the whole record', async () => {
    const res = await fetchRecord(owner, project.id);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="kept-standard-record-\d{4}-\d\d-\d\d\.zip"$/);
    const { files, data } = await recordOf(owner);
    expect(files['ontology.ttl']).toContain('Kept');
    const version = Object.keys(files).map((f) => /^releases\/([^/]+)\/ontology\.ttl$/.exec(f)?.[1]).find(Boolean)!;
    for (const f of ['ontology.jsonld', 'ontology.shacl.ttl', 'ontology.js', 'RELEASE_NOTES.md', 'index.html', 'SKILL.md', 'requirements.json']) expect(Object.keys(files)).toContain(`releases/${version}/${f}`);
    expect(files['README.md']).toContain(`releases/<version>/\`: each published version (${version})`);
    expect(data('policy').name).toBe(project.governance.name);
    expect(data('members').map((m: { name: string }) => m.name).sort()).toEqual(['Cora Contributor', 'Max Member', 'Olive Owner']);
    const cr = data('change-requests').find((c: { title: string }) => c.title === 'OPEN-CHANGE');
    expect(cr.ops).toHaveLength(1);
    expect(cr.timeline.length).toBeGreaterThan(0);
    expect(cr.reviews.map((r: { comment?: string }) => r.comment)).toContain('REVIEW-WORDS');
    expect(data('releases')[0]).toMatchObject({ version, status: 'published' });
    expect(data('requirement-documents')).toHaveLength(1);
    expect(files[`requirements/${version}.md`]).toContain('OPEN-CASE');
    expect(data('invitations')[0]).toMatchObject({ note: 'For Max', uses: 1 });
    expect(data('activity').length).toBeGreaterThan(3);
    expect(data('history')[0].commit).toMatch(/^[0-9a-f]{40}$/);
    expect(data('people')[member.id]).toBe('Max Member');
    expect(files['decisions.md']).toMatch(/### #1 OPEN-CHANGE[\s\S]*Approved by .*Max Member[\s\S]*> REVIEW-WORDS/);
  });

  it('shows each person only what they may see, and never anyone’s contact details or secrets', async () => {
    for (const viewer of [owner, member, contributor]) {
      const { all, files } = await recordOf(viewer);
      expect(all).toContain('OPEN-CASE');
      expect(all).toContain('ANONYMOUS-CASE');
      expect(all.includes('GROUP-CASE')).toBe(viewer !== contributor);
      // Private and withdrawn ones are their author's alone, apart from everything meant to be passed on.
      const shared = Object.entries(files).filter(([name]) => !name.startsWith('only-you/')).map(([, text]) => text).join('\n');
      for (const secret of ['MEMBERS-PRIVATE-CASE', 'CONTRIBUTORS-PRIVATE-CASE', 'WITHDRAWN-CASE', 'CHANGE-FROM-WITHDRAWN', 'Vanished']) expect(shared, `${viewer.name}: ${secret}`).not.toContain(secret);
      expect(files['only-you/use-cases.json']?.includes('MEMBERS-PRIVATE-CASE') ?? false).toBe(viewer === member);
      expect(files['only-you/use-cases.json']?.includes('WITHDRAWN-CASE') ?? false).toBe(viewer === contributor);
      for (const leak of ['@mail.example', secretOfInvite, ...hashes]) expect(all).not.toContain(leak);
      expect(all).not.toMatch(/"(email|hash|token|providers|transcriptUrl)":/);
      expect('record/invitations.json' in files).toBe(viewer === owner);
    }
  });

  it('never says who wrote an anonymous use case, even in its author’s own copy', async () => {
    const { data, files } = await recordOf(contributor);
    const anonymous = data('use-cases').find((u: { sections: { name: string } }) => u.sections.name === 'ANONYMOUS-CASE');
    expect(anonymous.authorId).toBe('anonymous');
    expect(anonymous).not.toHaveProperty('anonymisation');
    const about = data('activity').filter((a: { link?: string }) => a.link?.includes(anonymous.id));
    expect(about.length).toBeGreaterThan(0);
    for (const a of about) expect([a.actorId, a.actorName]).toEqual([undefined, undefined]);
    // The private original names the anonymous one, so it stays in the author's own folder.
    expect(files['only-you/use-cases.json']).toContain(anonymous.id);
  });

  it('keeps only the ontology’s own files of a release that waits for approval, and says so', async () => {
    const version = (await list<{ version: string }>('releases', project.id))[0].version;
    await put('kv', { id: `public-hold:${project.id}`, ontologyId: project.id, versions: [version], since: new Date().toISOString() } as never);
    const { files } = await recordOf(member);
    expect(files[`releases/${version}/ontology.ttl`]).toContain('Kept');
    for (const f of ['index.html', 'SKILL.md', 'requirements.json', 'RELEASE_NOTES.md']) expect(files).not.toHaveProperty([`releases/${version}/${f}`]);
    expect(files['README.md']).toContain(`waiting for a steward’s approval: ${version}`);
  });
});

it('refuses file names that could write outside the folder a zip is opened in', async () => {
  for (const name of ['../x', '/x', 'a//b', 'a\\b', '']) await expect(zip([{ name, body: 'x' }]).next()).rejects.toThrow(/Not a file name/);
});
