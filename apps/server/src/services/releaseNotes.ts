import type { ChangeLevel, ClassificationReason, ChangeOp } from '@concord/core/types';
import { expandIRI, type OntologyGraph } from '@concord/core';
import { type ChangeRequest, compactIri, datatypeName, describeOp, type Labeler, type OntologyProject, type Release } from '@concord/shared';
import { needsPublicationApproval } from './changeRequests.js';
import { ontologyStore } from './ontologyStore.js';

/**
 * The notes drafted for a release: every change in it, in the sentences the change request page uses, with what can
 * break data made for the last release first.
 */

/** What terms are called, from the version before the release (for the ones it removes) and the release itself. */
export interface NoteLabels {
  names: Record<string, string>;
  prefixes: Record<string, string>;
  /** The version this one followed ("0.0.0" for the first). */
  prior: string;
}

const VIEW = { includeVocabularyDeclarations: true };

/**
 * Labels for the notes of the next release, or of `published`. Read before a transaction where there is one: it may
 * read two versions. A version that can't be read costs only its labels (terms are then named by their short address).
 */
export async function noteLabels(project: OntologyProject, published?: Pick<Release, 'version' | 'status'>, working?: OntologyGraph): Promise<NoteLabels> {
  const out: NoteLabels = { names: {}, prefixes: {}, prior: project.currentVersion };
  const add = async (read: () => Promise<OntologyGraph>) => {
    try {
      const view = (await read()).view(VIEW);
      Object.assign(out.prefixes, view.prefixes);
      for (const t of [...view.classes, ...view.objectProperties, ...view.datatypeProperties, ...view.annotationProperties, ...(view.datatypes ?? []), ...view.individuals, ...view.conceptSchemes, ...view.concepts]) if (t.label) out.names[t.iri] ??= t.label;
    } catch (err) {
      console.warn(`[release] labels for the notes of ${project.slug}: ${(err as Error).message}`);
    }
  };
  if (published?.status === 'published') {
    // Its own labels, then those of the version before it, which still has the terms it removed.
    await add(() => ontologyStore.at(project, published.version));
    const before = previousVersion(await ontologyStore.versions(project), published.version);
    if (before) await add(() => ontologyStore.at(project, before));
    out.prior = before ?? '0.0.0';
    return out;
  }
  await add(async () => working ?? (await ontologyStore.working(project)));
  if (project.currentVersion !== '0.0.0') await add(() => ontologyStore.at(project, project.currentVersion));
  return out;
}

const numbers = (v: string) => v.split(/[.+-]/).slice(0, 3).map(Number);
const compareVersions = (a: string, b: string) => numbers(a).reduce((d, n, i) => d || n - numbers(b)[i], 0);
/** The version published before this one, of those given. */
export const previousVersion = (versions: string[], version: string): string | undefined =>
  versions.filter((v) => compareVersions(v, version) < 0).sort(compareVersions).at(-1);

/**
 * Release notes are published. A request drafted from use cases appears in them only as an editor approved it (the
 * title they approved, and the edits it merged with, which that approval covers); one merged without that approval,
 * before it existed, appears without its title or edits. Nothing is rewritten.
 */
const publishedTitle = (c: ChangeRequest) => (!needsPublicationApproval(c) ? c.title : (c.privacyCleared?.title ?? 'Changes from use cases'));
const publishedOps = (c: ChangeRequest) => (!needsPublicationApproval(c) || c.privacyCleared ? (c.ops ?? []) : []);

/** The existing terms an edit is about, as written in the edit. */
function subjects(op: ChangeOp): string[] {
  const o = op as unknown as Record<string, unknown>;
  return [o.iri, o.classIri, o.property, o.onClass, ...(op.op === 'addDisjointness' || op.op === 'removeDisjointness' ? op.classes : [])].filter((x): x is string => typeof x === 'string');
}

/** Reasons about a term's words or notation, which only an edit of those can have caused. */
const WORDS = new Set(['label-or-definition-removed', 'meaning-changed', 'mapping-removed', 'code-notation-changed']);
const editsWords = (op: ChangeOp) => op.op === 'updateAnnotations' || op.op === 'updateConcept';

/** The edits of a change that made it a breaking one, by the reasons it was classified by; all of them if none can be told apart. */
function breakingOps(c: ChangeRequest, ops: ChangeOp[], full: (iri: string) => string): Set<ChangeOp> {
  if (c.classification?.level !== 'major') return new Set();
  const reasons = c.classification.reasons.filter((r) => r.level === 'major');
  const found = ops.filter((op) => {
    if (op.op === 'removeTerm' || op.op === 'removeConceptFromScheme') return true;
    if (op.op === 'setProfile') return reasons.some((r) => r.rule.startsWith('profile-'));
    if (op.op === 'setMetadata') return reasons.some((r) => r.rule === 'namespace-changed');
    const about = new Set(subjects(op).map(full));
    return reasons.some((r) => !!r.iri && about.has(r.iri) && WORDS.has(r.rule) === editsWords(op));
  });
  return new Set(found.length ? found : ops);
}

/** Someone's words as plain text: an underscore or a bracket in a label isn't formatting. Web addresses stay as they are. */
const plain = (s: string) => s.trim().split(/\s+/).map((w) => (/^https?:/.test(w) ? w : w.replace(/([\\`*_[\]~])/g, '\\$1'))).join(' ');

/** One edit as a sentence: "Add class **plot**. “A parcel of land.” Subclass of place." */
function sentence(op: ChangeOp, label: Labeler): string {
  const { verb, title, lines } = describeOp(op, label);
  return [`${verb}${title ? ` **${plain(title)}**` : ''}`, ...lines.map(plain).filter(Boolean)].map((x) => (/[.!?]”?$/.test(x) ? x : `${x}.`)).join(' ');
}

interface NotesInput {
  project: OntologyProject;
  changes: ChangeRequest[];
  level: ChangeLevel;
  version: string;
  entailments?: ClassificationReason[];
  labels: NoteLabels;
}

export function draftNotes({ project, changes, level, version, entailments, labels }: NotesInput): string {
  const { prior } = labels;
  const full = (iri: string) => expandIRI(iri, labels.prefixes);
  // Terms these changes add keep their name even if a later one of them removed or renamed the term.
  const names = new Map(changes.flatMap(publishedOps).flatMap((op): [string, string][] => ('label' in op ? [['iri' in op ? full(op.iri) : project.namespace + op.localName, op.label]] : [])));
  for (const [iri, name] of Object.entries(labels.names)) names.set(iri, name);
  const label: Labeler = (iri) => names.get(full(iri)) ?? datatypeName(full(iri)) ?? compactIri(full(iri), labels.prefixes);

  type Part = 'breaking' | 'deprecated' | 'new' | 'other';
  const parts: Record<Part, { c: ChangeRequest; lines: { op: ChangeOp; text: string }[] }[]> = { breaking: [], deprecated: [], new: [], other: [] };
  for (const c of changes) {
    const ops = publishedOps(c);
    // Nothing here was released before a first release, so nothing in it can break.
    const breaking = prior === '0.0.0' ? new Set<ChangeOp>() : breakingOps(c, ops, full);
    const mine: Partial<Record<Part, { op: ChangeOp; text: string }[]>> = {};
    for (const op of ops) {
      const { tone } = describeOp(op, label);
      const part: Part = breaking.has(op) ? 'breaking' : tone === 'deprecate' || op.op === 'renameTerm' ? 'deprecated' : tone === 'add' ? 'new' : 'other';
      (mine[part] ??= []).push({ op, text: sentence(op, label) });
    }
    // Nothing of its edits can be shown: it is still listed, by its size.
    if (!ops.length) mine[c.classification?.level === 'major' && prior !== '0.0.0' ? 'breaking' : c.classification?.level === 'minor' ? 'new' : 'other'] = [];
    for (const [part, lines] of Object.entries(mine) as [Part, { op: ChangeOp; text: string }[]][]) parts[part].push({ c, lines });
  }
  // What was taken away comes before what was tightened.
  const removes = (x: { op: ChangeOp }) => (describeOp(x.op, label).tone === 'remove' ? 0 : 1);
  const section = (title: string, part: Part) =>
    parts[part].length
      ? `### ${title}\n\n${[...parts[part]]
          .map((p) => ({ ...p, lines: part === 'breaking' ? [...p.lines].sort((a, b) => removes(a) - removes(b)) : p.lines }))
          .sort((a, b) => (part === 'breaking' ? Math.min(2, ...a.lines.map(removes)) - Math.min(2, ...b.lines.map(removes)) : 0))
          .map(({ c, lines }) => [`- #${c.number} ${publishedTitle(c)}`, ...lines.map((l) => `  - ${l.text}`)].join('\n'))
          .join('\n')}\n`
      : '';

  const header = prior === '0.0.0' && !changes.length ? `${version} is the first release here: the ontology as it was in the file it was started from${project.importedAsProfile ? ', made a profile' : ''}${project.importNotes?.length ? ', with changes to keep it valid' : ''}${project.importedVersion ? `, which said it was version ${project.importedVersion}` : ''}.${project.importNotes?.length ? `\n\n${project.importNotes.map((n) => `- ${n}`).join('\n')}` : ''}`
    : prior === '0.0.0' ? `${version} is the first release.`
    : level === 'major'
      ? `**Breaking release.** Data made for ${prior} may not fit ${version}. The migration script, \`migration.rq\`, is published with this version: it moves data from replaced terms to their replacements and lists what has to be checked by hand.`
      : `${version} is backward compatible with ${prior}.`;
  // Differences the reasoner found between the releases, which no one change accounts for.
  const entailed = (entailments ?? []).filter((x) => x.level === 'major');
  const reasoned = entailed.length ? `### Changes in what existing classes entail\n\nTogether, these changes alter what the reasoner concludes about classes that were already in ${prior}:\n\n${entailed.map((x) => `- ${x.message}`).join('\n')}\n` : '';
  return [header, section('What can break existing data', 'breaking'), reasoned, section('Terms no longer recommended', 'deprecated'), section('New terms and rules', 'new'), section('Other changes', 'other')]
    .filter(Boolean)
    .join('\n');
}
