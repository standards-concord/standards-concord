import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ChangeRequest, Release } from '@concord/shared';
import { createApp } from '../src/app.js';
import { get, openDb, put, remove } from '../src/db.js';

/** What release notes say (services/releaseNotes.ts), and the migration script they promise (public/routes.ts). */
const app = createApp();
type Agent = ReturnType<typeof request.agent>;
let steward: Agent;
let author: Agent;
let id: string;
let slug: string;
let ns: string;

const login = async (role: string, name: string) => {
  const agent = request.agent(app);
  expect((await agent.post('/api/auth/demo').send({ name, role })).status).toBe(200);
  return agent;
};
async function merged(title: string, ops: unknown[]) {
  const cr = (await author.post(`/api/ontologies/${id}/change-requests`).send({ title, submit: true, ops })).body as ChangeRequest;
  const approved = await steward.post(`/api/change-requests/${cr.id}/reviews`).send({ decision: 'approve', round: cr.round });
  expect(approved.body.status, JSON.stringify(approved.body)).toBe('approved');
  expect((await steward.post(`/api/change-requests/${cr.id}/merge`)).body.status).toBe('merged');
  return cr;
}
const draft = async (body = {}) => (await steward.post(`/api/ontologies/${id}/releases`).send(body)).body as Release;
const publish = async (r: Release) => {
  const res = await steward.post(`/api/releases/${r.id}/publish`);
  expect(res.body.status, JSON.stringify(res.body)).toBe('published');
  return res.body as Release;
};
const def = (label: string) => `Something people call ${label}.`;

beforeAll(async () => {
  await openDb();
  steward = await login('steward', 'Notes steward');
  author = await login('contributor', 'Notes author');
  const p = (await steward.post('/api/ontologies').send({ title: 'Digs', prefix: 'dig', description: 'Digs and plots.', governanceTemplate: 'steward-led', namespace: 'https://example.org/dig#' })).body;
  ({ id, slug, namespace: ns } = p);
  const policy = p.governance;
  for (const level of ['patch', 'minor', 'major']) {
    Object.assign(policy.changes[level], { minApprovals: 1, reviewPeriodDays: 0, autoMerge: false, vote: undefined });
    Object.assign(policy.releases[level], { vote: undefined, autoMerge: false });
  }
  policy.automation.autoDraftRelease = false;
  await steward.put(`/api/ontologies/${id}/governance`).send({ policy });
  await merged('First terms', [
    ...['Plot', 'Patrol', 'Trench', 'FindsTray'].map((n) => ({ op: 'addClass', localName: n, label: n === 'FindsTray' ? 'finds tray' : n.toLowerCase(), definition: def(n) })),
    { op: 'addDatatypeProperty', localName: 'plotName', label: 'plot name', definition: def('plot name'), domain: [`${ns}Plot`], range: ['http://www.w3.org/2001/XMLSchema#string'] },
  ]);
});

describe('release notes', () => {
  it('lists every change of a first release, with none called breaking', async () => {
    const first = await publish(await draft());
    expect(first.notes).toContain('0.1.0 is the first release.');
    for (const name of ['plot', 'patrol', 'trench', 'finds tray']) expect(first.notes).toContain(`Add class **${name}**.`);
    expect(first.notes).toContain('Add datatype property **plot name**. “Something people call plot name.” Domain: plot. Range: String.');
    expect(first.notes).not.toMatch(/break|KGCL|`/);
  });

  // They used to stop at six lines of change language per request, so a removal could go unsaid.
  it('puts what breaks first, removals before tightened rules, and lists the rest in plain sentences', async () => {
    await merged('Tidy up the terms', [
      ...[1, 2, 3, 4, 5, 6, 7].map((n) => ({ op: 'addClass', localName: `Extra${n}`, label: `extra_${n}`, definition: def(`extra ${n}`) })),
      { op: 'addRestriction', classIri: `${ns}Plot`, restriction: { property: `${ns}plotName`, kind: 'min', cardinality: 1 } },
      { op: 'updateAnnotations', iri: `${ns}Plot`, set: { comment: 'Numbered from the north.' } },
      { op: 'deprecateTerm', iri: `${ns}Trench`, reason: 'Use plot instead', replacedBy: `${ns}Plot` },
      { op: 'removeTerm', iri: `${ns}Patrol` },
    ]);
    const { notes, level } = await draft();
    expect(level).toBe('major');
    const at = (text: string) => { expect(notes).toContain(text); return notes.indexOf(text); };
    const order = [
      at('### What can break existing data'), at('Remove term **patrol**. Breaking: data using this term will no longer validate.'), at('Add restriction to **plot**. plot name min 1.'),
      at('### Terms no longer recommended'), at('Deprecate **trench**. Use plot instead. Replaced by plot.'),
      at('### New terms and rules'), at('Add class **extra\\_7**.'),
      at('### Other changes'), at('Update annotations on **plot**.'),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(notes).not.toMatch(/KGCL|axiom/);
  });

  it('serves and links the migration script, and holds it back with the version', async () => {
    const r = await publish(await draft());
    expect(r.version).toBe('1.0.0');
    const page = await request(app).get(`/def/${slug}/1.0.0`).set('Accept', 'text/html');
    const href = /href="([^"]*migration\.rq)"/.exec(page.text)?.[1];
    expect(href).toMatch(new RegExp(`/def/${slug}/1\\.0\\.0/migration\\.rq$`));
    const script = await request(app).get(new URL(href!).pathname).buffer(true).parse((res, done) => { let s = ''; res.on('data', (d) => (s += d)); res.on('end', () => done(null, s)); });
    expect(script.status).toBe(200);
    expect(script.headers['content-type']).toContain('application/sparql-update');
    expect(script.body).toContain('dig:Patrol was removed');
    expect(script.body).toContain(`INSERT { ?s a <${ns}Plot> }`);
    expect((await steward.get(`/api/releases/${r.id}`)).body.migrationScript).toBe(true);
    // A version that breaks nothing has none, and says so.
    expect((await request(app).get(`/def/${slug}/0.1.0/migration.rq`)).status).toBe(404);
    expect((await request(app).get(`/def/${slug}/0.1.0`).set('Accept', 'text/html')).text).not.toContain('migration.rq');
    expect((await request(app).get(`/def/${slug}/draft/migration.rq`)).status).toBe(404);

    const key = `public-hold:${id}`;
    await put('kv', { id: key, ontologyId: id, versions: ['1.0.0'], since: new Date().toISOString() });
    const heldBack = await request(app).get(`/def/${slug}/1.0.0/migration.rq`);
    await remove('kv', key);
    expect(heldBack.status).toBe(503);
    expect(heldBack.text).not.toContain('Patrol');
  });

  // Published notes are never rewritten, so what older ones left out is said beside them.
  it('says on the page which removals a published version’s notes leave out', async () => {
    const all = (await steward.get(`/api/ontologies/${id}/releases`)).body as Release[];
    const stored = (await get<Release>('releases', all.find((r) => r.version === '1.0.0')!.id))!;
    const html = async () => (await request(app).get(`/def/${slug}/1.0.0`).set('Accept', 'text/html')).text;
    expect(await html()).not.toContain('This version also removes');
    await put('releases', { ...stored, notes: 'An old note that says little.' }, id);
    const page = await html();
    expect(page).toContain('An old note that says little.');
    expect(page).toContain('This version also removes <strong>patrol</strong>, which its notes don’t mention.');
    await put('releases', stored, id);
  });

  it('publishes notes a steward wrote as they wrote them', async () => {
    await merged('Finds', [{ op: 'removeTerm', iri: `${ns}FindsTray` }]);
    const r = await publish(await draft({ notes: 'Only what I say.' }));
    expect(r.notes).toBe('Only what I say.');
  });
});
