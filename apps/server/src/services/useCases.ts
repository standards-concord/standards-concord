import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  ActivityItem,
  AnonymisedDraft,
  ChangeRequest,
  ChangeRequestDetail,
  ChatMessage,
  ElicitedTerm,
  InterviewSession,
  OntologyProject,
  Release,
  Role,
  UseCase,
  UseCaseLink,
  UseCaseRef,
  UseCaseSections,
  UseCaseSource,
  UseCaseStatus,
  UseCaseVisibility,
  User,
} from '@concord/shared';
import { USE_CASE_STATUS_INFO, useCaseLabel } from '@concord/shared';
import { parseExpected, queryShape, runCompetencyQuestions, withPrefixes, type CompetencyQuestionResult, type CqExpected } from '@concord/core';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { detached, get, HttpError, inTransaction, list, mustGet, put, transaction } from '../db.js';
import { everyAsync, filterAsync, someAsync } from '../asyncList.js';
import { newId } from '../ids.js';
import { withLease } from '../lease.js';
import { FEW_NAMED_CHARS, ontologyDigest, useCaseDigest } from '../llm/context.js';
import { ANONYMISER, INTERVIEWER, SYNTHESISER } from '../llm/prompts.js';
import { llm } from '../llm/provider.js';
import { AnonymisedDraftSchema, InterviewTurnSchema, ProposalSchema, type InterviewTurn, type Proposal } from '../llm/schemas.js';
import { createChangeRequest, validationUnderPolicy } from './changeRequests.js';
import { drafted } from './aiDisclosure.js';
import { ensureContributor, getProject, isGroupMember, members, rolesFor } from './ontologies.js';
import { ontologyStore } from './ontologyStore.js';
import { proposalToOps, toLocalName } from './proposals.js';
import { quotedIn, quotesPerson } from './quotes.js';
import { solid, transcriptToTurtle } from './solid.js';
import { syncUseCase } from './traceability.js';
import { getUser, logActivity } from './users.js';
import { interviewTitle } from './useCaseTitle.js';

/* ------------------------------------------------------------------------ */
/* Use cases                                                                 */
/* ------------------------------------------------------------------------ */

const LEGACY_STATUS: Record<string, UseCaseStatus> = { eliciting: 'draft', ready: 'triage', synthesised: 'in-progress' };
const TRIAGE_ROLES: Role[] = ['editor', 'steward', 'owner'];

export { isGroupMember };
export const canTriage = async (ontologyId: string, user?: User) => !!user && (user.isPlatformAdmin || (await rolesFor(ontologyId, user.id)).some((r) => TRIAGE_ROLES.includes(r)));

/**
 * Can this viewer see the use case at all? A withdrawn one is visible to its
 * author only, and an archived one to its author and the working group.
 */
export async function canSee(u: UseCase, viewer?: User): Promise<boolean> {
  if (viewer && u.authorId === viewer.id) return true;
  if (u.withdrawnAt) return false;
  // Archived ones, and public ones the author hasn't submitted yet, are for the author and the working group.
  if (u.status === 'archived' || u.status === 'draft') return u.visibility !== 'private' && await isGroupMember(u.ontologyId, viewer);
  if (u.visibility === 'public') return true;
  if (u.visibility === 'group') return await isGroupMember(u.ontologyId, viewer);
  return false;
}

/** A call's audience: meetings are working group business, so members, and whoever recorded one. */
export const inMeetingAudience = async (m: { ontologyId: string; createdBy?: string }, viewer?: User) => !!viewer && (await isGroupMember(m.ontologyId, viewer) || m.createdBy === viewer.id);

type MeetingRecord = { ontologyId: string; createdBy?: string };
let meetingRule: (m: MeetingRecord, viewer?: User) => Promise<boolean> = inMeetingAudience;
/**
 * Set by services/meetings.ts to the whole rule (meetingView): the audience above, plus facilitators,
 * less a call that is waiting for approval or was withdrawn, which only facilitators see.
 */
export const setMeetingRule = (rule: typeof meetingRule) => {
  meetingRule = rule;
};
/** Whether a call exists for this viewer. Everything that shows or links a call, or what came from it, asks this. */
export const canSeeMeeting = (m: MeetingRecord, viewer?: User) => meetingRule(m, viewer);

/**
 * Called when a use case stops being public (made private or group-only,
 * withdrawn or archived). Requirements drafts written from it are emptied
 * (services/requirements.ts registers). Nothing else is rewritten: records
 * derived from a use case point at it by id, and every read decides what to
 * show from its consent now (crForViewer, visibleCQResults, visibleActivity).
 */
const noLongerPublic: ((u: UseCase) => void | Promise<void>)[] = [];

const consentLocks = new Map<string, Promise<unknown>>();
/** One holding of the lock. Work it starts that asks for the lock again queues on `inner`, behind its siblings. */
interface Holding {
  active: boolean;
  inner: Promise<unknown>;
}
const holdings = new AsyncLocalStorage<Map<string, Holding>>();
/** How soon a holder of the consent lock that stopped running (killed, frozen) lets it go; renewed while it runs. */
export const CONSENT_LEASE_MS = 20_000;
/** How long another instance waits for the consent lock (a merge or release can hold it a while). */
export const CONSENT_WAIT_MS = 3 * 60_000;
/**
 * Runs `fn` exclusively for an ontology. Everything that commits material
 * derived from use cases (a release, a merge, a drafted change request) and
 * everything that changes consent (withdrawal, visibility, submission,
 * archiving) goes through it, so a withdrawal can't land between the consent
 * check and the commit: it waits.
 *
 * Work already holding the lock (a drafted request that merges straight away)
 * doesn't wait for itself: its nested calls run one at a time, in order, and
 * the holding ends only when they have all finished. Once a holding has ended,
 * anything still carrying its context queues like everyone else.
 *
 * Across server instances it is a database lease, renewed while the holder runs. The commits that matter most
 * also check consent again inside their own transaction (a merge into the working draft), so even a holder whose
 * lease lapsed can't commit from a use case that was withdrawn meanwhile.
 */
export function withConsentLock<T>(ontologyId: string, fn: () => Promise<T> | T): Promise<T> {
  const context = holdings.getStore();
  const runHeld = (): Promise<T> => {
    const mine: Holding = { active: true, inner: Promise.resolve() };
    const next = new Map(context ?? []);
    next.set(ontologyId, mine);
    return holdings.run(next, async () => {
      try {
        return await fn();
      } finally {
        mine.active = false;
        // Nested work this holding started (even work it didn't wait for) finishes inside it.
        while (true) {
          const pending = mine.inner;
          await pending.catch(() => undefined);
          if (pending === mine.inner) break;
        }
      }
    });
  };
  const parent = context?.get(ontologyId);
  if (parent?.active) {
    const run = parent.inner.catch(() => undefined).then(runHeld);
    parent.inner = run.catch(() => undefined);
    return run;
  }
  // Lock order is consent lock, then transaction: waiting here inside a transaction would hold the store's
  // writer lock while the holder of this lock waits to write.
  if (inTransaction()) return Promise.reject(new Error('withConsentLock called inside a transaction: take the consent lock first'));
  // Queued here behind this instance's holders, then held across instances (each Vercel function instance has
  // a queue of its own) with a lease in the database, kept while the holder runs.
  const acrossInstances = () => withLease(`consent:${ontologyId}`, CONSENT_LEASE_MS, runHeld, { renew: true, waitMs: CONSENT_WAIT_MS });
  const run = (consentLocks.get(ontologyId) ?? Promise.resolve()).catch(() => undefined).then(acrossInstances);
  const tail = run.catch(() => undefined);
  consentLocks.set(ontologyId, tail);
  void tail.then(() => {
    if (consentLocks.get(ontologyId) === tail) consentLocks.delete(ontologyId);
  });
  return run;
}
export const onNoLongerPublic = (fn: (u: UseCase) => void | Promise<void>) => void noLongerPublic.push(fn);
/** Public, and fit to derive public material from: not withdrawn, archived, or a draft its author hasn't submitted. */
const isPublic = (u: Pick<UseCase, 'visibility' | 'withdrawnAt' | 'status'>) => u.visibility === 'public' && !u.withdrawnAt && u.status !== 'archived' && u.status !== 'draft';

/**
 * Ready for a change request to be drafted from it without anyone asking (governance.automation.autoDraftChanges):
 * public, in triage or accepted, and nothing drafted from it yet.
 */
export const readyToDraft = (u: UseCase) => isPublic(u) && (u.status === 'triage' || u.status === 'accepted') && !u.changeRequestIds?.length;

/* ------------------------------------------------------------------------ */
/* Consent at read time: records derived from use cases                      */
/* ------------------------------------------------------------------------ */

/**
 * The use cases a change request was drafted from or cites. Requests made from a call before this
 * version recorded only the call: its use cases are found through it.
 */
export async function crSources(cr: Pick<ChangeRequest, 'origin' | 'useCaseIds' | 'ontologyId'>): Promise<string[]> {
  const ids = [...(cr.useCaseIds ?? [])];
  if (cr.origin.type === 'synthesis') ids.push(...cr.origin.useCaseIds);
  if (cr.origin.type === 'chat' && cr.origin.useCaseId) ids.push(cr.origin.useCaseId);
  if (cr.origin.type === 'meeting') ids.push(...await meetingUseCases(cr.ontologyId, cr.origin.meetingId));
  return [...new Set(ids)];
}

const meetingUseCases = async (ontologyId: string, meetingId: string) =>
  (await list<UseCase>('useCases', ontologyId))
    .filter((u) => u.source === 'meeting' && u.sourceRef === meetingId)
    .map((u) => u.id);

/** A request made from a call whose use cases can't be found: where its content came from is unknown. */
const provenanceUnknown = async (cr: Pick<ChangeRequest, 'origin' | 'ontologyId'>) => cr.origin.type === 'meeting' && !(await meetingUseCases(cr.ontologyId, cr.origin.meetingId)).length;

const visibleTo = async (id: string, viewer?: User) => {
  const u = await get<UseCase>('useCases', id);
  return !!u && await canSee(u, viewer);
};

/**
 * True when only the request's number and state may be shown to this viewer: they may not see one
 * of the use cases it came from or cites, or it was made from a call they may not see.
 */
export async function crWithheld(cr: Pick<ChangeRequest, 'origin' | 'useCaseIds' | 'ontologyId'>, viewer?: User) {
  if (cr.origin.type === 'meeting') {
    const m = await get<{ ontologyId: string; createdBy?: string }>('meetings', cr.origin.meetingId);
    // Once a meeting is deleted, the use cases kept from it say who may see what was made of it. Without any, nobody can tell.
    if (m ? !await canSeeMeeting(m, viewer) : await provenanceUnknown(cr)) return true;
  }
  return someAsync(await crSources(cr), async (id) => !await visibleTo(id, viewer));
}

/** Every use case it came from or cites is still public (and where it came from is known), so it may go into the ontology. */
export const sourcesPublic = async (cr: Pick<ChangeRequest, 'origin' | 'useCaseIds' | 'ontologyId'>) =>
  !await provenanceUnknown(cr) &&
  await everyAsync(await crSources(cr), async (id) => {
    const u = await get<UseCase>('useCases', id);
    return !!u && isPublic(u);
  });

export const WITHHELD_TITLE = 'Withheld: based on a use case that is no longer shared';
/** The reason a request can't go further once a use case it came from is no longer public. */
export const SOURCE_GONE = 'A use case this request was drafted from or cites is no longer public, so it cannot go into the ontology. Open a new change request instead.';

/** The source recorded on results of a change request's own tests (not drawn from any use case). */
export const OWN_TEST = '@request';

/**
 * Competency question results the viewer may see: the request's own tests, and those from a use
 * case they can see. A result with no recorded source (saved before sources were recorded) can't
 * be told apart from one drawn from a withdrawn use case, so it is never shown; the next triage
 * records sources again.
 */
export function visibleCQResults<R extends { question: string; source?: string }>(results: R[], viewer?: User): Promise<R[]> {
  return filterAsync(results, async (r) => r.source === OWN_TEST || (!!r.source && await visibleTo(r.source, viewer)));
}

/** A validation report as the viewer may see it. */
export async function validationForViewer<V extends { competencyQuestions: { question: string; source?: string }[] }>(v: V, viewer?: User): Promise<V> {
  return { ...v, competencyQuestions: await visibleCQResults(v.competencyQuestions, viewer) };
}

/** Bring documents written before sharing modes existed up to date. */
async function normalise(u: UseCase): Promise<UseCase> {
  let dirty = false;
  if (LEGACY_STATUS[u.status as string]) {
    u.status = LEGACY_STATUS[u.status as string];
    dirty = true;
  }
  if (!u.visibility) {
    u.visibility = 'group';
    dirty = true;
  }
  if (dirty) await put('useCases', u, u.ontologyId);
  // Follow the linked change requests (in-progress -> addressed -> closed).
  await syncUseCase(u);
  return u;
}

/** Numbers are given when a use case is first shared, so gaps never reveal private drafts. */
async function ensureNumbers(ontologyId: string, all: UseCase[]) {
  // Fills in numbers missing from older records. Group-only ones numbered before group numbers existed keep theirs.
  let max = all.reduce((m, u) => Math.max(m, u.number ?? 0), 0);
  let maxGroup = all.reduce((m, u) => Math.max(m, u.groupNumber ?? 0), 0);
  for (const u of [...all].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (u.visibility === 'public' && !u.number) u.number = ++max;
    else if (u.visibility === 'group' && !u.number && !u.groupNumber) u.groupNumber = ++maxGroup;
    else continue;
    await put('useCases', u, ontologyId);
  }
}

/** The next number in the public (UC-n) or working group (WG-n) sequence. */
const nextNumber = async (ontologyId: string, field: 'number' | 'groupNumber' = 'number') => { return transaction(async () => {
  const all = await list<UseCase>('useCases', ontologyId);
  await ensureNumbers(ontologyId, all);
  return all.reduce((m, u) => Math.max(m, u[field] ?? 0), 0) + 1;
}); };

const needsNumber = (u: UseCase) => (u.visibility === 'public' && !u.number) || (u.visibility === 'group' && !u.number && !u.groupNumber);

/** Raw access for services (no visibility check). */
export const getUseCase = async (id: string) => {
  const u = await normalise(await mustGet<UseCase>('useCases', id));
  if (!needsNumber(u)) return u;
  // Numbering reads every number in the ontology before writing one: in a transaction, so two can't take the same.
  return transaction(async () => {
    await ensureNumbers(u.ontologyId, await list<UseCase>('useCases', u.ontologyId));
    return await mustGet<UseCase>('useCases', id);
  });
};

/** Raw list for services (no visibility check). */
export async function allUseCases(ontologyId: string): Promise<UseCase[]> {
  let all = await list<UseCase>('useCases', ontologyId);
  if (all.some(needsNumber)) {
    all = await transaction(async () => {
      const fresh = await list<UseCase>('useCases', ontologyId);
      await ensureNumbers(ontologyId, fresh);
      return fresh;
    });
  }
  return (await Promise.all(all.map(normalise))).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** The use cases a viewer may see, redacted for them. */
export const listUseCases = async (ontologyId: string, viewer?: User) =>
  Promise.all((await filterAsync(await allUseCases(ontologyId), (u) => canSee(u, viewer))).map((u) => present(u, viewer)));

/**
 * A use case as one viewer may see it. Authors get their own record. Everyone
 * else gets a copy built field by field: no private storage details, links only
 * to things they may see, no meeting details unless they may see the meeting,
 * and for an anonymous use case nothing that points back at its author.
 * `present` is not an access check: callers filter with canSee first.
 */
export async function present(u: UseCase, viewer?: User): Promise<UseCase> {
  if (viewer && viewer.id === u.authorId) return u;
  const out = await presentToOthers(u, viewer);
  // Only the person quoted is told so here; everyone else in the group sees who it quotes on its page (useCaseDetail).
  return (await quotesPerson(u, viewer)) ? { ...out, quotesYou: true } : out;
}

/**
 * `present` without the author's own view: for a copy that will be passed on (services/record.ts), where even the
 * author's says no more than anyone else with the same roles sees, and an anonymous one doesn't name them.
 */
export async function presentToOthers(u: UseCase, viewer?: User): Promise<UseCase> {
  const meetingOk = async (id?: string) => {
    if (!id) return false;
    const m = await get<{ ontologyId: string; createdBy?: string }>('meetings', id);
    return !!m && await canSeeMeeting(m, viewer);
  };
  const linkOk = async (l: UseCaseLink) => {
    if (l.type === 'url' || l.type === 'change-request') return true;
    if (l.type === 'meeting') return await meetingOk(l.id);
    const t = l.id ? await get<UseCase>('useCases', l.id) : undefined;
    return !!t && await canSee(t, viewer);
  };
  const fromMeeting = u.source === 'meeting' && await meetingOk(u.sourceRef);
  const group = await isGroupMember(u.ontologyId, viewer);
  const out: UseCase = {
    id: u.id,
    number: u.number,
    ...(u.groupNumber && await isGroupMember(u.ontologyId, viewer) ? { groupNumber: u.groupNumber } : {}),
    ontologyId: u.ontologyId,
    authorId: u.anonymous ? 'anonymous' : u.authorId,
    source: u.source,
    ...(fromMeeting ? { sourceRef: u.sourceRef, sourceLines: u.sourceLines } : {}),
    status: u.status,
    visibility: u.visibility,
    ...(u.anonymous ? { anonymous: true } : {}),
    // Notes on a call's use case name the call and its speakers: only for those who may see the call.
    sections: u.source === 'meeting' && !fromMeeting ? { ...u.sections, notes: undefined } : u.sections,
    // Drafted SPARQL and example data are working material for the group; others get the questions and answers.
    competencyQuestions: group ? u.competencyQuestions : u.competencyQuestions.map(({ id, question, exampleAnswer, status }) => ({ id, question, ...(exampleAnswer ? { exampleAnswer } : {}), status })),
    // Evidence quotes can name people: dropped for anonymous use cases, and for a call's use cases when the viewer can't see the call.
    terms: u.anonymous || (u.source === 'meeting' && !fromMeeting) ? u.terms.map(({ label, kind, definition, existingIri }) => ({ label, kind, definition, existingIri })) : u.terms,
    links: (await filterAsync(u.links ?? [], async (l) => await linkOk(l) && (l.type !== 'change-request' || !!viewer))).map((l) => (u.anonymous ? { type: l.type, id: l.id, url: l.url, label: l.label, relation: l.relation, at: l.at } : l)) as UseCaseLink[],
    // Change requests are behind sign-in, and so is which ones a use case led to.
    ...(viewer ? { changeRequestIds: u.changeRequestIds } : {}),
    // Who triaged an anonymous use case could be its author, so that is left out.
    resolution: u.resolution && (u.anonymous ? { ...u.resolution, by: undefined } : u.resolution),
    completeness: u.completeness,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
  };
  return out;
}

/** Fetch for a viewer: 404 rather than 403 for private ones, so their existence is not revealed. */
export async function getUseCaseFor(id: string, viewer?: User): Promise<UseCase> {
  const u = await getUseCase(id);
  if (!await canSee(u, viewer)) throw new HttpError(404, `useCase ${id} not found`);
  return u;
}

export const refOf = (u: UseCase): UseCaseRef => ({
  id: u.id,
  number: u.number,
  ...(u.groupNumber && u.visibility === 'group' ? { groupNumber: u.groupNumber } : {}),
  title: u.sections.name || 'Untitled use case',
  status: u.status,
  visibility: u.visibility,
  ...(u.anonymous ? { anonymous: true } : {}),
});

export async function useCaseRefs(ids: string[], viewer?: User): Promise<UseCaseRef[]> {
  const found = (await Promise.all(ids.map((id) => get<UseCase>('useCases', id)))).filter((u): u is UseCase => !!u);
  const current = await Promise.all(found.map(normalise));
  return (await filterAsync(current, (u) => canSee(u, viewer))).map(refOf).sort((a, b) => a.number - b.number);
}

/** Weighted completeness against Kendall's template (competency questions count most). */
export function completeness(u: Pick<UseCase, 'sections' | 'competencyQuestions'>): number {
  const s = u.sections;
  const has = (v: unknown) => (Array.isArray(v) ? v.length > 0 : typeof v === 'string' ? v.trim().length > 0 : !!v);
  const checks: [boolean, number][] = [
    [has(s.name), 0.5],
    [has(s.goal), 1],
    [has(s.actors), 1],
    [has(s.stakeholders), 0.5],
    [has(s.description), 1],
    [(s.usageScenarios?.length ?? 0) >= 2, 1],
    [has(s.basicFlow), 1],
    [has(s.alternateFlows), 0.5],
    [u.competencyQuestions.length >= 2, 2],
    [u.competencyQuestions.filter((q) => q.exampleAnswer).length >= 2, 1],
    [has(s.dataSources), 0.75],
    [has(s.externalOntologies), 0.25],
    [has(s.scope), 0.5],
    [has(s.triggers) || has(s.preconditions), 0.25],
    [has(s.openIssues) || has(s.assumptions), 0.25],
  ];
  const total = checks.reduce((n, [, w]) => n + w, 0);
  return Math.round((checks.reduce((n, [ok, w]) => n + (ok ? w : 0), 0) / total) * 100) / 100;
}

async function saveUseCase(u: UseCase) { return transaction(async () => {
  const before = await get<UseCase>('useCases', u.id);
  // A withdrawal is final: a save from work that started earlier (an interview turn, drafting) never undoes it.
  if (before?.withdrawnAt && !u.withdrawnAt) Object.assign(u, { withdrawnAt: before.withdrawnAt, withdrawnFor: before.withdrawnFor, visibility: before.visibility, status: before.status });
  if (u.visibility === 'public' && !u.number) u.number = await nextNumber(u.ontologyId);
  else if (u.visibility === 'group' && !u.number && !u.groupNumber) u.groupNumber = await nextNumber(u.ontologyId, 'groupNumber');
  // A renamed use case keeps its old titles, so redaction still recognises them.
  const formerName = before?.sections.name?.trim();
  if (formerName && formerName !== u.sections.name?.trim() && !u.formerTitles?.includes(formerName)) u.formerTitles = [...(u.formerTitles ?? []), formerName];
  u.completeness = completeness(u);
  u.updatedAt = clock.iso();
  // Just became public and ready, in an ontology that drafts changes from new use cases: it waits to be drafted from
  // (services/autoDraft.ts). Only the moment it becomes ready counts, so turning the setting on doesn't draft from
  // every use case already there, and editing one that is waiting doesn't move it to the back.
  if (!u.autoDraft && readyToDraft(u) && !(before && readyToDraft(before)) && (await get<OntologyProject>('ontologies', u.ontologyId))?.governance?.automation?.autoDraftChanges)
    u.autoDraft = { queuedAt: clock.iso() };
  // No longer ready (made group-only, withdrawn, drafted from): if it becomes ready again, it queues afresh.
  else if (u.autoDraft && !readyToDraft(u)) delete u.autoDraft;
  await put('useCases', u, u.ontologyId);
  // The pod copy is network work: it runs outside this transaction, after it.
  if (u.visibility === 'private') void detached(() => mirrorToPod(u));
  if (before && isPublic(before) && !isPublic(u)) for (const fn of noLongerPublic) await fn(u);
  return u;
}); }

/**
 * Write only these fields of `u` onto the use case as it is stored now. For work that read the use
 * case before an await (an interview turn, an anonymised draft): anything else saved meanwhile,
 * above all who may see it and whether it was submitted or withdrawn, is kept.
 */
async function saveFields(u: UseCase, fields: (keyof UseCase)[]): Promise<UseCase> { return transaction(async () => {
  const fresh = await get<UseCase>('useCases', u.id);
  if (!fresh) return u;
  for (const f of fields) (fresh as unknown as Record<string, unknown>)[f] = u[f];
  return await saveUseCase(fresh);
}); }

/**
 * Private use cases are mirrored to the author's Solid pod, so the author keeps
 * their own copy of anything they chose not to share.
 */
async function mirrorToPod(u: UseCase) {
  try {
    const esc = (x: string) => x.replace(/\\/g, '\\\\').replace(/"""/g, '\\"\\"\\"');
    const turtle = `@prefix schema: <http://schema.org/> .
@prefix dct: <http://purl.org/dc/terms/> .

<> a schema:CreativeWork ;
  schema:name """${esc(u.sections.name ?? 'Untitled use case')}""" ;
  schema:description """${esc(u.sections.goal ?? '')}""" ;
  dct:modified "${u.updatedAt}" ;
  schema:encodingFormat "application/json" ;
  schema:text """${esc(JSON.stringify({ sections: u.sections, competencyQuestions: u.competencyQuestions, terms: u.terms }))}""" .
`;
    const stored = await solid.write(u.authorId, `use-cases/${u.id}.ttl`, turtle);
    if (stored.url && u.podUrl !== stored.url) await patchStored(u.id, { podUrl: stored.url });
  } catch (err) {
    console.warn(`[use case] could not copy ${u.id} to the pod: ${(err as Error).message}`);
  }
}

const defaultVisibility = (source: UseCaseSource): UseCaseVisibility => (source === 'chat' ? 'private' : 'group');

export async function createUseCase(
  project: OntologyProject,
  author: User,
  init: Partial<
    Pick<UseCase, 'sections' | 'competencyQuestions' | 'terms' | 'source' | 'sourceRef' | 'sourceLines' | 'quotes' | 'status' | 'visibility' | 'anonymous' | 'resolution' | 'changeRequestIds'>
  >,
): Promise<UseCase> { return transaction(async () => {
  const now = clock.iso();
  // Anyone describing a use case becomes a contributor.
  await ensureContributor(project, author);
  const source = init.source ?? 'chat';
  const visibility = init.visibility ?? defaultVisibility(source);
  return await saveUseCase({
    id: newId('uc'),
    number: visibility === 'public' ? await nextNumber(project.id) : 0,
    ...(visibility === 'group' ? { groupNumber: await nextNumber(project.id, 'groupNumber') } : {}),
    ontologyId: project.id,
    authorId: author.id,
    source,
    sourceRef: init.sourceRef,
    sourceLines: init.sourceLines,
    ...(init.quotes ? { quotes: init.quotes } : {}),
    status: init.status ?? 'draft',
    visibility,
    anonymous: init.anonymous,
    sections: init.sections ?? {},
    competencyQuestions: init.competencyQuestions ?? [],
    terms: init.terms ?? [],
    changeRequestIds: init.changeRequestIds,
    resolution: init.resolution,
    completeness: 0,
    createdAt: now,
    updatedAt: now,
  });
}); }

const isAuthor = (u: UseCase, actor: User) => u.authorId === actor.id;

const NOT_PUBLIC =
  'Change requests are public, so they can only draw on public use cases. Make the use case public (only its author can), or publish an anonymised version of a private one, and use that.';

/**
 * Activity items a viewer may see. Items about a use case or a meeting follow
 * that thing's current visibility (read from the item's link, which covers items
 * written before this check existed). Anonymous use cases never show an actor.
 */
export async function visibleActivity(items: ActivityItem[], viewer?: User): Promise<ActivityItem[]> {
  // A loop, not flatMap(): each check reads the store.
  const out: ActivityItem[] = [];
  for (const a of items) {
    // Who joined, left or changed roles is for whoever can see the member list: anyone signed in.
    if (a.type.startsWith('member.') && !viewer) continue;
    const uc = a.link?.match(/\/use-cases\/([^/?#]+)/)?.[1];
    if (uc) {
      const u = await get<UseCase>('useCases', uc);
      if (!u || !(await canSee(u, viewer))) continue;
      if (u.anonymous && !(viewer && viewer.id === u.authorId)) {
        out.push({ ...a, actorId: undefined, actorName: undefined });
        continue;
      }
    }
    const crId = a.link?.match(/\/changes\/([^/?#]+)/)?.[1];
    if (crId) {
      // Activity about a request quotes its title: shown only to those who may see the request in full.
      const cr = await get<ChangeRequest>('changeRequests', crId);
      if (cr && (await crWithheld(cr, viewer))) continue;
    }
    // That a meeting was deleted (never which) is for the working group, as meetings are.
    if (a.type === 'meeting.deleted' && !(await isGroupMember(a.ontologyId ?? '', viewer))) continue;
    const mtg = a.link?.match(/\/meetings\/([^/?#]+)/)?.[1];
    if (mtg) {
      const m = await get<{ ontologyId: string; createdBy?: string }>('meetings', mtg);
      if (m && !(await canSeeMeeting(m, viewer))) continue;
      // A call that's gone (withdrawn, perhaps while it waited for approval): only facilitators see what happened
      // to it (the same rule as meetings.canFacilitate).
      const facilitates = async (u?: User) =>
        !!u && (!!u.isPlatformAdmin || config.adminEmails.includes(u.email?.toLowerCase() ?? '') || (await rolesFor(a.ontologyId ?? '', u.id)).some((r) => ['owner', 'steward', 'editor'].includes(r)));
      if (!m && !(await facilitates(viewer))) continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * Author or editor edits the content. Given an id, the use case is read inside the transaction, so two
 * edits at once each apply to the other's result; given a record, the caller read it in its transaction.
 */
export async function updateUseCase(
  ref: UseCase | string,
  actor: User,
  patch: Partial<Pick<UseCase, 'sections' | 'competencyQuestions' | 'status' | 'terms' | 'visibility'>> & { links?: UseCaseLink[] },
) { return transaction(async () => {
  const u = typeof ref === 'string' ? await getUseCase(ref) : ref;
  if (!await canSee(u, actor)) throw new HttpError(404, `useCase ${u.id} not found`);
  const editor = await canTriage(u.ontologyId, actor);
  if (!isAuthor(u, actor) && !editor) throw new HttpError(403, 'Only the author or an editor can change this use case');
  if (patch.sections) u.sections = { ...u.sections, ...patch.sections };
  if (patch.competencyQuestions) {
    const before = new Map(u.competencyQuestions.map((q) => [q.id, q]));
    u.competencyQuestions = patch.competencyQuestions.map((q) => {
      const was = before.get(q.id);
      // Asking something else: the test (and its expected answer) was written for the old question, so it goes too.
      if (was && sameWords(was.question) !== sameWords(q.question) && q.sparql === was.sparql) q = { id: q.id, question: q.question, exampleAnswer: q.exampleAnswer, terms: q.terms, status: 'untested' };
      return withExpected({ ...q, id: q.id || newId('cq'), status: q.status ?? 'draft' }, q.expected);
    });
  }
  if (patch.terms) u.terms = patch.terms;
  if (patch.links) u.links = patch.links;
  // Said where the group sees it, since a change already drafted from it keeps the earlier words.
  const reworded = !!(patch.sections || patch.competencyQuestions) && u.status !== 'draft' && u.visibility !== 'private' && !u.withdrawnAt;
  if (patch.visibility && patch.visibility !== u.visibility) await setVisibility(u, actor, patch.visibility, false);
  if (patch.status && patch.status !== u.status) {
    if (['accepted', 'deferred', 'out-of-scope', 'closed'].includes(patch.status)) return await triageUseCase(u, actor, patch.status);
    if (patch.status === 'triage') await submitUseCase(u, actor, false);
    else if (patch.status === 'archived') u.status = 'archived';
    else if (patch.status === 'draft' && isAuthor(u, actor)) u.status = 'draft';
    else throw new HttpError(409, `A use case can't be moved to ${patch.status} by hand`);
  }
  await saveUseCase(u);
  if (reworded) await logActivity({ ontologyId: u.ontologyId, actorId: actor.id, type: 'usecase.edited', message: `edited ${useCaseLabel(u)} ${u.sections.name ?? ''}`.trim(), link: `/o/${u.ontologyId}/use-cases/${u.id}` });
  return u;
}); }
const sameWords = (q: string) => (q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ');

/** A question with its expected answer read from untrusted input (none when the input has none). */
function withExpected<Q extends { expected?: CqExpected }>(q: Q, input: unknown): Q {
  let expected: CqExpected | undefined;
  try {
    expected = parseExpected(input);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  const { expected: _old, ...rest } = q;
  return (expected ? { ...rest, expected } : rest) as Q;
}

/**
 * Sets (or with null, removes) the answer a competency question's SPARQL test should give. Its author or
 * an editor may, as for any edit to the use case. From then on the question passes only on that answer.
 */
export async function setExpectedAnswer(ref: UseCase | string, actor: User, questionId: string, expected: unknown) { return transaction(async () => {
  const u = typeof ref === 'string' ? await getUseCase(ref) : ref;
  if (!await canSee(u, actor)) throw new HttpError(404, `useCase ${u.id} not found`);
  if (!isAuthor(u, actor) && !await canTriage(u.ontologyId, actor)) throw new HttpError(403, 'Only the author or an editor can set the expected answer');
  const i = u.competencyQuestions.findIndex((q) => q.id === questionId);
  if (i < 0) throw new HttpError(404, `No competency question ${questionId} in this use case`);
  u.competencyQuestions[i] = withExpected(u.competencyQuestions[i], expected);
  return await saveUseCase(u);
}); }

/**
 * Runs one question's SPARQL test against the working draft now, with its saved expected answer. The
 * SPARQL is working material, so only the author and working group members may run it, as only they
 * receive it (present).
 */
export async function runQuestion(id: string, actor: User, questionId: string): Promise<CompetencyQuestionResult & { variables: string[] }> {
  const u = await getUseCaseFor(id, actor);
  if (!isAuthor(u, actor) && !await isGroupMember(u.ontologyId, actor)) throw new HttpError(403, 'Only the working group can run competency question tests');
  const q = u.competencyQuestions.find((x) => x.id === questionId);
  if (!q) throw new HttpError(404, `No competency question ${questionId} in this use case`);
  if (!q.sparql) throw new HttpError(409, 'This question has no SPARQL test yet');
  const graph = await ontologyStore.working(await getProject(u.ontologyId));
  const [result] = await runCompetencyQuestions(graph, [{ id: q.id, question: q.question, sparql: q.sparql, exampleData: q.exampleData, expected: q.expected, source: u.id }]);
  // The columns to fill in an expected answer: what the query projects, or else what came back.
  const projected = queryShape(withPrefixes(q.sparql, graph.prefixes))?.variables ?? [];
  return { ...result, variables: projected.length ? projected : [...new Set(result.rows.flatMap((r) => Object.keys(r)))] };
}

/** Who can see it. Only the author decides. An anonymised version is public, or withdrawn. */
export async function setVisibility(u: UseCase, actor: User, visibility: UseCaseVisibility, save = true) { return transaction(async () => {
  if (!isAuthor(u, actor)) throw new HttpError(403, 'Only the author can change who sees a use case');
  if (!['private', 'group', 'public'].includes(visibility)) throw new HttpError(400, 'visibility must be private, group or public');
  if (u.withdrawnFor && visibility !== 'private') throw new HttpError(409, withdrawnForMessage(u));
  if (u.anonymous && visibility === 'group') throw new HttpError(409, 'An anonymised use case is either public or withdrawn.');
  if (u.anonymous && visibility === 'private') return await withdrawUseCase(u, actor);
  const from = u.visibility;
  u.visibility = visibility;
  if (visibility !== 'private') {
    u.withdrawnAt = undefined;
    // Its author has checked what is left of it.
    delete u.recheck;
    // The draft without names was the other way of sharing it, so this answers it. It is written again if they ask.
    if (visibility === 'group' && u.anonymisation?.status === 'proposed') u.anonymisation = { ...u.anonymisation, status: 'declined', decidedAt: clock.iso() };
  }
  // Sharing a finished private draft submits it for triage.
  if (from === 'private' && visibility !== 'private' && u.status === 'draft' && await interviewDone(u)) u.status = 'triage';
  if (save) await saveUseCase(u);
  if (from === 'private' && visibility !== 'private') {
    await logActivity({ ontologyId: u.ontologyId, actorId: actor.id, type: 'usecase.shared', message: `shared ${useCaseLabel(u)} ${u.sections.name ?? ''} with ${visibility === 'public' ? 'everyone' : 'the working group'}`.trim(), link: `/o/${u.ontologyId}/use-cases/${u.id}` });
  }
  return u;
}); }

/**
 * The author takes a shared, public or anonymised use case back. From then on
 * only they can see it: every read, list, activity item, requirements draft and
 * public page leaves it out, and its questions leave saved validation results.
 * Files already released to GitHub can't be recalled.
 */
export async function withdrawUseCase(u: UseCase, actor: User) { return transaction(async () => {
  if (!isAuthor(u, actor)) throw new HttpError(404, `useCase ${u.id} not found`);
  await takeBack(u);
  if (u.anonymous) {
    const original = (await list<UseCase>('useCases', u.ontologyId)).find((o) => o.anonymisation?.publishedId === u.id);
    if (original) {
      original.anonymisation = { ...original.anonymisation!, status: 'withdrawn', decidedAt: clock.iso(), publishedId: undefined };
      await saveUseCase(original);
    }
  }
  return u;
}); }

const withdrawnForMessage = (u: UseCase) => `${u.withdrawnFor!.name} withdrew the words this use case quotes, so it can’t be shared again. You can describe the need afresh in a new use case, without quoting them.`;

/**
 * Someone a use case quotes takes their words back. The whole use case goes with them, as when its author withdraws
 * it, since what they said can't be told apart from the rest. Only its author still sees it, and can't share it again.
 */
export async function withdrawWords(u: UseCase, actor: User) { return transaction(async () => {
  if (u.withdrawnAt || !(await canSee(u, actor))) throw new HttpError(404, `useCase ${u.id} not found`);
  if (!(await quotesPerson(u, actor))) throw new HttpError(403, 'Only someone this use case quotes can withdraw their words from it');
  u.withdrawnFor = { name: actor.name, userId: actor.id, at: clock.iso() };
  // The anonymised version says it too, without the name, and they have no way to reach it.
  const copy = u.anonymisation?.publishedId ? await get<UseCase>('useCases', u.anonymisation.publishedId) : undefined;
  if (copy && !copy.withdrawnAt) await takeBack(copy);
  delete u.anonymisation;
  await takeBack(u);
  return u;
}); }

async function takeBack(u: UseCase) {
  u.withdrawnAt = clock.iso();
  u.visibility = 'private';
  u.status = 'archived';
  await saveUseCase(u);
  for (const fn of noLongerPublic) await fn(u);
}

/** Use cases that quote this person and that they can see: for telling them so. */
export const useCasesQuoting = async (ontologyId: string, user: User) =>
  filterAsync(await allUseCases(ontologyId), async (u) => u.source === 'meeting' && !u.withdrawnAt && (await canSee(u, user)) && (await quotesPerson(u, user)));

/**
 * Lines this use case drew on were taken out of its meeting. It goes back to its author alone, who checks it before
 * sharing it again, so everything made from it (changes, documents, activity) is hidden from everyone else as for
 * any private use case. Its record of who said what follows the transcript's new numbering.
 */
export async function returnToCheck(id: string, gone: (text: string) => boolean) { return transaction(async () => {
  const u = await getUseCase(id);
  // The exact words it kept as evidence go: its author can't edit those away.
  const clean = <T extends { evidence?: string[] }>(t: T): T => (t.evidence ? { ...t, evidence: t.evidence.filter((e) => !gone(e)) } : t);
  u.terms = u.terms.map(clean);
  if (!u.withdrawnAt) {
    u.visibility = 'private';
    u.recheck = { at: clock.iso() };
    // An anonymised version may say it too. One that doesn't stays; a draft nobody has published is written again.
    const copy = u.anonymisation?.status === 'published' && u.anonymisation.publishedId ? await get<UseCase>('useCases', u.anonymisation.publishedId) : undefined;
    const says = !!copy && strings([{ ...copy.sections, notes: undefined }, copy.competencyQuestions.map((q) => [q.question, q.exampleAnswer]), copy.terms.map((t) => [t.label, t.definition])]).some(gone);
    if (copy && says && !copy.withdrawnAt) await takeBack(copy);
    if (!copy || says) delete u.anonymisation;
  }
  await saveUseCase(u);
}); }

const interviewDone = async (u: UseCase) =>
  u.source !== 'chat' || (await list<InterviewSession>('interviews', u.ontologyId)).some((s) => s.useCaseId === u.id && s.done) || u.completeness >= 0.5;

/** The author submits a draft for triage. Private ones must be shared (or anonymised) first. */
export async function submitUseCase(u: UseCase, actor: User, save = true) { return transaction(async () => {
  // Submitting is the author's consent to share a draft: nobody else can give it.
  if (!isAuthor(u, actor)) throw new HttpError(403, 'Only the author can submit this use case');
  if (u.visibility === 'private') throw new HttpError(409, 'Private use cases are not triaged. Share it with the working group, make it public, or publish an anonymised version.');
  if (u.status !== 'draft' && u.status !== 'archived' && u.status !== 'deferred') return u;
  u.status = 'triage';
  u.resolution = undefined;
  if (save) await saveUseCase(u);
  return u;
}); }

/** Editors and stewards decide what happens to a submitted use case. */
export async function triageUseCase(u: UseCase, actor: User, status: UseCaseStatus, note?: string) { return transaction(async () => {
  if (!await canTriage(u.ontologyId, actor)) throw new HttpError(403, 'Only editors, stewards and owners triage use cases');
  if (u.visibility === 'private') throw new HttpError(409, 'Private use cases are not triaged');
  // A draft (or one its author archived) isn't ready to share yet. Triaging it would publish it without the author.
  if (u.status === 'draft' || u.status === 'archived') throw new HttpError(409, `This use case is ${u.status === 'draft' ? "a draft the author hasn't submitted" : 'archived by its author'}, so it can't be triaged until they submit it`);
  if (!['accepted', 'deferred', 'out-of-scope', 'closed', 'triage'].includes(status)) throw new HttpError(400, 'status must be accepted, deferred, out-of-scope, closed or triage');
  const project = await getProject(u.ontologyId);
  // Confirming one that a release closed keeps the version that did.
  const closedIn = u.status === 'closed' ? u.resolution?.version : undefined;
  u.status = status;
  u.resolution =
    status === 'triage'
      ? undefined
      : { status, note: note?.trim() || undefined, by: actor.id, at: clock.iso(), ...(status === 'closed' ? { version: closedIn ?? (project.currentVersion !== '0.0.0' ? project.currentVersion : undefined) } : {}) };
  await saveUseCase(u);
  // Accepting a use case that already has changes in flight picks their status up straight away.
  if (status === 'accepted') await syncUseCase(u);
  const label = USE_CASE_STATUS_INFO[status].label.toLowerCase();
  await logActivity({ ontologyId: u.ontologyId, actorId: actor.id, type: 'usecase.triaged', message: `marked ${useCaseLabel(u)} ${u.sections.name ?? ''} as ${label}`.replace('  ', ' '), link: `/o/${u.ontologyId}/use-cases/${u.id}` });
  return u;
}); }

/**
 * The use case as stored now. Writes that start from a record the caller read earlier read it again
 * inside their transaction, so nothing saved in between (who may see it, a withdrawal) is written over.
 */
const current = (ref: UseCase | string) => getUseCase(typeof ref === 'string' ? ref : ref.id);

/** Set fields on the use case as stored now, in one transaction: for what is learnt after network work (pod locations). */
async function patchStored(id: string, fields: Partial<UseCase>) {
  await transaction(async () => {
    const fresh = await get<UseCase>('useCases', id);
    if (fresh) await put('useCases', { ...fresh, ...fields }, fresh.ontologyId);
  });
}

/** Add a related link (use case, meeting, change request or URL). */
export async function addLink(ref: UseCase | string, actor: User, link: Omit<UseCaseLink, 'at' | 'addedBy'>) { return transaction(async () => {
  const u = await current(ref);
  if (!await canSee(u, actor)) throw new HttpError(404, `useCase ${u.id} not found`);
  if (!isAuthor(u, actor) && !await isGroupMember(u.ontologyId, actor)) throw new HttpError(403, 'Only the author or working group members can link use cases');
  if (!['use-case', 'meeting', 'change-request', 'url'].includes(link.type)) throw new HttpError(400, 'Unknown link type');
  if (!['related', 'duplicate-of', 'depends-on', 'refines'].includes(link.relation)) throw new HttpError(400, 'Unknown relation');
  if (link.type === 'url') {
    if (!link.url || !/^https?:\/\//.test(link.url)) throw new HttpError(400, 'A link needs an http(s) URL');
  } else {
    if (!link.id) throw new HttpError(400, 'A link needs a target id');
    if (link.type === 'use-case') {
      if (link.id === u.id) throw new HttpError(400, 'A use case cannot link to itself');
      const target = await get<UseCase>('useCases', link.id);
      if (!target || target.ontologyId !== u.ontologyId || !await canSee(target, actor)) throw new HttpError(404, 'No such use case');
    } else {
      const target = await get<{ ontologyId: string; createdBy?: string }>(link.type === 'meeting' ? 'meetings' : 'changeRequests', link.id);
      if (!target || target.ontologyId !== u.ontologyId || (link.type === 'meeting' && !await canSeeMeeting(target, actor))) throw new HttpError(404, `No such ${link.type.replace('-', ' ')}`);
    }
  }
  u.links = [...(u.links ?? []).filter((l) => !(l.type === link.type && (l.id ?? l.url) === (link.id ?? link.url))), { ...link, addedBy: actor.id, at: clock.iso() }];
  return await saveUseCase(u);
}); }

export async function removeLink(ref: UseCase | string, actor: User, target: string) { return transaction(async () => {
  const u = await current(ref);
  if (!await canSee(u, actor)) throw new HttpError(404, `useCase ${u.id} not found`);
  if (!isAuthor(u, actor) && !await isGroupMember(u.ontologyId, actor)) throw new HttpError(403, 'Only the author or working group members can unlink use cases');
  u.links = (u.links ?? []).filter((l) => (l.id ?? l.url) !== target);
  return await saveUseCase(u);
}); }

/** Record that a change request addresses some use cases (both directions), and move them along. */
/** Change requests are public records: they may only cite use cases that are public now (not drafts, archived or withdrawn). */
export async function assertCitable(useCaseIds: string[], actor: User, ontologyId: string) {
  const ucs = (await Promise.all(useCaseIds.map((id) => getUseCaseFor(id, actor)))).filter((u) => u.ontologyId === ontologyId);
  if (ucs.some((u) => !isPublic(u))) throw new HttpError(409, NOT_PUBLIC);
  return ucs;
}

export async function linkChangeRequest(cr: ChangeRequest, useCaseIds: string[], actor: User) { return transaction(async () => {
  const ucs = await assertCitable(useCaseIds, actor, cr.ontologyId);
  cr = { ...(await get<ChangeRequest>('changeRequests', cr.id) ?? cr) };
  cr.useCaseIds = [...new Set([...(cr.useCaseIds ?? []), ...ucs.map((u) => u.id)])];
  await put('changeRequests', cr, cr.ontologyId);
  for (const u of ucs) {
    u.changeRequestIds = [...new Set([...(u.changeRequestIds ?? []), cr.id])];
    if (['triage', 'draft'].includes(u.status)) u.status = 'accepted';
    await saveUseCase(u);
    await syncUseCase(u, [cr]);
  }
  return cr;
}); }

/**
 * A change request as a viewer may see it: use case ids (in its links and its
 * origin) are kept only for use cases the viewer can see.
 */
export async function crForViewer<T extends ChangeRequest>(cr: T, viewer?: User): Promise<T> {
  const ok = async (id: string) => await visibleTo(id, viewer);
  // Drafted from, or citing, a use case this viewer may not see (one its author withdrew, say): its
  // text, edits, diff, checks, analysis, history, reviews and votes may all carry that use case's
  // words, so none of it is shown. Only what identifies it and where it stands.
  if (await crWithheld(cr, viewer)) {
    const shown: ChangeRequest = {
      id: cr.id,
      number: cr.number,
      ontologyId: cr.ontologyId,
      title: WITHHELD_TITLE,
      description: '',
      kind: cr.kind,
      origin: cr.origin.type === 'synthesis' ? { type: 'synthesis', useCaseIds: [] } : cr.origin.type === 'chat' ? { type: 'chat' } : { type: 'direct' },
      authorId: cr.authorId,
      ops: [],
      status: cr.status,
      timeline: [],
      createdAt: cr.createdAt,
      updatedAt: cr.updatedAt,
      statusSince: cr.statusSince,
      useCaseIds: [],
      withheld: true,
    };
    const d = cr as unknown as Partial<ChangeRequestDetail>;
    return { ...shown, ...('reviews' in d ? {
      reviews: [], votes: [],
      governance: d.governance ? { ...d.governance, approvedBy: [], vetoedBy: [], unmet: [], next: 'Its details are not shown to you, so what it waits for isn’t either.', ...(d.governance.vote && { vote: { ...d.governance.vote, voters: undefined } }) } : undefined,
      approvalSource: d.approvalSource,
      author: d.author,
    } : {}) } as unknown as T;
  }
  const meetingShown = async (meetingId: string) => {
    const m = await get<MeetingRecord>('meetings', meetingId);
    return !!m && await canSeeMeeting(m, viewer);
  };
  const origin =
    cr.origin.type === 'synthesis'
      ? { ...cr.origin, useCaseIds: await filterAsync(cr.origin.useCaseIds, ok) }
      : cr.origin.type === 'chat' && cr.origin.useCaseId && !await ok(cr.origin.useCaseId)
        ? { ...cr.origin, useCaseId: undefined }
        : cr.origin.type === 'meeting' && !await meetingShown(cr.origin.meetingId)
          ? { type: 'meeting' as const, meetingId: '' }
          : cr.origin;
  return {
    ...cr,
    origin,
    ...(cr.useCaseIds ? { useCaseIds: await filterAsync(cr.useCaseIds, ok) } : {}),
    // As the ontology's process sees it now: a change to its import rules counts at once, on checks already stored.
    ...(cr.validation ? { validation: await validationForViewer(validationUnderPolicy(cr, (await getProject(cr.ontologyId)).governance)!, viewer) } : {}),
  } as T;
}

/* ------------------------------------------------------------------------ */
/* Anonymised synthetic versions of private use cases                       */
/* ------------------------------------------------------------------------ */

const FICTIONAL_PLACES = ['Anytown', 'Riverton', 'Hillford', 'Lakeside', 'Oakbridge', 'Westmere', 'Eastholm', 'Northcombe'];
const FICTIONAL_ORGS = ['Brightwater Trust', 'Hillcrest Community Group', 'Greenway Volunteer Centre', 'Meadowbank Foundation'];
const FICTIONAL = new Set([...FICTIONAL_PLACES, ...FICTIONAL_ORGS.flatMap((o) => o.split(' '))]);
const COMMON = new Set(
  'The This That They These Those There When Then What Which Where Who Whom How Why We Our Us And But Or So For With If Each Every Some Many Most It Its A An In On At To Of From By As Is Are Was Be Can Could Would Should Will Also Yes No Not Please Thanks Thank Hi Hello I Im My Me You Your Sometimes Usually Often Today Now Students Teachers Volunteers Volunteer Charity Charities Platform Platforms Paid Our Every Monday Tuesday Wednesday Thursday Friday Saturday Sunday January February March April May June July August September October November December UK DBS GDPR API CSV JSON RDF OWL SPARQL URL CRM Excel Email Call See Tell Coordinators Coordinator People Residents Organisations Organisation Find Publish Record Report Show Help Make Let Search Sign Join Get Give Use Using After Before During Once Today Tomorrow Yesterday Weekly Daily Monthly Funders Funder Staff Users User Data Admins Admin Managers Manager Officers Officer Council Councils Schools School Local National Public Private Shared New Old First Second Third Next Last One Two Three All Any Both Either Neither Other Another Such Only Just Even Still Already Again Here Where While Because Although Since Until Unless Whether An Am Do Does Did Has Have Had Not Nor Yet Than Into Onto Over Under About Above Below Between Through Without Within Across Along Around Behind Beyond Like Near Off Out Up Down Per Via Step Steps Goal Actors Scenario Scenarios Example Examples E.g'.split(' '),
);
const escRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every string in a value, deeply. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out));
  return out;
}

/**
 * The only fields an anonymised version can carry. The same allowlist shapes the
 * proposal (from the model or the offline stand-in), what the author is shown and
 * can edit, and what is published, so nothing unseen goes public.
 */
export function restrictDraft(d: Partial<AnonymisedDraft>): AnonymisedDraft {
  const str = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim() : undefined);
  const s = (d.sections ?? {}) as UseCaseSections;
  const sections: UseCaseSections = {
    name: str(s.name),
    goal: str(s.goal),
    actors: str(s.actors),
    description: str(s.description),
    requirements: str(s.requirements),
    scope: str(s.scope),
    usageScenarios: (s.usageScenarios ?? []).map(str).filter((x): x is string => !!x),
    basicFlow: (s.basicFlow ?? []).map((f, i) => ({ step: i + 1, description: str(f?.description) ?? '' })).filter((f) => f.description),
  };
  for (const k of Object.keys(sections) as (keyof UseCaseSections)[]) {
    const v = sections[k];
    if (v === undefined || (Array.isArray(v) && !v.length)) delete sections[k];
  }
  return {
    sections,
    competencyQuestions: (d.competencyQuestions ?? []).map((q) => ({ question: str(q?.question) ?? '', ...(str(q?.exampleAnswer) ? { exampleAnswer: str(q.exampleAnswer) } : {}) })).filter((q) => q.question),
    terms: (d.terms ?? []).map((t) => ({ label: str(t?.label) ?? '', kind: t?.kind ?? 'class', ...(str(t?.definition) ? { definition: str(t.definition) } : {}) })).filter((t) => t.label) as ElicitedTerm[],
    changes: (d.changes ?? []).filter((c) => typeof c === 'string'),
    warnings: [],
  };
}

/** Names that must never appear: the author, their organisation, the people in this ontology's group, and anyone it quotes. */
async function knownIdentifiers(ontologyId: string, author: User, u: UseCase): Promise<string[]> {
  const people = (await Promise.all((await members(ontologyId))
    .map(async (m) => await getUserName(m.userId))))
    .filter((x): x is string => !!x);
  return [...new Set([author.name, author.organisation, ...people, ...(await quotedIn(u)).map((q) => q.name)].filter((x): x is string => !!x && x.trim().length >= 2))];
}
const getUserName = async (id: string) => (await get<User>('users', id))?.name;

/**
 * Check every field of an anonymised version for things that may still identify
 * someone. It can't prove a text is anonymous; it lists what to look at.
 */
export function identifyingWarnings(d: AnonymisedDraft, known: string[] = []): string[] {
  const text = strings([d.sections, d.competencyQuestions, d.terms.map((t) => [t.label, t.definition])]);
  const all = text.join('\n');
  const lowerWords = new Set((all.match(/\b[a-z][a-z'’]+\b/g) ?? []).map((w) => w.toLowerCase()));
  const found = new Map<string, string>();
  const add = (what: string, why: string) => found.has(what) || found.set(what, why);
  for (const k of known)
    for (const part of [k, ...k.split(/\s+/).filter((p) => p.length >= 3)])
      if (new RegExp(`\\b${escRe(part)}\\b`, 'i').test(all)) add(part, 'a name from your profile or working group');
  for (const t of text) {
    for (const m of t.matchAll(/\b[A-Z][A-Za-z'’]+\b/g)) {
      const w = m[0].replace(/['’]s$/, '');
      if (COMMON.has(w) || FICTIONAL.has(w) || lowerWords.has(w.toLowerCase())) continue;
      add(w, /^[A-Z]{2,}$/.test(w) ? 'an organisation or code name' : /[a-z][A-Z]/.test(w) ? 'a product or organisation name' : 'possibly a name');
    }
    for (const m of t.matchAll(/\b[a-z]+[A-Z][A-Za-z]*\b/g)) add(m[0], 'a product or organisation name');
    for (const m of t.matchAll(/\b\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?\b|\b(?:19|20)\d{2}\b/g)) add(m[0], 'a date');
    for (const m of t.matchAll(/\b\d{4,}\b/g)) if (!/^(?:19|20)\d{2}$/.test(m[0])) add(m[0], 'a distinctive number');
    for (const m of t.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+|https?:\/\/\S+/g)) add(m[0], 'contact details or a link');
  }
  return [...found].slice(0, 20).map(([w, why]) => `“${w}”: ${why}`);
}

/**
 * Offline anonymiser, used when no model is configured or a model call fails.
 * It swaps names of people, places and organisations it can find for fictional
 * ones, removes contact details, dates and distinctive numbers, and drops term
 * labels that look like names. It is only a proposal: the author reads every
 * field (and the warnings) before anything is published.
 */
export function heuristicAnonymise(u: Pick<UseCase, 'sections' | 'competencyQuestions' | 'terms'>, authorName?: string, known: string[] = []): AnonymisedDraft {
  const counts = { emails: 0, phones: 0, urls: 0, dates: 0, numbers: 0 };
  const base = restrictDraft({ sections: u.sections, competencyQuestions: u.competencyQuestions, terms: u.terms });
  const texts = strings([base.sections, base.competencyQuestions, base.terms.map((t) => t.definition)]);
  const all = texts.join('\n');
  const lowerWords = new Set((all.match(/\b[a-z][a-z'’]+\b/g) ?? []).map((w) => w.toLowerCase()));
  const proper = new Set<string>();
  for (const text of texts) {
    // Capitalised phrases anywhere, including at the start of a sentence, unless the word is common or also used in lower case.
    for (const m of text.matchAll(/\b((?:St\.? )?[A-Z][a-z'’]+(?:\s+(?:of\s+)?[A-Z][a-z'’]+)*)\b/g)) {
      const words = m[1].split(/\s+/).filter((w) => w !== 'of');
      const keep = words.filter((w) => !COMMON.has(w.replace(/['’]s$/, '')) && !lowerWords.has(w.toLowerCase().replace(/['’]s$/, '')));
      if (!keep.length) continue;
      const trimmed = words[0] && COMMON.has(words[0]) ? m[1].split(/\s+/).slice(1).join(' ') : m[1];
      if (trimmed.length > 2) proper.add(trimmed);
    }
    // Acronyms and mixed-case names (IBM, acmeCorp, DataHub).
    for (const m of text.matchAll(/\b(?:[A-Z]{2,}|[a-z]+[A-Z][A-Za-z]*|[A-Z][a-z]+[A-Z][A-Za-z]*)\b/g)) if (!COMMON.has(m[0])) proper.add(m[0]);
  }
  for (const k of known) if (new RegExp(`\\b${escRe(k)}\\b`, 'i').test(all)) proper.add(k);
  const map = new Map<string, string>();
  let place = 0;
  let org = 0;
  // Longest first, so "Northvale Food Bank" wins over "Northvale".
  for (const name of [...proper].sort((a, b) => b.length - a.length)) {
    const looksLikeOrg =
      /^[A-Z]{2,}$/.test(name) || /[a-z][A-Z]/.test(name) || /(Trust|Council|Charity|Foundation|Fund|Hospice|Hospital|Centre|Center|Group|Ltd|Limited|Society|Network|Association|Church|School|College|University|Bank|Impact|Club|Corp|Inc)$/.test(name);
    const isPerson = known.some((k) => k.toLowerCase() === name.toLowerCase()) && !looksLikeOrg;
    map.set(name, isPerson ? 'a coordinator' : looksLikeOrg ? FICTIONAL_ORGS[org++ % FICTIONAL_ORGS.length] : FICTIONAL_PLACES[place++ % FICTIONAL_PLACES.length]);
  }
  const author = (authorName ?? '').trim();
  const authorParts = author.split(/\s+/).filter((p) => p.length >= 2);
  const scrub = (text: string): string => {
    let t = text;
    t = t.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, () => (counts.emails++, 'an email address'));
    t = t.replace(/https?:\/\/\S+/g, () => (counts.urls++, 'a website'));
    t = t.replace(/(?:\+44\s?|0)\d{2,4}[\s-]?\d{3,4}[\s-]?\d{3,4}/g, () => (counts.phones++, 'a phone number'));
    t = t.replace(/\b\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?\b|\b\d{1,2}(?:st|nd|rd|th)?\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)(?:\s+(?:19|20)\d{2})?\b|\b(?:19|20)\d{2}\b/g, () => (counts.dates++, 'a date'));
    t = t.replace(/\b\d{4,}\b/g, () => (counts.numbers++, 'a number'));
    if (author) t = t.replace(new RegExp(`\\b${escRe(author)}\\b`, 'gi'), 'a coordinator');
    for (const part of authorParts) t = t.replace(new RegExp(`\\b${escRe(part)}\\b`, 'g'), 'a coordinator');
    for (const [name, fake] of map) t = t.replace(new RegExp(`\\b${escRe(name)}\\b`, 'gi'), fake);
    return t.replace(/\b(a|the) a coordinator\b/gi, 'a coordinator').replace(/\b(a coordinator)(\s+a coordinator)+/g, '$1').replace(/\bthe (a|an) /gi, 'the ').replace(/(^|[.!?]\s+)a coordinator/g, '$1A coordinator');
  };
  const deep = <T>(v: T): T => {
    if (typeof v === 'string') return scrub(v) as T;
    if (Array.isArray(v)) return v.map(deep) as T;
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'step' ? x : deep(x)])) as T;
    return v;
  };
  // Terms whose labels are themselves names (e.g. "riverside youth trust", "acmeCorp") are dropped, not renamed.
  const isName = (label: string) =>
    /[a-z][A-Z]|^[A-Z]{2,}$/.test(label) || [...map.keys()].some((n) => label.toLowerCase().includes(n.toLowerCase())) || authorParts.some((p) => label.toLowerCase().includes(p.toLowerCase()));
  const draft: AnonymisedDraft = {
    sections: deep(base.sections),
    competencyQuestions: base.competencyQuestions.map((q) => ({ question: scrub(q.question), ...(q.exampleAnswer ? { exampleAnswer: scrub(q.exampleAnswer) } : {}) })),
    terms: base.terms.filter((t) => !isName(t.label)).map((t) => ({ label: t.label, kind: t.kind, ...(t.definition ? { definition: scrub(t.definition) } : {}) })),
    changes: [],
  };
  const changes: string[] = [];
  if (map.size) changes.push(`Replaced ${map.size} name${map.size === 1 ? '' : 's'} of people, places or organisations (${[...map.values()].filter((x, i, a) => a.indexOf(x) === i).slice(0, 4).map((x) => `“${x}”`).join(', ')}${map.size > 4 ? ', …' : ''}).`);
  if (author) changes.push('Took out your name. It is published with no name attached.');
  const removed = [
    counts.emails && `${counts.emails} email address${counts.emails === 1 ? '' : 'es'}`,
    counts.phones && `${counts.phones} phone number${counts.phones === 1 ? '' : 's'}`,
    counts.urls && `${counts.urls} link${counts.urls === 1 ? '' : 's'}`,
    counts.dates && `${counts.dates} date${counts.dates === 1 ? '' : 's'}`,
    counts.numbers && `${counts.numbers} distinctive number${counts.numbers === 1 ? '' : 's'}`,
  ].filter(Boolean);
  if (removed.length) changes.push(`Removed ${removed.join(', ')}.`);
  if (u.terms.length > draft.terms.length) changes.push(`Left out ${u.terms.length - draft.terms.length} term${u.terms.length - draft.terms.length === 1 ? '' : 's'} that looked like names.`);
  changes.push('Kept only the title, goal, actors, description, requirements, scope, scenarios, main steps, questions and terms. Your notes, stakeholders, data sources, references and evidence quotes are left out.');
  draft.changes = changes;
  return draft;
}

/** Ask the model (or the offline stand-in) for an anonymised synthetic version, and store it as a proposal for the author. */
export async function proposeAnonymised(u: UseCase, actor: User): Promise<UseCase> {
  if (!isAuthor(u, actor)) throw new HttpError(404, `useCase ${u.id} not found`);
  if (u.visibility === 'public') throw new HttpError(409, 'This use case is already public, so an anonymised version would not hide who described it.');
  if (u.withdrawnFor) throw new HttpError(409, withdrawnForMessage(u));
  if (u.anonymous) throw new HttpError(409, 'This is already an anonymised version.');
  const project = await getProject(u.ontologyId);
  const known = await knownIdentifiers(project.id, actor, u);
  const { value } = await llm.json<AnonymisedDraft>({
    task: 'anonymise',
    system: ANONYMISER,
    schema: AnonymisedDraftSchema,
    effort: 'medium',
    maxTokens: 8000,
    messages: [
      {
        role: 'user',
        content: `Ontology: ${project.title}${project.domain ? ` (domain: ${project.domain})` : ''}.\nNames that must not appear (the author, their organisation, and the working group): ${known.join('; ')}.\n\nPrivate use case (JSON):\n${JSON.stringify({ sections: restrictDraft({ sections: u.sections }).sections, competencyQuestions: u.competencyQuestions.map(({ question, exampleAnswer }) => ({ question, exampleAnswer })), terms: u.terms.map(({ label, kind, definition }) => ({ label, kind, definition })) })}\n\nWrite the anonymised synthetic version.`,
      },
    ],
    fallback: () => heuristicAnonymise(u, actor.name, known),
  });
  // Whatever wrote it, the proposal is cut to the allowlist and checked field by field.
  const draft = restrictDraft(value);
  draft.warnings = identifyingWarnings(draft, known);
  u.anonymisation = { status: 'proposed', draft, proposedAt: clock.iso() };
  return await saveFields(u, ['anonymisation']);
}

/**
 * The author consents: publish exactly the version they reviewed (with their
 * edits) as a new public use case with no name attached. The client sends the
 * whole draft it showed; the server cuts it to the same allowlist.
 */
export async function publishAnonymised(ref: UseCase | string, actor: User, edited?: Partial<AnonymisedDraft>): Promise<{ original: UseCase; published: UseCase }> { return transaction(async () => {
  // Checked on the record as stored now: of two publications at once, the second finds it published.
  const u = await current(ref);
  if (!isAuthor(u, actor)) throw new HttpError(404, `useCase ${u.id} not found`);
  if (u.visibility === 'public' || u.anonymous) throw new HttpError(409, 'Only use cases that aren’t public get an anonymised version');
  if (u.withdrawnFor) throw new HttpError(409, withdrawnForMessage(u));
  const draft = u.anonymisation?.draft;
  if (!draft) throw new HttpError(409, 'There is no anonymised version to publish yet');
  if (u.anonymisation?.status === 'published' && u.anonymisation.publishedId) throw new HttpError(409, 'An anonymised version is already published');
  const final = restrictDraft({
    sections: edited?.sections ?? draft.sections,
    competencyQuestions: edited?.competencyQuestions ?? draft.competencyQuestions,
    terms: edited?.terms ?? draft.terms,
    changes: draft.changes,
  });
  final.warnings = identifyingWarnings(final, await knownIdentifiers(u.ontologyId, actor, u));
  const project = await getProject(u.ontologyId);
  const published = await createUseCase(project, actor, {
    source: u.source,
    visibility: 'public',
    anonymous: true,
    status: 'triage',
    sections: { ...final.sections, notes: 'An anonymised, synthetic version of a use case a participant described privately.' },
    competencyQuestions: final.competencyQuestions.map((q) => ({ id: newId('cq'), question: q.question, exampleAnswer: q.exampleAnswer, status: 'untested' as const })),
    terms: final.terms,
  });
  u.anonymisation = { ...u.anonymisation!, status: 'published', draft: final, decidedAt: clock.iso(), publishedId: published.id };
  await saveUseCase(u);
  // No actor on the activity item: naming the author would undo the anonymisation.
  await logActivity({ ontologyId: u.ontologyId, type: 'usecase.anonymised', message: `An anonymised use case was published: ${useCaseLabel(published)} ${published.sections.name ?? ''}`.trim(), link: `/o/${u.ontologyId}/use-cases/${published.id}` });
  return { original: u, published };
}); }

export async function declineAnonymised(ref: UseCase | string, actor: User) { return transaction(async () => {
  const u = await current(ref);
  if (!isAuthor(u, actor)) throw new HttpError(404, `useCase ${u.id} not found`);
  if (!u.anonymisation) throw new HttpError(409, 'There is no anonymised version to decline');
  if (u.anonymisation.status === 'published') throw new HttpError(409, 'The anonymised version is already published; withdraw it instead');
  u.anonymisation = { ...u.anonymisation, status: 'declined', decidedAt: clock.iso() };
  return await saveUseCase(u);
}); }

function mergeTurn(u: UseCase, turn: Pick<InterviewTurn, 'sectionUpdates' | 'newCompetencyQuestions' | 'newTerms'>) {
  for (const [k, v] of Object.entries(turn.sectionUpdates ?? {})) {
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) continue;
    (u.sections as Record<string, unknown>)[k] = v;
  }
  const seenQ = new Set(u.competencyQuestions.map((q) => q.question.toLowerCase()));
  for (const q of turn.newCompetencyQuestions ?? []) {
    if (seenQ.has(q.question.toLowerCase())) continue;
    seenQ.add(q.question.toLowerCase());
    u.competencyQuestions.push({ id: newId('cq'), question: q.question, exampleAnswer: q.exampleAnswer, status: 'untested' });
  }
  const seenT = new Map(u.terms.map((t) => [t.label.toLowerCase(), t]));
  for (const t of turn.newTerms ?? []) {
    const existing = seenT.get(t.label.toLowerCase());
    if (existing) {
      existing.definition ||= t.definition;
      existing.evidence = [...new Set([...(existing.evidence ?? []), ...(t.evidence ?? [])])];
    } else {
      const term: ElicitedTerm = { ...t };
      u.terms.push(term);
      seenT.set(t.label.toLowerCase(), term);
    }
  }
}

/* ------------------------------------------------------------------------ */
/* Interviews                                                                */
/* ------------------------------------------------------------------------ */

export const getInterview = async (id: string) => await mustGet<InterviewSession>('interviews', id);
const saveInterview = async (s: InterviewSession) => {
  s.updatedAt = clock.iso();
  return await put('interviews', s, s.ontologyId);
};
const msg = (role: ChatMessage['role'], content: string, targets?: ChatMessage['targets']): ChatMessage => ({
  id: newId('msg'),
  role,
  content,
  at: clock.iso(),
  targets,
});

/**
 * Scripted interviewer used when no model is configured. It walks Kendall's
 * template in order and files each answer under the section it asked about.
 */
const SCRIPT: { target: keyof UseCaseSections | 'competencyQuestions' | 'terms'; ask: (p: OntologyProject) => string }[] = [
  { target: 'goal', ask: (p) => `Hi! I'm helping gather requirements for **${p.title}**. To start: what are you trying to achieve where shared data about ${p.domain ?? 'this area'} would help? A sentence or two is plenty.` },
  { target: 'actors', ask: () => 'Who is involved? Think about the people, organisations and systems that take part, and which of them would actually use the data.' },
  { target: 'usageScenarios', ask: () => 'Can you walk me through a real situation where this happens? A specific example, with names of places or kinds of people if you can.' },
  { target: 'usageScenarios', ask: () => 'Thanks. Is there a second, different situation? Ideally one that is harder, or involves someone else.' },
  { target: 'basicFlow', ask: () => 'What are the main steps, in order? For each step, say who does it, a person or a system. A short numbered list works well.' },
  { target: 'alternateFlows', ask: () => 'What goes wrong, or happens differently? For example missing information, cancellations or exceptions.' },
  { target: 'competencyQuestions', ask: () => 'Now the most important part. What questions would you want to ask of the data? Please give at least two, each with an example answer, e.g. “Which opportunities near Leeds this weekend need first-aid skills? → the Saturday food bank shift at …”.' },
  { target: 'dataSources', ask: () => 'Where does the data come from today? Any systems, spreadsheets, APIs, or existing standards and vocabularies you already use?' },
  { target: 'scope', ask: () => 'Is there anything that is definitely out of scope, or anything you are unsure about that the group should discuss?' },
];

function heuristicTurn(project: OntologyProject, session: InterviewSession, u: UseCase, answer: string): InterviewTurn {
  const asked = session.messages.filter((m) => m.role === 'assistant');
  const lastTarget = asked.at(-1)?.targets?.[0];
  const state = session as InterviewSession & { scriptStep?: number };
  const step = state.scriptStep ?? 0;
  const updates: InterviewTurn['sectionUpdates'] = {};
  const cqs: InterviewTurn['newCompetencyQuestions'] = [];
  const text = answer.trim();
  const s = u.sections;
  switch (lastTarget) {
    case 'goal':
      updates.goal = text;
      updates.name = interviewTitle(s.name, '', text);
      break;
    case 'actors':
      updates.actors = text;
      updates.stakeholders = s.stakeholders ?? text;
      break;
    case 'usageScenarios':
      updates.usageScenarios = [...(s.usageScenarios ?? []), text];
      updates.description = s.description ?? text;
      break;
    case 'basicFlow':
      updates.basicFlow = text
        .split(/\n|(?<=\.)\s+(?=\d+[.)])/)
        .map((l) => l.replace(/^\s*\d+[.)]\s*/, '').trim())
        .filter(Boolean)
        .map((description, i) => ({ step: i + 1, description }));
      break;
    case 'alternateFlows':
      updates.alternateFlows = [...(s.alternateFlows ?? []), { title: text.split(/[.!?]/)[0].slice(0, 60), steps: [{ step: 1, description: text }] }];
      break;
    case 'competencyQuestions':
      for (const part of text.split(/\n+|(?<=\?)\s*(?=[A-Z])/)) {
        const m = part.match(/^\s*(?:\d+[.)]\s*)?(.+?\?)\s*(?:[-–—→:>]+|answer:?|e\.g\.?)?\s*(.*)$/i);
        if (m) cqs.push({ question: m[1].trim(), exampleAnswer: m[2]?.trim() || undefined });
      }
      break;
    case 'dataSources':
      updates.dataSources = text
        .split(/,|;|\n| and /)
        .map((x) => x.trim())
        .filter((x) => x.length > 1)
        .map((name) => ({ name }));
      break;
    case 'notes':
      updates.notes = [s.notes, text].filter(Boolean).join('\n\n');
      break;
    case 'scope':
      updates.scope = text;
      updates.openIssues = text;
      break;
  }
  const next = SCRIPT[step + 1];
  const newTerms = candidateTerms(text);
  if (lastTarget === 'competencyQuestions' && cqs.length < 2 && u.competencyQuestions.length + cqs.length < 2) {
    return {
      reply: `Thanks${cqs.length ? `, I've noted “${cqs[0].question}”` : ''}. Could you give ${cqs.length ? 'one more question' : 'two questions'}, each ending in a question mark and followed by an example answer?`,
      targets: ['competencyQuestions'],
      sectionUpdates: updates,
      newCompetencyQuestions: cqs,
      newTerms,
      done: false,
    };
  }
  if (!next) {
    const q = [...u.competencyQuestions, ...cqs];
    return {
      reply: `Thank you, that's really useful. Here's what I captured:\n\n- **Goal:** ${updates.goal ?? s.goal ?? '—'}\n- **Actors:** ${s.actors ?? '—'}\n- **Scenarios:** ${(s.usageScenarios ?? []).length}\n- **Competency questions:** ${q.map((x) => x.question).join(' / ') || '—'}\n\nYou can edit any of this in the use case panel. Next, you choose who can see it: it stays private to you unless you share it.`,
      targets: [],
      sectionUpdates: updates,
      newCompetencyQuestions: cqs,
      newTerms,
      done: true,
    };
  }
  state.scriptStep = step + 1;
  const mentioned = newTerms.slice(0, 2).map((t) => `“${t.label}”`);
  const followUp = mentioned.length && lastTarget !== 'competencyQuestions' ? ` (I've noted ${mentioned.join(' and ')} as possible terms.)` : '';
  return { reply: `Got it.${followUp} ${next.ask(project)}`, targets: [next.target], sectionUpdates: updates, newCompetencyQuestions: cqs, newTerms, done: false };
}

/** Cheap noun-phrase spotting: quoted phrases and Capitalised Multi Words. */
function candidateTerms(text: string): InterviewTurn['newTerms'] {
  const found = new Map<string, string>();
  for (const m of text.matchAll(/["“']([^"”']{3,40})["”']/g)) found.set(m[1].toLowerCase(), m[0]);
  for (const m of text.matchAll(/(?<![.!?]\s)(?<!^)\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\b/g)) {
    if (m[1].length > 3 && !/^(The|This|That|They|When|Then|What|Which|Where|Who|We|Our|And|But|For|With|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/.test(m[1]))
      found.set(m[1].toLowerCase(), m[0]);
  }
  return [...found.entries()].slice(0, 5).map(([label, quote]) => ({ label, kind: 'class' as const, evidence: [quote] }));
}

export async function startInterview(project: OntologyProject, user: User, useCaseId?: string): Promise<InterviewSession> {
  const u = useCaseId ? await getUseCase(useCaseId) : await createUseCase(project, user, { source: 'chat' });
  // Not found, rather than forbidden, so the answer doesn't reveal that someone else's use case exists.
  if (u.authorId !== user.id) throw new HttpError(404, `useCase ${useCaseId} not found`);
  const first = SCRIPT[0];
  let opening = first.ask(project);
  if (useCaseId && u.sections.goal) opening = `Welcome back. Last time we covered “${u.sections.name ?? u.sections.goal}”. What would you like to add or change?`;
  const now = clock.iso();
  const session: InterviewSession = {
    id: newId('int'),
    ontologyId: project.id,
    useCaseId: u.id,
    userId: user.id,
    messages: [msg('assistant', opening, [useCaseId ? 'notes' : first.target])],
    storage: { kind: 'local', url: '' },
    done: false,
    createdAt: now,
    updatedAt: now,
  };
  await saveInterview(session);
  await persistTranscript(session, u);
  return session;
}

/** Private transcripts live in the participant's Solid pod; only the structured use case is shared. */
async function persistTranscript(session: InterviewSession, u: UseCase) {
  try {
    const turtle = transcriptToTurtle(session.id, `Requirements interview: ${u.sections.name ?? 'use case'}`, session.messages);
    const storage = await solid.write(session.userId, `interviews/${session.id}.ttl`, turtle);
    session.storage = storage;
    u.transcriptUrl = storage.url;
    // Other changes (a withdrawal, a newer turn) may have been saved while the pod write ran: only
    // the transcript's location is written, onto the records as they are now.
    await patchStored(u.id, { transcriptUrl: storage.url });
    await transaction(async () => {
      const freshSession = await get<InterviewSession>('interviews', session.id);
      if (freshSession) await put('interviews', { ...freshSession, storage }, freshSession.ontologyId);
    });
  } catch (err) {
    console.warn(`[interview] could not store transcript: ${(err as Error).message}`);
  }
}

export async function interviewTurn(session: InterviewSession, user: User, content: string) {
  if (session.userId !== user.id) throw new HttpError(404, `interview ${session.id} not found`);
  const project = await getProject(session.ontologyId);
  const u = await getUseCase(session.useCaseId);
  const previousTitle = u.sections.name;
  session.messages.push(msg('user', content));
  const graph = await ontologyStore.working(project);
  const { value: turn } = await llm.json<InterviewTurn>({
    task: 'interview',
    system: `${INTERVIEWER}\n\nOntology: ${project.title}${project.domain ? ` (domain: ${project.domain})` : ''}. ${project.description}`,
    schema: InterviewTurnSchema,
    effort: 'medium',
    maxTokens: 6000,
    messages: [
      {
        role: 'user',
        content: `Use case captured so far (JSON):\n${JSON.stringify({ sections: u.sections, competencyQuestions: u.competencyQuestions.map(({ question, exampleAnswer }) => ({ question, exampleAnswer })), terms: u.terms.map((t) => t.label) })}\n\nTerms already in the ontology (to recognise synonyms; do not mention unless relevant):\n${ontologyDigest(graph, 120, FEW_NAMED_CHARS)}\n\nConversation so far:\n${session.messages.map((m) => `${m.role === 'assistant' ? 'Interviewer' : 'Participant'}: ${m.content}`).join('\n\n')}\n\nReturn the next interviewer turn.`,
      },
    ],
    fallback: () => heuristicTurn(project, session, u, content),
  });
  mergeTurn(u, turn);
  if (session.messages.filter((m) => m.role === 'user').length === 1) u.sections.name = interviewTitle(u.sections.name, user.name, content);
  session.messages.push(msg('assistant', turn.reply, turn.targets as ChatMessage['targets']));
  // Only what the interview captured: a visibility or consent change made during the model call stands.
  await transaction(async () => {
    // A title edited while the interviewer was thinking belongs to that person.
    const fresh = await getUseCase(u.id);
    if (fresh.sections.name !== previousTitle) u.sections.name = fresh.sections.name;
    await saveFields(u, ['sections', 'competencyQuestions', 'terms']);
  });
  if (turn.done) await completeInterview(session, await getUseCase(u.id), user);
  await saveInterview(session);
  await persistTranscript(session, u);
  return { session, useCase: await getUseCase(u.id) };
}

export async function finishInterview(session: InterviewSession, user: User) {
  if (session.userId !== user.id) throw new HttpError(404, `interview ${session.id} not found`);
  const u = await getUseCase(session.useCaseId);
  if (!session.done) await completeInterview(session, u, user);
  await saveInterview(session);
  await persistTranscript(session, u);
  return { useCase: await getUseCase(u.id) };
}

/**
 * When an interview ends: a shared use case goes to triage; a private one stays
 * with its author, and the interviewer offers an anonymised synthetic version
 * that could be published with no name attached, asking for consent first.
 */
async function completeInterview(session: InterviewSession, u: UseCase, user: User) {
  session.done = true;
  if (u.visibility === 'private') {
    if (!u.anonymisation || u.anonymisation.status === 'declined') {
      const proposed = await proposeAnonymised(u, user);
      Object.assign(u, proposed);
    }
    const name = u.anonymisation?.draft?.sections.name ?? u.sections.name ?? 'your use case';
    session.messages.push(
      msg(
        'assistant',
        `This use case is **private**: only you can see it, and your copy is kept in ${session.storage.kind === 'solid' ? 'your Solid pod' : 'your private storage'}.\n\nSo that it can still shape the ontology, I've drafted an **anonymised, synthetic version**, “${name}”. It keeps your requirements and competency questions but swaps out names, places and anything that could identify you, and it would be published with **no name attached**. It would give the working group a use case to justify adding these terms.\n\nAre you happy for this synthetic version to be made public? You can read and edit it first, keep everything private, or share the original instead.`,
      ),
    );
  } else {
    // Finishing a shared interview submits it: a consent change, so under the lock, on the record as stored then.
    await withConsentLock(u.ontologyId, async () => { return transaction(async () => {
      const fresh = await getUseCase(u.id);
      if (fresh.status === 'draft' && fresh.visibility !== 'private' && !fresh.withdrawnAt) {
        fresh.status = 'triage';
        await saveUseCase(fresh);
      }
      Object.assign(u, fresh);
    }); });
    await logActivity({ ontologyId: u.ontologyId, actorId: user.id, type: 'usecase.ready', message: `described ${useCaseLabel(u)}: ${u.sections.name ?? 'untitled'}`, link: `/o/${u.ontologyId}/use-cases/${u.id}` });
  }
}

/* ------------------------------------------------------------------------ */
/* Synthesis: use cases -> proposed change request                          */
/* ------------------------------------------------------------------------ */

/**
 * Drafts one change request from use cases: the ones given, or every public one in triage or accepted. `automatic`
 * is for drafting nobody asked for (services/autoDraft.ts): it says so in the request, and leaves use cases in triage
 * for a steward to triage, instead of marking them accepted.
 */
export async function synthesise(project: OntologyProject, actor: User, useCaseIds?: string[], opts: { automatic?: boolean } = {}) {
  const picked = (useCaseIds?.length ? (await Promise.all(useCaseIds.map((id) => getUseCaseFor(id, actor)))) : (await allUseCases(project.id)).filter((u) => ['triage', 'accepted'].includes(u.status) && isPublic(u))).filter(
    (u) => u.ontologyId === project.id,
  );
  // A change request is public: its title, description, terms, definitions and tests are
  // derived from the use cases, so only public ones (including anonymised versions) are used.
  if (useCaseIds?.length && picked.some((u) => !isPublic(u))) throw new HttpError(409, NOT_PUBLIC);
  const ucs = picked.filter((u) => isPublic(u) && u.status !== 'out-of-scope');
  if (!ucs.length) throw new HttpError(409, 'No public use cases are ready to draft changes from. Make a use case public, or publish an anonymised version of a private one, first.');
  const graph = await ontologyStore.working(project);
  const { value, simulated } = await llm.json<Proposal>({
    task: 'synthesise',
    system: SYNTHESISER,
    schema: ProposalSchema,
    maxTokens: 24000,
    messages: [
      {
        role: 'user',
        content: `Current ontology:\n\n${ontologyDigest(graph)}\n\nUse cases:\n\n${ucs.map((u, i) => useCaseDigest(u, { anonymous: true, n: i + 1 })).join('\n\n')}\n\nPropose the changes. Write one SPARQL test per competency question (SELECT, using the ontology's terms) with small example Turtle data that should make it return rows.`,
      },
    ],
    fallback: () => heuristicSynthesis(graph.view().classes.map((c) => c.label?.toLowerCase() ?? ''), ucs),
  });
  // Drafting nobody asked for, and nobody is watching: if the model failed or its spending limit is reached, the offline
  // stand-in's guess is not stored (it would use the use cases up). They stay waiting for the model to be back.
  if (opts.automatic && simulated && llm.provider === 'anthropic') throw new ModelUnavailableError();
  // From the consent check to the change request being stored, no use case can be withdrawn (it waits).
  return withConsentLock(project.id, async () => {
    // The model can take a while: if a use case was withdrawn or made non-public meanwhile, nothing is drafted from it.
    const changed = () => someAsync(ucs, async (u) => { const now = await get<UseCase>('useCases', u.id); return !now || !isPublic(now) || !await canSee(now, actor); });
    const CHANGED = 'A use case changed while the changes were being drafted (it may have been withdrawn). Try again.';
    if (await changed()) throw new HttpError(409, CHANGED);
    // The ontology is published, but use cases may be private: its annotations cite use cases only by
    // their (sign-in only) link. Nothing here is rewritten: the request is published only once an editor
    // approves exactly what it publishes (approvePublication in changeRequests.ts).
    const sources = ucs.map((u) => `${config.publicUrl}/o/${encodeURIComponent(project.slug)}/use-cases/${encodeURIComponent(u.id)}`);
    const cr = await createChangeRequest(project, actor, {
      title: value.title,
      description: `${opts.automatic ? `${AUTO_DRAFT_NOTE}\n\n` : ''}${value.summary}\n\n**Rationale.** ${value.rationale}\n\nFrom use cases: ${ucs.map((u) => u.sections.name ?? u.id).join('; ')}${value.conflicts.length ? `\n\n**Terminology conflicts.**\n${value.conflicts.map((c) => `- ${c}`).join('\n')}` : ''}`,
      kind: 'feature',
      origin: { type: 'synthesis', useCaseIds: ucs.map((u) => u.id) },
      ops: proposalToOps(graph, value.terms, sources).ops,
      tests: value.competencyQuestionTests,
      analysis: { summary: value.summary, rationale: value.rationale, risks: value.risks, recommendation: 'change-ontology' },
      aiDrafting: drafted('synthesise', simulated, SYNTHESISER),
      // Checked once more in the transaction that stores the request: if the consent lease ran out (a stalled
      // instance) and a use case was withdrawn meanwhile, nothing is stored.
      atSave: async (stored) => {
        if (await changed()) throw new HttpError(409, CHANGED);
        // Nobody watches an automatic draft: the use cases are marked as drafted from in the same transaction that stores
        // it, so a run cut off after this point can never draft from them a second time.
        if (opts.automatic)
          for (const stale of ucs) {
            const u = await get<UseCase>('useCases', stale.id);
            if (u) await put('useCases', { ...u, changeRequestIds: [...new Set([...(u.changeRequestIds ?? []), stored.id])] }, u.ontologyId);
          }
      },
    });
    // Carry the drafted SPARQL back onto the use cases so the tests keep running on every future change.
    // Each use case is read again and only the fields synthesis owns are changed, so an edit or
    // withdrawal made while drafting is never overwritten.
    const linked: string[] = [];
    for (const stale of ucs) {
      const u = await get<UseCase>('useCases', stale.id);
      if (!u || !isPublic(u)) continue;
      linked.push(u.id);
      for (const q of u.competencyQuestions) {
        const t = value.competencyQuestionTests.find((x) => x.question.toLowerCase() === q.question.toLowerCase());
        // A question someone gave an expected answer has a test they checked: a redraft doesn't replace it.
        if (t && !q.expected) {
          q.sparql = t.sparql;
          q.exampleData = t.exampleData;
        }
      }
      u.changeRequestIds = [...new Set([...(u.changeRequestIds ?? []), cr.id])];
      if (['triage', 'accepted', 'draft'].includes(u.status) && !(opts.automatic && u.status === 'triage')) u.status = 'accepted';
      await saveUseCase(u);
      await syncUseCase(u, [cr]);
    }
    cr.useCaseIds = linked;
    await put('changeRequests', cr, cr.ontologyId);
    return cr;
  });
}

/** The model couldn't draft (it failed, or its spending limit is reached), so an automatic draft stores nothing. */
export class ModelUnavailableError extends Error {
  constructor() {
    super('The AI model is unavailable or its spending limit is reached, so nothing was drafted');
  }
}

/** The first line of a change request drafted without being asked. */
export const AUTO_DRAFT_NOTE = '_Drafted automatically from new use cases, because this ontology’s governance policy asks for it._';

/** Offline synthesis: each candidate class term not yet in the ontology becomes a new class. */
function heuristicSynthesis(existingLabels: string[], ucs: UseCase[]): Proposal {
  const have = new Set(existingLabels);
  const terms: Proposal['terms'] = [];
  for (const u of ucs) {
    for (const t of u.terms) {
      if (have.has(t.label.toLowerCase()) || t.existingIri) continue;
      have.add(t.label.toLowerCase());
      const kind = t.kind;
      terms.push({
        action: 'add',
        kind,
        localName: toLocalName(t.label, kind),
        label: t.label.toLowerCase(),
        definition: t.definition ?? `A ${t.label.toLowerCase()}. (Definition to be refined by an editor.)`,
        range: kind === 'datatypeProperty' ? ['xsd:string'] : undefined,
        evidence: t.evidence,
        reason: 'Needed by a use case (see source).',
      });
    }
  }
  return {
    title: `Add terms from ${ucs.length} use case${ucs.length > 1 ? 's' : ''}`,
    summary: terms.length ? `Adds ${terms.length} candidate term(s) elicited from the use cases.` : 'All candidate terms already exist in the ontology.',
    rationale: 'Drafted offline from the candidate terms participants used. An editor should check definitions and place new classes in the hierarchy.',
    terms,
    competencyQuestionTests: [],
    conflicts: [],
    risks: terms.length ? ['New classes have no superclass yet; place them in the hierarchy before approval.'] : [],
  };
}

