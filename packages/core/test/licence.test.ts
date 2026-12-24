import { describe, expect, it } from 'vitest';
import { applyChangeOps, classifyChange, diffOntologies, fairCheck, fromLinkML, importOntology, lint, toLinkML, toShacl, LICENSE_STATUS_IRI, OntologyGraph } from '../src/index.js';

const file = (extra = '') => `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix dcterms: <http://purl.org/dc/terms/> . @prefix v: <https://example.org/v#> .
<https://example.org/v> a owl:Ontology ${extra}.
v:Visit a owl:Class ; rdfs:label "visit"@en ; skos:definition "An occasion when a person went somewhere."@en .`;
const typed = { title: 'Visits', description: 'Places people visited.', prefix: 'v' };
const CC0 = 'https://creativecommons.org/publicdomain/zero/1.0/';

describe('an ontology with no licence, or one nobody knows', () => {
  it('is refused until the person says so, and then says so itself, without a licence', async () => {
    await expect(importOntology(file(), typed)).rejects.toThrow(/or say that it has none or that you don’t know/);
    for (const licenseStatus of ['none', 'unknown'] as const) {
      const { graph } = await importOntology(file(), { ...typed, licenseStatus });
      const ttl = await graph.toTurtle();
      expect(ttl).toContain(`dcterms:rights <${LICENSE_STATUS_IRI[licenseStatus]}>`);
      expect(ttl).not.toContain('dcterms:license');
      expect(graph.metadata().license).toBeUndefined();
      expect((await OntologyGraph.fromTurtle(ttl)).metadata().licenseStatus).toBe(licenseStatus);
      // Starting again from that file needs no answer, and an answer given then wins.
      expect((await importOntology(ttl, typed)).graph.metadata().licenseStatus).toBe(licenseStatus);
      const known = (await importOntology(ttl, { ...typed, license: CC0 })).graph;
      expect(known.metadata()).toMatchObject({ license: CC0 });
      expect(await known.toTurtle()).not.toContain('spdx');
    }
    await expect(importOntology(file(), { ...typed, licenseStatus: 'maybe' as never })).rejects.toThrow(/none/);
  });

  it('keeps the licence a file names, whatever was said', async () => {
    const { graph } = await importOntology(file(`; dcterms:license <${CC0}> `), { ...typed, licenseStatus: 'none' });
    expect(graph.metadata()).toMatchObject({ license: CC0 });
    expect(graph.metadata().licenseStatus).toBeUndefined();
    const stated = await importOntology(file('; dcterms:rights "Free to use with credit." '), typed);
    expect(stated.graph.metadata().license).toBe('Free to use with credit.');
  });

  it('is advised to add one, which passes the checks once done', async () => {
    const { graph } = await importOntology(file(), { ...typed, licenseStatus: 'none' });
    const about = (g: OntologyGraph) => lint(g, { strict: true }).filter((i) => /licen[sc]e/.test(i.code)).map((i) => [i.severity, i.code]);
    expect(about(graph)).toEqual([['warning', 'header-license-not-stated']]);
    expect(fairCheck(graph).checks.find((c) => c.id === 'R1.1-license')).toMatchObject({ passed: false, message: expect.stringContaining('has no licence') });
    const after = applyChangeOps(graph, [{ op: 'setMetadata', set: { license: CC0 } }]).graph;
    expect(about(after)).toEqual([]);
    expect(await after.toTurtle()).not.toContain('dcterms:rights');
    expect(classifyChange(diffOntologies(graph, after), graph, after).level).toBe('patch');
    expect(diffOntologies(graph, after).terms[0].details).toEqual([expect.stringContaining('license: '), 'licenseStatus: none → ∅']);
    // Nothing said at all is still an error, as it was.
    expect(about(applyChangeOps(after, [{ op: 'setMetadata', set: { license: '' } }]).graph)).toEqual([['error', 'header-missing-license']]);
  });

  it('can take the place of a licence that was wrong, but never stand beside one', async () => {
    const { graph } = await importOntology(file(`; dcterms:license <${CC0}> `), typed);
    const after = applyChangeOps(graph, [{ op: 'setMetadata', set: { licenseStatus: 'unknown' } }]).graph;
    expect(after.metadata().license).toBeUndefined();
    expect(after.metadata().licenseStatus).toBe('unknown');
    expect(() => applyChangeOps(graph, [{ op: 'setMetadata', set: { licenseStatus: 'none', license: CC0 } }])).toThrow(/not both/);
    expect(() => applyChangeOps(graph, [{ op: 'setMetadata', set: { licenseStatus: 'maybe' as never } }])).toThrow(/unknown licenseStatus/);
  });

  it('changes no shape, and survives LinkML', async () => {
    const none = (await importOntology(file(), { ...typed, licenseStatus: 'none' })).graph;
    const cc0 = (await importOntology(file(), { ...typed, license: CC0 })).graph;
    expect(await toShacl(none)).toBe(await toShacl(cc0));
    expect(toLinkML(none)).not.toMatch(/^license:/m);
    const back = await fromLinkML(toLinkML(none));
    expect(back.metadata().license).toBeUndefined();
    expect(back.metadata().licenseStatus).toBe('none');
  });
});
