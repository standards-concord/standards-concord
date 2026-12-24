// AUTHORED-BY Claude Opus 5.6
import type { NextFunction, Request, Response } from 'express';
import { anyFastForwarded, onOntologyClock } from './clock.js';
import { get, type Collection } from './db.js';
import { findProject } from './services/ontologies.js';

/** Paths that name something in an ontology rather than the ontology itself. */
const HELD_IN: Record<string, Collection> = {
  'change-requests': 'changeRequests',
  releases: 'releases',
  'use-cases': 'useCases',
  interviews: 'interviews',
  meetings: 'meetings',
  'agent-reports': 'agentReports',
  apps: 'apps',
};

/** The ontology a request is about, from its address. */
export async function ontologyOf(path: string): Promise<string | undefined> {
  const [, kind, raw] = /^\/(?:api\/)?([a-z-]+)\/([^/]+)/.exec(path) ?? [];
  if (!raw) return undefined;
  let ref: string;
  try {
    ref = decodeURIComponent(raw);
  } catch {
    return undefined; // Malformed: the route answers that.
  }
  if (kind === 'ontologies' || kind === 'def') return (await findProject(ref))?.id;
  const collection = Object.hasOwn(HELD_IN, kind) ? HELD_IN[kind] : undefined;
  return collection && (await get<{ id: string; ontologyId?: string }>(collection, ref))?.ontologyId;
}

/**
 * Runs each request on the clock of the ontology its address names (demo mode only). What isn't reached by address
 * (invitation links, MCP tools, apps' reports, the governance tick) sets the clock itself, and every review and vote
 * is decided on its ontology's clock whoever asks (`nowFor`).
 */
export function ontologyClockScope(req: Request, _res: Response, next: NextFunction) {
  if (!anyFastForwarded()) return next();
  ontologyOf(req.path).then((id) => (id ? onOntologyClock(id, next) : next()), next);
}
