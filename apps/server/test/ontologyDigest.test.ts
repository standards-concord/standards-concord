import { expect, test } from 'vitest';
import { OntologyGraph } from '@concord/core';
import { FEW_NAMED_CHARS, ontologyDigest } from '../src/llm/context.js';

// What used to go wrong: past its first terms (150 for a meeting's analysis, 400 for drafting changes) the digest
// said only "… and N more terms". A vocabulary the size of DPV (over 1,000 terms) was mostly hidden from the model,
// so it couldn't tell that a term people discussed already existed. And DPV's terms, being classes and SKOS concepts
// at once, were each described twice, which used up the room twice as fast.
const vocabulary = (n: number) => `@prefix ex: <https://example.org/v#> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> .
<https://example.org/v> a owl:Ontology .
${Array.from({ length: n }, (_, i) => `ex:Term${String(i).padStart(4, '0')} a rdfs:Class, skos:Concept ; skos:prefLabel "Term ${i}" ; skos:definition "Term number ${i}." .`).join('\n')}
`;

test('a term that is a class and a SKOS concept is described once', async () => {
  const digest = ontologyDigest(await OntologyGraph.fromTurtle(vocabulary(3)));
  expect(digest.match(/ex:Term0001\b/g)).toHaveLength(1);
});

test('terms past the first ones are still named, so a model can see they exist', async () => {
  const digest = ontologyDigest(await OntologyGraph.fromTurtle(vocabulary(1200)), 150);
  // Described in full: the first 150.
  expect(digest).toContain('Term number 149.');
  expect(digest).not.toContain('Term number 150.');
  // Named, with their labels: every other one.
  expect(digest).toContain('ex:Term0150 "Term 150"');
  expect(digest).toContain('ex:Term1199 "Term 1199"');
  expect(digest).not.toMatch(/more terms/);
});

test('a vocabulary too large to name in full says how many terms it left out', async () => {
  const digest = ontologyDigest(await OntologyGraph.fromTurtle(vocabulary(3000)), 10);
  const left = Number(/… and (\d+) more terms/.exec(digest)?.[1]);
  expect(left).toBeGreaterThan(0);
  const named = digest.split('(named only): ')[1].split('\n')[0].split('; ').length;
  expect(10 + named + left).toBe(3000);
});

// Review of the first version: the 60,000-character name list went into every interview turn and every triage too,
// about 15,000 more tokens a call where nothing new is proposed.
test('calls that run often take a much shorter list of names', async () => {
  const g = await OntologyGraph.fromTurtle(vocabulary(1200));
  const full = ontologyDigest(g, 120);
  const short = ontologyDigest(g, 120, FEW_NAMED_CHARS);
  expect(short.length).toBeLessThan(full.length - 10_000);
  expect(short).toContain('ex:Term0120 "Term 120"');
  expect(short).toMatch(/… and \d+ more terms/);
});

test('a property that gives only "domain includes" and "range includes" shows them, marked as hints', async () => {
  const g = await OntologyGraph.fromTurtle(`@prefix dcam: <http://purl.org/dc/dcam/> . @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix ex: <https://example.org/v#> .
<https://example.org/v> a owl:Ontology . ex:A a rdfs:Class ; rdfs:label "A" . ex:B a rdfs:Class ; rdfs:label "B" .
ex:p a rdf:Property ; rdfs:label "p" ; dcam:domainIncludes ex:A ; dcam:rangeIncludes ex:B .`);
  const digest = ontologyDigest(g);
  expect(digest).toContain('ex:p "p" ~ex:A → ~ex:B');
  expect(digest).toContain('(~ before a domain or range');
});
