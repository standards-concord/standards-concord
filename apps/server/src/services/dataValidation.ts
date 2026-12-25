import { createHash } from 'node:crypto';
import { DATA_CHECK_LIMITS, DataError, DEFAULT_DATA_BASE, namedContext, toDataContext, writeOutContext, type DataFormat, type OntologyGraph, type ShaclResult, type TermIssue, type DatasetMetadata } from '@concord/core';
import type { OntologyProject } from '@concord/shared';
import { ontologyStore } from './ontologyStore.js';
import { versionUrl } from '../public/w3id.js';
import { runValidation } from './validationPool.js';

/**
 * Validating instance data against one version of an ontology: SHACL (the
 * shapes derived from that version) plus checks on the terms the data uses.
 * Used by POST to the ontology's /def URI and by the MCP validate_data tool.
 */

/** Limits for one request (the in-browser check uses the same). Time and memory are limited too, in validationPool.ts. */
export const VALIDATION_LIMITS = DATA_CHECK_LIMITS;

export interface DataValidation {
  /** The ontology IRI and the version validated against ('1.0.0', or 'draft' for the working draft). */
  ontology: string;
  version: string;
  /** Where the SHACL shapes used can be fetched. */
  shapes?: string;
  /** SHACL conformance: true when there are no violations. Warnings and infos are advice. */
  conforms: boolean;
  /** conforms, and no errors in the terms check. */
  valid: boolean;
  triples: number;
  summary: { violations: number; warnings: number; infos: number; termErrors: number; termWarnings: number };
  /** The first 1,000 SHACL results and term issues. The summary counts them all. */
  results: ShaclResult[];
  terms: TermIssue[];
  /**
   * Advisory: whether the nodes the data describes as datasets say their licence, publisher, contact point,
   * how current they are and where they came from. Never affects conforms or valid, and not in the SHACL report.
   */
  metadata: DatasetMetadata;
  /** Set when there were more results or term issues than are listed. */
  truncated?: true;
}

/** Each loaded ontology version's Turtle and its hash, for the worker's cache. */
const sources = new WeakMap<OntologyGraph, { text: string; hash: string }>();

async function ontologySource(graph: OntologyGraph) {
  let hit = sources.get(graph);
  if (!hit) {
    const text = await graph.toTurtle();
    hit = { text, hash: createHash('sha256').update(text).digest('hex') };
    sources.set(graph, hit);
  }
  return hit;
}

/** Each loaded version's JSON-LD context. Writing one reads the whole ontology on the main thread, and anyone can ask for it. */
const contexts = new WeakMap<OntologyGraph, string>();

function ownContext(graph: OntologyGraph): string {
  let context = contexts.get(graph);
  if (context === undefined) contexts.set(graph, context = toDataContext(graph));
  return context;
}

export { DEFAULT_DATA_BASE };

export interface ValidateOptions {
  format: DataFormat;
  /** Defaults to DEFAULT_DATA_BASE. */
  baseIRI?: string;
  /** Link to the shapes used, for the report. */
  shapesUrl?: string;
  /** Also write the SHACL validation report in Turtle. */
  turtle?: boolean;
  /** Aborted when the caller goes away: the job is dropped or its worker stopped. */
  signal?: AbortSignal;
}

/**
 * Parses and validates data in a worker thread (validationPool.ts). Throws
 * DataError: 400 unparseable, 413 too large, 422 too slow, 503 busy.
 */
export async function validateDataAgainst(project: OntologyProject, version: string, text: string, opts: ValidateOptions): Promise<{ body: DataValidation; turtle?: string }> {
  if (Buffer.byteLength(text) > VALIDATION_LIMITS.bytes) {
    throw new DataError(413, `The data is larger than ${VALIDATION_LIMITS.bytes / 1024 / 1024} MB.`);
  }
  const graph = await ontologyStore.at(project, version === 'draft' ? 'working' : version);
  const source = await ontologySource(graph);
  // Contexts are never fetched, but this version's own is known, at the address asked or the site's own.
  const named = opts.format === 'jsonld' ? namedContext(text) : undefined;
  const own = named && [opts.shapesUrl?.replace(/\.shacl\.ttl$/, ''), versionUrl(project, version)].some((base) => named === `${base}.context.jsonld`);
  const data = own ? writeOutContext(text, ownContext(graph)) : text;
  const outcome = await runValidation({
    hash: source.hash,
    ontology: source.text,
    text: data,
    format: opts.format,
    baseIRI: opts.baseIRI ?? DEFAULT_DATA_BASE,
    maxTriples: VALIDATION_LIMITS.triples,
    turtle: !!opts.turtle,
  }, opts.signal);
  const body: DataValidation = {
    ontology: graph.ontologyIRI || project.ontologyIRI,
    version,
    ...(opts.shapesUrl ? { shapes: opts.shapesUrl } : {}),
    conforms: outcome.conforms,
    valid: outcome.valid,
    triples: outcome.triples,
    summary: outcome.summary,
    results: outcome.results,
    terms: outcome.terms,
    metadata: outcome.metadata,
    ...(outcome.truncated ? { truncated: true as const } : {}),
  };
  return { body, turtle: outcome.turtle };
}
