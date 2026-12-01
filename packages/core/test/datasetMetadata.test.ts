import { describe, expect, it } from 'vitest';
import { DataFactory } from 'n3';
import { checkDatasetMetadata, parseData } from '../src/index.js';

const P = `@prefix dcat: <http://www.w3.org/ns/dcat#> . @prefix dcterms: <http://purl.org/dc/terms/> . @prefix prov: <http://www.w3.org/ns/prov#> . @prefix schema: <https://schema.org/> . @prefix ex: <https://example.org/> .\n`;
const check = async (ttl: string, hierarchy = [] as Parameters<typeof checkDatasetMetadata>[1]) => checkDatasetMetadata(await parseData(P + ttl, 'turtle'), hierarchy);
const found = (m: Awaited<ReturnType<typeof check>>) => Object.fromEntries(m.items.map((i) => [i.key, i.found]));

describe('dataset metadata advice', () => {
  it('says nothing about data that does not describe a dataset, rather than guessing which node is one', async () => {
    expect(await check('ex:a a ex:Thing ; dcterms:title "A" .')).toEqual({ datasets: [], total: 0, items: [] });
  });

  it('finds each piece of information a publisher has to give, and what is missing', async () => {
    const m = await check(`ex:d a dcat:Dataset ; dcterms:publisher ex:org ; dcterms:modified "2026-11-30" .`);
    expect(m.datasets).toEqual(['https://example.org/d']);
    expect(found(m)).toEqual({ licence: false, publisher: true, contact: false, updates: true, provenance: false });
    expect(m.items.find((i) => i.key === 'licence')).toMatchObject({ missingOn: ['https://example.org/d'], suggest: 'dcterms:license' });
  });

  it('accepts schema.org on either scheme, and a licence on a distribution', async () => {
    const m = await check(`ex:d a <http://schema.org/Dataset> ; <http://schema.org/creator> ex:me ; schema:contactPoint ex:desk ; schema:dateModified "2026" ; schema:isBasedOn ex:src ; dcat:distribution ex:csv . ex:csv dcterms:license <https://creativecommons.org/licenses/by/4.0/> .`);
    expect(found(m)).toEqual({ licence: true, publisher: true, contact: true, updates: true, provenance: true });
  });

  it('counts an ontology class declared a subclass of dcat:Dataset, at any depth', async () => {
    const q = (s: string, o: string) => DataFactory.quad(DataFactory.namedNode(s), DataFactory.namedNode('http://www.w3.org/2000/01/rdf-schema#subClassOf'), DataFactory.namedNode(o));
    const hierarchy = [q('https://example.org/Register', 'https://example.org/Collection'), q('https://example.org/Collection', 'http://www.w3.org/ns/dcat#Dataset')];
    const m = await check('ex:r a ex:Register ; dcterms:license ex:ogl ; prov:wasDerivedFrom ex:census .', hierarchy);
    expect(m.datasets).toEqual(['https://example.org/r']);
    expect(found(m)).toMatchObject({ licence: true, provenance: true, contact: false });
  });

  it('reports which of several datasets lack something', async () => {
    const m = await check('ex:a a dcat:Dataset ; dcterms:license ex:l . ex:b a dcat:Dataset .');
    expect(m.items.find((i) => i.key === 'licence')).toMatchObject({ found: false, missingOn: ['https://example.org/b'] });
  });

  it('says how many datasets it checked when there are more than it looks at', async () => {
    const ttl = Array.from({ length: 30 }, (_, i) => `ex:d${i} a dcat:Dataset${i === 25 ? '' : ' ; dcterms:license ex:l'} .`).join('\n');
    const m = await check(ttl);
    expect(m.datasets).toHaveLength(20);
    expect(m.total).toBe(30);
  });

  it('names a dataset without an IRI as a blank node, and never takes a literal for a node', async () => {
    const m = await check('[] a dcat:Dataset ; dcat:distribution "https://example.org/other" . ex:other dcterms:license ex:l .');
    expect(m.datasets).toHaveLength(1);
    expect(m.datasets[0]).toMatch(/^_:/);
    expect(found(m).licence).toBe(false);
  });

  // `ex:x a "…dcat#Dataset"` (a literal, not a class) used to make ex:x a dataset.
  it('does not take a literal type for a dataset class', async () => {
    expect((await check('ex:x a "http://www.w3.org/ns/dcat#Dataset" .')).datasets).toEqual([]);
  });

  // A long subclass chain listed deepest-first, or thousands of distributions on one dataset, used to take
  // tens of seconds, past the validator's time limit.
  it('stays fast on large adversarial data', async () => {
    const sub = 'http://www.w3.org/2000/01/rdf-schema#subClassOf';
    const chain = Array.from({ length: 25_000 }, (_, i) => DataFactory.quad(DataFactory.namedNode(`https://example.org/C${i + 1}`), DataFactory.namedNode(sub), DataFactory.namedNode(i === 24_999 ? 'http://www.w3.org/ns/dcat#Dataset' : `https://example.org/C${i + 2}`)));
    const typed = DataFactory.quad(DataFactory.namedNode('https://example.org/x'), DataFactory.namedNode('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'), DataFactory.namedNode('https://example.org/C1'));
    let started = Date.now();
    expect(checkDatasetMetadata([typed, ...chain]).datasets).toEqual(['https://example.org/x']);
    expect(Date.now() - started).toBeLessThan(1000);
    const dist = Array.from({ length: 25_000 }, (_, i) => DataFactory.quad(DataFactory.namedNode('https://example.org/d'), DataFactory.namedNode('http://www.w3.org/ns/dcat#distribution'), DataFactory.namedNode(`https://example.org/f${i}`)));
    started = Date.now();
    checkDatasetMetadata([DataFactory.quad(DataFactory.namedNode('https://example.org/d'), DataFactory.namedNode('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'), DataFactory.namedNode('http://www.w3.org/ns/dcat#Dataset')), ...dist]);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
