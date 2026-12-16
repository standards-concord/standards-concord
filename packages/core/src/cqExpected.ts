/**
 * Expected answers for competency questions: checking what a question's SPARQL returned against what
 * its authors said it should return, and reading an expected answer someone sent.
 */
import type { CqCheck, CqExpected } from './types.js';

type Row = Record<string, string>;

/** How many rows an expected answer may list, and how many differences a check reports. */
export const CQ_EXPECTED_LIMITS = { rows: 200, variables: 20, valueLength: 2000, reported: 20 };

const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Reads an expected answer from untrusted input. Returns undefined for null/undefined (no expected
 * answer), and throws an Error with a plain message when the input isn't a valid expected answer.
 */
export function parseExpected(input: unknown): CqExpected | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('expected must be an object');
  const x = input as Record<string, unknown>;
  if (x.kind === 'ask') {
    if (typeof x.value !== 'boolean') throw new Error('An expected yes/no answer needs value true or false');
    return { kind: 'ask', value: x.value };
  }
  if (x.kind !== 'rows') throw new Error('expected.kind must be "ask" or "rows"');
  const match = x.match ?? 'exactly';
  if (match !== 'exactly' && match !== 'at-least') throw new Error('expected.match must be "exactly" or "at-least"');
  if (!Array.isArray(x.rows)) throw new Error('expected.rows must be a list of rows');
  if (x.rows.length > CQ_EXPECTED_LIMITS.rows) throw new Error(`An expected answer can list at most ${CQ_EXPECTED_LIMITS.rows} rows`);
  const rows = x.rows.map((r, i) => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error(`Expected row ${i + 1} must be an object of variable names to values`);
    const entries = Object.entries(r as Record<string, unknown>);
    if (entries.length > CQ_EXPECTED_LIMITS.variables) throw new Error(`Expected row ${i + 1} has more than ${CQ_EXPECTED_LIMITS.variables} variables`);
    const row: Row = {};
    for (const [k, v] of entries) {
      const name = k.startsWith('?') || k.startsWith('$') ? k.slice(1) : k;
      if (!VARIABLE.test(name)) throw new Error(`"${k}" in expected row ${i + 1} is not a SPARQL variable name`);
      if (typeof v !== 'string') throw new Error(`?${name} in expected row ${i + 1} must be text`);
      if (v.length > CQ_EXPECTED_LIMITS.valueLength) throw new Error(`?${name} in expected row ${i + 1} is too long`);
      // Blank nodes get new labels on every run, so an answer naming one could never match.
      if (isBlankNode(v)) throw new Error(`?${name} in expected row ${i + 1} is a blank node, which has no lasting name to expect`);
      // An empty cell means the variable is unbound in that row. Other values are kept exactly, spaces included.
      if (v !== '') row[name] = v;
    }
    return row;
  }).filter((r) => Object.keys(r).length > 0); // a row left blank is no row
  // "At least nothing" would pass whatever the query returned.
  if (match === 'at-least' && !rows.length) throw new Error('List at least one expected row, or expect exactly no rows');
  return { kind: 'rows', match, rows: dedupe(rows) };
}

/** Whether a value, as the runner records it, is a blank node (`_:label`). A literal that starts with `_:` reads as one too. */
export const isBlankNode = (v: string) => v.startsWith('_:');

/** An empty literal reads as an unbound variable, in expected rows and returned rows alike. */
const bound = (r: Row): Row => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== ''));

/**
 * An expected answer made from what a query returns now, that passes on the same answer: rows naming a
 * blank node are left out (their labels change every run), and so are rows past the limit; either way
 * the rest can only be expected as "at least" these rows.
 */
export function expectedFromAnswer(rows: Row[], limit = CQ_EXPECTED_LIMITS.rows): { rows: Row[]; atLeast: boolean; blank: number; truncated: boolean } {
  const kept = dedupe(rows.filter((r) => !Object.values(r).some(isBlankNode)).map(bound)).filter((r) => Object.keys(r).length > 0);
  const blank = rows.filter((r) => Object.values(r).some(isBlankNode)).length;
  const truncated = kept.length > limit;
  return { rows: kept.slice(0, limit), atLeast: blank > 0 || truncated || kept.length < dedupe(rows.map(bound)).length, blank, truncated };
}

/** What a query returned, as the competency question runner records it. */
export interface CqAnswer {
  /** The ASK answer, when the query was an ASK query. */
  boolean?: boolean;
  /** SELECT bindings (or CONSTRUCT triples as subject/predicate/object), when it wasn't. */
  rows: Row[];
}

/**
 * Compares a query's answer with the expected one. Values are compared as the runner records them (an
 * IRI, or a literal's lexical form; language tags and datatypes are not compared). An expected value may
 * also be written as a prefixed name (ex:Leeds) or <IRI>, using the ontology's prefixes. Blank nodes have
 * no stable name, so they can't be expected, and an empty literal reads as an unbound variable.
 */
export function compareExpected(expected: CqExpected, answer: CqAnswer, prefixes: Record<string, string> = {}): CqCheck {
  const none = { missing: [], missingCount: 0, unexpected: [], unexpectedCount: 0 };
  const yesNo = (b: boolean) => (b ? 'yes' : 'no');
  if (expected.kind === 'ask') {
    if (answer.boolean === undefined) return { expected, matched: false, ...none, message: 'Expected a yes/no answer, but the query is not an ASK query' };
    const matched = answer.boolean === expected.value;
    return { expected, matched, ...none, ...(matched ? {} : { message: `Expected ${yesNo(expected.value)}, got ${yesNo(answer.boolean)}` }) };
  }
  if (answer.boolean !== undefined) return { expected, matched: false, ...none, message: `Expected rows, but the query is an ASK query (it answered ${yesNo(answer.boolean)})` };
  const actual = dedupe(answer.rows.map(bound));
  const want = expected.rows;
  const same = (e: Row, a: Row) => {
    const ek = Object.keys(e);
    if (ek.length !== Object.keys(a).length) return false;
    return ek.every((k) => k in a && (a[k] === e[k] || a[k] === expand(e[k], prefixes)));
  };
  const missing = want.filter((e) => !actual.some((a) => same(e, a)));
  const unexpected = expected.match === 'exactly' ? actual.filter((a) => !want.some((e) => same(e, a))) : [];
  const n = CQ_EXPECTED_LIMITS.reported;
  return {
    expected,
    matched: missing.length === 0 && unexpected.length === 0,
    missing: missing.slice(0, n),
    missingCount: missing.length,
    unexpected: unexpected.slice(0, n),
    unexpectedCount: unexpected.length,
  };
}

/** ex:Leeds or <http://…> to the full IRI, when the prefix is known; anything else unchanged. */
function expand(value: string, prefixes: Record<string, string>): string {
  const iri = /^<([^<>\s]*)>$/.exec(value);
  if (iri) return iri[1];
  const m = /^([A-Za-z][\w.-]*)?:([^\s]*)$/.exec(value);
  if (m && prefixes[m[1] ?? ''] !== undefined) return prefixes[m[1] ?? ''] + m[2];
  return value;
}

function dedupe(rows: Row[]): Row[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const key = JSON.stringify(Object.entries(r).sort(([a], [b]) => (a < b ? -1 : 1)));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Plain words for an expected answer, e.g. "Yes" or "Exactly these 2 rows". */
export function describeExpected(expected: CqExpected): string {
  if (expected.kind === 'ask') return expected.value ? 'Yes' : 'No';
  const n = expected.rows.length;
  if (expected.match === 'exactly' && n === 0) return 'No rows';
  return `${expected.match === 'exactly' ? 'Exactly' : 'At least'} ${n === 1 ? 'this row' : `these ${n} rows`}`;
}
