import type { APIResponse, Page } from '@playwright/test';
import { expect, personas, settle, signInAsPersona, test, uniq } from './fixtures';

/** Who owns an ontology, leaving a group, and rules its members can't meet. Each test makes its own ontology. */

const OWNER = 'Tom Okafor';
const json = async (r: APIResponse) => {
  expect(r.ok(), `${r.url()}: ${r.status()} ${await r.text()}`).toBeTruthy();
  return r.json();
};
async function group(page: Page, governanceTemplate: string, roles: Record<string, string[]>) {
  await signInAsPersona(page, OWNER);
  const u = uniq();
  const o = await json(await page.request.post('/api/ontologies', { data: { title: `Allotments ${u}`, prefix: `al${u}`.replace(/[^a-z0-9]/g, ''), description: 'Plots and who tends them.', governanceTemplate } }));
  const people = await personas(page.request);
  const idOf = (name: string) => people.find((p) => p.name === name)!.id;
  for (const [name, r] of Object.entries(roles)) await json(await page.request.put(`/api/ontologies/${o.id}/members/${idOf(name)}`, { data: { roles: r } }));
  return { id: o.id as string, title: o.title as string, idOf };
}
const members = async (page: Page, id: string) => {
  // From a blank page, or going to the address already open would only move to its hash.
  await page.goto('about:blank');
  await page.goto(`/o/${id}/governance#roles`);
  await settle(page);
  return page.locator('#roles');
};
const row = (page: Page, name: string) => page.locator('#roles').getByRole('group', { name, exact: true });

// A steward could demote or remove the owner. Nobody then held 'owner', so the policy could never be changed again.
test('a steward cannot change or remove the owner, and the only owner cannot leave', async ({ page, consoleGuard }) => {
  consoleGuard.allow(/status of 40[39]/);
  const { id, idOf } = await group(page, 'steward-led', { 'Priya Shah': ['steward', 'member'], 'Mei Chen': ['reviewer'] });
  const owner = idOf(OWNER);

  let section = await members(page, id);
  await expect(section.getByRole('button', { name: 'Leave this group' })).toBeDisabled();
  await expect(section.getByText('You are the only owner. Transfer ownership before you leave.')).toBeVisible();
  await row(page, OWNER).getByRole('button', { name: 'Edit roles' }).click();
  await expect(row(page, OWNER).getByRole('button', { name: 'Owner', exact: true })).toBeDisabled();
  await expect(row(page, OWNER).getByText('An ontology always has an owner.')).toBeVisible();
  const own = await page.request.delete(`/api/ontologies/${id}/members/${owner}`);
  expect(own.status()).toBe(409);
  expect((await own.json()).error).toContain('Transfer ownership');

  await signInAsPersona(page, 'Priya Shah');
  section = await members(page, id);
  await expect(row(page, 'Mei Chen').getByRole('button', { name: 'Edit roles' })).toBeVisible();
  await expect(row(page, OWNER).getByRole('button')).toHaveCount(0);
  expect((await page.request.put(`/api/ontologies/${id}/members/${owner}`, { data: { roles: ['member'] } })).status()).toBe(403);
  expect((await page.request.delete(`/api/ontologies/${id}/members/${owner}`)).status()).toBe(403);
  const after = await json(await page.request.get(`/api/ontologies/${id}`));
  expect(after.ownerIds).toEqual([owner]);
  expect(after.members.find((m: { userId: string }) => m.userId === owner).roles).toContain('owner');
});

test('a member leaves a group after confirming', async ({ page }) => {
  const { id, title, idOf } = await group(page, 'steward-led', { 'Mei Chen': ['reviewer', 'member'] });
  await signInAsPersona(page, 'Mei Chen');
  const section = await members(page, id);
  const leave = section.getByRole('button', { name: 'Leave this group' });
  page.once('dialog', (d) => void d.dismiss());
  await leave.click();
  await expect(row(page, 'Mei Chen')).toBeVisible();
  page.once('dialog', (d) => {
    expect(d.message()).toContain(`Leave ${title}?`);
    void d.accept();
  });
  await leave.click();
  await expect(section.getByText('You have left this group.')).toBeVisible();
  await expect(row(page, 'Mei Chen')).toHaveCount(0);
  await expect(leave).toHaveCount(0);
  const o = await json(await page.request.get(`/api/ontologies/${id}`));
  expect(o.members.map((m: { userId: string }) => m.userId)).not.toContain(idOf('Mei Chen'));
});

// The page said "A vote on the ownership transfer has been opened", and there was no vote anywhere.
test('members vote on a new owner on the Governance page, on a phone too', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { id, idOf } = await group(page, 'working-group', { 'Mei Chen': ['editor', 'member'], 'Gareth Lewis': ['member'], 'Aisha Rahman': ['contributor'] });
  let section = await members(page, id);
  await row(page, 'Mei Chen').getByRole('button', { name: 'Edit roles' }).click();
  await expect(row(page, 'Mei Chen').getByRole('button', { name: 'Owner', exact: true })).toBeDisabled();
  await expect(row(page, 'Mei Chen').getByText('To make someone an owner, use Transfer ownership below.')).toBeVisible();
  await section.getByRole('button', { name: 'Transfer ownership' }).click();
  await section.getByRole('combobox', { name: 'New owner' }).selectOption({ label: 'Mei Chen' });
  await section.getByRole('button', { name: 'Propose', exact: true }).click();
  await expect(section.getByText('A vote on making Mei Chen an owner is open, at the top of this page.')).toBeVisible();
  await expect(section.getByRole('combobox', { name: 'New owner' })).toBeDisabled();

  const proposal = page.getByRole('region', { name: 'Proposed new owner' });
  await expect(proposal.getByRole('heading', { name: 'Make Mei Chen an owner?' })).toBeVisible();
  await proposal.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(proposal.getByRole('group', { name: 'Votes so far' })).toContainText('1 yes, 0 no. 1 of 3 voters voted.');
  await expect(proposal.getByText('You voted yes.')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  // Someone who can't vote reads it, and gets no buttons.
  await signInAsPersona(page, 'Aisha Rahman');
  await page.goto(`/o/${id}/governance`);
  await expect(proposal.getByText('Members decide by vote.')).toBeVisible();
  await expect(proposal.getByRole('button')).toHaveCount(0);

  await signInAsPersona(page, 'Gareth Lewis');
  await page.goto(`/o/${id}/governance`);
  await proposal.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(proposal).toHaveCount(0);
  const o = await json(await page.request.get(`/api/ontologies/${id}`));
  expect(o.ownerIds.sort()).toEqual([idOf(OWNER), idOf('Mei Chen')].sort());
  section = await members(page, id);
  await section.getByRole('button', { name: 'Transfer ownership' }).click();
  await expect(section.getByText(/Last proposal: Mei Chen became an owner on .*members voted for it/)).toBeVisible();
  // The group's activity tells the story too.
  const activity = await json(await page.request.get(`/api/activity?ontologyId=${id}`));
  expect(activity.map((a: { type: string }) => a.type)).toEqual(expect.arrayContaining(['ownership.proposed', 'ownership.transferred']));
});

test('oversight approves a new owner, and a transfer nobody could approve is refused with the reason', async ({ page, consoleGuard }) => {
  consoleGuard.allow(/status of 409/);
  const { id, idOf } = await group(page, 'odi-stewarded', { 'Mei Chen': ['editor'] });
  const propose = async () => {
    const section = await members(page, id);
    await section.getByRole('button', { name: 'Transfer ownership' }).click();
    await section.getByRole('combobox', { name: 'New owner' }).selectOption({ label: 'Mei Chen' });
    await section.getByRole('button', { name: 'Propose', exact: true }).click();
    return section;
  };
  await expect((await propose()).getByRole('alert')).toContainText('nobody else in this group holds the oversight role');
  await json(await page.request.put(`/api/ontologies/${id}/members/${idOf('Gareth Lewis')}`, { data: { roles: ['odi'] } }));
  const proposal = page.getByRole('region', { name: 'Proposed new owner' });
  await propose();
  await expect(proposal.getByText('Oversight decides.')).toBeVisible();
  await expect(proposal.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  // The owner who proposed it can take it back, and propose again.
  page.once('dialog', (d) => void d.accept());
  await proposal.getByRole('button', { name: 'Cancel proposal' }).click();
  await expect(proposal).toHaveCount(0);
  await propose();
  await expect(proposal).toBeVisible();

  await signInAsPersona(page, 'Gareth Lewis');
  await page.goto(`/o/${id}/governance`);
  await proposal.getByRole('group', { name: 'Oversight decision' }).getByRole('button', { name: 'Approve' }).click();
  await expect(proposal).toHaveCount(0);
  expect((await json(await page.request.get(`/api/ontologies/${id}`))).ownerIds).toEqual([idOf('Mei Chen')]);
});

// Steward-led needs two sign-offs on a new term from people other than its author, so a group of two waited for ever
// and nothing said why.
test('a group of two is told which rules it cannot meet, on Governance and on the change', async ({ page }) => {
  const { id } = await group(page, 'steward-led', { 'Mei Chen': ['reviewer', 'member'] });
  await page.goto(`/o/${id}/governance`);
  await settle(page);
  const gaps = page.getByRole('region', { name: 'Rules nobody here can meet' });
  await expect(gaps.getByRole('listitem').filter({ hasText: 'Minor changes written by an approver need 2 sign-offs from other people, but only 1 other person here has a role that can give one' })).toBeVisible();
  await expect(gaps.getByText(/lower the minimum approvals, or let approvers approve their own changes/).first()).toBeVisible();
  await gaps.getByRole('button', { name: 'Invite someone' }).click();
  await expect(page.locator('#roles').getByRole('button', { name: 'Create invitation link' })).toBeVisible();

  // The list follows the policy being edited, before it is saved.
  await gaps.getByRole('button', { name: 'Change the rules' }).click();
  await page.getByRole('button', { name: /^Solo maintainer/ }).click();
  await expect(gaps).toHaveCount(0);
  await page.getByRole('button', { name: 'Discard' }).first().click();
  await expect(gaps).toBeVisible();

  const cr = await json(await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title: 'Add a plot', description: 'Plots are what people tend.', kind: 'feature', ops: [{ op: 'addClass', localName: 'Plot', label: 'plot', definition: 'A piece of ground one person or household tends.' }], submit: true } }));
  await page.goto(`/o/${id}/changes/${cr.id}`);
  const stuck = page.getByRole('region', { name: 'This change can’t be approved as things are' });
  await expect(stuck).toContainText('This change needs 2 sign-offs from people who didn’t write it, but only 1 other person here has a role that can give one');
  await expect(stuck.getByRole('link', { name: 'Open members and rules' })).toBeVisible();

  // Mei sees why it waits, without the advice she can't act on. A third person with a role clears it.
  await signInAsPersona(page, 'Mei Chen');
  await page.goto(`/o/${id}/changes/${cr.id}`);
  await expect(stuck.getByText('An owner or steward can invite people or change the rule.')).toBeVisible();
  await expect(stuck.getByText(/Give one more person/)).toHaveCount(0);
  await signInAsPersona(page, OWNER);
  const gareth = (await personas(page.request)).find((p) => p.name === 'Gareth Lewis')!;
  await json(await page.request.put(`/api/ontologies/${id}/members/${gareth.id}`, { data: { roles: ['reviewer'] } }));
  await page.goto(`/o/${id}/changes/${cr.id}`);
  await expect(page.getByRole('group', { name: 'Your actions' })).toBeVisible();
  await expect(stuck).toHaveCount(0);
});

/** A group with Gareth as oversight, one version out, and a merged change that makes the next one major. */
async function withMajorChange(page: Page) {
  const { id } = await group(page, 'solo-maintainer', { 'Gareth Lewis': ['odi'] });
  const merge = async (title: string, ops: object[]) => {
    const cr = await json(await page.request.post(`/api/ontologies/${id}/change-requests`, { data: { title, description: 'For the oversight test.', kind: 'feature', ops, submit: true } }));
    const done = await json(await page.request.post(`/api/change-requests/${cr.id}/reviews`, { data: { decision: 'approve', round: 1 } }));
    expect(done.status).toBe('merged');
  };
  const { namespace } = await json(await page.request.get(`/api/ontologies/${id}`));
  await merge('Add plot and shed', ['Plot', 'Shed'].map((n) => ({ op: 'addClass', localName: n, label: n.toLowerCase(), definition: `The ${n.toLowerCase()} someone looks after on an allotment site.` })));
  const first = await json(await page.request.post(`/api/ontologies/${id}/releases`, { data: {} }));
  await json(await page.request.post(`/api/releases/${first.id}/publish`, { data: {} }));
  await merge('Remove shed', [{ op: 'removeTerm', iri: `${namespace}Shed` }]);
  return id;
}

// Releases have no reviews, so nothing oversight could do ever approved one: under Independent oversight every major
// release failed its vote, whoever held the role.
test('oversight approves a major release by voting yes on it', async ({ page }) => {
  const id = await withMajorChange(page);
  const templates = (await json(await page.request.get('/api/governance/templates'))) as { templateId: string }[];
  await json(await page.request.put(`/api/ontologies/${id}/governance`, { data: { policy: templates.find((t) => t.templateId === 'odi-stewarded') } }));
  const release = await json(await page.request.post(`/api/ontologies/${id}/releases`, { data: {} }));
  expect([release.level, release.status]).toEqual(['major', 'voting']);

  // The owner is the only voting member. Their yes used to end the vote there and then, as rejected.
  await page.goto(`/o/${id}/releases/${release.id}`);
  await page.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(page.getByText('Oversight must approve major releases.')).toBeVisible();

  await signInAsPersona(page, 'Gareth Lewis');
  await page.goto(`/o/${id}/releases/${release.id}`);
  await expect(page.getByText('Your Yes is also how oversight approves this release.')).toBeVisible();
  await page.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(page.getByText(/^Published /)).toBeVisible();
});

// With no vote in the policy, a steward could publish a major release without oversight being asked at all.
test('a major release waits for oversight even when the policy holds no vote on releases', async ({ page }) => {
  const id = await withMajorChange(page);
  const { governance } = await json(await page.request.get(`/api/ontologies/${id}`));
  expect(governance.releases.major.vote).toBeUndefined();
  await json(await page.request.put(`/api/ontologies/${id}/governance`, { data: { policy: { ...governance, odiPrivilege: 'final-say' } } }));
  const release = await json(await page.request.post(`/api/ontologies/${id}/releases`, { data: {} }));

  await page.goto(`/o/${id}/releases/${release.id}`);
  await expect(page.getByText('Only Oversight can vote on releases at this level.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Yes', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: `Publish v${release.version}` })).toBeDisabled();

  await signInAsPersona(page, 'Gareth Lewis');
  await page.goto(`/o/${id}/releases/${release.id}`);
  await expect(page.getByText('Your Yes approves this release.')).toBeVisible();
  await page.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(page.getByText(/^Published /)).toBeVisible();
});
