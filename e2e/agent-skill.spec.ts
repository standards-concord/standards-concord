import { test, expect, signIn } from './fixtures';

/**
 * Every version of a standard publishes an agent skill (SKILL.md) generated from
 * its public page: the terms, how to check data, the questions conforming data
 * should answer, and rules such as never inventing terms. Anyone can read it,
 * signed in or not, because it says nothing the public page doesn't.
 */

const PAGE = '/def/volunteering';

test.describe('Agent skill for a version', () => {
  test('a signed-out reader finds the skill on the public page and gets one that matches the version', async ({ page }) => {
    await page.goto(PAGE);
    await page.getByRole('tab', { name: 'Download and cite' }).click();
    const panel = page.getByRole('tabpanel', { name: 'Download and cite' });
    await expect(panel.getByRole('heading', { name: 'Use with AI agents' })).toBeVisible();
    const view = panel.getByRole('link', { name: 'View the skill' });
    const href = await view.getAttribute('href');
    expect(href).toMatch(/\/def\/volunteering\/\d+\.\d+\.\d+\/SKILL\.md$/);
    await expect(panel.getByRole('link', { name: 'Download SKILL.md' })).toHaveAttribute('download', 'SKILL.md');
    // The install line names the same skill as the file does.
    await expect(panel.getByText(/mkdir -p \.claude\/skills\/volunteering-data && curl -fsSL .*\/SKILL\.md/)).toBeVisible();

    const res = await page.request.get(href!);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toMatch(/^text\/markdown/);
    const skill = await res.text();
    const version = /\/def\/volunteering\/([^/]+)\/SKILL\.md$/.exec(href!)![1];
    expect(skill).toMatch(/^---\nname: volunteering-data\ndescription: "/);
    expect(skill).toContain(`version ${version}`);
    for (const heading of ['## Rules', '## Check the data you produce', '## Reference', '### Classes']) expect(skill).toContain(heading);
    expect(skill).toContain('`vol:`');
  });

  test('a signed-in working group member gets the same skill, and the draft says it may change', async ({ page, playwright, baseURL }) => {
    const anonymous = await playwright.request.newContext({ baseURL });
    const signedOut = await (await anonymous.get(`${PAGE}/latest/SKILL.md`)).text();
    await anonymous.dispose();
    await signIn(page, { name: 'Skill contributor', role: 'contributor' });
    const latest = await (await page.request.get(`${PAGE}/latest/SKILL.md`)).text();
    // Membership adds nothing: the skill only ever holds what the public page shows.
    expect(latest).toBe(signedOut);
    expect(latest).toContain('name: volunteering-data');
    expect(latest).not.toContain('unreleased working draft');

    // The draft's page offers the draft's skill, which warns that its terms may change.
    await page.goto(`${PAGE}/draft#tab-download`);
    const view = page.getByRole('tabpanel', { name: 'Download and cite' }).getByRole('link', { name: 'View the skill' });
    await expect(view).toHaveAttribute('href', /\/def\/volunteering\/draft\/SKILL\.md$/);
    const draft = await page.request.get((await view.getAttribute('href'))!);
    expect(draft.status()).toBe(200);
    expect(await draft.text()).toContain('unreleased working draft');
    // A version that doesn't exist has no skill.
    expect((await page.request.get(`${PAGE}/99.0.0/SKILL.md`)).status()).toBe(404);
  });
});
