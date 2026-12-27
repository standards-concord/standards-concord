import type { Page } from '@playwright/test';
import { test, expect, demoOntology, expectNoCrash, settle, signIn, signInAsPersona, uniq } from './fixtures';

/**
 * Concord carries no ODI branding: no ODI logo, no "ODI" look, no "from the Open Data Institute" line,
 * and the governance role for an outside body is plain "Oversight".
 *
 * What used to go wrong: the default look was the ODI's own brand, with the ODI logo ahead of Concord's
 * mark in the masthead; the footer, the walkthrough and the feedback page said Concord came from the ODI;
 * and the oversight role, its policy settings and a governance template were all named after the ODI.
 * The privacy page still says who runs this deployment and how to reach them, so it is left out here.
 * New ontologies' IRIs are under w3id.org/concord rather than w3id.org/odi.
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
    // The rest in the default look (a ?look= is remembered, so go back to it first).
    for (const path of ['/welcome?look=concord', '/alpha', '/feedback', '/appearance']) await expectUnbranded(page, path);
    expect(await look(page)).toBe('concord');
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
    for (const path of ['/', `/o/${demo.id}`, `/o/${demo.id}/use-cases`, `/o/${demo.id}/governance`]) await expectUnbranded(page, path);
    // Still on Governance: the policy reads in plain words, and a contributor has no way to edit it.
    await expect(page.getByRole('button', { name: /Ownership, oversight and automation/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit policy' })).toHaveCount(0);
  });

  test('an ontology started from the Independent oversight template names no ODI anywhere in its policy', async ({ page }) => {
    // A flow that sets governance makes its own ontology rather than edit the shared demo one.
    await signIn(page, { name: `Oversight owner ${uniq()}` });
    await page.goto('/');
    await page.getByRole('button', { name: 'New ontology' }).click();
    const d = page.getByRole('dialog', { name: 'New ontology' });
    const id = uniq();
    const title = `Oversight register ${id}`;
    await d.getByLabel('Title').fill(title);
    await d.getByLabel('Prefix').fill(`ov${id}`.replace(/[^a-z0-9]/g, '').slice(0, 12));
    await d.getByLabel('Description').fill('Who oversees which data standard.');
    const policy = d.getByLabel('Governance policy');
    await policy.selectOption({ label: 'Independent oversight' });
    expect((await policy.locator('option').allTextContents()).join(' | ')).not.toMatch(NAMES_THE_ODI);
    await expect(d.getByText(/^For standards an independent body oversees\./)).toBeVisible();
    await d.getByRole('button', { name: 'Create ontology' }).click();
    await expect(page).toHaveURL(/\/o\/[^/]+$/);
    const ontologyPath = new URL(page.url()).pathname;
    await expectUnbranded(page, ontologyPath);
    await expect(page.getByText(/Decisions follow the Independent oversight policy/)).toBeVisible();

    // As its owner, open every part of the policy, the editor included, and read it all.
    await page.goto(`${ontologyPath}/governance`);
    await settle(page);
    await page.getByRole('button', { name: /Ownership, oversight and automation/ }).click();
    await expect(page.getByText('Oversight powers', { exact: true })).toBeVisible();
    expect(await page.locator('main').innerText()).not.toMatch(NAMES_THE_ODI);
    await page.getByRole('button', { name: 'Edit policy' }).click();
    await expect(page.getByRole('combobox', { name: 'Oversight powers' })).toHaveValue('final-say');
    expect(await page.locator('main').innerText()).not.toMatch(NAMES_THE_ODI);
  });

  // New ontologies used to be given https://w3id.org/odi/<slug>, a w3id.org directory that belongs to an unrelated
  // project: the ODI's name in every new IRI, and an address that never reached Concord.
  test('a new ontology gets an IRI under w3id.org/concord, shown on its overview and its public page', async ({ page }) => {
    await signIn(page, { name: `IRI owner ${uniq()}` });
    await page.goto('/');
    await page.getByRole('button', { name: 'New ontology' }).click();
    const d = page.getByRole('dialog', { name: 'New ontology' });
    const id = uniq();
    await d.getByLabel('Title').fill(`Allotment plots ${id}`);
    await d.getByLabel('Prefix').fill(`ap${id}`.replace(/[^a-z0-9]/g, '').slice(0, 12));
    await d.getByLabel('Description').fill('Who rents which allotment plot.');
    await d.getByRole('button', { name: 'Create ontology' }).click();
    await expect(page).toHaveURL(/\/o\/[^/]+$/);
    await settle(page);
    await page.getByRole('button', { name: 'Ontology details' }).click();
    // The IRI itself, not its whole row: the row also says whether the address works.
    const details = page.getByRole('definition').getByText(/^https:\/\/w3id\.org\/concord\/allotment-plots-[a-z0-9-]+$/);
    await expect(details).toHaveCount(1);
    const iri = (await details.innerText()).trim();
    const slug = iri.split('/').pop()!;
    expect(await page.locator('main').innerText()).not.toContain('w3id.org/odi');

    // Signed out, the ontology's public page names the same IRI.
    await page.context().clearCookies();
    await page.goto(`/def/${slug}`);
    await expect(page.getByText(iri, { exact: true }).first()).toBeVisible();
    expect(await page.locator('body').innerText()).not.toContain('w3id.org/odi');
    // Concord's shared w3id.org/concord redirect covers it: no per-ontology rules to add.
    await page.goto(`/def/${slug}#tab-download`);
    await expect(page.getByText(/redirects every ontology made with Concord to its page on standards-concord\.vercel\.app/)).toBeVisible();
    await expect(page.getByText('Redirect rules')).toHaveCount(0);
  });

  test('a signed-out visitor cannot start an ontology, so mints no IRI', async ({ page, request }) => {
    await page.goto('/');
    await settle(page);
    await expect(page.getByRole('button', { name: 'New ontology' })).toHaveCount(0);
    expect((await request.post('/api/ontologies', { data: { title: `No session ${uniq()}`, description: 'Refused.', prefix: 'ns' } })).status()).toBe(401);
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

  test('an old ?look=odi link opens the Concord look, even over another saved look', async ({ page }) => {
    // Seeded with another look, so an unrecognised ?look=odi (which keeps the saved look) can't pass by accident.
    await page.addInitScript(() => {
      if (!sessionStorage.getItem('seeded')) {
        localStorage.setItem('concord-look', 'civic');
        sessionStorage.setItem('seeded', '1');
      }
    });
    await page.goto('/login');
    expect(await look(page)).toBe('civic');
    await page.goto('/login?look=odi');
    expect(await look(page)).toBe('concord');
    expect(await page.evaluate(() => localStorage.getItem('concord-look'))).toBe('concord');
    await page.goto('/login');
    expect(await look(page)).toBe('concord');
  });

  test('a saved odi look wins over an interim one, before paint and in the app', async ({ page }) => {
    // Without the rename, the boot script would skip the unknown "odi" and take the interim key's workbench.
    await page.addInitScript(() => {
      if (!sessionStorage.getItem('seeded')) {
        localStorage.setItem('concord-look', 'odi');
        localStorage.setItem('concord-look-2', 'workbench');
        sessionStorage.setItem('seeded', '1');
      }
      new MutationObserver((_, obs) => {
        if (document.documentElement.dataset.look) {
          (window as unknown as { bootLook?: string }).bootLook = document.documentElement.dataset.look;
          obs.disconnect();
        }
      }).observe(document, { attributes: true, subtree: true, attributeFilter: ['data-look'] });
    });
    await page.goto('/login');
    expect(await page.evaluate(() => (window as unknown as { bootLook?: string }).bootLook)).toBe('concord');
    expect(await look(page)).toBe('concord');
  });

  // Only a no-crash check: the renamed look is also the default, so the result is the same on every path.
  test('a saved odi look does not break the page when storage refuses writes', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('concord-look', 'odi');
      Storage.prototype.setItem = () => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      };
    });
    await page.goto('/login');
    expect(await look(page)).toBe('concord');
  });
});
