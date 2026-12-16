import { describe, expect, it } from 'vitest';
import { applyImportRules, importRuleFailures, OntologyGraph, resolveImportClosure, validate, type ImportResolver, type ResolvedImport } from '../src/index.js';
import type { ValidationReport } from '../src/types.js';

const P = '@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix dct: <http://purl.org/dc/terms/> .';

const BASE = `${P} @prefix : <https://ex.org/base#> .
<https://ex.org/base> a owl:Ontology ; rdfs:label "Base" .
:Person a owl:Class ; rdfs:label "person" .
:Organisation a owl:Class ; rdfs:label "organisation" ; owl:disjointWith :Person .`;

// Imports the base and declares a class under two classes the base keeps apart: impossible, and the mid ontology's to fix.
const MID = `${P} @prefix : <https://ex.org/mid#> . @prefix b: <https://ex.org/base#> .
<https://ex.org/mid> a owl:Ontology ; rdfs:label "Mid" ; owl:imports <https://ex.org/base> .
b:Person a owl:Class . b:Organisation a owl:Class .
:Hybrid a owl:Class ; rdfs:label "hybrid" ; rdfs:subClassOf b:Person , b:Organisation .`;

const app = (imports: string[]) => `${P} @prefix : <https://ex.org/app#> .
<https://ex.org/app> a owl:Ontology ; rdfs:label "App" ; rdfs:comment "An app." ; dct:license <https://creativecommons.org/licenses/by/4.0/> ${imports.map((i) => `; owl:imports <${i}> `).join('')}.
:Member a owl:Class ; rdfs:label "member" ; skos:definition "Someone who belongs." .`;

async function resolverFor(map: Record<string, string>): Promise<ImportResolver> {
  const graphs = Object.fromEntries(await Promise.all(Object.entries(map).map(async ([iri, ttl]) => [iri, await OntologyGraph.fromTurtle(ttl)] as const)));
  return async (iri) => {
    const graph = graphs[iri];
    if (!graph) return null;
    return { iri, graph, title: graph.metadata().title ?? iri, version: '1.0.0', ontologyId: iri, revision: 'r1' } satisfies ResolvedImport;
  };
}

async function check(imports: string[]) {
  const g = await OntologyGraph.fromTurtle(app(imports));
  return validate(g, { imports: await resolveImportClosure(g, await resolverFor({ 'https://ex.org/base': BASE, 'https://ex.org/mid': MID })) });
}

describe('import rules from the ontology’s process', () => {
  it('by default, an import that can’t be loaded is reported but doesn’t fail', async () => {
    const report = await check(['https://ex.org/base', 'https://elsewhere.example/x']);
    expect(report.imports?.unresolved).toEqual([{ iri: 'https://elsewhere.example/x', via: 'https://ex.org/app', reason: 'not-hosted' }]);
    expect(report.passed).toBe(true);
    expect(applyImportRules(report, undefined)).toMatchObject({ passed: true, checksPassed: true });
    expect(applyImportRules(report, {}).processFailures).toBeUndefined();
  });

  it('fails an import that can’t be loaded when the process says so, and passes again when the rule is turned off', async () => {
    const report = await check(['https://ex.org/base', 'https://elsewhere.example/x']);
    const strict = applyImportRules(report, { failOnUnresolved: true });
    expect(strict.passed).toBe(false);
    expect(strict.checksPassed).toBe(true);
    expect(strict.processFailures).toEqual(["This ontology's process treats imports that can't be loaded as failures: https://elsewhere.example/x (not hosted on Concord)."]);
    // A stored report is read again under the rules as they are now.
    const loosened = applyImportRules(strict, { failOnUnresolved: false });
    expect(loosened.passed).toBe(true);
    expect(loosened.processFailures).toBeUndefined();
  });

  it('by default, a class an imported ontology makes impossible is reported but doesn’t fail', async () => {
    const report = await check(['https://ex.org/mid']);
    expect(report.imports?.inheritedUnsatisfiable).toEqual(['https://ex.org/mid#Hybrid']);
    expect(report.imports?.unsatisfiable).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it('fails a class an imported ontology makes impossible when the process says so', async () => {
    const report = await check(['https://ex.org/mid']);
    expect(importRuleFailures(report, { failOnUnresolved: true })).toEqual([]);
    const strict = applyImportRules(report, { failOnImportedUnsatisfiable: true });
    expect(strict.passed).toBe(false);
    expect(strict.processFailures).toEqual(["This ontology's process treats unsatisfiable classes in imported ontologies as failures: Hybrid can never have members."]);
  });

  it('leaves an import that can’t be loaded to its own rule: the unsatisfiable-class rule alone doesn’t fail it', async () => {
    const report = await check(['https://ex.org/base', 'https://elsewhere.example/x']);
    expect(applyImportRules(report, { failOnImportedUnsatisfiable: true }).passed).toBe(true);
  });

  it('fails closed when the imported classes could not all be checked', () => {
    const report = {
      passed: true,
      imports: { imports: [{ iri: 'https://ex.org/mid', title: 'Mid', version: '1.0.0', via: 'https://ex.org/app' }], unresolved: [], consistent: true, checked: 'consistency', unsatisfiable: [], inheritedUnsatisfiable: [], blame: [], foreignAxioms: [], versionClashes: [], passed: true },
    } as unknown as ValidationReport;
    expect(applyImportRules(report, { failOnImportedUnsatisfiable: true }).passed).toBe(false);
    expect(applyImportRules(report, { failOnUnresolved: true }).passed).toBe(true);
  });

  it('never passes a report that failed its own checks', async () => {
    const report = { ...(await check(['https://ex.org/base'])), passed: false };
    expect(applyImportRules(report, {}).passed).toBe(false);
    expect(applyImportRules(applyImportRules(report, { failOnUnresolved: true }), {}).passed).toBe(false);
  });
});
