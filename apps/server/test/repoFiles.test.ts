import { OntologyGraph } from '@concord/core';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { knownLicence } from '../src/licences.js';
import { bibtex, citationCff, citationOf } from '../src/public/citation.js';
import { createProject, findProject } from '../src/services/ontologies.js';
import { ontologyStore } from '../src/services/ontologyStore.js';
import { repoFiles } from '../src/services/repoFiles.js';
import { seedDemo } from '../src/services/simulation.js';
import { createUser } from '../src/services/users.js';

// The files at the top of an ontology's repository (README, LICENSE, CITATION.cff, CONTRIBUTING, issue forms), written
// into each release commit so the repository explains itself on GitHub, and the citation forms on the public page.
const ttl = (extra = '') => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix dcterms: <http://purl.org/dc/terms/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> .
<https://example.org/plots> a owl:Ontology ; dcterms:title "Allotment {plots}" ; dcterms:description "Who rents which plot." ${extra}.
<https://example.org/plots#Plot> a owl:Class ; rdfs:label "plot"@en ; skos:definition "A piece of land someone rents."@en .`;

describe('citing an ontology', () => {
  it('writes CITATION.cff that parses, with a stand-in author when none is named', async () => {
    const g = await OntologyGraph.fromTurtle(ttl('; dcterms:license <http://creativecommons.org/licenses/by/4.0/legalcode>'));
    const c = citationOf(g.metadata(), { title: 'Plots', ontologyIRI: 'https://example.org/plots', version: '1.2.0', date: '2026-12-27T10:00:00Z' });
    const cff = parse(citationCff(c));
    expect(cff).toMatchObject({ 'cff-version': '1.2.0', type: 'dataset', title: 'Allotment {plots}', authors: [{ name: 'Allotment {plots} contributors' }], version: '1.2.0', license: 'CC-BY-4.0', abstract: 'Who rents which plot.' });
    expect(String(cff['date-released'] instanceof Date ? cff['date-released'].toISOString().slice(0, 10) : cff['date-released'])).toBe('2026-12-27');
  });

  it('names the creators, and keeps BibTeX’s braces from breaking the entry', async () => {
    const g = await OntologyGraph.fromTurtle(ttl('; dcterms:creator "Ana Lima", "Plot Society", <https://orcid.org/0000-0000-0000-0000>'));
    const c = citationOf(g.metadata(), { title: 'Plots', ontologyIRI: 'https://example.org/plots', version: '1.0.0', date: '2026-01-05' });
    expect(c.authors).toEqual(['Ana Lima', 'Plot Society']);
    const b = bibtex(c);
    expect(b).toMatch(/^@misc\{allotmentplots2026,/);
    expect(b).toContain('author = {{Ana Lima} and {Plot Society}}');
    expect(b).toContain('title = {{Allotment \\{plots\\}}}');
    expect(bibtex({ ...c, title: 'Rates & fees: 100% of plot_size #1' })).toContain('Rates \\& fees: 100\\% of plot\\_size \\#1');
    // A urn: address isn't allowed as CITATION.cff's url, so it is left out rather than make the file invalid.
    expect(citationCff({ ...c, url: 'urn:x-plots:1' })).not.toContain('url:');
    // Every brace opened is closed: the entry reads as one.
    expect((b.match(/(?<!\\)\{/g) ?? []).length).toBe((b.match(/(?<!\\)\}/g) ?? []).length);
  });

  it('knows a licence by any of its usual addresses', () => {
    expect(knownLicence('http://creativecommons.org/licenses/by/4.0/legalcode')?.spdx).toBe('CC-BY-4.0');
    expect(knownLicence('https://creativecommons.org/publicdomain/zero/1.0')?.spdx).toBe('CC0-1.0');
    expect(knownLicence('https://opensource.org/licenses/MIT')?.spdx).toBe('MIT');
    expect(knownLicence('https://example.org/my-licence')).toBeUndefined();
  });
});

describe('the files at the top of an ontology’s repository', () => {
  let app: ReturnType<typeof createApp>;
  beforeAll(async () => {
    await openDb();
    await seedDemo();
    app = createApp();
  });

  it('explains the ontology, carries the licence’s full text, and points people to the group', async () => {
    const owner = await createUser({ name: 'Repo files owner', provider: 'demo', subject: `repo-files-${Date.now()}` });
    const project = await createProject({ title: `Repo files ${Date.now()}`, description: 'Who rents which plot.', prefix: 'rf' }, owner);
    const graph = await ontologyStore.working(project);
    const files = repoFiles(project, graph, { version: '0.1.0', date: '2026-12-27' });
    expect(Object.keys(files).sort()).toEqual(['.github/ISSUE_TEMPLATE/config.yml', '.github/ISSUE_TEMPLATE/problem.yml', '.github/ISSUE_TEMPLATE/suggest-a-term.yml', '.zenodo.json', 'CITATION.cff', 'CONTRIBUTING.md', 'LICENSE', 'README.md']);
    // New ontologies get CC BY 4.0: the full text, as GitHub and Zenodo look for.
    expect(files.LICENSE).toContain('Creative Commons Attribution 4.0 International');
    expect(files.LICENSE!.length).toBeGreaterThan(10_000);
    expect(files['README.md']).toContain(`<${project.ontologyIRI}>`);
    expect(files['README.md']).toContain(`/o/${project.id}>`);
    for (const form of ['config.yml', 'problem.yml', 'suggest-a-term.yml']) expect(() => parse(files[`.github/ISSUE_TEMPLATE/${form}`]!)).not.toThrow();
    expect(parse(files['.github/ISSUE_TEMPLATE/config.yml']!).contact_links[0].url).toContain(`/o/${project.id}`);
    // Zenodo's description: only the fields Concord's own .zenodo.json uses (Zenodo fails an archive on others).
    const zenodo = JSON.parse(files['.zenodo.json']!);
    expect(Object.keys(zenodo).sort()).toEqual(['access_right', 'creators', 'description', 'keywords', 'license', 'title', 'upload_type']);
    expect(zenodo).toMatchObject({ upload_type: 'dataset', license: 'cc-by-4.0', access_right: 'open' });
    // With its licence taken away, the release takes LICENSE away too, rather than leave the old one, and
    // .zenodo.json, so Zenodo reads the repository itself instead of being told a licence.
    const unlicensed = repoFiles(project, await OntologyGraph.fromTurtle(ttl()), { version: '0.2.0', date: '2026-12-28' });
    expect(unlicensed.LICENSE).toBeNull();
    expect(unlicensed['.zenodo.json']).toBeNull();
  });

  it('are written into the release commit, beside the ontology', async () => {
    const owner = await createUser({ name: 'Repo files releaser', provider: 'demo', subject: `repo-files-r-${Date.now()}` });
    const project = await createProject({ title: `Repo files release ${Date.now()}`, description: 'Released.', prefix: 'rr' }, owner);
    const graph = await ontologyStore.working(project);
    await ontologyStore.writeRelease(project, '0.1.0', graph, {}, 'First.', { name: 'Test' }, undefined, undefined, repoFiles(project, graph, { version: '0.1.0', date: '2026-12-27' }));
    expect(await ontologyStore.readRepoFile(project, 'CITATION.cff')).toContain('version: "0.1.0"');
    expect(await ontologyStore.readRepoFile(project, '.github/ISSUE_TEMPLATE/problem.yml')).toContain('Report a problem');
    expect(await ontologyStore.readRepoFile(project, 'README.md')).toContain('**Latest version:** 0.1.0');
    expect(await ontologyStore.readRepoFile(project, '../secret')).toBeUndefined();
  });

  it('serves CITATION.cff beside a published version, and offers BibTeX on its page', async () => {
    const demo = (await findProject('volunteering'))!;
    const version = (await ontologyStore.versions(demo)).at(-1)!;
    const cff = await request(app).get(`/def/volunteering/${version}/CITATION.cff`).expect(200);
    expect(cff.headers['content-disposition']).toContain('CITATION.cff');
    expect(parse(cff.text)).toMatchObject({ 'cff-version': '1.2.0', version });
    expect(parse((await request(app).get('/def/volunteering/latest/CITATION.cff').expect(200)).text).version).toBeDefined();
    await request(app).get('/def/volunteering/99.99.99/CITATION.cff').expect(404);
    const page = (await request(app).get(`/def/volunteering/${version}`).set('Accept', 'text/html').expect(200)).text;
    expect(page).toContain('<summary>BibTeX</summary>');
    expect(page).toContain('CITATION.cff" download>Download CITATION.cff</a>');
  });
});
