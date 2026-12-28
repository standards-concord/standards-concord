/**
 * Competency questions (Grüninger & Fox): SPARQL queries run against the ontology
 * plus example data in an in-memory sparq store, and whole-ontology validation.
 */
import type { CompetencyQuestionResult, CqExpected, FairContext, Issue, ReasonerResult, ValidationReport } from './types.js';
import type { OntologyGraph } from './graph.js';
import type { Quad, Term } from 'n3';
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

type Sparq = typeof import('@sparq-org/sparq');
let sparqLoad: Promise<Sparq> | undefined;
const loadSparq = () => (sparqLoad ??= import('@sparq-org/sparq'));

/**
 * Frees a store. When a query traps inside the engine (out of memory, say) the store stays borrowed
 * and freeing it throws, which would hide the question's own error and reject every question's run.
 */
function freeQuietly(store: { free(): void }): void {
  try {
    store.free();
  } catch {
    // The engine trapped mid-query; its memory goes with the store.
  }
}

/**
 * The query's form, read past its prologue (comments and whitespace may sit anywhere in a PREFIX or
 * BASE declaration). sparq answers SELECT and ASK through one call and CONSTRUCT and DESCRIBE through
 * another; anything else goes to the first, which rejects it with the engine's own syntax error.
 * Linear on purpose: no full parse runs before the engine's own limits (sparqljs once took minutes
 * on a 40 KB query of nested groups).
 */
export function queryForm(sparql: string): 'graph' | 'solutions' {
  let at = 0;
  const eat = (re: RegExp) => {
    re.lastIndex = at;
    const m = re.exec(sparql);
    if (m) at = re.lastIndex;
    return !!m;
  };
  const gap = /(?:\s|#[^\n\r]*)*/y;
  const iri = /<[^>\s]*>/y;
  for (;;) {
    eat(gap);
    const start = at;
    const ok = eat(/PREFIX(?![A-Za-z])/iy) ? eat(gap) && eat(/[^\s:#<]*:/y) && eat(gap) && eat(iri) : eat(/BASE(?![A-Za-z])/iy) ? eat(gap) && eat(iri) : false;
    if (!ok) {
      at = start;
      break;
    }
  }
  return eat(/(?:CONSTRUCT|DESCRIBE)\b/iy) ? 'graph' : 'solutions';
}

/**
 * Loads the ontology and a question's example data into one sparq store. They are separate
 * documents, so a blank node in one is never the same node as a blank node in the other, even
 * when their labels match: the ontology's blank nodes get labels under a prefix that no blank
 * node in the example data starts with.
 */
async function storeFor(sparq: Sparq, ontology: Quad[], exampleData: string | undefined, baseIri: string | undefined) {
  const { SparqStore, DataFactory: F } = sparq;
  const store = exampleData?.trim() ? await SparqStore.fromString(exampleData, 'turtle', baseIri ? { baseIri } : undefined) : await SparqStore.empty();
  try {
    const taken = new Set<string>();
    for (const q of store.matchStream()) for (const t of [q.subject, q.object]) if (t.termType === 'BlankNode') taken.add(t.value);
    let prefix = 'ontology-';
    while ([...taken].some((l) => l.startsWith(prefix))) prefix = `x${prefix}`;
    const term = <T extends Term>(t: T): T => (t.termType === 'BlankNode' ? (F.blankNode(prefix + t.value) as unknown as T) : t);
    store.addQuads(ontology.map((q) => F.quad(term(q.subject as Term) as any, q.predicate as any, term(q.object as Term) as any, F.defaultGraph())));
    return store;
  } catch (e) {
    freeQuietly(store);
    throw e;
  }
}

/** Runs each question with sparq against the ontology plus the question's example data, each in a fresh store. */
export async function runCompetencyQuestions(graph: OntologyGraph, cqs: CompetencyQuestion[]): Promise<CompetencyQuestionResult[]> {
  if (!cqs.length) return [];
  const sparq = await loadSparq();
  const ontology = graph.store.getQuads(null, null, null, null) as Quad[];
  const results: CompetencyQuestionResult[] = [];
  for (const cq of cqs) {
    const base: CompetencyQuestionResult = { ...(cq.id ? { id: cq.id } : {}), question: cq.question, sparql: cq.sparql, ok: false, rows: [], satisfied: false, ...(cq.source ? { source: cq.source } : {}) };
    let store: import('@sparq-org/sparq').SparqStore | undefined;
    try {
      store = await storeFor(sparq, ontology, cq.exampleData, graph.ontologyIRI || undefined);
      const query = withPrefixes(cq.sparql, graph.prefixes);
      let rows: Record<string, string>[];
      let satisfied: boolean;
      let boolean: boolean | undefined;
      if (queryForm(query) === 'graph') {
        rows = store.queryQuads(query).map((q) => ({ subject: termValue(q.subject), predicate: termValue(q.predicate), object: termValue(q.object) }));
        satisfied = rows.length > 0;
      } else {
        const res = store.query(query);
        if (typeof res === 'boolean') {
          satisfied = boolean = res;
          rows = [{ result: String(res) }];
        } else {
          rows = res.map((b) => Object.fromEntries([...b.toMap()].map(([k, v]) => [k, termValue(v)])));
          satisfied = rows.length > 0;
        }
      }
      // With an expected answer, the question passes only when the answer matches it.
      const check = cq.expected ? compareExpected(cq.expected, boolean !== undefined ? { boolean, rows: [] } : { rows }, graph.prefixes) : undefined;
      results.push({ ...base, ok: true, rows, ...(boolean !== undefined ? { boolean } : {}), satisfied: check ? check.matched : satisfied, ...(check ? { check } : {}) });
    } catch (e) {
      results.push({ ...base, error: (e as Error)?.message ?? String(e) });
    } finally {
      if (store) freeQuietly(store);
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
