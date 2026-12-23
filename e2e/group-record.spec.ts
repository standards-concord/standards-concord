import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test, expect, demoOntology, settle, signIn, signInAsPersona, uniq } from './fixtures';

/**
 * "Download everything" on Source & export: a group's whole record as one zip. What it may contain for whom is
 * covered in detail by apps/server/test/record.test.ts; here, the button, the file a browser gets, and who sees it.
 */

/** The names and contents of a zip, read by Python's own reader rather than ours. */
function unzip(file: string): Record<string, string> {
  const script = 'import json,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps({n: z.read(n).decode("utf-8") for n in z.namelist()}))';
  return JSON.parse(execFileSync('python3', ['-I', '-c', script, file], { maxBuffer: 200e6 }).toString());
}

for (const width of [1400, 390]) {
  test(`a member downloads everything their group decided at ${width}px`, async ({ page }) => {
    // There was no way to take a group's record away: only the ontology's text could be downloaded.
    await page.setViewportSize({ width, height: 900 });
    await signInAsPersona(page, 'Tom Okafor');
    const demo = await demoOntology(page.request);
    await page.goto(`/o/${demo.id}/source`);
    await settle(page);
    await expect(page.getByRole('heading', { name: 'Keep a copy of everything' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Download everything' }).click()]);
    expect(download.suggestedFilename()).toMatch(/\.zip$/);
    const file = await download.path();
    expect(readFileSync(file).subarray(0, 2).toString()).toBe('PK');
    const files = unzip(file);
    expect(Object.keys(files)).toEqual(expect.arrayContaining(['README.md', 'decisions.md', 'ontology.ttl', 'record/change-requests.json', 'record/policy.json', 'record/members.json', 'record/releases.json', 'record/use-cases.json', 'record/activity.json']));
    expect(files['ontology.ttl']).toContain('owl:Ontology');
    expect(JSON.parse(files['record/change-requests.json']).length).toBeGreaterThan(0);
    expect(files['decisions.md']).toContain('Tom Okafor');
    // Nothing to contact or impersonate anyone with.
    expect(Object.values(files).join('\n')).not.toMatch(/"(email|providers|passwordHash|tokenHash|secret)"/);
  });
}

test('someone outside the group is offered the ontology but not its record', async ({ page }) => {
  await signIn(page, { name: `Record owner ${uniq()}` });
  const r = await page.request.post('/api/ontologies', { data: { title: `Record ${uniq()}`, prefix: 'rec', description: 'A group with a record of its own.' } });
  const o = (await r.json()) as { id: string };
  await signIn(page, { name: `Outsider ${uniq()}` });
  await page.goto(`/o/${o.id}/source`);
  await settle(page);
  await expect(page.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Download everything' })).toHaveCount(0);
  expect((await page.request.get(`/api/ontologies/${o.id}/record.zip`)).status()).toBe(403);
  await page.context().clearCookies();
  expect((await page.request.get(`/api/ontologies/${o.id}/record.zip`)).status()).toBe(401);
});
