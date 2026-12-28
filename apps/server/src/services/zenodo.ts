import type { OntologyProject, Release, User } from '@concord/shared';
import { clock, nowFor } from '../clock.js';
import { get, HttpError, list, put, transaction } from '../db.js';
import { requireRole } from './ontologies.js';
import { logActivity } from './users.js';

/**
 * DOIs for an ontology's versions, through Zenodo. Zenodo archives every GitHub release of a repository its owner
 * switched on at zenodo.org (with their own Zenodo account, so Concord can't do it for them), and gives the release a
 * DOI, and the repository an all-versions ("concept") DOI. Concord makes a GitHub release for each version it
 * publishes (githubPublisher.ts), so once an owner says they switched it on, Concord looks each new version's DOI up.
 *
 * The lookup is DataCite's public API, where Zenodo registers its DOIs: Zenodo records the release's tag
 * (https://github.com/<owner>/<repo>/tree/v<version>) as IsSupplementTo, and the version's DOI IsVersionOf the
 * concept DOI. Checked against Concord's own release v0.52.3 (10.5281/zenodo.24450046, concept 10.5281/zenodo.24450045).
 * Anonymous reads of one fixed host, with a name and version Concord validated in the query.
 */

/**
 * A DOI as people paste it: 10.<registrant>/<suffix>, with or without https://doi.org/ in front. The suffix is kept
 * to the characters Crossref recommends (all of Zenodo's), so it is the same in a link, YAML, BibTeX and JSON-LD.
 */
export const DOI = /^10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+$/;
const ZENODO = /^10\.5281\/zenodo\.\d+$/;
/** How long after a version is published Concord keeps looking: Zenodo usually takes minutes. */
export const DOI_LOOK_FOR_MS = 3 * 24 * 60 * 60_000;
/** Each ontology is looked up at most this often by the sweep. */
export const DOI_CHECK_EVERY_MS = 30 * 60_000;

const datacite = () => (process.env.DATACITE_API_URL ?? 'https://api.datacite.org').replace(/\/$/, '');

export function normaliseDoi(input: string): string | undefined {
  const doi = input.trim().replace(/^(https?:\/\/(dx\.)?doi\.org\/|doi:\s*)/i, '');
  return DOI.test(doi) && doi.length <= 200 ? doi : undefined;
}

interface DataciteRecord {
  id: string;
  attributes: { version?: string; relatedIdentifiers?: { relationType?: string; relatedIdentifier?: string; relatedIdentifierType?: string }[] };
}

/**
 * The DOI Zenodo minted for that release of that repository, and the repository's concept DOI. Undefined: none yet,
 * or none Concord can be sure of. Anyone can upload a record to Zenodo naming any tag, so once the repository's concept
 * DOI is known, only a version of it counts; before that, matches naming two different concepts count as none.
 */
export async function findZenodoDoi(repo: string, version: string, conceptDoi?: string): Promise<{ doi: string; conceptDoi?: string } | undefined> {
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo) || !/^[0-9A-Za-z.+-]+$/.test(version)) return undefined;
  const tag = `https://github.com/${repo}/tree/v${version}`;
  const url = `${datacite()}/dois?${new URLSearchParams({ query: `relatedIdentifiers.relatedIdentifier:"${tag}"`, 'page[size]': '25' })}`;
  const res = await fetch(url, { headers: { accept: 'application/vnd.api+json' }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`DataCite answered ${res.status}`);
  const body = (await res.json()) as { data?: DataciteRecord[] };
  const hits: { doi: string; conceptDoi: string }[] = [];
  for (const r of body.data ?? []) {
    if (!ZENODO.test(r.id)) continue;
    const rel = r.attributes.relatedIdentifiers ?? [];
    // The tag must be this record's own, matched exactly (the query is a text search).
    if (!rel.some((x) => x.relationType === 'IsSupplementTo' && x.relatedIdentifier === tag)) continue;
    // The concept record names the newest tag too: the version's own record is the one that is a version of it.
    const concept = rel.find((x) => x.relationType === 'IsVersionOf' && x.relatedIdentifierType === 'DOI' && ZENODO.test(x.relatedIdentifier ?? ''));
    if (concept) hits.push({ doi: r.id, conceptDoi: concept.relatedIdentifier! });
  }
  if (conceptDoi) return hits.find((h) => h.conceptDoi === conceptDoi);
  return new Set(hits.map((h) => h.conceptDoi)).size === 1 ? hits[0] : undefined;
}

/** The repository a version was published to (its GitHub link), so a rename since doesn't lose its DOI. */
const repoOf = (r: Release, fallback: string) => /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/tag\//.exec(r.githubUrl ?? '')?.[1] ?? fallback;

/** Versions still waiting for their DOI: published on GitHub after Zenodo was switched on, recently enough. */
const waiting = (project: OntologyProject, releases: Release[], now: number) =>
  releases.filter((r) => r.status === 'published' && !r.doi && r.publishedAt && project.zenodo?.on && r.publishedAt >= project.zenodo.since && now - Date.parse(r.publishedAt) < DOI_LOOK_FOR_MS);

/** Looks up each waiting version's DOI and stores what it finds. */
export async function checkDois(project: OntologyProject): Promise<{ found: number; waiting: number }> {
  if (!project.github || !project.zenodo?.on || project.demo) return { found: 0, waiting: 0 };
  let found = 0;
  let conceptDoi = project.zenodo.conceptDoi;
  // publishedAt is on the ontology's own clock.
  const now = nowFor(project.id).getTime();
  const todo = waiting(project, await list<Release>('releases', project.id), now);
  for (const r of todo) {
    const hit = await findZenodoDoi(repoOf(r, project.github.repo), r.version, conceptDoi).catch((err: Error) => {
      console.warn(`[zenodo] ${project.slug} ${r.version}: ${err.message}`);
      return undefined;
    });
    if (!hit) continue;
    const saved = await transaction(async () => {
      const now = await get<Release>('releases', r.id);
      if (!now || now.doi) return false;
      // A new revision, so a copy of the release read before this can't write over it (releases.ts).
      await put('releases', { ...now, doi: hit.doi, doiAddedBy: 'zenodo' as const, rev: (now.rev ?? 0) + 1 }, project.id);
      const p = await get<OntologyProject>('ontologies', project.id);
      // The first one found sets it; it is never changed by a lookup.
      if (p?.zenodo && hit.conceptDoi && !p.zenodo.conceptDoi) await put('ontologies', { ...p, zenodo: { ...p.zenodo, conceptDoi: hit.conceptDoi } });
      return true;
    });
    if (saved) {
      found++;
      conceptDoi ??= hit.conceptDoi;
      await logActivity({ ontologyId: project.id, type: 'release.doi', message: `version ${r.version} of ${project.title} has a DOI: ${hit.doi}`, link: `/o/${project.id}/releases/${r.id}` });
    }
  }
  await transaction(async () => {
    const p = await get<OntologyProject>('ontologies', project.id);
    if (p?.zenodo) await put('ontologies', { ...p, zenodo: { ...p.zenodo, checkedAt: new Date().toISOString() } });
  });
  return { found, waiting: todo.length - found };
}

/** Scheduled: each ontology with versions waiting for a DOI, at most every half hour. */
export async function sweepDois(): Promise<number> {
  let found = 0;
  const now = Date.now();
  for (const p of await list<OntologyProject>('ontologies')) {
    if (!p.zenodo?.on || !p.github || p.archivedAt || p.demo) continue;
    if (p.zenodo.checkedAt && now - Date.parse(p.zenodo.checkedAt) < DOI_CHECK_EVERY_MS) continue;
    if (!waiting(p, await list<Release>('releases', p.id), nowFor(p.id).getTime()).length) continue;
    found += (await checkDois(p)).found;
  }
  return found;
}

async function mustOwn(ontologyId: string, actor: User | undefined, action: string, roles: ('owner' | 'steward')[] = ['owner']) {
  await requireRole(ontologyId, actor, roles, action);
  const p = await get<OntologyProject>('ontologies', ontologyId);
  if (!p) throw new HttpError(404, 'Ontology not found');
  if (p.demo) throw new HttpError(403, 'The demo ontology has no DOIs. Make an ontology of your own to try it.');
  return p;
}

/** An owner says they switched the repository on at Zenodo (or off). The next version published gets a DOI. */
export async function setZenodo(ontologyId: string, actor: User | undefined, on: boolean): Promise<OntologyProject> {
  const p = await mustOwn(ontologyId, actor, 'turn DOIs on or off for this ontology');
  if (on && !p.github) throw new HttpError(409, 'Give the ontology a home on GitHub first: Zenodo archives GitHub releases.');
  return await transaction(async () => {
    const now = (await get<OntologyProject>('ontologies', ontologyId))!;
    const zenodo = on ? { ...(now.zenodo ?? {}), on: true, since: now.zenodo?.on ? now.zenodo.since : clock.iso(), by: actor!.id, checkedAt: undefined } : now.zenodo ? { ...now.zenodo, on: false } : undefined;
    return await put('ontologies', { ...now, zenodo, updatedAt: clock.iso() });
  });
}

/** Owners and stewards look the DOIs up now, rather than waiting for the next sweep. */
export async function checkDoisNow(ontologyId: string, actor: User | undefined): Promise<{ found: number; waiting: number }> {
  const p = await mustOwn(ontologyId, actor, 'look up this ontology’s DOIs', ['owner', 'steward']);
  return await checkDois(p);
}

/** A DOI added by hand (Zenodo was switched on late, or it came from elsewhere), or taken away. */
export async function setReleaseDoi(ontologyId: string, releaseId: string, actor: User | undefined, input: unknown): Promise<Release> {
  const p = await mustOwn(ontologyId, actor, 'add a DOI to a version', ['owner', 'steward']);
  const doi = input === null || input === '' ? null : typeof input === 'string' ? normaliseDoi(input) : undefined;
  if (doi === undefined) throw new HttpError(400, 'A DOI looks like 10.5281/zenodo.1234567.');
  return await transaction(async () => {
    const r = await get<Release>('releases', releaseId);
    if (!r || r.ontologyId !== p.id) throw new HttpError(404, 'Version not found');
    if (r.status !== 'published') throw new HttpError(409, 'Only a published version has a DOI.');
    const next: Release = { ...r, doi: doi ?? undefined, doiAddedBy: doi ? 'hand' : undefined, rev: (r.rev ?? 0) + 1 };
    const saved = await put('releases', next, p.id);
    await logActivity({ ontologyId: p.id, actorId: actor!.id, type: 'release.doi', message: doi ? `${r.doi ? 'changed' : 'added'} the DOI of version ${r.version} of ${p.title}: ${doi}` : `removed the DOI of version ${r.version} of ${p.title}`, link: `/o/${p.id}/releases/${r.id}` });
    return saved;
  });
}
