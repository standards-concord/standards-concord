import request from 'supertest';
import { beforeAll, expect, it, vi } from 'vitest';
import type { User } from '@concord/shared';
import { createApp } from '../src/app.js';
import { HttpError, openDb } from '../src/db.js';
import { contentVersion, reviseExactChange } from '../src/services/agentEdits.js';
import { getCR } from '../src/services/changeRequests.js';
import { getUser } from '../src/services/users.js';

/** An agent's revision that is saved, but can't be sent for review: someone may archive the ontology in between, for one. */

const fails = vi.hoisted(() => ({ next: false }));
vi.mock('../src/services/changeRequests.js', async (original) => {
  const real = await original<typeof import('../src/services/changeRequests.js')>();
  const { HttpError: Refused } = await import('../src/db.js');
  return { ...real, submit: ((cr, actor) => (fails.next ? Promise.reject(new Refused(409, 'It is archived')) : real.submit(cr, actor))) as typeof real.submit };
});

const app = createApp();
beforeAll(async () => { await openDb(); });

it('says that the edits were saved, and at which version, when only sending them for review failed', async () => {
  const agent = request.agent(app);
  const { body } = await agent.post('/api/auth/demo').send({ name: `Revises ${Date.now()}`, role: 'steward' });
  const made = await agent.post('/api/ontologies').send({ title: `Revised ${Date.now()}`, description: 'Pages.', prefix: 'r', governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/' });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const token = (await agent.post('/api/agent-tokens').send({ name: 'Agent' })).body.token;
  const cls = (localName: string) => ({ op: 'addClass' as const, localName, label: localName.toLowerCase(), definition: `A ${localName.toLowerCase()} of a book.` });
  const res = await request(app).post('/mcp').set('Authorization', `Bearer ${token}`).set('Accept', 'application/json, text/event-stream')
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'propose_exact_change', arguments: { ontology: made.body.id, title: 'Pages', description: 'Pages of books.', submit: false, operations: [cls('Page')] } } });
  const result = res.body.result ?? JSON.parse(/data: (.*)/.exec(res.text)![1]).result;
  const { id, version } = JSON.parse(result.content[0].text) as { id: string; version: string };
  const user = await getUser((body.user ?? body).id) as User;

  fails.next = true;
  const failed = await reviseExactChange(id, user, 'Agent', { version, operations: [cls('Cover')], submit: true, dryRun: false }).catch((e: unknown) => e as HttpError);
  const kept = await getCR(id);
  expect(kept).toMatchObject({ status: 'draft', ops: [{ localName: 'Page' }, { localName: 'Cover' }] });
  expect(failed).toBeInstanceOf(HttpError);
  expect((failed as HttpError).message).toBe(`The changes were saved, and change request #${kept.number} is now at version ${contentVersion(kept)}, but it could not be submitted: It is archived`);
  // With nothing saved, only the reason.
  await expect(reviseExactChange(id, user, 'Agent', { version: contentVersion(kept), submit: true, dryRun: false })).rejects.toThrow(/^It is archived$/);
  fails.next = false;
  expect(await reviseExactChange(id, user, 'Agent', { version: contentVersion(kept), submit: true, dryRun: false })).toMatchObject({ cr: { status: 'review' } });
});
