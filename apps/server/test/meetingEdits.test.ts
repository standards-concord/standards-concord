// AUTHORED-BY Claude Opus 5.6
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ActivityItem, Meeting, OntologyProject, UseCase, User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { get, list, openDb, put } from '../src/db.js';
import { createChangeRequest } from '../src/services/changeRequests.js';
import { heuristicAnalysis, listMeetings, parseTranscript } from '../src/services/meetings.js';
import { createProject, setRoles } from '../src/services/ontologies.js';
import { decisionsMarkdown } from '../src/services/record.js';
import { generateRequirements, renderMarkdown } from '../src/services/requirements.js';
import { createUseCase, useCasesQuoting } from '../src/services/useCases.js';
import { createSession, createUser } from '../src/services/users.js';

/**
 * What the browser can't show about putting a meeting right (e2e/meeting-minutes.spec.ts drives the pages): that a
 * removed line is gone from everything stored or answered, who may ask for it, and how each kind of file is read.
 */

const app = createApp();
const person = (name: string) => createUser({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@mail.example`, provider: 'github', subject: randomUUID() });
let project: OntologyProject;
let owner: User, uploader: User, speaker: User, outsider: User;

beforeAll(async () => {
  await openDb();
  [owner, uploader, speaker, outsider] = [await person('Olive Owner'), await person('Una Uploader'), await person('Sam Speaker'), await person('Otis Outsider')];
  project = await createProject({ title: 'Berths', description: 'Harbour berths.', prefix: 'berth', governanceTemplate: 'steward-led' }, owner);
  for (const u of [uploader, speaker]) await setRoles(project.id, u.id, ['member']);
}, 120_000);

async function as(u: User | undefined, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) {
  const r = request(app)[method](`/api${path}`).set('Cookie', u ? `concord_session=${await createSession(u.id, 'github')}` : '');
  return body ? await r.send(body) : await r;
}

const CALL = `Sam Speaker: Which berths near the fuel dock are free tomorrow morning?
Una Uploader: Harbour masters keep that in a shared spreadsheet.
Sam Speaker: Quayside Holdings pays 4,200 a month under the table for theirs.
Una Uploader: We agree that a berth has a maximum length.`;
const SECRET = /Quayside|4,200|under the table/i;

async function upload(title = `Harbour call ${randomUUID().slice(0, 6)}`, text = CALL, extra: object = {}) {
  const res = await as(uploader, 'post', `/ontologies/${project.id}/meetings/upload`, { title, transcript: text, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return await analysed(res.body.id);
}
/** Waits for the summary to be written (again): it is made after the answer is sent. */
async function analysed(id: string): Promise<Meeting> {
  for (let i = 0; i < 200; i++) {
    const m = (await get<Meeting>('meetings', id))!;
    if (m.analysis) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('never analysed');
}
/** A shared use case that draws on the confidential line, and a change drafted from it. */
async function madeFrom(m: Meeting, by = uploader) {
  const u = await createUseCase(project, by, {
    source: 'meeting', sourceRef: m.id, sourceLines: [2], quotes: [{ name: 'Sam Speaker', userId: speaker.id }], status: 'accepted', visibility: 'public',
    sections: { name: 'Who pays for a berth', goal: 'See that Quayside Holdings pays 4,200', notes: `From the call “${m.title}”.` },
    terms: [{ label: 'Berth', kind: 'class', evidence: ['Quayside Holdings pays 4,200 a month under the table for theirs.', 'a berth has a maximum length'] }],
  });
  const cr = await createChangeRequest(project, owner, { title: 'Quayside berth fees', description: 'Because.', kind: 'feature', origin: { type: 'chat', useCaseId: u.id }, submit: true, ops: [{ op: 'addClass', localName: `Fee${randomUUID().slice(0, 6)}`, label: 'fee', definition: 'What a berth costs.' }] });
  return { u, cr };
}
const activity = async () => (await list<ActivityItem>('activity', project.id)).map((a) => a.message).join('\n');

describe('reading a transcript or minutes', () => {
  it('keeps every line of ordinary minutes, and takes no heading for a person', () => {
    const minutes = `Harbour group, 12 November 2026
Present: Priya Shah, Tom Okafor
Apologies: Mei Chen

1. Berths
Tom Okafor: We need to know which are free.
The group talked about lengths.

Decisions:
- A berth has a maximum length.
Action: Tom to send the list.`;
    const lines = parseTranscript(minutes);
    expect([...new Set(lines.map((l) => l.speaker))].sort()).toEqual(['Notes', 'Tom Okafor']);
    const all = lines.map((l) => l.text).join('\n');
    for (const said of ['12 November 2026', 'Present: Priya Shah, Tom Okafor', 'Apologies: Mei Chen', 'which are free', 'talked about lengths', 'maximum length', 'Action: Tom to send the list']) expect(all).toContain(said);
    const analysis = heuristicAnalysis(lines, []);
    expect(analysis.decisions).toEqual(['A berth has a maximum length.']);
    expect(analysis.summary).toContain('1 participant (Tom Okafor)');
  });

  it('accepts prose that names no speaker', () => {
    expect(parseTranscript('We met about berths.\n\nEveryone wants to see which are free.')).toEqual([
      { speaker: 'Notes', text: 'We met about berths.' },
      { speaker: 'Notes', text: 'Everyone wants to see which are free.' },
    ]);
  });

  it('reads captions whose times have no hours', () => {
    expect(parseTranscript('WEBVTT\n\n00:01.000 --> 00:04.000\n<v Sam Speaker>Which berths are free?</v>\n')).toMatchObject([{ speaker: 'Sam Speaker', text: 'Which berths are free?' }]);
  });
});

describe('the day it was held', () => {
  it('is kept, orders the list, and must be a day', async () => {
    const old = await upload('Held long ago', CALL, { heldOn: '2019-02-03' });
    const today = await upload('No date given');
    expect(old.heldOn).toBe('2019-02-03');
    const ids = (await listMeetings(project.id)).map((m) => m.id);
    expect(ids.indexOf(today.id)).toBeLessThan(ids.indexOf(old.id));
    expect((await as(uploader, 'patch', `/meetings/${old.id}`, { heldOn: '2026-02-31' })).status).toBe(400);
    expect((await as(uploader, 'patch', `/meetings/${old.id}`, { heldOn: '' })).body.heldOn).toBeUndefined();
  });
});

describe('who may change a meeting', () => {
  it('is whoever uploaded it and the people who run calls', async () => {
    const m = await upload();
    const line = { lines: [{ index: 2, was: m.transcript[2].text, remove: true }] };
    for (const [who, status] of [[speaker, 403], [undefined, 401]] as const) {
      expect((await as(who, 'patch', `/meetings/${m.id}`, line)).status).toBe(status);
      expect((await as(who, 'patch', `/meetings/${m.id}`, { title: 'Mine' })).status).toBe(status);
      expect((await as(who, 'delete', `/meetings/${m.id}`)).status).toBe(status);
      expect((await as(who, 'post', `/meetings/${m.id}/change-preview`, line)).status).toBe(status);
    }
    expect((await as(outsider, 'delete', `/meetings/${m.id}`)).status).toBeGreaterThanOrEqual(403);
    expect((await get<Meeting>('meetings', m.id))!.transcript).toHaveLength(4);
    expect((await as(uploader, 'patch', `/meetings/${m.id}`, { title: 'By its uploader' })).status).toBe(200);
    expect((await as(owner, 'patch', `/meetings/${m.id}`, { title: 'By an owner' })).status).toBe(200);
  });
});

describe('taking a line out', () => {
  it('removes it from everything made from it, and says only that a line went', async () => {
    const m = await upload();
    // The bot's suggestion quoted it too.
    await put('meetings', { ...m, facilitatorPrompts: [{ id: 'p1', text: 'Ask about Quayside Holdings', at: 'now', kind: 'question' }] } as unknown as Meeting, project.id);
    const { u, cr } = await madeFrom(m);
    const lines = [{ index: 2, was: m.transcript[2].text, remove: true }];
    expect((await as(uploader, 'post', `/meetings/${m.id}/change-preview`, { lines })).body.useCases.map((x: { id: string }) => x.id)).toEqual([u.id]);
    expect((await as(speaker, 'get', `/change-requests/${cr.id}`)).text).toMatch(SECRET);

    const res = await as(uploader, 'patch', `/meetings/${m.id}`, { lines });
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(SECRET);
    const now = await analysed(m.id);
    expect(JSON.stringify(now)).not.toMatch(SECRET);
    expect(now.linesRemoved).toMatchObject({ count: 1, by: uploader.id });

    // The use case is its author's alone until they have checked it, and so is the change drafted from it.
    const uc = (await get<UseCase>('useCases', u.id))!;
    expect(uc.visibility).toBe('private');
    expect(uc.recheck).toBeTruthy();
    expect(uc.sourceLines).toEqual([]);
    expect(uc.terms[0].evidence).toEqual(['a berth has a maximum length']);
    expect((await as(speaker, 'get', `/use-cases/${u.id}`)).status).toBe(404);
    for (const path of [`/change-requests/${cr.id}`, `/ontologies/${project.id}/change-requests`, `/ontologies/${project.id}/use-cases`, `/activity?ontologyId=${project.id}`, `/meetings/${m.id}`]) expect((await as(speaker, 'get', path)).text, path).not.toMatch(SECRET);
    expect(await activity()).toContain(`removed a line from “${m.title}”`);

    // Sharing it again says it has been checked.
    expect((await as(uploader, 'post', `/use-cases/${u.id}/visibility`, { visibility: 'group' })).status).toBe(200);
    expect((await get<UseCase>('useCases', u.id))!.recheck).toBeUndefined();
  });

  it('leaves alone a use case that drew on none of it, or that they chose to keep', async () => {
    const m = await upload();
    const other = await createUseCase(project, uploader, { source: 'meeting', sourceRef: m.id, sourceLines: [0, 3], status: 'accepted', visibility: 'group', sections: { name: 'Find a free berth', goal: 'See which berths are free' } });
    const { u } = await madeFrom(m);
    await as(uploader, 'patch', `/meetings/${m.id}`, { lines: [{ index: 2, was: m.transcript[2].text, remove: true }], keepUseCases: true });
    expect((await get<UseCase>('useCases', u.id))!.visibility).toBe('public');
    // Its lines are numbered as they are now.
    expect(await get<UseCase>('useCases', other.id)).toMatchObject({ visibility: 'group', sourceLines: [0, 2] });
  });

  it('refuses an edit to a line that has changed since, and one that would empty the transcript', async () => {
    const m = await upload();
    expect((await as(uploader, 'patch', `/meetings/${m.id}`, { lines: [{ index: 2, was: 'something else', remove: true }] })).status).toBe(409);
    expect((await as(uploader, 'patch', `/meetings/${m.id}`, { lines: m.transcript.map((l, index) => ({ index, was: l.text, remove: true })) })).status).toBe(409);
    expect((await get<Meeting>('meetings', m.id))!.transcript).toHaveLength(4);
  });
});

describe('renaming and deleting', () => {
  it('takes the old title out of the activity feed too', async () => {
    const m = await upload('Quayside Holdings call');
    await as(uploader, 'patch', `/meetings/${m.id}`, { title: 'Harbour fees call' });
    expect(await activity()).not.toContain('Quayside Holdings call');
    expect(await activity()).toContain('renamed a meeting to “Harbour fees call”');
  });

  it('removes the meeting, hides what was made from it, and tells members that one was deleted', async () => {
    const m = await upload('Call about Pier Nine');
    const { u, cr } = await madeFrom(m);
    expect((await as(owner, 'delete', `/meetings/${m.id}`)).status).toBeLessThan(300);
    expect((await as(uploader, 'get', `/meetings/${m.id}`)).status).toBe(404);
    expect((await as(speaker, 'get', `/use-cases/${u.id}`)).status).toBe(404);
    expect((await as(speaker, 'get', `/change-requests/${cr.id}`)).text).not.toMatch(SECRET);
    expect(await activity()).not.toContain('Pier Nine');
    const mine = (await as(uploader, 'get', `/use-cases/${u.id}`)).text;
    expect(mine).not.toContain('Pier Nine');
    expect((await as(speaker, 'get', `/activity?ontologyId=${project.id}`)).text).toContain('deleted a meeting');
    expect((await as(undefined, 'get', `/activity?ontologyId=${project.id}`)).text).not.toContain('deleted a meeting');
  });

  it('leaves older changes made straight from it readable while its use cases are kept', async () => {
    const m = await upload();
    const { cr } = await madeFrom(m);
    await put('changeRequests', { ...(await get<object>('changeRequests', cr.id))!, id: cr.id, origin: { type: 'meeting', meetingId: m.id } }, project.id);
    await as(uploader, 'delete', `/meetings/${m.id}?keepUseCases=true`);
    expect((await as(speaker, 'get', `/change-requests/${cr.id}`)).body.title).toBe('Quayside berth fees');
  });

  it('still knows who a use case quotes when it is kept', async () => {
    const m = await upload();
    const { u } = await madeFrom(m);
    // One made before quotes were recorded.
    await put('useCases', { ...(await get<UseCase>('useCases', u.id))!, quotes: undefined }, project.id);
    await as(uploader, 'delete', `/meetings/${m.id}?keepUseCases=true`);
    expect(await get<UseCase>('useCases', u.id)).toMatchObject({ visibility: 'public', quotes: [{ name: 'Sam Speaker', userId: speaker.id }] });
  });
});

describe('the people a use case quotes', () => {
  it('are recorded when it is made, told, and can take their words back for good', async () => {
    const m = await upload();
    const made = await as(uploader, 'post', `/meetings/${m.id}/propose`);
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    const quoting = (await useCasesQuoting(project.id, speaker)).filter((u) => u.sourceRef === m.id);
    expect(quoting.length).toBeGreaterThan(0);
    const id = quoting[0].id;
    expect((await as(speaker, 'get', `/use-cases/${id}`)).body).toMatchObject({ quotesYou: true, can: { withdrawWords: true } });
    expect((await as(owner, 'get', `/use-cases/${id}`)).body.can.withdrawWords).toBeFalsy();
    expect((await as(owner, 'post', `/use-cases/${id}/withdraw-words`)).status).toBe(403);
    expect((await as(speaker, 'post', `/use-cases/${id}/withdraw-words`)).status).toBeLessThan(300);
    expect((await as(owner, 'get', `/use-cases/${id}`)).status).toBe(404);
    // Its author keeps it, and can neither share it again nor publish it without the name.
    expect((await as(uploader, 'get', `/use-cases/${id}`)).body.withdrawnFor.name).toBe('Sam Speaker');
    expect((await as(uploader, 'post', `/use-cases/${id}/visibility`, { visibility: 'public' })).status).toBe(409);
    expect((await as(uploader, 'post', `/use-cases/${id}/anonymise`)).status).toBeGreaterThanOrEqual(400);
  });
});

describe('withdrawing words', () => {
  it('takes the anonymised version down too', async () => {
    const { u } = await madeFrom(await upload());
    const copy = await createUseCase(project, uploader, { source: 'form', status: 'accepted', visibility: 'public', anonymous: true, sections: { name: 'Berth fees', goal: 'Someone pays 4,200' } });
    await put('useCases', { ...(await get<UseCase>('useCases', u.id))!, anonymisation: { status: 'published', publishedId: copy.id } }, project.id);
    expect((await as(undefined, 'get', `/use-cases/${copy.id}`)).status).toBe(200);
    expect((await as(speaker, 'post', `/use-cases/${u.id}/withdraw-words`)).status).toBeLessThan(300);
    expect((await as(undefined, 'get', `/use-cases/${copy.id}`)).status).toBe(404);
  });

  it('is not for a stranger who takes the name of someone quoted: anyone becomes a contributor by proposing a change', async () => {
    const { u } = await madeFrom(await upload());
    await put('useCases', { ...(await get<UseCase>('useCases', u.id))!, quotes: [{ name: 'Priya Shah' }] }, project.id);
    const namesake = await person('Priya Shah');
    await setRoles(project.id, namesake.id, ['contributor']);
    expect((await as(namesake, 'post', `/use-cases/${u.id}/withdraw-words`)).status).toBe(403);
    // Once the group gives them a role, they are taken to be who they say.
    await setRoles(project.id, namesake.id, ['member']);
    expect((await as(namesake, 'post', `/use-cases/${u.id}/withdraw-words`)).status).toBeLessThan(300);
  });
});

describe('editing a use case', () => {
  it('drops a question’s test when the question asks something else, and keeps it for a change of case', async () => {
    const u = await createUseCase(project, uploader, { source: 'form', status: 'accepted', visibility: 'group', sections: { name: 'Berth lengths', goal: 'Know lengths' }, competencyQuestions: [{ id: 'q1', question: 'which berths are free', status: 'answerable', sparql: 'SELECT ?b WHERE { ?b ?p ?o }' }] });
    const ask = async (question: string) => {
      const q = (await get<UseCase>('useCases', u.id))!.competencyQuestions[0];
      await as(uploader, 'patch', `/use-cases/${u.id}`, { competencyQuestions: [{ ...q, question }] });
      return (await get<UseCase>('useCases', u.id))!.competencyQuestions[0];
    };
    expect((await ask('Which berths are free?')).sparql).toBeTruthy();
    expect(await ask('Which berths are longer than 12 metres?')).toMatchObject({ id: 'q1', status: 'untested' });
    expect((await get<UseCase>('useCases', u.id))!.competencyQuestions[0].sparql).toBeUndefined();
    expect(await activity()).toContain('Berth lengths');
  });
});

describe('what the requirements document calls covered', () => {
  it('counts only use cases whose questions pass, or that an editor confirmed', async () => {
    const p = await createProject({ title: 'Piers', description: 'Piers.', prefix: 'pier', governanceTemplate: 'steward-led' }, owner);
    const make = (name: string, sparql: string | undefined, by?: string) =>
      createUseCase(p, owner, { source: 'form', status: 'closed', visibility: 'public', sections: { name, goal: name }, competencyQuestions: [{ id: `q_${name}`, question: `${name}?`, status: 'untested', ...(sparql ? { sparql } : {}) }], resolution: { status: 'closed', at: '2026-01-01T00:00:00Z', version: '1.0.0', ...(by ? { by } : { releaseId: 'rel_1' }) } as UseCase['resolution'] });
    const passes = await make('Passes', 'ASK { FILTER(1 = 1) }');
    const fails = await make('Fails', 'SELECT ?x WHERE { ?x a <urn:nothing> }');
    const untested = await make('Untested', undefined);
    const confirmed = await make('Confirmed', undefined, owner.id);
    const doc = await generateRequirements(p, { version: '1.0.0' });
    const covered = (id: string) => doc.useCases.find((u) => u.id === id)!.covered;
    expect([passes, fails, untested, confirmed].map((u) => covered(u.id))).toEqual(['questions', undefined, undefined, 'editor']);
    expect(doc.coverage).toMatchObject({ closed: 4, covered: 2 });
    expect(renderMarkdown(doc)).toContain('2 of 4 covered');
    expect(renderMarkdown(doc)).toContain('Changes released in 1.0.0, not checked');
  });
});

describe('decisions.md', () => {
  it('lists what each meeting decided, with the day it was held', () => {
    const m = { id: 'm', title: 'Harbour call', heldOn: '2026-11-12', createdAt: '2026-12-01T09:00:00Z', analysis: { decisions: ['A berth has a maximum length.'] } };
    const md = decisionsMarkdown(project, { changeRequests: [], releases: [], people: new Map(), meetings: [m, { ...m, title: 'Nothing decided', analysis: { decisions: [] } }] as never }, '2026-12-24T00:00:00Z');
    expect(md).toMatch(/## Meetings[\s\S]*### Harbour call\s+Held 2026-11-12\.[\s\S]*- A berth has a maximum length\./);
    expect(md).not.toContain('Nothing decided');
  });
});
