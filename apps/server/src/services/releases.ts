import { needsPublicationApproval } from './changeRequests.js';
import { releaseAiUse } from './aiDisclosure.js';
import {
  bumpVersion,
  entailmentReasons,
  entailmentsCanRaise,
  exampleFiles,
  diffOntologies,
  FORMAT_INFO,
  migrationSparql,
  serialize,
  stampRelease,
} from '@concord/core';
import type { OntologyGraph } from '@concord/core';
import { addedNames, plainEdits } from './releaseNotes.js';
import type { ChangeLevel, ClassificationReason, OutputFormat } from '@concord/core/types';
import { hierarchyInWorker } from '../reasoner/pool.js';
import type { ChangeRequest, GovernanceEvaluation, OntologyProject, Release, ReleaseApprovalSource, ReleasePlan, ReleaseDetail, ReleaseListItem, User, Vote } from '@concord/shared';
import { canVoteOnRelease, onlyOversightApproves, oversightMustApprove, policyRoleWord, releaseVote } from '@concord/shared';
import { clock, nowFor, onOntologyClock } from '../clock.js';
import { config } from '../config.js';
import { get, HttpError, inTransaction, list, mustGet, put, transaction } from '../db.js';
import { releasePageFiles, releaseRequirements, REQUIREMENTS_SNAPSHOT, snapshotFile } from '../public/routes.js';
import { liveExamples } from '../public/examples.js';
import { anyHeld, historyApproved, holdReleaseIfDraftHeld } from '../public/holds.js';
import { newId } from '../ids.js';
import { markReleased, withOntologyLocks } from './changeRequests.js';
import { assertStillHeld, withWorkingDraftLock } from './repoLock.js';
import { effectiveRule, evaluate, voteOnlyIfOpposed } from './governance.js';
import { getProject, members, refuseArchived, requireRole, rolesFor, updateProject } from './ontologies.js';
import { enqueueGitHubPublish, runGitHubPublish, runGitHubPublishes } from './githubOutbox.js';
import { ontologyStore } from './ontologyStore.js';
import { draftForRelease, markPublished, prepareForRelease, renderMarkdown, stillPublishable, withdrawnSince } from './requirements.js';
import { crForViewer, crWithheld, withConsentLock } from './useCases.js';
import { someAsync } from '../asyncList.js';
import { syncUseCasesForCR } from './traceability.js';
import { getUser, logActivity } from './users.js';

const LEVEL_ORDER: ChangeLevel[] = ['patch', 'minor', 'major'];
const maxLevel = (levels: ChangeLevel[]) => levels.reduce<ChangeLevel>((m, l) => (LEVEL_ORDER.indexOf(l) > LEVEL_ORDER.indexOf(m) ? l : m), 'patch');

export const getRelease = async (id: string) => await mustGet<Release>('releases', id);
export const listReleases = async (ontologyId: string) =>
  (await list<Release>('releases', ontologyId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
/**
 * Writes a release if it is still at the revision it was read at, bumping the
 * revision: a compare-and-swap, so a writer holding a copy read before someone
 * else's write (a publication, a vote closing) can never write over it.
 */
const save = async (r: Release) =>
  await transaction(async () => {
    const stored = await mustGet<Release>('releases', r.id);
    if ((stored.rev ?? 0) !== (r.rev ?? 0)) throw new HttpError(409, `Release ${r.version} was changed by someone else meanwhile. Reload it and try again.`);
    r.rev = (stored.rev ?? 0) + 1;
    return await put('releases', r, r.ontologyId);
  });
/** Saves a new release (no stored copy to compare with yet). */
const create = async (r: Release) =>
  await transaction(async () => {
    if ((await list<Release>('releases', r.ontologyId)).some((x) => x.id === r.id)) throw new HttpError(409, 'Release already exists');
    r.rev = 1;
    return await put('releases', r, r.ontologyId);
  });

const versionIRI = (p: OntologyProject, version: string) => `${p.ontologyIRI.replace(/[#/]$/, '')}/${version}`;

async function pendingChanges(ontologyId: string) {
  return (await list<ChangeRequest>('changeRequests', ontologyId))
    .filter((c) => c.status === 'merged' && !c.releaseId)
    .sort((a, b) => a.number - b.number);
}

/**
 * The release's level and number. The level is the highest of its changes' levels, raised to major when the
 * reasoner finds that, together, they change what the previous release's classes entail (entailments.ts): edits
 * each classified against the draft as it was can add up to more than any one of them.
 *
 * The comparison is worked out once per release contents (the previous version and the changes merged since) and
 * remembered, so page views and the publish path don't reason again. With `asking: 'known'` (inside a database
 * transaction, which must not wait for the reasoner, not even for a comparison already running) contents without a
 * finished comparison get an entailment-unchecked note instead; callers compare first, outside it (see draftRelease).
 */
async function releaseContents(project: OntologyProject, changes: ChangeRequest[], opts: { asking?: Asking; working?: OntologyGraph } = {}) {
  const ruled = changesLevelOf(project, changes);
  const entailments = await releaseEntailments(project, changes, opts.asking ?? 'compare', opts.working);
  const level = maxLevel([ruled, ...(entailments ?? []).map((r) => r.level)]);
  const version = bumpVersion(countsFrom(project), level);
  return { changeRequestIds: changes.map((c) => c.id), level, version, versionIRI: versionIRI(project, version), entailments };
}

/**
 * An ontology started from a file, before its first release, has something to release with no change merged: the file.
 * That release is at least minor, with or without changes, whatever version the file says it was: all its terms are new here, so it needs the approval
 * that new terms need. It is major if the ontology was made a profile on the way in, as making it one here would be.
 */
const releasableAsImported = (project: OntologyProject) => (!!project.startedFromFile || !!project.importedVersion) && project.currentVersion === '0.0.0';
const changesLevelOf = (project: OntologyProject, changes: ChangeRequest[]): ChangeLevel =>
  maxLevel([...(releasableAsImported(project) ? [project.importedAsProfile ? 'major' as const : 'minor' as const] : []), ...changes.map((c) => c.classification?.level ?? 'minor')]);

/** The version the next release counts on from: the last one here or, before any, the one an imported file said it was. */
const countsFrom = (project: OntologyProject) => (project.currentVersion !== '0.0.0' ? project.currentVersion : project.importedVersion ?? project.currentVersion);

/** The release that drafting now would make, for the Draft a release dialog: its number and level, and why. */
export async function releasePlan(project: OntologyProject): Promise<ReleasePlan> {
  const changes = await pendingChanges(project.id);
  const changesLevel = changesLevelOf(project, changes);
  if (!changes.length) return { changeRequestIds: [], changesLevel, level: changesLevel, version: bumpVersion(countsFrom(project), changesLevel), ...(releasableAsImported(project) && { asImported: true as const }) };
  const { changeRequestIds, level, version, entailments } = await releaseContents(project, changes);
  return { changeRequestIds, changesLevel, level, version, ...(entailments ? { entailments } : {}) };
}

/** The number the next release would take at least if a change at this level were merged too (the reasoner may still raise it). */
export async function versionWith(project: OntologyProject, level: ChangeLevel): Promise<string> {
  return bumpVersion(countsFrom(project), maxLevel([changesLevelOf(project, await pendingChanges(project.id)), level]));
}

/** The number a release of these changes would take, if that is known without asking the reasoner. */
export async function versionIfKnown(project: OntologyProject, changes: ChangeRequest[]): Promise<string | undefined> {
  const { version, entailments } = await releaseContents(project, changes, { asking: 'known' });
  return entailments?.some((r) => r.rule === 'entailment-unchecked') ? undefined : version;
}

/**
 * What a release's working draft is made of: the ontology, its last release and the changes merged since (the draft
 * only moves by merging or releasing). Their levels are in the key too: a request checked again keys anew.
 */
const contentsKey = (project: OntologyProject, changes: ChangeRequest[]) =>
  JSON.stringify([project.id, project.currentVersion, changes.map((c) => [c.id, c.classification?.level ?? 'minor'])]);
/** Comparisons the reasoner is working on, by contents key: everyone asking for the same contents shares one. */
const comparing = new Map<string, Promise<ClassificationReason[] | undefined>>();
/** Finished comparisons by contents key, most recent last. Only these (and `undecided`) are read inside a transaction. */
const settled = new Map<string, ClassificationReason[] | undefined>();
const MAX_COMPARED = 64;
/**
 * The last answer for contents the reasoner gave no verdict on (it may have been a timeout), and when. Drafting
 * uses it; page views reuse it for a few minutes rather than ask the reasoner again on every view; the plan and
 * drafting ask again.
 */
const undecided = new Map<string, { at: number; reasons: ClassificationReason[] }>();
const UNDECIDED_REUSE_MS = 5 * 60_000;

const remember = <V>(m: Map<string, V>, key: string, value: V) => {
  m.delete(key);
  m.set(key, value);
  if (m.size > MAX_COMPARED) m.delete(m.keys().next().value!);
};

/**
 * How to get the comparison: `compare` asks the reasoner unless a finished answer is known (sharing one in
 * progress); `preview` also reuses a recent no-verdict answer; `known` never waits (inside a transaction) and,
 * without a finished answer, returns a note.
 */
type Asking = 'compare' | 'preview' | 'known';

/** Compares the last release with the working draft, unless there is none or the changes are already major. */
async function releaseEntailments(project: OntologyProject, changes: ChangeRequest[], asking: Asking, working?: OntologyGraph): Promise<ClassificationReason[] | undefined> {
  const ruled = maxLevel(changes.map((c) => c.classification?.level ?? 'minor'));
  if (!entailmentsCanRaise(ruled) || project.currentVersion === '0.0.0') return undefined;
  const key = contentsKey(project, changes);
  if (settled.has(key)) {
    const out = settled.get(key);
    remember(settled, key, out);
    return out;
  }
  const last = undecided.get(key);
  if (last && (asking === 'known' || (asking === 'preview' && Date.now() - last.at < UNDECIDED_REUSE_MS))) return last.reasons;
  if (asking === 'known') {
    return [{ rule: 'entailment-unchecked', level: 'patch', message: `What ${project.currentVersion} and this release entail was not compared, because more changes merged while the release was being drafted. Draft it again to compare them.` }];
  }
  // Never wait for the reasoner while holding the writer lock. Tests make this loud; in production, settle for the note.
  if (inTransaction()) {
    if (process.env.VITEST !== undefined) throw new Error('A release comparison was awaited inside a database transaction');
    console.warn(`releases: a comparison for ${project.id} was asked for inside a database transaction; using what is already known`);
    return await releaseEntailments(project, changes, 'known');
  }
  const running = comparing.get(key);
  if (running) return await running;
  const job = (async () => {
    let prior: OntologyGraph;
    try {
      prior = await ontologyStore.at(project, project.currentVersion);
    } catch (err) {
      return [{ rule: 'entailment-unchecked', level: 'patch', message: `Version ${project.currentVersion} could not be read to compare what it entails (${(err as Error).message}). The level rests on the changes' own levels.` }] satisfies ClassificationReason[];
    }
    return await entailmentReasons(prior, working ?? (await ontologyStore.working(project)), { hierarchy: hierarchyInWorker, prior: project.currentVersion });
  })();
  comparing.set(key, job);
  if (process.env.VITEST !== undefined) releaseTesting.comparing?.();
  try {
    const out = await job;
    // An answer that says the reasoner gave no verdict is not settled: it may have been a timeout.
    if (out?.some((r) => r.rule === 'entailment-unchecked')) remember(undecided, key, { at: Date.now(), reasons: out });
    else {
      undecided.delete(key);
      remember(settled, key, out);
    }
    return out;
  } finally {
    comparing.delete(key);
  }
}

function sameChanges(r: Pick<Release, 'changeRequestIds'>, changes: ChangeRequest[]) {
  const ids = new Set(r.changeRequestIds);
  return ids.size === changes.length && changes.every((c) => ids.has(c.id));
}

/** Evaluate a release against today's policy. `until` leaves out votes cast after that time (a decision already made). */
export async function releaseGovernance(r: Release, until?: string) {
  const project = await getProject(r.ontologyId);
  return evaluate({
    policy: project.governance,
    level: r.level,
    kind: 'release',
    status: r.status,
    statusSince: r.statusSince,
    reviewStartedAt: r.statusSince,
    authorId: r.createdBy,
    reviews: [],
    votes: (await list<Vote>('votes', r.id)).filter((v) => !until || v.at <= until),
    members: await members(r.ontologyId),
    validationOk: true,
    now: nowFor(r.ontologyId),
  });
}

/** A decided release shows the evaluation recorded at the time; only open releases are evaluated live. */
export async function releaseApproval(r: Release): Promise<{ governance: GovernanceEvaluation; approvalSource: ReleaseApprovalSource }> {
  const decided = r.status === 'published' || r.status === 'rejected';
  if (!decided) return { governance: await releaseGovernance(r), approvalSource: 'live' };
  if (r.approval) return { governance: r.approval, approvalSource: 'recorded' };
  // No record: re-evaluate with today's policy, but only with the votes cast before the decision.
  const decidedAt = r.status === 'published' ? (r.publishedAt ?? r.statusSince) : r.statusSince;
  const governance = await releaseGovernance(r, decidedAt);
  // No record and no changes: the set-up release. (An imported file released as it is has none either, but records its approval.)
  if (r.status === 'published' && !r.changeRequestIds.length) return { governance, approvalSource: 'bootstrap' };
  return { governance, approvalSource: 'current-policy' };
}

/**
 * A release as a viewer may see it. Its notes list its change requests by title, so when one of
 * them is withheld from the viewer (a use case it came from is no longer shared with them), the
 * notes they see are written again from the requests as they may see them. Stored notes are kept.
 */
/** Which of a release's change requests are withheld from the public right now (a key to compare). */
async function withheldNow(r: Release) {
  const out: string[] = [];
  for (const id of r.changeRequestIds) {
    const c = await get<ChangeRequest>('changeRequests', id);
    if (c && (await crWithheld(c, undefined))) out.push(id);
  }
  return out.join(' ');
}

export async function releaseForViewer(r: Release, viewer?: User): Promise<Release> {
  const crs = (await Promise.all(r.changeRequestIds.map((id) => get<ChangeRequest>('changeRequests', id)))).filter((c): c is ChangeRequest => !!c);
  if (!await someAsync(crs, (c) => crWithheld(c, viewer))) return r;
  return { ...r, notes: draftNotes(await getProject(r.ontologyId), await Promise.all(crs.map((c) => crForViewer(c, viewer))), r.level, r.version, 'the previous release', r.entailments) };
}

const changedVote = 'The merged changes no longer match the release vote. Redraft the release for a fresh decision.';
const changedNotes = 'More changes have merged. Redraft the release and review your release notes before publishing.';
const voteNeeded = 'The merged changes now require a vote. Redraft the release to open it.';
const endedVote = 'The policy no longer asks for a vote on this release, so its vote was closed. Draft the release again.';
const policyVote = 'The policy now asks for a vote on this release. Redraft it to open one.';
class StaleReleaseVote extends HttpError {}

/** Preview the same version, changes and generated notes as publication, without rewriting a ballot or a steward's notes. */
async function releasePreview(r: Release): Promise<ReleaseListItem> {
  if (r.status !== 'draft' && r.status !== 'voting') return r;
  const changes = await pendingChanges(r.ontologyId);
  if (sameChanges(r, changes)) {
    const { governance } = await getProject(r.ontologyId);
    return r.status === 'draft' && releaseVote(governance, r.level) ? { ...r, redraftReason: policyVote } : r;
  }
  if (r.status === 'voting') return { ...r, redraftReason: changedVote };
  if (r.notesBy) return { ...r, redraftReason: changedNotes };
  const project = await getProject(r.ontologyId);
  const contents = await releaseContents(project, changes, { asking: 'preview' });
  return {
    ...r, ...contents,
    notes: draftNotes(project, changes, contents.level, contents.version, undefined, contents.entailments),
    redraftReason: releaseVote(project.governance, contents.level) ? voteNeeded : undefined,
  };
}

export async function releaseListItem(stored: Release, viewer?: User): Promise<ReleaseListItem> {
  const r = await releasePreview(stored);
  const visible = await releaseForViewer(r, viewer);
  if (r.status !== 'voting') return visible;
  const { outcome } = await releaseGovernance(r);
  return { ...visible, governance: { outcome } };
}

export async function releaseDetail(stored: Release, viewer?: User): Promise<ReleaseDetail> {
  const r = await releasePreview(stored);
  const crs = (await Promise.all(r.changeRequestIds.map(async (id) => await crForViewer(await mustGet<ChangeRequest>('changeRequests', id), viewer))));
  return {
    ...await releaseForViewer(r, viewer),
    votes: await list<Vote>('votes', r.id),
    veto: await vetoOn(r),
    ...(await releaseApproval(r)),
    changeRequests: crs.map((c) => ({ id: c.id, number: c.number, title: c.title, classification: c.classification })),
  };
}

/**
 * Release notes are published. A request drafted from use cases appears in
 * them only as an editor approved it (the title and edit list they approved,
 * byte for byte); one merged without that approval, before it existed,
 * appears without its title or edits. Nothing is rewritten.
 */
const published = (c: ChangeRequest, text: string) => (!needsPublicationApproval(c) ? text : (c.privacyCleared?.title ?? 'Changes from use cases'));
const publishedEdits = (c: ChangeRequest, names: ReadonlyMap<string, string>) => (!needsPublicationApproval(c) ? plainEdits(c.ops, names) : (c.privacyCleared?.kgcl ?? []).map((k) => `\`${k}\``));

/** Release notes grouped by level, from the merged change requests. */
function draftNotes(project: OntologyProject, crs: ChangeRequest[], level: ChangeLevel, version: string, prior: string = project.currentVersion, entailments?: ClassificationReason[]) {
  const by = (l: ChangeLevel) => crs.filter((c) => (c.classification?.level ?? 'minor') === l);
  const names = new Map(crs.filter((c) => !needsPublicationApproval(c)).flatMap((c) => [...addedNames(c.ops)]));
  const section = (title: string, items: ChangeRequest[]) =>
    items.length ? `### ${title}\n\n${items.map((c) => [`- #${c.number} ${published(c, c.title)}`, ...publishedEdits(c, names).map((line) => `  - ${line}`)].join('\n')).join('\n')}\n` : '';
  const header = prior === '0.0.0' && !crs.length ? `${version} is the first release here: the ontology as it was in the file it was started from${project.importedAsProfile ? ', made a profile' : ''}${project.importedVersion ? `, which said it was version ${project.importedVersion}` : ''}.`
    : prior === '0.0.0' ? `${version} is the first release.`
    : level === 'major'
      ? `**Breaking release.** ${version} is not backward compatible with ${prior}. Existing data may need migrating; a SPARQL migration script is included as \`migration.rq\`.`
      : `${version} is backward compatible with ${prior}.`;
  // Differences the reasoner found between the releases, which no one change accounts for.
  const entailed = (entailments ?? []).filter((x) => x.level === 'major');
  const reasoned = entailed.length ? `### Changes in what existing classes entail\n\nTogether, these changes alter what the reasoner concludes about classes that were already in ${prior}:\n\n${entailed.map((x) => `- ${x.message}`).join('\n')}\n` : '';
  // Nothing can break before there is a release to break.
  if (prior === '0.0.0') return [header, section('What is in it', crs)].filter(Boolean).join('\n');
  return [header, reasoned, section('Breaking changes', by('major')), section('New terms and features', by('minor')), section('Fixes and clarifications', by('patch'))]
    .filter(Boolean)
    .join('\n');
}

/**
 * In one transaction, so two drafts started at once can't both find no draft and each create one. The reasoner
 * runs first, outside it (it can take a while, and the transaction holds the writer lock); inside, contents it has
 * not compared (a merge landed in between) are compared again outside, a few times, before settling for a note.
 */
export const draftRelease = (stale: OntologyProject, actor: User | undefined, notes?: string, keepWritten = false): Promise<Release> => onOntologyClock(stale.id, () => draftNow(stale, actor, notes, keepWritten));

async function draftNow(stale: OntologyProject, actor: User | undefined, notes: string | undefined, keepWritten: boolean): Promise<Release> {
  for (let attempt = 1; ; attempt++) {
    const before = await getProject(stale.id);
    const changes = await pendingChanges(before.id);
    if (changes.length) await releaseEntailments(before, changes, 'compare');
    if (process.env.VITEST !== undefined) await releaseTesting.afterCompare?.();
    try {
      return await draftWith(stale, actor, notes, attempt < DRAFT_TRIES, keepWritten);
    } catch (e) {
      if (!(e instanceof ContentsMoved)) throw e;
    }
  }
}
const DRAFT_TRIES = 3;
/** Tests only (under VITEST): `afterCompare` runs between comparing the contents and the drafting transaction, e.g. to merge something; `comparing` as a comparison starts; `drafting` as the drafting transaction starts. */
export const releaseTesting: { afterCompare?: () => Promise<void>; comparing?: () => void; drafting?: () => void } = {};
/** The release's contents changed between comparing them and drafting: compare again, outside the transaction. */
class ContentsMoved extends Error {}

async function draftWith(stale: OntologyProject, actor: User | undefined, notes: string | undefined, retry: boolean, keepWritten: boolean): Promise<Release> { return transaction(async () => {
  if (process.env.VITEST !== undefined) releaseTesting.drafting?.();
  const project = await getProject(stale.id);
  if (actor) await requireRole(project.id, actor, ['steward', 'owner'], 'draft a release');
  await refuseArchived(project.id);
  let existing = (await listReleases(project.id)).find((r) => r.status === 'draft' || r.status === 'voting');
  if (keepWritten && existing?.notesBy) throw new HttpError(409, `Somebody wrote the notes of the v${existing.version} draft. Open it in Concord to redraft or publish it, so they aren’t lost.`);
  const crs = await pendingChanges(project.id);
  if (!crs.length && !releasableAsImported(project)) throw new HttpError(409, 'There are no merged changes waiting to be released');
  if (!existing) await refuseVetoed(project.id, crs);
  // Before anything is written: contents the reasoner hasn't compared yet are compared outside the transaction.
  const ruled = maxLevel(crs.map((c) => c.classification?.level ?? 'minor'));
  const key = contentsKey(project, crs);
  if (retry && entailmentsCanRaise(ruled) && project.currentVersion !== '0.0.0' && !settled.has(key) && !undecided.has(key)) throw new ContentsMoved();
  if (existing?.status === 'voting' && !sameChanges(existing, crs)) {
    // Close the overtaken ballot and leave all its votes on its own id.
    await advanceRelease(existing);
    existing = undefined;
  }
  const contents = await releaseContents(project, crs, { asking: 'known' });
  const now = clock.iso();
  const r: Release = {
    id: newId('rel'),
    ontologyId: project.id,
    status: 'draft',
    createdBy: actor?.id ?? 'system',
    createdAt: now,
    statusSince: now,
    ...existing,
    ...contents,
    notes: notes ?? draftNotes(project, crs, contents.level, contents.version, undefined, contents.entailments),
  };
  // Notes a steward wrote are theirs to publish; drafted ones are rebuilt as the release is published.
  r.notesBy = notes !== undefined && actor ? actor.id : undefined;
  if (existing) await save(r);
  else await create(r);
  if (!existing) {
    await logActivity({ ontologyId: project.id, actorId: actor?.id, type: 'release.drafted', message: `drafted release ${r.version} (${r.level})`, link: `/o/${project.id}/releases/${r.id}` });
  }
  // Keep the release's use cases and requirements document in step (in the background).
  draftForRelease(r);
  return await openVoteIfNeeded(r);
}); }

/** If the policy needs a vote for this level, open it; otherwise the release is ready to publish. */
async function openVoteIfNeeded(r: Release): Promise<Release> { return transaction(async () => {
  const g = await releaseGovernance(r);
  if (r.status === 'draft' && g.rule.vote) {
    r.status = 'voting';
    r.statusSince = clock.iso();
    await save(r);
    const { governance } = await getProject(r.ontologyId);
    // A Call for Consensus opens no vote: one opens only if someone votes No (voteOnRelease logs that).
    const message = voteOnlyIfOpposed(g.rule, r.level)
      ? `call for consensus opened on release ${r.version} (${g.rule.reviewPeriodDays} days; a No opens a vote)`
      : onlyOversightApproves(governance, r.level)
      ? `asked oversight to approve release ${r.version} (${g.rule.vote.durationDays} days)`
      : `vote opened on release ${r.version} (${g.rule.vote.durationDays} days, quorum ${Math.round(g.rule.vote.quorum * 100)}%)`;
    await logActivity({ ontologyId: r.ontologyId, type: 'release.vote', message, link: `/o/${r.ontologyId}/releases/${r.id}` });
  }
  return r;
}); }

export const voteOnRelease = (stale: Release, actor: User, choice: Vote['choice'], comment?: string) => onOntologyClock(stale.ontologyId, () => voteNow(stale, actor, choice, comment));

async function voteNow(stale: Release, actor: User, choice: Vote['choice'], comment?: string) {
  // The vote only counts on the release as it is stored now, checked in the same transaction it is written in:
  // a vote begun before the release was published (or closed) is refused, not recorded against it.
  const decided = await transaction(async () => {
    const now = await mustGet<Release>('releases', stale.id);
    if (now.status !== 'voting') throw new HttpError(409, 'There is no open vote on this release');
    if (!sameChanges(now, await pendingChanges(now.ontologyId))) throw new StaleReleaseVote(409, changedVote);
    const g = await releaseGovernance(now);
    const roles = await rolesFor(now.ontologyId, actor.id);
    // A passed ballot can stay in 'voting' until someone publishes it.
    const at = clock.iso();
    if (g.vote?.closesAt && at >= g.vote.closesAt) throw new HttpError(409, 'The ballot on this release has closed');
    const { governance } = await getProject(now.ontologyId);
    // An unopposed Call for Consensus is decided when its period ends, even before the tick publishes the release.
    // Only oversight's approval can still be missing, and it can still be given.
    if (!g.vote && g.reviewPeriodOver && !(oversightMustApprove(governance, now.level) && roles.includes('odi'))) throw new HttpError(409, 'The call for consensus on this release has ended');
    if (!canVoteOnRelease(governance, now.level, g.rule, roles)) {
      const voters = g.rule.vote?.voterRoles.map((role) => policyRoleWord(governance, role)).join(' / ');
      throw new HttpError(403, `Only ${voters || 'voters'} can vote on releases`);
    }
    // A ballot that has passed (its result settled, or everyone voted) is closed too, though the release waits in
    // 'voting' to be published: nobody can change a vote that decided it.
    if (g.outcome === 'approved') throw new HttpError(409, 'The ballot on this release has closed: it passed');
    // Numbered, as a change request's are: the ontology's clock can have been put back since an earlier vote.
    const seq = Math.max(0, ...(await list<Vote>('votes', now.id)).map((v) => v.seq ?? 0)) + 1;
    await put('votes', { id: newId('vote'), subjectType: 'release', subjectId: now.id, userId: actor.id, roles, choice, comment, at, seq } satisfies Vote, now.id);
    return { release: now, objected: !g.vote && !!(await releaseGovernance(now)).vote };
  });
  const { release: r, objected } = decided;
  await logActivity({ ontologyId: r.ontologyId, actorId: actor.id, type: 'release.voted', message: `voted ${choice} on release ${r.version}`, link: `/o/${r.ontologyId}/releases/${r.id}` });
  if (objected) {
    const vote = (await releaseGovernance(r)).rule.vote!;
    await logActivity({ ontologyId: r.ontologyId, type: 'release.vote', message: `an objection put release ${r.version} to a vote (${vote.durationDays} days from the call, ${Math.round(vote.threshold * 100)}% in favour needed)`, link: `/o/${r.ontologyId}/releases/${r.id}` });
  }
  return Object.assign(stale, await advanceRelease(r));
}

/**
 * Stops a release that has not been published: someone in a veto role for its level objects to it, with a reason. It
 * is for drafts too, as a release with no vote rule has no other point where anyone but its publisher has a say.
 */
export const vetoRelease = (stale: Release, actor: User, reason: string, seen?: string[]) => onOntologyClock(stale.ontologyId, () => vetoNow(stale, actor, reason, seen));

async function vetoNow(stale: Release, actor: User, reason: string, seen?: string[]) {
  const release = await transaction(async () => {
    const r = await mustGet<Release>('releases', stale.id);
    if (r.status !== 'draft' && r.status !== 'voting') throw new HttpError(409, `This release is already ${r.status}`);
    const pending = await pendingChanges(r.ontologyId);
    // What merged while they were looking may be what settles their objection, so a veto never covers it unseen.
    if (seen && !sameChanges({ changeRequestIds: seen }, pending)) throw new HttpError(409, 'More changes have merged since you opened this release. Check them before you veto it.');
    if (!sameChanges(r, pending)) {
      if (r.status === 'voting') throw new StaleReleaseVote(409, changedVote);
      // More merged since it was drafted: the veto is on what the release page shows, which is all of it.
      const project = await getProject(r.ontologyId);
      Object.assign(r, await releaseContents(project, pending, { asking: 'known' }));
      if (!r.notesBy) r.notes = draftNotes(project, pending, r.level, r.version, undefined, r.entailments);
    }
    const { governance } = await getProject(r.ontologyId);
    const { vetoRoles } = (await releaseGovernance(r)).rule;
    const roles = await rolesFor(r.ontologyId, actor.id);
    if (!roles.some((role) => vetoRoles.includes(role))) {
      const holders = vetoRoles.map((role) => policyRoleWord(governance, role)).join(' / ');
      throw new HttpError(403, holders ? `Only ${holders} can veto this release` : 'The policy lets nobody veto this release');
    }
    const seq = Math.max(0, ...(await list<Vote>('votes', r.id)).map((v) => v.seq ?? 0)) + 1;
    await put('votes', { id: newId('vote'), subjectType: 'release', subjectId: r.id, userId: actor.id, roles, choice: 'no', veto: true, comment: reason, at: clock.iso(), seq } satisfies Vote, r.id);
    // Decided as an open release is, so what is recorded says who stopped it and what the vote stood at.
    r.approval = await releaseGovernance({ ...r, status: 'voting' });
    r.status = 'rejected';
    r.statusSince = clock.iso();
    await save(r);
    await logActivity({ ontologyId: r.ontologyId, actorId: actor.id, type: 'release.vetoed', message: `vetoed release ${r.version}`, link: `/o/${r.ontologyId}/releases/${r.id}` });
    return r;
  });
  return Object.assign(stale, release);
}

/** Takes back one's own veto. The release stays rejected, but the same changes can be drafted again. */
export const liftVeto = (stale: Release, actor: User) => onOntologyClock(stale.ontologyId, () => transaction(async () => {
  const r = await mustGet<Release>('releases', stale.id);
  const mine = (await list<Vote>('votes', r.id)).find((v) => v.veto && !v.withdrawnAt && v.userId === actor.id);
  if (!mine) throw new HttpError(409, 'You have no veto on this release');
  await put('votes', { ...mine, withdrawnAt: clock.iso() }, r.id);
  await logActivity({ ontologyId: r.ontologyId, actorId: actor.id, type: 'release.veto-lifted', message: `lifted their veto on release ${r.version}`, link: `/o/${r.ontologyId}/releases/${r.id}` });
  return r;
}));

/**
 * The veto on a release, and what ended it, if anything has: its holder lifted it, they no longer hold a role with one,
 * or something else has merged or been released since. Until then the same changes can't be released.
 */
async function vetoOn(r: Release, now?: { decided?: Release; pending: ChangeRequest[] }): Promise<ReleaseDetail['veto']> {
  const v = (await list<Vote>('votes', r.id)).find((x) => x.veto);
  if (!v) return undefined;
  const { governance } = await getProject(r.ontologyId);
  const roles = await rolesFor(r.ontologyId, v.userId);
  const decided = now ? now.decided : lastDecided(await listReleases(r.ontologyId));
  const pending = now ? now.pending : await pendingChanges(r.ontologyId);
  const ended = v.withdrawnAt ? 'lifted' : decided?.id !== r.id || !sameChanges(r, pending) ? 'moved-on' : !effectiveRule(governance, r.level, 'release').vetoRoles.some((role) => roles.includes(role)) ? 'role' : undefined;
  return { userId: v.userId, reason: v.comment ?? '', at: v.at, ...(v.withdrawnAt && { liftedAt: v.withdrawnAt }), ...(ended && { ended }) };
}
const lastDecided = (all: Release[]) => all.find((r) => r.status === 'published' || r.status === 'rejected');

/** Otherwise whoever drafts releases could draft the vetoed one again and publish it straight away. */
async function refuseVetoed(ontologyId: string, pending: ChangeRequest[]) {
  const last = lastDecided(await listReleases(ontologyId));
  const veto = last && (await vetoOn(last, { decided: last, pending }));
  if (veto && !veto.ended)
    throw new HttpError(409, `${(await getUser(veto.userId))?.name ?? 'A member'} vetoed release ${last.version}, which has the same changes: “${veto.reason}” Merge a change that settles it, or ask them to lift the veto.`);
}

/** After the policy changes: it may have settled, or done away with, the vote on the open release. */
export async function reconsiderRelease(ontologyId: string) {
  const open = (await listReleases(ontologyId)).find((r) => r.status === 'voting');
  if (open) await advanceRelease(open);
}

export const advanceRelease = (stale: Release): Promise<Release> => onOntologyClock(stale.ontologyId, () => decideNow(stale));

async function decideNow(stale: Release): Promise<Release> {
  // Decided and written in one transaction, from the stored release and its votes as they are now.
  const decide = () => transaction(async () => {
    const now = await mustGet<Release>('releases', stale.id);
    if (now.status !== 'voting') return { release: now };
    const g = await releaseGovernance(now);
    if (!sameChanges(now, await pendingChanges(now.ontologyId))) {
      // Keep the tally, even for a passed ballot. The release no longer matches what members voted on.
      g.outcome = 'rejected';
      g.next = changedVote;
      g.unmet = [g.next];
    } else if (!g.rule.vote && g.outcome !== 'rejected') {
      // The policy has dropped the vote, so nothing could settle this one, and it would hold up merges for ever.
      g.outcome = 'rejected';
      g.next = endedVote;
      g.unmet = [g.next];
    }
    if (g.outcome !== 'rejected') return { release: now, autoPublish: g.outcome === 'approved' && g.rule.autoMerge };
    // Recorded with the rejection: the decision exactly as it was made, in this transaction.
    now.approval = g;
    now.status = 'rejected';
    now.statusSince = clock.iso();
    await save(now);
    await logActivity({ ontologyId: now.ontologyId, type: 'release.rejected', message: `release ${now.version} was not approved`, link: `/o/${now.ontologyId}/releases/${now.id}` });
    return { release: now };
  });
  const { release, autoPublish } = await decide();
  if (autoPublish) {
    try {
      return await publishRelease(release, undefined);
    } catch (err) {
      // A merge landed while automatic publication waited for the working draft lock.
      // Record the rejection and let the clock continue with the other ontologies.
      // Or the merge itself already ended this ballot (see changeRequests.merge): nothing left to publish.
      const after = (await decide()).release;
      if (!(err instanceof StaleReleaseVote) && after.status === 'voting') throw err;
      return Object.assign(stale, after);
    }
  }
  return Object.assign(stale, release);
}

/** What a published release is made from: if any of it changes while publishing, the files would no longer match. */
const releaseSnapshot = (r: Release) => JSON.stringify([r.status, r.version, r.level, r.notes, r.versionIRI, r.changeRequestIds]);

/**
 * Can this release be published now? (approved vote, or no vote needed). The evaluation that decides it is
 * read in one transaction (policy, votes and members from the same moment) and returned, so the approval
 * recorded on the release is exactly the one that allowed it, never a later re-read.
 */
async function publishable(r: Release, refreshed: boolean): Promise<{ ok: boolean; why: string; approval: GovernanceEvaluation }> {
  const approval = await transaction(() => releaseGovernance(r));
  if (refreshed && approval.rule.vote) return { ok: false, why: voteNeeded, approval };
  // Drafted under a policy that asked for no vote, and the policy (or what it means) has changed since.
  if (r.status === 'draft') return approval.rule.vote ? { ok: false, why: policyVote, approval } : { ok: true, why: '', approval };
  if (r.status !== 'voting') return { ok: false, why: `Release is ${r.status}`, approval };
  return approval.outcome === 'approved' ? { ok: true, why: '', approval } : { ok: false, why: approval.unmet.join('; ') || approval.next, approval };
}

export async function publishRelease(r: Release, actor: User | undefined, expectedVersion?: string): Promise<Release> {
  if (actor) await requireRole(r.ontologyId, actor, ['steward', 'owner'], 'publish releases');
  // Holding the working-draft lock from reading the draft to committing the
  // release, so no merge can land in between (and be erased by the release).
  // The consent lock is taken first (withOntologyLocks): no use case can be withdrawn while it is published.
  // A draft whose changes moved on is refreshed under the locks. Its comparison is normally remembered already: the
  // release page that offered Publish previewed the same contents (releasePreview).
  return withOntologyLocks(r.ontologyId, () => publishNow(r, actor, expectedVersion));
}

async function publishNow(stale: Release, actor: User | undefined, expectedVersion?: string): Promise<Release> {
  // A fresh read under the lock: another publisher may have published it while this one waited.
  const r = await mustGet<Release>('releases', stale.id);
  const snapshot = releaseSnapshot(r);
  const project = await getProject(r.ontologyId);
  const { graph: working, head: base } = await ontologyStore.workingAt(project);
  const changes = await pendingChanges(project.id);
  const refreshed = r.status === 'draft' && !sameChanges(r, changes);
  if (refreshed) {
    if (r.notesBy) throw new HttpError(409, changedNotes);
    Object.assign(r, await releaseContents(project, changes, { working }));
  } else if (r.status === 'voting' && !sameChanges(r, changes)) {
    throw new StaleReleaseVote(409, changedVote);
  }
  const can = await publishable(r, refreshed);
  if (!can.ok) throw new HttpError(409, `Not ready to publish: ${can.why}`);
  // A page left open across a merge must never publish a number the steward didn't see.
  if (expectedVersion && r.version !== expectedVersion)
    throw new HttpError(409, `The draft is now v${r.version}. Check the changes before publishing.`);
  const priorVersion = project.currentVersion !== '0.0.0' ? project.currentVersion : undefined;
  // Older seeded projects recorded their upstream version only in the graph.
  // New empty graphs also declare 0.1.0, which was never a published predecessor.
  const graphVersion = working.metadata().versionIRI;
  const seedVersion = project.seedVersionIRI ?? (graphVersion !== versionIRI(project, '0.1.0') ? graphVersion : undefined);
  const stamped = stampRelease(working, {
    version: r.version,
    versionIRI: r.versionIRI,
    priorVersionIRI: priorVersion ? versionIRI(project, priorVersion) : seedVersion ?? null,
    level: r.level,
    date: clock.iso().slice(0, 10),
    backwardCompatible: r.level !== 'major',
  });

  const files: Record<string, string> = {};
  for (const format of Object.keys(FORMAT_INFO) as OutputFormat[]) {
    if (format === 'turtle') continue;
    try {
      files[`ontology.${FORMAT_INFO[format].extension}`] = await serialize(stamped, format, { name: project.slug });
    } catch (err) {
      console.warn(`[release] could not serialise ${format}: ${(err as Error).message}`);
    }
  }
  if (r.level === 'major' && priorVersion) {
    try {
      const prior = await ontologyStore.at(project, priorVersion);
      files['migration.rq'] = migrationSparql(prior, stamped, diffOntologies(prior, stamped));
    } catch (err) {
      console.warn(`[release] migration script: ${(err as Error).message}`);
    }
  }
  // Drafted notes are rebuilt now, from what editors approved (a draft made before approval existed
  // never reaches the page); notes a steward wrote are published as they wrote them.
  if (!r.notesBy) r.notes = draftNotes(project, changes, r.level, r.version, undefined, r.entailments);
  // How AI was used across its changes, from what each recorded when it merged (merged changes don't change).
  const aiUse = releaseAiUse(changes);
  // What goes into the public files is what anyone may see: nothing from a use case withdrawn since. The
  // consent lock is held for all of this (publishRelease), so nothing can be withdrawn before the commit.
  // Read together, under the writer lock, so a withdrawal can't land between the notes and the baseline they are
  // checked against when the release commits.
  const [publicNotes, withheldInNotes] = await transaction(async () => [(await releaseForViewer(r, undefined)).notes, await withheldNow(r)] as const);
  files['RELEASE_NOTES.md'] = `# ${project.title} ${r.version}\n\nVersion IRI: <${r.versionIRI}>\n\n${publicNotes}\n`;
  const doc = await prepareForRelease(project, r);
  if (doc) files['USE_CASES.md'] = renderMarkdown(doc);
  // The use case snapshot always goes in, so the release never shows live data;
  // a rendering failure only costs the stored page (served pages render on request).
  const requirements = await releaseRequirements(project, r.version);
  files[REQUIREMENTS_SNAPSHOT] = snapshotFile(requirements);
  const examples = await liveExamples(project, stamped);
  Object.assign(files, exampleFiles(examples, stamped.ontologyIRI));
  // Every use case the snapshot shows or cites, checked again where the release commits.
  const represented = [...new Set([...requirements.useCases.map((u) => u.id), ...examples.map((e) => e.source), ...(requirements.document?.requirements ?? []).flatMap((q) => q.useCaseIds), ...(requirements.document?.sections ?? []).flatMap((x) => x.useCaseIds ?? [])])];
  try {
    Object.assign(files, await releasePageFiles(project, { ...r, notes: publicNotes, publishedAt: clock.iso(), aiUse }, stamped, requirements, examples));
  } catch (err) {
    console.warn(`[release] public page: ${(err as Error).message}`);
  }

  await assertStillHeld(project);
  const publishedAt = clock.iso();
  // The release commit, the release's record, its requests' statuses and the
  // ontology's current version are written in one transaction, only if the
  // draft is still the one released (so nothing merged meanwhile is
  // overwritten) and the release is still unpublished (see
  // ontologyStore.advanceTo). The tag follows from the database. Published
  // commits carry no names.
  await ontologyStore.writeRelease(project, r.version, stamped, files, publicNotes, { name: 'Concord' }, base, async (commit) => {
    // Compare with the original draft, but check and commit the contents used to build the files.
    const latest = await mustGet<Release>('releases', r.id);
    if (latest.status === 'published') throw new HttpError(409, `${r.version} has already been published`);
    if (releaseSnapshot(latest) !== snapshot) throw new HttpError(409, 'The release changed while it was being published, so it was not published. Try again.');
    // This check, in the transaction that publishes, is the approval recorded on the release.
    const now = await publishable(r, refreshed);
    if (!now.ok) throw new HttpError(409, `No longer ready to publish: ${now.why}`);
    // Consent once more, where no withdrawal can land in between (it commits in a transaction too): the consent
    // lock is a lease across instances, and one that lapsed must not publish from a withdrawn use case.
    if ((await withheldNow(r)) !== withheldInNotes || (doc && !(await stillPublishable(doc))) || (await withdrawnSince(project.id, represented)).size)
      throw new HttpError(409, 'A use case stopped being public while the release was being published, so it was not published. Try again.');
    // Made from a working draft still waiting for approval: it waits too. The draft is the one this
    // release was made from (advanceTo checks), so whether it's held now is whether this release is.
    await holdReleaseIfDraftHeld(project, r.version);
    Object.assign(r, { approval: now.approval, aiUse, commit, status: 'published', publishedAt, statusSince: publishedAt });
    await save(r);
    // Also closes the use cases each change addressed (markReleased syncs them).
    for (const id of r.changeRequestIds) await markReleased(id, r.id, r.version, publishedAt);
    const p = await getProject(r.ontologyId);
    p.currentVersion = r.version;
    p.stage = 'released';
    await updateProject(p);
    // With the database store, publishing to GitHub is a job recorded with the release (see githubOutbox.ts).
    if (ontologyStore.kind === 'db') await enqueueGitHubPublish(p, r);
  });
  Object.assign(project, await getProject(r.ontologyId));
  // The requirements document is published with the version (it may need the model, so not in the transaction).
  if (doc) await markPublished(doc, r);

  await publishToGitHub(project, r);
  await logActivity({ ontologyId: r.ontologyId, actorId: actor?.id, type: 'release.published', message: `published ${project.title} ${r.version}`, link: `/o/${r.ontologyId}/releases/${r.id}` });
  return Object.assign(stale, r);
}

/**
 * Public ontologies are persisted to GitHub on release, when configured.
 * Publishing sends main and every tag, so its whole history. Nothing leaves Concord while a version is waiting for
 * approval, and an ontology from before approvals is never published: its history holds what nobody approved.
 */
async function publishToGitHub(project: OntologyProject, r: Release): Promise<void> {
  if (ontologyStore.kind === 'db') {
    // The job (recorded with the release) checks the same things before every upload, and links the release once done.
    await runGitHubPublish(project.id);
    Object.assign(r, await mustGet<Release>('releases', r.id));
    return;
  }
  const token = config.github.publishToken;
  if (!project.github || !token) return;
  if ((await anyHeld(project)) || !(await historyApproved(project))) {
    console.log(`[release] not pushing ${project.slug} to GitHub: ${(await anyHeld(project)) ? 'a version is waiting for a steward’s approval' : 'its history predates publication approval'}`);
    return;
  }
  try {
    await ontologyStore.publish(project, { repo: project.github.repo, token });
    const githubUrl = `https://github.com/${project.github.repo}/releases/tag/v${r.version}`;
    // Only the link is added, to the release as stored now.
    Object.assign(r, await transaction(async () => await save({ ...(await mustGet<Release>('releases', r.id)), githubUrl })));
  } catch (err) {
    console.warn(`[release] GitHub push failed: ${(err as Error).message.replaceAll(token, '***')}`);
  }
}

/** Periodic: close votes; auto-draft releases when the policy asks for it. */
export async function releaseTick(): Promise<number> {
  let changed = 0;
  const rejected = new Set<string>();
  for (const r of (await list<Release>('releases')).filter((x) => x.status === 'voting')) {
    const { status } = await advanceRelease(r);
    if (status !== 'voting') changed++;
    if (status === 'rejected') rejected.add(r.ontologyId);
  }
  for (const p of await list<OntologyProject>('ontologies')) {
    // The next tick checks waiting merges before it drafts another ballot.
    if (p.archivedAt || rejected.has(p.id) || !p.governance.automation.autoDraftRelease) continue;
    if (!(await pendingChanges(p.id)).length) continue;
    const all = await listReleases(p.id);
    if (all.some((r) => r.status === 'draft' || r.status === 'voting')) continue;
    // A release the group turned down isn't put back on its own while its changes are the same: a redraft under a
    // Call for Consensus would pass on silence, and one with a mandatory vote that nobody joins would be re-balloted
    // for ever, holding merges. A new merge, or a steward or owner drafting it by hand, puts it to the group again.
    const pending = await pendingChanges(p.id);
    const last = all.find((r) => r.status === 'published' || r.status === 'rejected');
    if (last?.status === 'rejected' && sameChanges(last, pending)) continue;
    await draftRelease(p, undefined);
    changed++;
  }
  // Publishes to GitHub that paused (write limits) or are waiting to start (database store).
  await runGitHubPublishes();
  return changed;
}

