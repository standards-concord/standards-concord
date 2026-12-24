import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Page } from '@playwright/test';
import { test, expect, returningVisitor, settle, signIn, uniq } from './fixtures';

/**
 * Exact edits from an agent: it sends the operations themselves (propose_exact_change), keeps a draft it adds to in
 * later calls (revise_change), and people review the result like any other change. Server rules in detail:
 * apps/server/test/exactChanges.test.ts.
 */

type Text = { content: { type: string; text: string }[]; isError?: boolean };

/** An agent connected with a personal token of whoever is signed in on `page`. */
async function agentOf(page: Page, baseURL: string) {
  const made = await page.request.post('/api/agent-tokens', { data: { name: 'Model builder' } });
  const { token } = await made.json();
  const client = new Client({ name: 'model-builder', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', baseURL), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: object) => (await client.callTool({ name, arguments: { ...args } })) as Text;
  return {
    call,
    ok: async (name: string, args: object) => {
      const r = await call(name, args);
      expect(r.isError, r.content[0].text).toBeFalsy();
      return JSON.parse(r.content[0].text);
    },
    close: () => client.close(),
  };
}

const actions = (page: Page) => page.getByRole('group', { name: 'Your actions' });
const status = (page: Page, name: RegExp) => page.getByRole('button', { name });

test('an agent’s exact edits are built up as a draft, shown on the review page as sent, and only the owner’s approval merges them', async ({ page, browser, baseURL }) => {
  const u = uniq().replace(/[^a-z]/g, 'x');
  const others = await browser.newContext({ baseURL });
  await returningVisitor(others);
  const owner = await others.newPage();
  await signIn(owner, { name: `Exact owner ${u}`, role: 'steward' });
  const created = await owner.request.post('/api/ontologies', {
    data: { title: `Boats ${u}`, description: 'Boats and who keeps them.', prefix: `b${u}`, governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/' },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const o = (await created.json()) as { id: string; slug: string; prefix: string };

  await signIn(page, { name: `Exact developer ${u}`, role: 'contributor' });
  const agent = await agentOf(page, baseURL!);
  try {
    // It learns the operations, tries them out, and is told exactly which is wrong; nothing appears for the group.
    const { operations: shapes } = await agent.ok('get_change_operations', {});
    expect(shapes.find((s: { op: string }) => s.op === 'addClass').required).toEqual(['localName', 'label', 'definition']);
    const boat = { op: 'addClass', localName: 'Boat', label: 'boat', definition: 'A vessel small enough for one crew.' };
    const about = { ontology: o.slug, title: `Boats and moorings ${u}`, description: 'The harbour app records both.' };
    const wrong = await agent.call('propose_exact_change', { ...about, operations: [boat, { op: 'addClass', localName: 'Dinghy', label: 'dinghy', definition: 'A boat carried by another.', subClassOf: [`${o.prefix}:Vessel`] }] });
    expect(wrong.isError).toBe(true);
    expect(wrong.content[0].text).toContain('Operation 2 of the 2 you sent (addClass Dinghy) can\'t be applied');
    const dry = await agent.ok('propose_exact_change', { ...about, dryRun: true, operations: [boat] });
    expect(dry).toMatchObject({ saved: false, level: 'minor', checks: { passed: true } });
    await owner.goto(`/o/${o.id}/changes`);
    await settle(owner);
    await expect(owner.getByText(about.title)).toHaveCount(0);

    // A draft, then more in a second call.
    const draft = await agent.ok('propose_exact_change', { ...about, submit: false, operations: [boat] });
    expect(draft.status).toBe('draft');
    const moorings = [
      { op: 'addClass', localName: 'Mooring', label: 'mooring', definition: 'A place where a boat is tied up.' },
      { op: 'addObjectProperty', localName: 'mooredAt', label: 'moored at', definition: 'Links a boat to the mooring it is kept at.', domain: [`${o.prefix}:Boat`], range: [`${o.prefix}:Mooring`] },
    ];
    const grown = await agent.ok('revise_change', { id: draft.id, version: draft.version, operations: moorings });
    expect(grown).toMatchObject({ status: 'draft', operations: 3 });

    // The owner rewords the draft in Concord. What the agent then sends from its older copy is refused, not saved over it.
    const path = new URL(draft.url).pathname;
    await owner.goto(path);
    await settle(owner);
    await owner.getByRole('button', { name: 'Edit title and reason' }).click();
    const dialog = owner.getByRole('dialog');
    await dialog.getByRole('textbox', { name: 'Title' }).fill(`Boats, moorings and berths ${u}`);
    await dialog.getByRole('button', { name: /^Save/ }).click();
    await expect(owner.getByRole('heading', { level: 2, name: `Boats, moorings and berths ${u}` })).toBeVisible();
    const stale = await agent.call('revise_change', { id: draft.id, version: grown.version, title: 'Boats', submit: true });
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toContain('has changed since the version you sent');
    const now = await agent.ok('get_change_request', { id: draft.id, operations: true });
    expect(now.operationList.map((x: { operation: { localName: string } }) => x.operation.localName)).toEqual(['Boat', 'Mooring', 'mooredAt']);
    expect(await agent.ok('revise_change', { id: draft.id, version: now.version, submit: true })).toMatchObject({ status: 'review', title: `Boats, moorings and berths ${u}` });

    // The developer, whose agent it was: the edits as sent, and an approval that doesn't count.
    await page.goto(path);
    await settle(page);
    const changes = page.getByRole('list', { name: 'Proposed changes' }).getByRole('listitem');
    await expect(changes).toHaveCount(3);
    await expect(changes.first()).toContainText('A vessel small enough for one crew.');
    await expect(changes.last()).toContainText(/moored at/i);
    await expect(page.getByText(/From agent /).first()).toBeVisible();
    await expect(page.getByTestId('ai-drafting')).toContainText('Edits drafted by AI (connected agent).');
    await expect(actions(page).getByText(/only .* approvals count towards the threshold/)).toBeVisible();
    await actions(page).getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(actions(page).getByText('You previously chose “approve”.')).toBeVisible();
    await expect(status(page, /^Status: In review/)).toBeVisible();

    // The owner may approve it, which merges it.
    await owner.goto(path);
    await settle(owner);
    await expect(owner.getByRole('list', { name: 'Proposed changes' }).getByRole('listitem')).toHaveCount(3);
    await expect(actions(owner).getByText(/approvals count towards the threshold/)).toHaveCount(0);
    await actions(owner).getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(status(owner, /^Status: Merged/)).toBeVisible();
    expect(await agent.ok('get_term', { ontology: o.slug, term: `${o.prefix}:mooredAt` })).toMatchObject({ label: 'moored at' });
    const late = await agent.call('revise_change', { id: draft.id, version: now.version, title: 'Boats' });
    expect(late.content[0].text).toContain('is merged');
  } finally {
    await agent.close();
    await others.close();
  }
});

test('an agent can’t revise a draft that isn’t its person’s, even for the ontology’s owner', async ({ page, browser, baseURL }) => {
  const u = uniq().replace(/[^a-z]/g, 'x');
  const others = await browser.newContext({ baseURL });
  await returningVisitor(others);
  const owner = await others.newPage();
  await signIn(owner, { name: `Draft owner ${u}`, role: 'steward' });
  const o = await (await owner.request.post('/api/ontologies', { data: { title: `Kites ${u}`, description: 'Kites.', prefix: `k${u}`, governanceTemplate: 'steward-led' } })).json();
  await signIn(page, { name: `Draft developer ${u}`, role: 'contributor' });
  const theirs = await agentOf(page, baseURL!);
  const owners = await agentOf(owner, baseURL!);
  try {
    const draft = await theirs.ok('propose_exact_change', { ontology: o.slug, title: `Kites ${u}`, description: 'Why.', submit: false, operations: [{ op: 'addClass', localName: 'Kite', label: 'kite', definition: 'A thing flown on a string.' }] });
    const refused = await owners.call('revise_change', { id: draft.id, version: draft.version, remove: 'all', operations: [{ op: 'addClass', localName: 'Balloon', label: 'balloon', definition: 'A thing that floats.' }] });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('wasn’t made by an agent for you');
    await page.goto(new URL(draft.url).pathname);
    await settle(page);
    const changes = page.getByRole('list', { name: 'Proposed changes' }).getByRole('listitem');
    await expect(changes).toHaveCount(1);
    await expect(changes).toContainText('A thing flown on a string.');
    await expect(status(page, /^Status: Draft/)).toBeVisible();
  } finally {
    await theirs.close();
    await owners.close();
    await others.close();
  }
});
