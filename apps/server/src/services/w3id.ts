import { ownW3idName, w3idNameProblem, type OntologyProject, type User } from '@concord/shared';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { get, HttpError, list, put, transaction } from '../db.js';
import { persistentIdRules } from '../public/w3id.js';
import { requireRole } from './ontologies.js';
import { logActivity } from './users.js';

/**
 * A w3id.org name of an ontology's own (https://w3id.org/<name>). The person asks w3id.org themselves, from their
 * own GitHub account: Concord writes the file and builds a link to GitHub's new-file page in perma-id/w3id.org,
 * prefilled, which forks the repository for them and walks them to the pull request. Concord holds no token of
 * theirs and posts nothing in their name. It then tries the address now and then, and marks it working once it
 * leads to the ontology's page.
 *
 * Read when used, so tests can point them at a stand-in:
 *   W3ID_RAW_URL       where perma-id/w3id.org's files are read (default raw.githubusercontent.com, master)
 *   W3ID_RESOLVER_URL  w3id.org itself
 */
const rawUrl = () => (process.env.W3ID_RAW_URL || 'https://raw.githubusercontent.com/perma-id/w3id.org/master').replace(/\/$/, '');
const resolverUrl = () => (process.env.W3ID_RESOLVER_URL || 'https://w3id.org').replace(/\/$/, '');

/** How often Concord tries an address that isn't working yet. */
export const W3ID_CHECK_EVERY_MS = 30 * 60_000;
/** A GitHub username: letters, digits and single hyphens, at most 39. */
const GITHUB_USER = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export type W3idNameCheck = { state: 'free' } | { state: 'taken' | 'invalid' | 'unknown'; message: string };

/**
 * Whether a w3id.org name can be asked for: well formed, not used by an ontology here, and not already in
 * perma-id/w3id.org. When w3id.org's files can't be read, the answer is unknown, and creating is still allowed.
 */
export async function checkW3idName(name: string): Promise<W3idNameCheck> {
  const problem = w3idNameProblem(name);
  if (problem) return { state: 'invalid', message: problem };
  const iri = `https://w3id.org/${name}`;
  if ((await list<OntologyProject>('ontologies')).some((o) => o.ontologyIRI === iri || o.namespace?.replace(/[#/]$/, '') === iri))
    return { state: 'taken', message: `Another ontology on Concord already has w3id.org/${name}.` };
  // w3id.org turns down a name that differs from one it has only in case, so the usual spellings are tried too.
  // (Mixed spellings such as ArCo aren't: w3id.org's volunteers would catch those.)
  const spellings = [...new Set([name, name[0].toUpperCase() + name.slice(1), name.toUpperCase()])];
  try {
    const answers = await Promise.all(spellings.map((n) => fetch(`${rawUrl()}/ids/${n}/.htaccess`, { method: 'HEAD', signal: AbortSignal.timeout(8_000), redirect: 'manual' }).then((r) => r.status)));
    const taken = answers.findIndex((code) => code === 200);
    if (taken >= 0) return { state: 'taken', message: `w3id.org/${spellings[taken]} is already registered. Try another name.` };
    const odd = answers.find((code) => code !== 404);
    if (odd === undefined) return { state: 'free' };
    return { state: 'unknown', message: `Concord couldn’t check w3id.org/${name} just now (GitHub said ${odd}).` };
  } catch {
    return { state: 'unknown', message: `Concord couldn’t check w3id.org/${name} just now.` };
  }
}

/** What to send w3id.org for this ontology: the file, where it goes, and a link that opens GitHub's new-file page with it. */
export function w3idRequest(project: OntologyProject, maintainer: { name: string; github: string }) {
  const name = ownW3idName(project.ontologyIRI);
  if (!name) return undefined;
  // w3id.org only sends visitors on to https addresses that anyone can reach. (A stand-in w3id.org, in tests, can reach any.)
  const site = (() => { try { return new URL(config.publicUrl); } catch { return undefined; } })();
  if (!process.env.W3ID_RESOLVER_URL && (!site || site.protocol !== 'https:' || /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[[^\]]*\])$|\.(local|internal|localhost)$/.test(site.hostname)))
    throw new HttpError(409, `This Concord runs at ${config.publicUrl}, which w3id.org can’t send visitors to. Ask from a Concord with a public https address.`);
  const out = persistentIdRules(project, config.publicUrl, maintainer);
  if (!out || out.shared) return undefined;
  const params = new URLSearchParams({ filename: out.file, value: out.rules, message: `Add /${name}/ for ${project.title.replace(/\s+/g, ' ').trim()}`.slice(0, 100) });
  return { name, file: out.file, rules: out.rules, url: `https://github.com/perma-id/w3id.org/new/master?${params}` };
}

/**
 * An owner prepares the request to w3id.org for the ontology's name: returns what to send. With `sent`, they say
 * they have sent it, and Concord records that it is waiting for w3id.org.
 */
export async function askW3id(ontologyId: string, actor: User, input: { name?: unknown; github?: unknown; sent?: unknown }) {
  await requireRole(ontologyId, actor, ['owner'], 'ask w3id.org for this ontology’s address');
  if (actor.simulated) throw new HttpError(403, 'Sign in as yourself to ask w3id.org: the request names you as its maintainer.');
  const github = typeof input.github === 'string' ? input.github.trim().replace(/^@/, '') : '';
  if (!GITHUB_USER.test(github)) throw new HttpError(400, 'Give your GitHub username: w3id.org needs it to know who looks after the address.');
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.replace(/\s+/g, ' ').trim().slice(0, 100) : actor.name;
  const before = await get<OntologyProject>('ontologies', ontologyId);
  if (!before) throw new HttpError(404, 'Ontology not found');
  ownAddressMadeHere(before);
  const request = w3idRequest(before, { name, github })!;
  if (input.sent !== true) return { ...request, w3id: before.w3id };
  const project = await transaction(async () => {
    const p = await get<OntologyProject>('ontologies', ontologyId);
    if (!p) throw new HttpError(404, 'Ontology not found');
    if (p.w3id?.state === 'live') return p;
    return await put('ontologies', { ...p, w3id: { ...p.w3id, state: 'asked' as const, askedAt: clock.iso(), githubUser: github } });
  });
  if (project.w3id?.state === 'asked')
    await logActivity({ ontologyId, actorId: actor.id, type: 'ontology.w3id', message: `asked w3id.org for ${project.ontologyIRI}`, link: `/o/${ontologyId}` });
  return { ...request, w3id: project.w3id };
}

/**
 * Only an address chosen here as a w3id.org name of its own can be asked for or checked. An ontology brought in
 * with someone else's w3id.org address (DPV's, say) already has its own.
 */
function ownAddressMadeHere(p: OntologyProject) {
  if (!ownW3idName(p.ontologyIRI)) throw new HttpError(400, 'This ontology’s address isn’t a w3id.org name of its own, so there is nothing to ask w3id.org for.');
  if (!p.w3id) throw new HttpError(400, 'This ontology came to Concord with its address, so w3id.org already sends it wherever its makers chose.');
}

/** Does w3id.org/<name> lead to this ontology's page here? */
async function leadsHere(project: OntologyProject, name: string): Promise<boolean | undefined> {
  const ask = (url: string) => fetch(url, { redirect: 'manual', headers: { Accept: 'text/html' }, signal: AbortSignal.timeout(8_000) });
  try {
    let res = await ask(`${resolverUrl()}/${name}`);
    let to = res.headers.get('location');
    // w3id.org first sends /<name> on to /<name>/ (its web server adds the slash), and only then to the ontology.
    const withSlash = `${resolverUrl()}/${name}/`;
    if (res.status >= 300 && res.status < 400 && to && new URL(to, withSlash).href === withSlash) {
      res = await ask(withSlash);
      to = res.headers.get('location');
    }
    // w3id.org being down says nothing about the address.
    if (res.status >= 500) return undefined;
    if (res.status < 300 || res.status >= 400 || !to) return false;
    const target = `${config.publicUrl}/def/${encodeURIComponent(project.slug)}`;
    return to === target || to.startsWith(`${target}/`) || to.startsWith(`${target}?`) || to.startsWith(`${target}#`);
  } catch {
    return undefined;
  }
}

/** Tries the ontology's own w3id.org address and records what it found. Returns the ontology as stored. */
export async function checkW3idAddress(project: OntologyProject): Promise<OntologyProject> {
  const name = ownW3idName(project.ontologyIRI);
  if (!name || project.demo) return project;
  const works = await leadsHere(project, name);
  return await transaction(async () => {
    const p = await get<OntologyProject>('ontologies', project.id);
    if (!p) return project;
    // Real time, not the ontology's clock: it only spaces out the tries.
    const checkedAt = new Date().toISOString();
    const was = p.w3id ?? { state: 'not-asked' as const };
    if (works && was.state !== 'live') {
      const saved = await put('ontologies', { ...p, w3id: { ...was, state: 'live' as const, liveAt: clock.iso(), checkedAt } });
      await logActivity({ ontologyId: p.id, type: 'ontology.w3id', message: `${p.ontologyIRI} now leads to ${p.title}`, link: `/o/${p.id}` });
      return saved;
    }
    // An address that worked and stopped is shown as waiting again.
    const state = works === false && was.state === 'live' ? (was.askedAt ? 'asked' as const : 'not-asked' as const) : was.state;
    return await put('ontologies', { ...p, w3id: { ...was, state, checkedAt } });
  });
}

/** An owner or steward asks Concord to try the address now. */
export async function checkW3idNow(ontologyId: string, actor: User): Promise<OntologyProject> {
  await requireRole(ontologyId, actor, ['owner', 'steward'], 'check this ontology’s address');
  const p = await get<OntologyProject>('ontologies', ontologyId);
  if (!p) throw new HttpError(404, 'Ontology not found');
  ownAddressMadeHere(p);
  return await checkW3idAddress(p);
}

/**
 * Scheduled: tries each own w3id.org address that w3id.org has been asked for and isn't working yet, at most every
 * half hour each. One nobody has asked for yet is tried only on Check again.
 */
export async function sweepW3id(): Promise<number> {
  let checked = 0;
  const now = Date.now();
  for (const p of await list<OntologyProject>('ontologies')) {
    if (p.w3id?.state !== 'asked' || p.archivedAt || p.demo || !ownW3idName(p.ontologyIRI)) continue;
    if (p.w3id?.checkedAt && now - Date.parse(p.w3id.checkedAt) < W3ID_CHECK_EVERY_MS) continue;
    await checkW3idAddress(p);
    checked++;
  }
  return checked;
}
