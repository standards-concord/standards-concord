import fs from 'node:fs';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import { bumpVersion, compactIRI, exampleFiles, type WorkedExample, DATA_MEDIA_TYPES, FORMAT_INFO, npmPackage, serialize, toShacl, toShaclc, toWrapperClasses, withWrapperImport, WRAPPER_CDN, type OntologyGraph } from '@concord/core';
import { allTerms } from '@concord/core/terms';
import type { OutputFormat } from '@concord/core/types';
import type { OntologyProject, Release } from '@concord/shared';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { get, HttpError, list, put, transaction } from '../db.js';
import { findProject } from '../services/ontologies.js';
import { ontologyStore } from '../services/ontologyStore.js';
import { previousVersion } from '../services/releaseNotes.js';
import { releaseForViewer } from '../services/releases.js';
import { renderMarkdown, requirementsDocument } from '../services/requirements.js';
import { holdLegacy, isHeld, readOntology } from './holds.js';
import { latestVersion, publishedReleases } from './published.js';
import { escapeHtml } from './markdown.js';
import { PAGE_GENERATOR, renderOntologyPage, type OntologyPageInput } from './render.js';
import { publishedRequirements, requirementsFor, validSnapshot, type PublishedRequirements } from './requirements.js';
import { examplesFor, examplesSnapshot, liveExamples, visibleExamples } from './examples.js';
import { fragment, termAnchors } from './anchors.js';
import { writtenOutput } from './outputs.js';
import { persistentIdRules, PUBLIC_BASE, versionUrl } from './w3id.js';
import { catalogueEntries, catalogueJsonLd, catalogueTurtle, renderCatalogue } from './catalogue.js';
import { renderAgentSkill, SKILL_FILE } from './skill.js';
import { CITATION_FILE, citationCff, citationOf } from './citation.js';

export { PUBLIC_BASE };

/**
 * Public, dereferenceable ontology pages.
 *
 *   /def/<slug>                 the ontology IRI: the latest release
 *   /def/<slug>/<version>       a version IRI, e.g. /def/volunteering/1.0.0
 *   /def/<slug>/draft           the unreleased working draft
 *   /def/<slug>/<version>.ttl   a specific serialisation (also .jsonld, .owl, .nt, .omn, .linkml.yaml, .shacl.ttl, .shaclc, .html)
 *   /def/<slug>/<version>.schema.json    JSON Schema for data written as JSON-LD with <version>.context.jsonld
 *   /def/<slug>/<version>.rs    Rust types for the same data (docs/rust.md)
 *   /def/<slug>/<version>.js    JavaScript classes for every SHACL node shape (@rdfjs/wrapper), to import from a browser
 *                               (?deps=bare imports "@rdfjs/wrapper" by name instead of from a CDN); also .ts and .d.ts
 *   /def/<slug>/<version>.tgz   the same classes as an npm package: npm install <this URL>
 *   /def/<slug>/<version>.shaclc  standard SHACL compact syntax (?syntax=extended keeps shape names)
 *   /def/<slug>/<version>/migration.rq  moves data from the version before a breaking one to it
 *   /def/<slug>/<version>/SKILL.md  an agent skill for producing and checking data that uses this version (skill.ts)
 *
 * Browsers get the HTML page; anything asking for RDF (or JavaScript, or
 * SHACLC) gets that (Vary: Accept). Asking for the SHACL profile
 * (Accept-Profile: <http://www.w3.org/ns/shacl#>,
 * text/turtle;profile="http://www.w3.org/ns/shacl#", or ?_profile=shacl) gets
 * the SHACL shapes. POST validates data against them: see validate.ts.
 * Responses allow any origin, so an app on another site can fetch the
 * ontology or import its classes.
 * Persistent IRIs (w3id.org) redirect here, see w3id.ts.
 */

/** Formats offered for download and by content negotiation, in display order. */
const DOWNLOAD_ORDER: OutputFormat[] = ['turtle', 'jsonld', 'rdfxml', 'ntriples', 'manchester', 'linkml', 'shacl', 'shaclc', 'javascript', 'typescript', 'jsonschema', 'context', 'rust'];

/** What a /def URL can return: a serialisation, the HTML page, type declarations or an npm package. */
export type PublicFormat = OutputFormat | 'html' | 'dts' | 'npm';

const EXTRA_INFO: Record<'dts' | 'npm', { label: string; mediaType: string; extension: string }> = {
  dts: { label: 'TypeScript declarations', mediaType: 'application/typescript', extension: 'd.ts' },
  npm: { label: 'npm package', mediaType: 'application/gzip', extension: 'tgz' },
};

/**
 * Media types answered by content negotiation: exactly the types we produce and
 * send back, with no aliases (SHACL, LinkML, the context for data, the Rust types, the
 * declarations and the npm package are by extension only). HTML is first, so a bare Accept or *\/* gets
 * the page.
 */
export const NEGOTIABLE: Record<string, PublicFormat> = {
  'text/html': 'html',
  'text/turtle': 'turtle',
  'application/ld+json': 'jsonld',
  'application/rdf+xml': 'rdfxml',
  'application/n-triples': 'ntriples',
  'text/owl-manchester': 'manchester',
  'text/shaclc': 'shaclc',
  'text/javascript': 'javascript',
  'application/typescript': 'typescript',
  'application/schema+json': 'jsonschema',
};

/** File extensions, longest first so ".shacl.ttl" wins over ".ttl". */
const EXTENSIONS: [string, PublicFormat][] = [
  ['linkml.yaml', 'linkml'],
  ['shacl.ttl', 'shacl'],
  ['shaclc', 'shaclc'],
  ['d.ts', 'dts'],
  ['ts', 'typescript'],
  ['mjs', 'javascript'],
  ['js', 'javascript'],
  ['tgz', 'npm'],
  ['context.jsonld', 'context'],
  ['schema.json', 'jsonschema'],
  ['jsonld', 'jsonld'],
  ['html', 'html'],
  ['ttl', 'turtle'],
  ['owl', 'rdfxml'],
  ['rdf', 'rdfxml'],
  ['omn', 'manchester'],
  ['nt', 'ntriples'],
  ['rs', 'rust'],
];

export const SHACL_PROFILE = 'http://www.w3.org/ns/shacl#';
const SHACL_PROFILE_RE = /^<?http:\/\/www\.w3\.org\/ns\/shacl#?>?$/;

/**
 * Whether the request asks for the SHACL profile of the ontology (W3C Content
 * Negotiation by Profile): an Accept-Profile header, a profile parameter on an
 * Accept media type, or the _profile query parameter. q=0 means "not this".
 */
export function wantsShaclProfile(req: Request): boolean {
  const named = (token: string) => SHACL_PROFILE_RE.test(token.trim()) || token.trim().toLowerCase() === 'shacl';
  const query = req.query._profile;
  if (typeof query === 'string' && query.split(',').some(named)) return true;
  const listed = (header: string | undefined, pick: (part: string) => string | undefined) =>
    (header ?? '').split(',').some((part) => {
      const token = pick(part);
      return token !== undefined && named(token) && !/;\s*q\s*=\s*0(\.0*)?\s*(;|$)/i.test(part);
    });
  if (listed(req.get('Accept-Profile'), (part) => part.split(';')[0])) return true;
  return listed(req.get('Accept'), (part) => /;\s*profile\s*=\s*"?([^";,]+)"?/i.exec(part)?.[1]);
}

/**
 * Whether Accept allows a representation: a media type with parameters, such
 * as text/turtle with profile="http://www.w3.org/ns/shacl#". A range matches
 * when its type matches and each of its parameters (other than q) equals the
 * representation's; profile values match by IRI, with or without <>. The most
 * specific matching range decides (RFC 9110 12.5.1): the exact type beats
 * type/*, which beats *\/*, and among ranges of one type, more parameters win. So
 * "text/turtle;q=0, *\/*" refuses Turtle, and
 * 'text/turtle;profile="…shacl#";q=0, text/turtle' refuses the SHACL profile.
 */
export function acceptsRepresentation(header: string | undefined, type: string, params: Record<string, string> = {}): boolean {
  return acceptMatch(header, type, params).q > 0;
}

/**
 * How Accept rates a representation: the quality of the most specific range
 * that matches it, and where that range is in the header (for ties). No
 * header accepts everything at q=1.
 */
export function acceptMatch(header: string | undefined, type: string, params: Record<string, string> = {}): { q: number; position: number } {
  if (!header?.trim()) return { q: 1, position: 0 };
  const want = type.toLowerCase();
  const [major] = want.split('/');
  const norm = (k: string, v: string) => (k === 'profile' ? v.replace(/^<|>$/g, '') : v.toLowerCase());
  let best: { specificity: number; q: number; position: number } | undefined;
  header.split(',').forEach((part, position) => {
    const [rangeRaw, ...paramParts] = part.split(';');
    const range = rangeRaw.trim().toLowerCase();
    let q = 1;
    const rangeParams: [string, string][] = [];
    for (const p of paramParts) {
      const eq = p.indexOf('=');
      if (eq < 0) continue;
      const key = p.slice(0, eq).trim().toLowerCase();
      const value = p.slice(eq + 1).trim().replace(/^"|"$/g, '');
      if (key === 'q') q = Number(value);
      else rangeParams.push([key, value]);
    }
    // RFC 9110 12.5.1: the type and subtype decide first (exact over type/* over *\/*), then parameters.
    let specificity = range === want ? 300 : range === `${major}/*` ? 200 : range === '*/*' ? 100 : 0;
    if (!specificity) return;
    if (rangeParams.length) {
      const matches = rangeParams.every(([k, v]) => params[k] !== undefined && norm(k, params[k]) === norm(k, v));
      if (!matches) return;
      specificity += rangeParams.length;
    }
    if (!Number.isFinite(q)) q = 0;
    if (!best || specificity > best.specificity || (specificity === best.specificity && q > best.q)) best = { specificity, q, position };
  });
  return best ? { q: best.q, position: best.position } : { q: 0, position: Infinity };
}

export function splitExtension(segment: string): { base: string; format?: PublicFormat } {
  for (const [ext, format] of EXTENSIONS) if (segment.endsWith(`.${ext}`) && segment.length > ext.length + 1) return { base: segment.slice(0, -ext.length - 1), format };
  return { base: segment };
}

export { latestVersion, publishedReleases } from './published.js';

/**
 * Everything the page needs for one version. `base` is the absolute site URL
 * (from the request, or PUBLIC_URL for the copy written into a release);
 * `relativeDownloads` links serialisations as sibling files, for that copy.
 */
export async function pageInput(
  project: OntologyProject,
  version: string,
  base: string,
  opts: { relativeDownloads?: boolean; release?: Release; graph?: Awaited<ReturnType<typeof ontologyStore.at>>; requirements?: PublishedRequirements; examples?: WorkedExample[]; /** Whether a migration script goes with it; read from the stored release unless given. */ migration?: boolean } = {},
): Promise<OntologyPageInput> {
  const isDraft = version === 'draft';
  const graph = opts.graph ?? (await ontologyStore.at(project, isDraft ? 'working' : version));
  const root = `${base}${PUBLIC_BASE}/${encodeURIComponent(project.slug)}`;
  const releases = await publishedReleases(project.id);
  // A release being published now is the newest, though it isn't stored yet.
  if (opts.release && !releases.some((r) => r.version === opts.release!.version)) releases.unshift({ ...opts.release, publishedAt: opts.release.publishedAt ?? clock.iso() });
  const release = opts.release ?? releases.find((r) => r.version === version);
  const latest = opts.release ? opts.release.version : await latestVersion(project);
  const downloads = DOWNLOAD_ORDER.map((format) => {
    const info = FORMAT_INFO[format];
    return {
      label: info.label,
      mediaType: info.mediaType,
      extension: info.extension,
      href: opts.relativeDownloads ? `ontology.${info.extension}` : `${root}/${version}.${info.extension}`,
    };
  });
  const mod = await toWrapperClasses(graph, { name: project.slug });
  const withGetter = mod.classes.filter((c) => c.datasetGetter);
  const example = withGetter.find((c) => c.properties.length > 1 && !c.extends) ?? withGetter[0];
  const notes = release && !isDraft ? (await releaseForViewer(release, undefined)).notes : undefined;
  const migration = !isDraft && (opts.migration ?? (await ontologyStore.readReleaseFile(project, version, MIGRATION_FILE)) !== undefined);
  return {
    project,
    code: {
      moduleUrl: `${root}/${version}.js`,
      packageUrl: `${root}/${version}.tgz`,
      packageName: `${project.slug}-ontology`,
      datasetClass: mod.datasetClass,
      exampleClass: example?.name,
      exampleGetter: example?.datasetGetter,
      exampleProperty: example?.properties[0]?.name,
    },
    view: graph.view({ includeVocabularyDeclarations: true }),
    kind: isDraft ? 'draft' : 'release',
    version,
    release: release && !isDraft ? {
      level: release.level, notes: notes ?? '', publishedAt: release.publishedAt, githubUrl: release.githubUrl, aiUse: release.aiUse, doi: release.doi,
      ...(migration && { migrationHref: opts.relativeDownloads ? MIGRATION_FILE : `${root}/${version}/${MIGRATION_FILE}` }),
      ...(release.level === 'major' && { removedUnsaid: await removedUnsaid(project, release, graph, notes ?? '') }),
    } : undefined,
    releases: releases.map((r) => ({ version: r.version, level: r.level, publishedAt: r.publishedAt, href: `${root}/${r.version}` })),
    latestVersion: latest,
    downloads,
    pageUrl: `${root}/${version}`,
    links: { latest: root, draft: `${root}/draft`, app: `${base}/o/${encodeURIComponent(project.slug)}`, versionBase: root, ...(!project.archivedAt && { report: `${root}/-/report` }), site: base },
    requirements: isDraft ? await publishedRequirements(project) : await requirementsFor(project, opts.requirements ?? await requirementsSnapshot(project, version)),
    examples: opts.examples ?? await examplesFor(project, version, graph),
    exampleBase: opts.relativeDownloads ? '' : `${root}/${version}/`,
    persistentId: persistentIdRules(project, base),
    generatedAt: clock.iso(),
  };
}

/** The SPARQL update that moves data from the last version to a breaking one, stored with it. */
const MIGRATION_FILE = 'migration.rq';

/**
 * Terms a breaking version removed that its notes don't name, worked out from the stored versions: notes drafted before
 * they listed every change left some out, and published notes are never rewritten.
 */
async function removedUnsaid(project: OntologyProject, release: Release, graph: OntologyGraph, notes: string): Promise<string[]> {
  const before = previousVersion(await ontologyStore.versions(project), release.version);
  if (!before || (await isHeld(project, before))) return [];
  try {
    const said = notes.replaceAll('\\', '').toLowerCase();
    return allTerms((await ontologyStore.at(project, before)).view({ includeVocabularyDeclarations: true }))
      .filter((t) => t.iri.startsWith(project.namespace) && !graph.term(t.iri))
      .filter((t) => ![t.label, compactIRI(t.iri, { [project.prefix]: project.namespace })].some((name) => name && said.includes(name.toLowerCase())))
      .map((t) => t.label ?? t.iri);
  } catch {
    return [];
  }
}

export const REQUIREMENTS_SNAPSHOT = 'requirements.json';

type SnapshotRead = { state: 'ok'; data: PublishedRequirements } | { state: 'absent' } | { state: 'corrupt' };

/** The public use cases and requirements stored with a release: present and valid, absent, or unreadable. */
async function readSnapshot(project: OntologyProject, version: string): Promise<SnapshotRead> {
  // From git, at the working draft (the checked-out files are only a mirror of it).
  const text = await ontologyStore.readReleaseFile(project, version, REQUIREMENTS_SNAPSHOT);
  if (text === undefined) return { state: 'absent' };
  try {
    const data = validSnapshot(JSON.parse(text));
    return data ? { state: 'ok', data } : { state: 'corrupt' };
  } catch {
    return { state: 'corrupt' };
  }
}

async function requirementsSnapshot(project: OntologyProject, version: string): Promise<PublishedRequirements | undefined> {
  const read = await readSnapshot(project, version);
  return read.state === 'ok' ? read.data : undefined;
}

/**
 * Files that publish a release's public page: index.html (downloads link to
 * the files beside it), the agent skill (SKILL.md) and a snapshot of its public use cases and
 * requirements, so later edits never rewrite the published version.
 */
export async function releasePageFiles(
  project: OntologyProject,
  release: Release,
  graph: Awaited<ReturnType<typeof ontologyStore.at>>,
  given?: PublishedRequirements,
  givenExamples?: WorkedExample[],
  migration?: boolean,
): Promise<Record<string, string>> {
  const requirements = given ?? await releaseRequirements(project, release.version);
  const examples = givenExamples ?? await liveExamples(project, graph);
  const input = await pageInput(project, release.version, config.publicUrl, { relativeDownloads: true, release, graph, requirements, examples, migration });
  // CITATION.cff beside the page, which links to it.
  const cite = citationCff(citationOf(graph.metadata(), { title: project.title, ontologyIRI: project.ontologyIRI, version: release.version, date: release.publishedAt, repository: project.github ? `https://github.com/${project.github.repo}` : undefined }));
  return { 'index.html': renderOntologyPage(input), [SKILL_FILE]: renderAgentSkill(input), [CITATION_FILE]: cite, [REQUIREMENTS_SNAPSHOT]: snapshotFile(requirements), ...exampleFiles(examples, graph.ontologyIRI) };
}

/** Files of a release made from its ontology alone. The rest quote use cases. */
const ONTOLOGY_FILES = [...Object.values(FORMAT_INFO).map((f) => `ontology.${f.extension}`), MIGRATION_FILE];

/**
 * A published release's files for someone keeping a copy (services/record.ts): the ontology's files as published, and
 * those that quote use cases (its notes, page, skill, requirements and examples) as they are served now, so without
 * any use case that stopped being public since. A release still waiting for approval has only its ontology files.
 */
export async function releaseFilesToKeep(project: OntologyProject, release: Release): Promise<Record<string, string>> {
  const { version } = release;
  const files: Record<string, string> = {};
  for (const name of ONTOLOGY_FILES) {
    const text = await ontologyStore.readReleaseFile(project, version, name);
    if (text !== undefined) files[name] = text;
  }
  if (await isHeld(project, version)) return files;
  const graph = await ontologyStore.at(project, version);
  const requirements = await requirementsFor(project, await requirementsSnapshot(project, version));
  const notes = (await releaseForViewer(release, undefined)).notes;
  files['RELEASE_NOTES.md'] = `# ${project.title} ${version}\n\nVersion IRI: <${release.versionIRI}>\n\n${notes}\n`;
  const doc = await requirementsDocument(project.id, version);
  if (doc) files['USE_CASES.md'] = renderMarkdown(doc);
  Object.assign(files, await releasePageFiles(project, { ...release, notes }, graph, requirements, await examplesFor(project, version, graph)));
  return files;
}

/** The public use cases and requirements to freeze into a release published now. */
/** A release's public use cases and requirements: while it is being published its document is prepared but not yet frozen. */
export const releaseRequirements = (project: OntologyProject, version: string) => publishedRequirements(project, version, { releasing: true });
export const snapshotFile = (requirements: PublishedRequirements) => `${JSON.stringify(requirements, null, 2)}\n`;

/**
 * Which renderer last wrote each ontology's release pages. Kept in the database (`kv public-pages`), never in
 * anything served; it was a file in the data directory, which is read once if the row isn't there yet.
 */
const PAGE_STATE = 'public-pages';
const legacyPageStateFile = () => path.join(config.dataDir, 'public-pages.json');
async function readPageState(): Promise<Record<string, string>> {
  const row = await get<{ id: string; state: Record<string, string> }>('kv', PAGE_STATE);
  if (row) return { ...row.state };
  try {
    return JSON.parse(fs.readFileSync(legacyPageStateFile(), 'utf8')) as Record<string, string>;
  } catch {
    return {};
  }
}

/**
 * Brings every ontology's published release pages up to date with the current
 * renderer, and holds what older versions published without approval.
 *
 * Runs at startup. An ontology whose pages weren't written by this renderer
 * (PAGE_GENERATOR, tracked in the database, so page content can't fake
 * it) has every release page regenerated. Each release is handled on its own,
 * so one bad release can't block the others. Snapshots: a valid one is kept
 * as it is; an unreadable one is kept untouched and the page says the use
 * cases weren't recorded; a missing one is backfilled only for the demo (its
 * use cases are fixed content), and otherwise recorded as not available.
 *
 * Changes are committed to the ontology's repository and go out with its next
 * push to GitHub. Tags still point at the original commits.
 */
export async function refreshReleasePages(): Promise<boolean> {
  const state = await readPageState();
  // Whether everything was refreshed and recorded: if not, the start-up task isn't recorded as done, so it is tried
  // again (failures are logged and the other releases still go ahead).
  let complete = true;
  for (const project of await list<OntologyProject>('ontologies')) {
    // What older versions published without anyone approving it is held until a steward does (holds.ts).
    try {
      await holdLegacy(project);
    } catch (err) {
      complete = false;
      console.warn(`[public] could not check ${project.slug}: ${(err as Error).message}`);
    }
    const versions = new Set(await ontologyStore.versions(project));
    const releases = (await publishedReleases(project.id)).filter((r) => versions.has(r.version));
    const pending: typeof releases = [];
    for (const r of releases)
      if (state[project.slug] !== PAGE_GENERATOR || (await readSnapshot(project, r.version)).state === 'absent' || (await ontologyStore.readReleaseFile(project, r.version, 'index.html')) === undefined || (await ontologyStore.readReleaseFile(project, r.version, SKILL_FILE)) === undefined)
        pending.push(r);
    if (!pending.length) {
      state[project.slug] = PAGE_GENERATOR;
      continue;
    }
    const changed: Record<string, Record<string, string>> = {};
    let failed = 0;
    for (const release of pending) {
      try {
        const snapshot = await readSnapshot(project, release.version);
        let requirements: PublishedRequirements;
        let writeSnapshot = false;
        // Rendered as served: without anything withdrawn since the snapshot was taken.
        if (snapshot.state === 'ok') requirements = await requirementsFor(project, snapshot.data);
        else if (snapshot.state === 'corrupt') requirements = { useCases: [], snapshotMissing: true };
        else {
          requirements = project.demo ? await releaseRequirements(project, release.version) : { useCases: [], snapshotMissing: true };
          writeSnapshot = true;
        }
        const graph = await ontologyStore.at(project, release.version);
        const recorded = await examplesSnapshot(project, release.version);
        const examples = await visibleExamples(project, recorded ?? (project.demo ? (await liveExamples(project, graph)).filter((e) => requirements.useCases.some((u) => u.id === e.source)) : []));
        const files = await releasePageFiles(project, release, graph, requirements, examples);
        // The page links to every format beside it, and a release from before one was added has no file of it.
        for (const format of DOWNLOAD_ORDER) {
          const name = `ontology.${FORMAT_INFO[format].extension}`;
          if (format === 'turtle' || (await ontologyStore.readReleaseFile(project, release.version, name)) !== undefined) continue;
          // As when it was published, a format that can't be written is left out, and the page is still refreshed.
          try {
            files[name] = await serialize(graph, format, { name: project.slug, url: versionUrl(project, release.version) });
          } catch (err) {
            console.warn(`[public] could not write ${name} for ${project.slug} ${release.version}: ${(err as Error).message}`);
          }
        }
        // Existing snapshots and query files are history; only the rendered page is refreshed.
        if (recorded !== undefined) for (const name of Object.keys(files)) if (name === 'examples.json' || name.startsWith('examples/')) delete files[name];
        if (!writeSnapshot) delete files[REQUIREMENTS_SNAPSHOT];
        changed[release.version] = files;
      } catch (err) {
        failed++;
        console.warn(`[public] could not refresh ${project.slug} ${release.version}: ${(err as Error).message}`);
      }
    }
    try {
      if (Object.keys(changed).length) {
        await ontologyStore.updateReleaseFiles(project, changed, `Regenerate public pages (${Object.keys(changed).join(', ')}) with ${PAGE_GENERATOR}`);
        console.log(`[public] refreshed ${project.slug} release pages: ${Object.keys(changed).join(', ')}`);
      }
      if (!failed) state[project.slug] = PAGE_GENERATOR;
      else complete = false;
    } catch (err) {
      complete = false;
      console.warn(`[public] could not save ${project.slug} release pages: ${(err as Error).message}`);
    }
  }
  try {
    await put('kv', { id: PAGE_STATE, state });
  } catch (err) {
    complete = false;
    console.warn(`[public] could not record page state: ${(err as Error).message}`);
  }
  return complete;
}

/**
 * The site's own address. PUBLIC_URL wins when it is set, so a forged
 * X-Forwarded-Host can't change the links on a page; otherwise (local
 * development behind the Vite proxy) it comes from the request.
 */
function origin(req: Request) {
  return process.env.PUBLIC_URL ? config.publicUrl : `${req.protocol}://${req.host}`;
}

function notFound(res: Response, message: string, home?: string) {
  res
    .status(404)
    .set('Cache-Control', 'no-store')
    .type('html')
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Not found</title><style>body{font:16px/1.6 system-ui,sans-serif;max-width:640px;margin:15vh auto;padding:0 16px;color:#14181f;background:#fff}@media (prefers-color-scheme:dark){body{color:#e7eaf0;background:#0f1218}a{color:#aab6ff}}</style></head><body><h1>Not found</h1><p>${escapeHtml(message)}</p>${home ? `<p><a href="${escapeHtml(home)}">Go to the latest version</a></p>` : ''}</body></html>`,
    );
}

/** A version waiting for a steward to approve what it publishes (holds.ts): it says so, and serves none of it. */
function held(res: Response, project: OntologyProject, version: string, format: PublicFormat) {
  const what = version === 'draft' ? 'The working draft' : `Version ${version}`;
  const message = `${what} of ${project.title} is being reviewed before it is published again.`;
  res.status(503).set('Cache-Control', 'no-store').set('Retry-After', '86400');
  if (format !== 'html') return void res.type('text/plain').send(`${message}\n`);
  res
    .type('html')
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Being reviewed</title><style>body{font:16px/1.6 system-ui,sans-serif;max-width:640px;margin:15vh auto;padding:0 16px;color:#14181f;background:#fff}@media (prefers-color-scheme:dark){body{color:#e7eaf0;background:#0f1218}}</style></head><body><h1>Being reviewed</h1><p>${escapeHtml(message)}</p><p>Older versions of this site published changes without anyone approving them first, so a steward is checking it.</p><footer><a href="/def">All standards</a></footer></body></html>`,
    );
}

async function serve(req: Request, res: Response) {
  const slugSeg = String(req.params.slug);
  const versionSeg = req.params.version === undefined ? undefined : String(req.params.version);
  // An extension can be on the last segment: /def/x.ttl or /def/x/1.0.0.ttl
  const last = splitExtension(versionSeg ?? slugSeg);
  const slug = versionSeg === undefined ? last.base : slugSeg;
  const requested = versionSeg === undefined ? undefined : last.base;
  // Public data: any site may read it (no credentials), including the headers that describe it.
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Expose-Headers', 'Link, Content-Profile, Content-Disposition, Accept-Post');

  const project = await findProject(slug);
  if (!project) return notFound(res, `There is no ontology called “${slug}”.`);
  const base = origin(req);
  const root = `${base}${PUBLIC_BASE}/${encodeURIComponent(project.slug)}`;

  let version: string;
  const latest = await latestVersion(project);
  if (requested === undefined || requested === 'latest') version = latest ?? 'draft';
  else if (requested === 'draft' || requested === 'working') version = 'draft';
  else if ((await ontologyStore.versions(project)).includes(requested)) version = requested;
  else {
    // Slash namespaces put terms under the ontology IRI (…/volunteering/Volunteer):
    // send those to the term's anchor on the latest page.
    // Not from a version waiting for approval: even a redirect would say which names it has.
    if (await isHeld(project, latest ?? 'draft')) return notFound(res, `${project.title} has no version “${requested}”.`, root);
    const graph = await readOntology(project, latest ?? 'draft', undefined);
    const term = graph.term(`${project.namespace}${requested}`) ?? graph.term(`${project.ontologyIRI.replace(/[#/]$/, '')}/${requested}`);
    const anchor = term && termAnchors(graph.view({ includeVocabularyDeclarations: true }), project.namespace).get(term.iri);
    if (anchor && !last.format) return res.redirect(303, `${root}#${fragment(anchor)}`);
    return notFound(res, `${project.title} has no version “${requested}”.`, root);
  }

  let format = last.format;
  let profiled = false;
  // Data can be POSTed here to validate it (validate.ts).
  res.set('Accept-Post', DATA_MEDIA_TYPES.join(', '));
  if (!last.format) res.vary('Accept-Profile');
  if (!format && wantsShaclProfile(req)) {
    res.vary('Accept');
    if (!acceptsRepresentation(req.get('Accept'), 'text/turtle', { profile: SHACL_PROFILE, charset: 'utf-8' })) {
      res.status(406).set('Cache-Control', 'no-store').type('text/plain').send('The SHACL profile is available as text/turtle.');
      return;
    }
    res.set('Content-Profile', `<${SHACL_PROFILE}>`);
    profiled = true;
    format = 'shacl';
  }
  format ??= negotiate(req, res);
  if (!format) return;
  // Published before anyone approved what goes public: nothing of it is served until a steward does.
  if (await isHeld(project, version)) return held(res, project, version, format);
  const graph = await readOntology(project, version, undefined);
  if (format === 'html') {
    publicHeaders(res, `${root}/${version}`, version === 'draft');
    // The page quotes use cases: revalidated on every request (the ETag keeps that cheap), so a withdrawn one never outlives withdrawal in a cache.
    res.set('Cache-Control', 'no-cache');
    const input = await pageInput(project, version, base, { graph });
    res.type('html').send(renderOntologyPage(input));
    return;
  }
  await sendFormat(req, res, {
    project,
    graph,
    format,
    version,
    self: `${root}/${version}`,
    mutable: version === 'draft',
    profiled,
    // The draft is ahead of the latest release: 1.0.0 → 1.1.0-draft.
    packageVersion: version === 'draft' ? `${bumpVersion(latest ?? project.importedVersion ?? '0.0.0', 'minor')}-draft` : version,
  });
}

/** The format an Accept header asks for, or undefined after answering 406. */
export function negotiate(req: Request, res: Response): PublicFormat | undefined {
  // The answer depends on Accept, including when it is a refusal.
  res.vary('Accept');
  const best = req.accepts(Object.keys(NEGOTIABLE));
  if (!best) {
    res
      .status(406)
      .set('Cache-Control', 'no-store')
      .type('text/plain')
      .send(`Not acceptable. Available: ${Object.keys(NEGOTIABLE).join(', ')}, or add an extension such as .ttl or .js`);
    return undefined;
  }
  return NEGOTIABLE[best];
}

function publicHeaders(res: Response, self: string, mutable: boolean, profiled = false) {
  res.vary('Accept');
  // Public data: any site may fetch it, or import the generated classes from it, including the headers that describe it.
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Expose-Headers', 'Link, Content-Profile, Content-Disposition, Accept-Post');
  res.set('Cache-Control', mutable ? 'no-cache' : 'public, max-age=300');
  res.set(
    'Link',
    [
      `<${self}.html>; rel="alternate"; type="text/html"`,
      ...DOWNLOAD_ORDER.map((f) => `<${self}.${FORMAT_INFO[f].extension}>; rel="alternate"; type="${FORMAT_INFO[f].mediaType}"${f === 'shacl' ? `; profile="${SHACL_PROFILE}"` : ''}`),
      `<${self}>; rel="canonical"`,
      // Content Negotiation by Profile: name the profile this response conforms to.
      ...(profiled ? [`<${SHACL_PROFILE}>; rel="profile"`] : []),
    ].join(', '),
  );
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export interface SendFormatOptions {
  project: OntologyProject;
  graph: Awaited<ReturnType<typeof ontologyStore.at>>;
  format: Exclude<PublicFormat, 'html'>;
  /** '1.0.0', 'draft' or e.g. 'forks/activity-tracking': used in file names. */
  version: string;
  /** The canonical URL of this version, without an extension. */
  self: string;
  /** Drafts and forks change, so they aren't cached. */
  mutable: boolean;
  /** Semver version for the npm package (falls back to owl:versionInfo, then 0.0.0). */
  packageVersion?: string;
  /** Sent as the SHACL profile (Content Negotiation by Profile): the Link header names it. */
  profiled?: boolean;
}

/**
 * Sends one version of an ontology in any non-HTML format: an RDF
 * serialisation, SHACLC, the generated JavaScript or TypeScript classes, their
 * declarations, or an npm package of them. Shared by every /def route (releases,
 * the draft and forks) so each offers the same formats.
 */
export async function sendFormat(req: Request, res: Response, o: SendFormatOptions): Promise<void> {
  publicHeaders(res, o.self, o.mutable, o.profiled);
  const fileBase = `${o.project.slug}-${o.version.replace(/[^A-Za-z0-9._-]+/g, '-')}`;
  if (o.format === 'javascript' || o.format === 'typescript' || o.format === 'dts' || o.format === 'npm') {
    const mod = await toWrapperClasses(o.graph, { name: o.project.slug, sourceUrl: o.self });
    if (o.format === 'npm') {
      const info = o.graph.view().metadata.versionInfo;
      const version = [o.packageVersion, info].find((v) => v && SEMVER.test(v)) ?? '0.0.0';
      const tgz = npmPackage(mod, {
        name: `${o.project.slug}-ontology`,
        version,
        description: `Classes for ${o.project.title}, generated from its SHACL shapes`,
        homepage: o.self,
        shapes: await toShacl(o.graph),
      });
      res.type(EXTRA_INFO.npm.mediaType);
      res.set('Content-Disposition', `attachment; filename="${fileBase}.tgz"`);
      res.send(tgz);
      return;
    }
    const text =
      o.format === 'typescript' ? mod.ts : o.format === 'dts' ? mod.dts : req.query.deps === 'bare' ? mod.js : withWrapperImport(mod.js, WRAPPER_CDN);
    const info = o.format === 'dts' ? EXTRA_INFO.dts : FORMAT_INFO[o.format];
    res.type(`${info.mediaType}; charset=utf-8`);
    // Deno and other URL importers find the declarations here.
    if (o.format === 'javascript') res.set('X-TypeScript-Types', `${o.self}.d.ts`);
    res.set('Content-Disposition', `inline; filename="${fileBase}.${info.extension}"`);
    res.send(text);
    return;
  }
  const info = FORMAT_INFO[o.format];
  // ?syntax=extended keeps shape names and labels, in shaclc-write's extended SHACLC.
  const text = o.format === 'shaclc' && req.query.syntax === 'extended' ? await toShaclc(o.graph, { extended: true }) : await writtenOutput(o.graph, o.format, { name: o.project.slug, url: o.self });
  res.type(`${info.mediaType}; charset=utf-8`);
  res.set('Content-Disposition', `inline; filename="${fileBase}.${info.extension}"`);
  res.send(text);
}

export function publicRouter(): Router {
  const r = Router();
  r.get([PUBLIC_BASE, `${PUBLIC_BASE}.jsonld`, `${PUBLIC_BASE}.ttl`], async (req, res, next) => {
    try {
      res.vary('Accept');
      res.set('Access-Control-Allow-Origin', '*').set('Cache-Control', 'public, max-age=300');
      const types = ['text/html', 'application/ld+json', 'text/turtle'];
      const format = req.path.endsWith('.jsonld') ? types[1] : req.path.endsWith('.ttl') ? types[2] : req.accepts(types);
      if (!format) return void res.status(406).set('Cache-Control', 'no-store').type('text/plain').send(`Not acceptable. Available: ${types.join(', ')}`);
      const base = origin(req);
      const url = `${base}${PUBLIC_BASE}`;
      const entries = await catalogueEntries(base);
      res.set('Link', `<${url}>; rel="canonical", <${url}.jsonld>; rel="alternate"; type="application/ld+json", <${url}.ttl>; rel="alternate"; type="text/turtle"`);
      if (format === 'application/ld+json') res.type(format).send(JSON.stringify(catalogueJsonLd(entries, url)));
      else if (format === 'text/turtle') res.type(format).send(await catalogueTurtle(entries, url));
      else res.type('html').send(renderCatalogue(entries, base));
    } catch (err) {
      next(err);
    }
  });
  // Federation releases (manifest, derived shapes and frozen closure), before the ontology route so /def/fed/... isn't read as an ontology called "fed".
  r.get(`${PUBLIC_BASE}/fed/:slug{/:version}{/:part}`, async (req, res, next) => {
    try {
      const { findFederation } = await import('../services/federations.js');
      const { findFederationRelease } = await import('../services/federationReleases.js');
      const f = await findFederation(String(req.params.slug));
      const part = req.params.part;
      if (part !== undefined && part !== 'shapes' && part !== 'closure') throw new HttpError(404, 'Not found');
      const release = await findFederationRelease(f, req.params.version);
      if (!release) throw new HttpError(404, req.params.version ? `${f.title} has no release ${req.params.version}` : `${f.title} has no release yet`);
      res.type('text/turtle; charset=utf-8');
      res.set('Cache-Control', req.params.version ? 'public, max-age=86400, immutable' : 'public, max-age=300');
      const body = part === 'shapes' ? release.shapes : part === 'closure' ? release.closure : release.manifest;
      if (body === undefined) throw new HttpError(404, `${f.title} ${release.version} has no frozen closure`);
      res.set('Content-Disposition', `inline; filename="${f.slug}-${release.version}${part ? `-${part}` : ''}.ttl"`);
      res.send(body);
    } catch (err) {
      next(err);
    }
  });
  r.get([`${PUBLIC_BASE}/:slug/:version/examples.json`, `${PUBLIC_BASE}/:slug/:version/examples/:file`], async (req, res, next) => {
    try {
      const project = await findProject(String(req.params.slug));
      if (!project) throw new HttpError(404, 'Not found');
      const requested = String(req.params.version);
      const version = requested === 'latest' ? await latestVersion(project) ?? 'draft' : requested;
      if (version !== 'draft' && !(await ontologyStore.versions(project)).includes(version)) throw new HttpError(404, 'Not found');
      if (await isHeld(project, version)) return held(res, project, version, 'turtle');
      const graph = await readOntology(project, version, undefined);
      const examples = await examplesFor(project, version, graph);
      const files = exampleFiles(examples, graph.ontologyIRI);
      const name = req.params.file === undefined ? 'examples.json' : `examples/${String(req.params.file)}`;
      if (!(name in files)) throw new HttpError(404, 'Not found');
      res.set('Access-Control-Allow-Origin', '*').set('Cache-Control', 'no-cache');
      res.set('Content-Disposition', `attachment; filename="${name.split('/').pop()}"`);
      res.type(name.endsWith('.json') ? 'application/json' : name.endsWith('.rq') ? 'application/sparql-query' : 'text/turtle').send(files[name]);
    } catch (err) {
      next(err);
    }
  });
  // The agent skill for a version: generated from the same public input as its page, so it says no more than the page does.
  r.get(`${PUBLIC_BASE}/:slug/:version/${MIGRATION_FILE}`, async (req, res, next) => {
    try {
      const project = await findProject(String(req.params.slug));
      if (!project) throw new HttpError(404, 'Not found');
      const requested = String(req.params.version);
      const version = requested === 'latest' ? await latestVersion(project) : requested;
      if (!version || !(await ontologyStore.versions(project)).includes(version)) throw new HttpError(404, 'Not found');
      res.set('Access-Control-Allow-Origin', '*');
      if (await isHeld(project, version)) return held(res, project, version, 'turtle');
      const script = await ontologyStore.readReleaseFile(project, version, MIGRATION_FILE);
      if (script === undefined) throw new HttpError(404, `${project.title} ${version} has no migration script: only versions that can break data made for the one before have one.`);
      res.set('Cache-Control', requested === 'latest' ? 'no-cache' : 'public, max-age=300');
      res.set('Content-Disposition', `attachment; filename="${project.slug}-${version}-${MIGRATION_FILE}"`);
      res.type('application/sparql-update; charset=utf-8').send(script);
    } catch (err) {
      next(err);
    }
  });
  r.get(`${PUBLIC_BASE}/:slug/:version/${SKILL_FILE}`, async (req, res, next) => {
    try {
      const project = await findProject(String(req.params.slug));
      if (!project) throw new HttpError(404, 'Not found');
      const requested = String(req.params.version);
      const version = requested === 'latest' ? await latestVersion(project) ?? 'draft' : requested === 'working' ? 'draft' : requested;
      if (version !== 'draft' && !(await ontologyStore.versions(project)).includes(version)) throw new HttpError(404, 'Not found');
      res.set('Access-Control-Allow-Origin', '*');
      if (await isHeld(project, version)) return held(res, project, version, 'turtle');
      const graph = await readOntology(project, version, undefined);
      const input = await pageInput(project, version, origin(req), { graph });
      // It quotes use cases, like the page: revalidated every time, so a withdrawn one doesn't outlive withdrawal in a cache.
      res.set('Cache-Control', 'no-cache');
      res.set('Link', `<${input.pageUrl}>; rel="describedby"`);
      res.set('Content-Disposition', `inline; filename="${SKILL_FILE}"`);
      res.type('text/markdown; charset=utf-8').send(renderAgentSkill(input));
    } catch (err) {
      next(err);
    }
  });
  // How to cite a version (or the draft), for reference managers: from its metadata, like the Cite section of its page.
  r.get(`${PUBLIC_BASE}/:slug/:version/${CITATION_FILE}`, async (req, res, next) => {
    try {
      const project = await findProject(String(req.params.slug));
      if (!project) throw new HttpError(404, 'Not found');
      const requested = String(req.params.version);
      const version = requested === 'latest' ? await latestVersion(project) ?? 'draft' : requested === 'working' ? 'draft' : requested;
      if (version !== 'draft' && !(await ontologyStore.versions(project)).includes(version)) throw new HttpError(404, 'Not found');
      res.set('Access-Control-Allow-Origin', '*');
      if (await isHeld(project, version)) return held(res, project, version, 'turtle');
      const graph = await readOntology(project, version, undefined);
      const release = version === 'draft' ? undefined : (await publishedReleases(project.id)).find((x) => x.version === version);
      const cite = citationOf(graph.metadata(), {
        title: project.title,
        ontologyIRI: project.ontologyIRI,
        version: version === 'draft' ? undefined : version,
        date: release?.publishedAt,
        repository: project.github ? `https://github.com/${project.github.repo}` : undefined,
        doi: release?.doi,
      });
      res.set('Cache-Control', requested === 'latest' || version === 'draft' ? 'no-cache' : 'public, max-age=300');
      res.set('Content-Disposition', `attachment; filename="${CITATION_FILE}"`);
      res.type('application/x-yaml; charset=utf-8').send(citationCff(cite));
    } catch (err) {
      next(err);
    }
  });
  r.get(`${PUBLIC_BASE}/:slug{/:version}`, async (req, res, next) => {
    try {
      await serve(req, res);
    } catch (err) {
      next(err);
    }
  });
  return r;
}
