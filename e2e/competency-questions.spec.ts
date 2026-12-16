import { test, expect, demoOntology, settle, signInAsPersona } from './fixtures';

/**
 * Competency questions run on sparq, the engine that also does OWL 2 DL reasoning, SHACL and the
 * Query tab (they used to run on Oxigraph). These drive the questions where people meet them:
 * the overview's health panel, and the ontology's SPARQL endpoint.
 */
const QUESTION = 'Which volunteering opportunities support the environment, and which organisations offer them?';
const ANSWER = 'https://example.org/volunteering-data/parkCleanUp';

test.describe('competency questions on sparq', () => {
  test('an editor opens a demo question to its answer; a reviewer sees only that it is answerable', async ({ page, request }) => {
    const demo = await demoOntology(request);
    const open = async () => {
      await page.goto(`/o/${demo.id}`);
      await settle(page);
      const health = page.locator('#health');
      const cqs = health.getByRole('button', { name: /Competency questions/ });
      if ((await cqs.getAttribute('aria-expanded')) !== 'true') await cqs.click();
      return health;
    };

    await signInAsPersona(page, 'Tom Okafor');
    let health = await open();
    await health.getByRole('button', { name: QUESTION }).click();
    await expect(health.getByRole('columnheader', { name: '?opportunity' })).toBeVisible();
    await expect(health.getByRole('cell', { name: ANSWER })).toBeVisible();

    await signInAsPersona(page, 'Mei Chen');
    health = await open();
    const row = health.getByRole('listitem').filter({ hasText: QUESTION });
    await expect(row.getByRole('img', { name: 'Answerable' })).toBeVisible();
    await expect(health.getByRole('cell', { name: ANSWER })).toHaveCount(0);
  });

  test('the SPARQL endpoint answers CONSTRUCT and DESCRIBE with triples and refuses updates', async ({ page, request }) => {
    const demo = await demoOntology(request);
    await signInAsPersona(page, 'Aisha Rahman');
    const ask = (query: string) => page.request.post(`/api/ontologies/${demo.id}/sparql`, { data: { query } });

    const construct = await ask('PREFIX owl: <http://www.w3.org/2002/07/owl#>\nCONSTRUCT { ?c a owl:Class } WHERE { ?c a owl:Class } LIMIT 3');
    expect(construct.ok()).toBe(true);
    const triples = ((await construct.json()) as { rows: Record<string, string>[] }).rows;
    expect(triples.length).toBeGreaterThan(0);
    for (const t of triples) expect(t).toEqual({ subject: expect.any(String), predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'http://www.w3.org/2002/07/owl#Class' });

    const describe = await ask(`DESCRIBE <${triples[0].subject}>`);
    expect(describe.ok()).toBe(true);
    expect(((await describe.json()) as { rows: Record<string, string>[] }).rows.some((r) => r.subject === triples[0].subject)).toBe(true);

    const update = await ask('INSERT DATA { <urn:a> <urn:b> <urn:c> }');
    expect(update.status()).toBe(400);
  });
});
