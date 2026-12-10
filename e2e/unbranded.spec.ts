import type { Page } from '@playwright/test';
import { test, expect, demoOntology, expectNoCrash, settle, signIn, signInAsPersona } from './fixtures';

/**
 * Concord carries no ODI branding: no ODI logo, no "ODI" look, no "from the Open Data Institute" line,
 * and the governance role for an outside body is plain "Oversight".
 *
 * What used to go wrong: the default look was the ODI's own brand, with the ODI logo ahead of Concord's
 * mark in the masthead; the footer, the walkthrough and the feedback page said Concord came from the ODI;
 * and the oversight role, its policy settings and a governance template were all named after the ODI.
 * The privacy page still says who runs this deployment and how to reach them, so it is left out here.
 */

const LOOKS = ['concord', 'spec', 'civic', 'workbench', 'classic'] as const;
const NAMES_THE_ODI = /\bODI\b|Open Data Institute/;
const look = (page: Page) => page.evaluate(() => document.documentElement.dataset.look);

async function expectUnbranded(page: Page, path: string) {
  await page.goto(path);
  await settle(page);
  await expectNoCrash(page);
  // Text a person reads, and names a screen reader announces (the ODI logo was an img named "Open Data Institute").
  expect(await page.locator('body').innerText(), path).not.toMatch(NAMES_THE_ODI);
  const labels = await page.locator('[aria-label], [title], img[alt]').evaluateAll((els) =>
    els.map((el) => [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('alt')].filter(Boolean).join(' ')),
  );
  expect(labels.filter((l) => /\bODI\b|Open Data Institute/.test(l)), path).toEqual([]);
}

test.describe('no ODI branding', () => {
  test('a signed-out visitor sees no ODI name or logo, in any look', async ({ page }) => {
    for (const id of LOOKS) {
      await expectUnbranded(page, `/login?look=${id}`);
      expect(await look(page)).toBe(id);
    }
    for (const path of ['/welcome', '/alpha', '/feedback', '/appearance']) await expectUnbranded(page, path);
  });

  test('the oversight member sees no ODI name, and their role is called Oversight', async ({ page, request }) => {
    const demo = await demoOntology(request);
    await signInAsPersona(page, 'Daniel Brooks');
    for (const path of ['/', `/o/${demo.id}`, `/o/${demo.id}/changes`, `/o/${demo.id}/source`, `/o/${demo.id}/governance`, '/feedback', '/settings'])
      await expectUnbranded(page, path);
    // Governance names the role and its powers without the ODI.
    await page.goto(`/o/${demo.id}/governance`);
    await settle(page);
    await expect(page.getByRole('button', { name: /Ownership, oversight and automation/ })).toBeVisible();
    // The account button names the role a tester is trying Concord as.
    await expect(page.getByRole('button', { name: /Daniel Brooks \(Oversight\)/ })).toBeVisible();
  });

  test('a contributor, who cannot change the policy, sees no ODI name either', async ({ page, request }) => {
    const demo = await demoOntology(request);
    await signInAsPersona(page, 'Aisha Rahman');
    for (const path of ['/', `/o/${demo.id}`, `/o/${demo.id}/governance`, `/o/${demo.id}/use-cases`]) await expectUnbranded(page, path);
    await expect(page.getByRole('button', { name: 'Edit policy' })).toHaveCount(0);
  });

  test('a new ontology can start from the Independent oversight template', async ({ page }) => {
    await signIn(page, { name: 'Template tester' });
    const templates = (await (await page.request.get('/api/governance/templates')).json()) as { templateId: string; name: string; description: string }[];
    expect(templates.map((t) => `${t.name} ${t.description}`).join(' ')).not.toMatch(NAMES_THE_ODI);
    expect(templates.find((t) => t.templateId === 'odi-stewarded')?.name).toBe('Independent oversight');
  });

  test('someone who saved the old ODI look gets the Concord look, before paint and in the app', async ({ page }) => {
    await page.addInitScript(() => {
      if (!sessionStorage.getItem('seeded')) {
        localStorage.setItem('concord-look', 'odi');
        sessionStorage.setItem('seeded', '1');
      }
      document.addEventListener('DOMContentLoaded', () => ((window as unknown as { bootLook?: string }).bootLook = document.documentElement.dataset.look));
    });
    await page.goto('/appearance');
    await settle(page);
    expect(await page.evaluate(() => (window as unknown as { bootLook?: string }).bootLook)).toBe('concord');
    expect(await look(page)).toBe('concord');
    expect(await page.evaluate(() => localStorage.getItem('concord-look'))).toBe('concord');
    const group = page.getByRole('radiogroup', { name: 'Visual style' });
    await expect(group.getByRole('radio', { name: /^Concord/ })).toHaveAttribute('aria-checked', 'true');
    await expect(group.getByRole('radio', { name: /ODI/ })).toHaveCount(0);
  });

  test('an old ?look=odi link opens the Concord look', async ({ page }) => {
    await page.goto('/login?look=odi');
    expect(await look(page)).toBe('concord');
    await page.goto('/login');
    expect(await look(page)).toBe('concord');
  });
});
