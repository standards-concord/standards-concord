/**
 * Competency questions (Grüninger & Fox): SPARQL queries run against the ontology
 * plus example data in an in-memory Oxigraph store, and whole-ontology validation.
 */
import type { CompetencyQuestionResult, CqExpected, FairContext, Issue, ReasonerResult, ValidationReport } from './types.js';
import type { OntologyGraph } from './graph.js';
import { writeNTriples } from './turtle.js';
import { lint } from './lint.js';
import { compactIRI } from './ns.js';
import { allTerms } from './termIndex.js';
import { fairCheck } from './fair.js';
import { owlReasoner, structuralReasoner } from './reasoner.js';
import { checkImports, type ImportClosure } from './imports.js';
import { compareExpected } from './cqExpected.js';

export interface CompetencyQuestion {
  id?: string;
  exampleAnswer?: string;
  question: string;
  sparql: string;
  exampleData?: string;
  /** Where the question came from (a use case id), carried onto its result so readers can check who may see it. */
  source?: string;
  /** The answer it should give. Without one, any answer (a row, or yes) passes. */
  expected?: CqExpected;
}

/** Adds PREFIX declarations for the graph's prefixes that the query uses but does not declare. */
export function withPrefixes(sparql: string, prefixes: Record<string, string>): string {
  const declared = new Set([...sparql.matchAll(/PREFIX\s+([A-Za-z][\w.-]*)?:/gi)].map((m) => m[1] ?? ''));
  const lines = Object.entries(prefixes)
    .filter(([p]) => !declared.has(p) && p !== '' && new RegExp(`(^|[\\s(,/^|!{;])${p.replace(/[.-]/g, '\\$&')}:`).test(sparql.replace(/<[^>]*>/g, '')))
    .map(([p, ns]) => `PREFIX ${p}: <${ns}>`);
  return lines.length ? lines.join('\n') + '\n' + sparql : sparql;
}

/** A term as a result row records it: an IRI or a literal's lexical form, or `_:` and a blank node's (per-run) label. */
function termValue(t: { termType: string; value: string }): string {
  return t.termType === 'BlankNode' ? `_:${t.value}` : t.value;
}

export async function runCompetencyQuestions(graph: OntologyGraph, cqs: CompetencyQuestion[]): Promise<CompetencyQuestionResult[]> {
  const ox = await import('oxigraph');
  const Store = (ox as any).Store ?? (ox as any).default?.Store;
  const ontology = writeNTriples(graph.store);
  const results: CompetencyQuestionResult[] = [];
  for (const cq of cqs) {
    const base: CompetencyQuestionResult = { ...(cq.id ? { id: cq.id } : {}), question: cq.question, sparql: cq.sparql, ok: false, rows: [], satisfied: false, ...(cq.source ? { source: cq.source } : {}) };
    try {
      const store = new Store();
      store.load(ontology, { format: 'application/n-triples' });
      if (cq.exampleData?.trim()) store.load(cq.exampleData, { format: 'text/turtle', base_iri: graph.ontologyIRI || undefined });
      const res = store.query(withPrefixes(cq.sparql, graph.prefixes));
      let rows: Record<string, string>[] = [];
      let satisfied: boolean;
      if (typeof res === 'boolean') {
        satisfied = res;
        rows = [{ result: String(res) }];
      } else if (Array.isArray(res)) {
        rows = res.map((r: any) => {
          // SELECT solutions are Maps; CONSTRUCT/DESCRIBE results are quads.
          if (r instanceof Map) return Object.fromEntries([...r.entries()].map(([k, v]: [string, any]) => [k, termValue(v)]));
          return { subject: termValue(r.subject), predicate: termValue(r.predicate), object: termValue(r.object) };
        });
        satisfied = rows.length > 0;
      } else {
        satisfied = false;
      }
      // With an expected answer, the question passes only when the answer matches it.
      const check = cq.expected ? compareExpected(cq.expected, typeof res === 'boolean' ? { boolean: res, rows: [] } : { rows }, graph.prefixes) : undefined;
      results.push({ ...base, ok: true, rows, ...(typeof res === 'boolean' ? { boolean: res } : {}), satisfied: check ? check.matched : satisfied, ...(check ? { check } : {}) });
    } catch (e) {
      results.push({ ...base, error: (e as Error).message ?? String(e) });
    }
  }
  return results;
}

export interface ValidateOptions {
  cqs?: CompetencyQuestion[];
  reasoner?: 'owl' | 'structural';
  /** Runs the OWL reasoner, e.g. in a worker. Defaults to owlReasoner on this thread. */
  owlReasoner?: (graph: OntologyGraph) => Promise<ReasonerResult>;
  /** Network facts for the FAIR checks (whether the ontology IRI resolves). */
  fair?: FairContext;
  /**
   * The ontology's owl:imports, resolved (imports.ts resolveImportClosure). When given and the
   * ontology imports anything, the reasoner runs on the ontology together with its imports.
   */
  imports?: ImportClosure;
  /**
   * The ontology before the change being checked. Lint errors it already has are warnings here, so an ontology
   * brought in with some can still be changed, and fixed bit by bit. Errors the change adds still fail it.
   */
  before?: OntologyGraph;
}

/** What a rename carries over from the old term to the new one: not its name, which the change chose. */
const CARRIED = new Set(['missing-label', 'missing-definition', 'multiple-labels', 'multiple-definitions', 'datatype-range-is-class', 'object-range-is-datatype']);

/** Turns errors `before` already had into warnings, including ones the change made smaller but didn't finish off. */
function markExisting(issues: Issue[], before: OntologyGraph, after: OntologyGraph): Issue[] {
  const old = lint(before, { strict: true }).filter((i) => i.severity === 'error');
  if (!old.length) return issues;
  // A renamed term is new here, with its old self deprecated in its favour.
  const was = new Map<string, string>();
  for (const t of allTerms(after.view())) if (t.deprecated && t.replacedBy && !before.isDeclared(t.replacedBy) && before.isDeclared(t.iri)) was.set(t.replacedBy, t.iri);
  const named = (iri: string | undefined) => (iri && was.get(iri)) ?? iri;
  const count = (i: Issue) => Number(/ has (\d+) /.exec(i.message)?.[1] ?? 0);
  const label = (i: Issue) => /^label "[^]*" is used by/.exec(i.message)?.[0];
  const same = (i: Issue, o: Issue) => {
    if (i.code !== o.code) return false;
    if (i.code === 'label-collision') return label(i) === label(o) && i.terms!.every((t) => o.terms!.includes(named(t)!));
    if (i.code === 'undeclared-term') return i.iri === o.iri;
    if ((CARRIED.has(i.code) ? named(i.iri) : i.iri) !== o.iri) return false;
    if (i.code === 'multiple-labels') return count(i) <= count(o);
    return i.message === (i.iri === o.iri ? o.message : o.message.replace(compactIRI(o.iri!, before.prefixes), compactIRI(i.iri!, after.prefixes)));
  };
  return issues.map((i): Issue => (i.severity === 'error' && old.some((o) => same(i, o)) ? { ...i, severity: 'warning', existing: true } : i));
}

/**
 * Strict lint + FAIR + reasoner (+ CQs). Passes when lint has no errors and the reasoner finished
 * and found the ontology consistent and coherent. When the OWL reasoner gives no verdict, or
 * cannot classify every class, validation does not pass: the gate fails closed.
 */
export async function validate(graph: OntologyGraph, opts: ValidateOptions = {}): Promise<ValidationReport> {
  const issues = opts.before ? markExisting(lint(graph, { strict: true }), opts.before, graph) : lint(graph, { strict: true });
  const fair = fairCheck(graph, opts.fair);
  const reason = (g: OntologyGraph) => (opts.reasoner === 'structural' ? Promise.resolve(structuralReasoner(g)) : (opts.owlReasoner ?? owlReasoner)(g));
  const withImports = opts.imports && (opts.imports.imported.length > 0 || opts.imports.unresolved.length > 0) ? await checkImports(graph, opts.imports, reason) : undefined;
  const reasoner = withImports?.reasoner ?? (await reason(graph));
  const competencyQuestions = opts.cqs?.length ? await runCompetencyQuestions(graph, opts.cqs) : [];
  const passed = !issues.some((i) => i.severity === 'error') && reasoner.available && reasoner.consistent && reasoner.unsatisfiable.length === 0;
  return { lint: issues, fair, reasoner, competencyQuestions, passed, ...(withImports ? { imports: withImports.check } : {}) };
}
