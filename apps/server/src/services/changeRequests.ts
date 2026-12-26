import {
  applyChangeOps,
  applyImportRules,
  ChangeOpError,
  classifyChange,
  compactIRI,
  diffOntologies,
  entailmentReasons,
  entailmentsCanRaise,
  expandIRI,
  keepEarlierEntailments,
  toKGCL,
  validate,
  withDeclaredLevel,
  withEntailments,
  type OntologyGraph,
} from '@concord/core';
import type { ChangeOp, ValidationReport } from '@concord/core/types';
import { fairContext } from './fairResolution.js';
import { hostedImportClosure } from './importClosure.js';
import { breaks, federationImpact } from './federations.js';
import type {
  AiAnalysis,
  ChangeRequest,
  ChangeRequestDetail,
  ChangeRequestKind,
  ChangeRequestOrigin,
  ChangeRequestStatus,
  OntologyProject,
  AutopilotMark,
  Publication,
  PublicationStatement,
  Release,
  Review,
  TimelineEvent,
  UseCase,
  User,
  Vote,
  FormerMember,
  GovernanceEvaluation,
} from '@concord/shared';
import { canCastVote, isReport, policyForChange, policyRoleWord, rejectionText, releaseVoteHoldMessage, voteRulesOf } from '@concord/shared';
import { clock, nowFor, onOntologyClock } from '../clock.js';
import { get, HttpError, list, mustGet, put, putFenced, transaction } from '../db.js';
import { newId } from '../ids.js';
import { FEW_NAMED_CHARS, ontologyDigest, requestText } from '../llm/context.js';
import { CHANGE_DRAFTER, REVISER, TRIAGE, UNTRUSTED_TEXT } from '../llm/prompts.js';
import { addPass, disclosureAtMerge, drafted, editedByPerson } from './aiDisclosure.js';
import { llm } from '../llm/provider.js';
import { AnalysisSchema, ProposalSchema, type Proposal } from '../llm/schemas.js';
import { applyAutopilot, autopilotStands, checksFor, onStatusChanged, revisionOf } from './appChecks.js';
import { nudgeRunsSoon } from './appGithub.js';
import { decisionOrder, effectiveRule, evaluate, reviewsInRound, votesOnEdits } from './governance.js';
import { triageBudgetAvailable, withTriageBudget } from './budget.js';
import { assertStillHeld, withWorkingDraftLock } from './repoLock.js';
import { competencyTests, getProject, mayTakePart, members, refuseArchived, requireRole, rolesFor, updateProject } from './ontologies.js';
import { crWithheld, linkChangeRequest, OWN_TEST, SOURCE_GONE, sourcesPublic, withConsentLock } from './useCases.js';
import { ontologyStore } from './ontologyStore.js';
import { describeOp, proposalToOps, toLocalName } from './proposals.js';
import { CONCORD_DRAFTER_ID, getUser, logActivity, publicUser } from './users.js';
import { syncUseCasesForCR } from './traceability.js';
import { createHash } from 'node:crypto';
import { findSecrets, secretsOf } from './redact.js';
import { hierarchyInWorker, reasonInWorker } from '../reasoner/pool.js';

const OPEN: ChangeRequestStatus[] = ['triage', 'review', 'voting', 'approved', 'needs-work'];

const ev = (type: TimelineEvent['type'], message: string, actorId?: string): TimelineEvent => ({ at: clock.iso(), type, message, actorId });

export const getCR = async (id: string) => await mustGet<ChangeRequest>('changeRequests', id);
export const listCRs = async (ontologyId: string) => (await list<ChangeRequest>('changeRequests', ontologyId)).sort((a, b) => b.number - a.number);

/**
 * Saves a change request. Only allowed while holding its ontology's lock (see
 * `locked`): every change is made to the latest stored copy, one at a time,
 * across processes too, so none is ever saved from a stale copy.
 */
const save = async (cr: ChangeRequest) =>
  // The lease check and the write are one transaction, so the lease can't lapse between them.
  await transaction(async () => {
    await assertStillHeld({ id: cr.ontologyId });
    return await stamp(cr);
  });

/**
 * Writes a request if it is still at the revision it was read at, bumping the
 * revision: a compare-and-swap, so a copy read before someone else's write
 * (another process's, or a merge's) can never be written over it. Call inside
 * a transaction with any other rows that go with it (a review, a vote).
 */
async function stamp(cr: ChangeRequest) {
  return await transaction(async () => {
    const stored = await getCR(cr.id);
    if ((stored.rev ?? 0) !== (cr.rev ?? 0)) throw new HttpError(409, 'This request was changed by someone else meanwhile. Reload it and try again.');
    cr.rev = (stored.rev ?? 0) + 1;
    cr.updatedAt = clock.iso();
    // Fenced: a fork proposal that has lost its hold on the fork writes nothing (see forks.ts, db.withFence).
    return await putFenced('changeRequests', cr, cr.ontologyId);
  });
}

/** Marks a merged request released, inside the release's own transaction (see releases.publishRelease). */
export async function markReleased(id: string, releaseId: string, version: string, at: string) {
  const cr = await getCR(id);
  if (cr.status !== 'merged') return;
  cr.status = 'released';
  cr.releaseId = releaseId;
  cr.statusSince = at;
  cr.timeline.push({ at, type: 'released', message: `released in ${version}` });
  await stamp(cr);
  // Use cases this change addressed are now closed by this version.
  await syncUseCasesForCR(cr);
}

/** Replace `cr`'s contents with the stored copy, in place, so callers holding it see the latest. */
async function refresh(cr: ChangeRequest): Promise<ChangeRequest> {
  const latest = await getCR(cr.id);
  for (const k of Object.keys(cr)) if (!(k in latest)) delete (cr as unknown as Record<string, unknown>)[k];
  return Object.assign(cr, latest);
}

/** Run fn on the latest stored copy of the request, holding its ontology's lock. */
function locked<T>(cr: ChangeRequest, fn: (cr: ChangeRequest) => Promise<T> | T): Promise<T> {
  return withOntologyLocks(cr.ontologyId, async () => fn(await refresh(cr)));
}

/**
 * Holds an ontology's consent lock (no use case can be withdrawn or hidden meanwhile, see
 * useCases.withConsentLock) and then its working-draft lock. Always taken in that order, so nothing
 * waits for one while holding the other the other way round. Both may already be held: they nest.
 * What it does runs on the ontology's own clock, whatever asked for it (a request, an app's report, the tick).
 */
export function withOntologyLocks<T>(ontologyId: string, fn: () => Promise<T>): Promise<T> {
  return onOntologyClock(ontologyId, () => withConsentLock(ontologyId, () => withWorkingDraftLock({ id: ontologyId }, fn)));
}

/**
 * Change a stored request from elsewhere (e.g. meetings), the same safe way:
 * under the lock, on the latest copy, and only if it is still at
 * `expectedRev` (by default the revision of the copy passed in).
 */
export function updateCR(cr: ChangeRequest, fn: (cr: ChangeRequest) => unknown, expectedRev = cr.rev): Promise<ChangeRequest> {
  return locked(cr, async (c) => {
    if ((c.rev ?? 0) !== (expectedRev ?? 0)) throw new HttpError(409, 'This request was changed by someone else meanwhile. Reload it and try again.');
    // Awaited, so a change that is made asynchronously is made before the save, not after it.
    await fn(c);
    return await save(c);
  });
}

/**
 * Change a stored request by id the same safe way: under its ontology's lock, on the latest copy.
 * fn's own writes (e.g. a withdrawn review) and the request are saved in one transaction.
 */
export async function changeCR<T>(id: string, fn: (cr: ChangeRequest) => T | Promise<T>): Promise<T> {
  return locked(await getCR(id), (c) =>
    transaction(async () => {
      const out = await fn(c);
      await save(c);
      return out;
    }),
  );
}

const RANK = { patch: 0, minor: 1, major: 2 } as const;
const needsConfirmation = (cr: ChangeRequest) => !!cr.classification?.reasons?.some((r) => r.rule === 'definition-reworded');

async function setStatus(cr: ChangeRequest, status: ChangeRequestStatus, message: string, actorId?: string) { return transaction(async () => {
  if (cr.status === status) return;
  // The stage whose rules approved it. Approved again after a hold (needs-work, e.g. waiting for an
  // editor to approve what it publishes), it keeps the stage that approved it in the first place.
  if (status === 'approved') cr.approvedFrom = cr.status === 'voting' || cr.status === 'review' ? cr.status : cr.approvedFrom;
  cr.status = status;
  cr.statusSince = clock.iso();
  if (status === 'review') cr.reviewStartedAt = cr.statusSince;
  // A vote is decided by the rules it opened with, until the change goes back to review (a reopened vote keeps them).
  if (status === 'review') cr.voteRules = cr.approval = undefined;
  // What it was approved with no longer holds, unless it only waits for an editor to approve what it publishes.
  if (status === 'needs-work' && !cr.heldForPublication) cr.approval = undefined;
  if (status === 'voting') cr.voteRules ??= voteRulesOf((await getProject(cr.ontologyId)).governance);
  // Held for an editor to approve what it publishes only while it waits for that.
  if (status !== 'needs-work') cr.heldForPublication = undefined;
  cr.timeline.push(ev('status', message, actorId));
  await syncUseCasesForCR(cr);
}); }

/* ------------------------------------------------------------------------ */
/* Creation                                                                  */
/* ------------------------------------------------------------------------ */

export interface CreateInput {
  title: string;
  description: string;
  kind: ChangeRequestKind;
  origin: ChangeRequestOrigin;
  ops?: ChangeOp[];
  naturalLanguage?: string;
  tests?: ChangeRequest['tests'];
  analysis?: AiAnalysis;
  warnings?: string[];
  /** Submit straight into review (agents, synthesis) rather than leaving as a draft. `with-edits`: only if it has some to review. */
  submit?: boolean | 'with-edits';
  /** Set by callers whose `ops` a model drafted (synthesis, agent reports). Drafting from `naturalLanguage` records it itself. */
  aiDrafting?: ChangeRequest['aiDrafting'];
  /** A minimum level someone declared, e.g. a definition edit its author says changes the meaning. */
  declaredLevel?: ChangeRequest['declaredLevel'];
  /** The rejected or withdrawn change it proposes again, and who wrote its edits: they can't sign them off here either. */
  again?: { of: NonNullable<ChangeRequest['proposesAgain']>; writers: string[] };
  /**
   * Wraps the moment the request is first stored: it must call `store()`, and may check first
   * (and refuse by throwing, in which case nothing is ever stored) and add to it after.
   */
  commit?: (cr: ChangeRequest, store: () => Promise<void>) => Promise<void>;
  /**
   * Runs in the same transaction that saves the change request, just before
   * it: throwing saves nothing. For steps that must happen exactly once with
   * the save, such as taking a public report off the queue.
   */
  atSave?: (cr: ChangeRequest) => Promise<void> | void;
}

/**
 * The most edits one change request may hold. Checking and merging a request run partly on the server's main thread,
 * and nothing else is served during a stall. Measured with generated models on a busy 4-core machine (docs/agents.md,
 * "How large a change can be"), the longest stall was 1.5 s for 500 edits, 2.8 s for 1,000 (3.7 s on an ontology already
 * holding 1,000 more) and 5.9 s for 2,000, where a dialog on the review page also took 5 s to open. A longer list is
 * refused with a request to split it.
 */
export const MAX_EDITS = 1000;

/**
 * The most edits a fork may hold. Lower than MAX_EDITS: a fork replays its edits several times over to see which still
 * make a difference (replayOps), and proposing one then checks the change request too.
 */
export const MAX_FORK_EDITS = 500;

/** The most codes that the rules in one change request may list between them, however few the edits are. */
export const MAX_RULE_CODES = 10_000;

/** Refuses an edit list longer than MAX_EDITS, or with rules that list too many codes, before any work is done on it. */
export function checkEditCount(ops: readonly unknown[] | undefined) {
  if (ops && ops.length > MAX_EDITS)
    throw new HttpError(413, `A change request can have at most ${MAX_EDITS} edits, and this one has ${ops.length}. Split it into smaller change requests.`);
  checkRuleCodes(ops);
}

/** Refuses rules that list too many codes between them, wherever an edit holds them. */
export function checkRuleCodes(ops: readonly unknown[] | undefined) {
  type Rule = { oneOf?: unknown; values?: unknown; when?: { values?: unknown }; then?: { values?: unknown } } | null | undefined;
  const count = (x: unknown) => (Array.isArray(x) ? x.length : 0);
  const list = (x: unknown) => (Array.isArray(x) ? (x as Rule[]) : []);
  const codes = (ops ?? []).reduce((n: number, op) => {
    const { restriction, restrictions, rule, fieldRules } = (op ?? {}) as { restriction?: Rule; restrictions?: unknown; rule?: Rule; fieldRules?: unknown };
    return [restriction, rule, ...list(restrictions), ...list(fieldRules)].reduce((m, r) => m + count(r?.oneOf) + count(r?.values) + count(r?.when?.values) + count(r?.then?.values), n);
  }, 0);
  if (codes > MAX_RULE_CODES)
    throw new HttpError(413, `The rules in a change request can list at most ${MAX_RULE_CODES.toLocaleString('en-GB')} codes between them, and these list ${codes.toLocaleString('en-GB')}. Give the codes a list of their own, or split it into smaller change requests.`);
}

export function createChangeRequest(project: OntologyProject, author: User, input: CreateInput): Promise<ChangeRequest> {
  checkEditCount(input.ops);
  return onOntologyClock(project.id, () => withTriageBudget(author, () => createNow(project, author, input)));
}

async function createNow(project: OntologyProject, author: User, input: CreateInput): Promise<ChangeRequest> {
  let ops = input.ops ?? [];
  let tests = input.tests;
  let warnings = input.warnings ?? [];
  let analysis = input.analysis;
  let title = input.title;
  let aiDrafting = input.aiDrafting;
  // Every way of proposing a change comes through here (agents' included).
  await refuseArchived(project.id);
  await mayTakePart(project, author);
  const working = await ontologyStore.working(project);

  if (!input.ops && input.naturalLanguage) {
    const draft = await draftFromNaturalLanguage(project, working, input.naturalLanguage, input.kind);
    ops = draft.ops;
    warnings = [...warnings, ...draft.warnings];
    tests = draft.tests;
    title ||= draft.title;
    analysis ??= draft.analysis;
    aiDrafting = drafted('draft-change', draft.simulated, CHANGE_DRAFTER);
    checkEditCount(ops);
  }
  // Only edits are disclosed: a request with none has nothing a model wrote into the standard.
  if (!ops.length) aiDrafting = undefined;

  const now = clock.iso();
  const cr: ChangeRequest = {
    id: newId('cr'),
    number: 0,
    ontologyId: project.id,
    title: title || 'Untitled change',
    // What the person asked for in their own words, unless the title already says it all: an editor needs it when the
    // draft missed something, or nothing could be drafted.
    description: input.description || (input.naturalLanguage?.trim() !== title ? input.naturalLanguage?.trim() : undefined) || '',
    kind: input.kind,
    origin: input.origin,
    declaredLevel: input.declaredLevel,
    ...(aiDrafting ? { aiDrafting } : {}),
    authorId: author.id,
    ...(input.again && { proposesAgain: input.again.of }),
    ...(input.again?.writers.length ? { revisedBy: input.again.writers } : {}),
    ops,
    status: 'draft',
    analysis,
    timeline: [ev('created', `opened this ${input.kind === 'bug' ? 'bug report' : 'change request'}${input.again ? `, proposing the edits of #${input.again.of.number} again` : ''}`, author.id)],
    createdAt: now,
    updatedAt: now,
    statusSince: now,
    opsUpdatedAt: now,
    tests,
    warnings,
    baseCommit: await ontologyStore.head(project),
    rev: 0,
    round: 1,
    editsVersion: 1,
  };
  // Numbering and saving in one transaction, so two requests opened at once can't both take the same number.
  const store = async () => {
    await transaction(async () => {
      // Again: drafting and checking it can take a while, and it may have been archived meanwhile.
      await refuseArchived(project.id);
      cr.number = (await list<ChangeRequest>('changeRequests', project.id)).reduce((m, c) => Math.max(m, c.number), 0) + 1;
      await input.atSave?.(cr);
      await putFenced('changeRequests', cr, cr.ontologyId); // new, so nobody else can be changing it yet (fenced, as in stamp)
      await logActivity({ ontologyId: project.id, actorId: author.id, type: 'cr.created', message: `opened #${cr.number} ${cr.title}`, link: `/o/${project.id}/changes/${cr.id}` });
    });
  };
  if (input.commit) await input.commit(cr, store);
  else await store();
  // `cr` follows the stored request, so a caller that goes on to change it starts from the latest copy.
  Object.assign(cr, await triage(cr));
  // Just triaged against the current draft, so no need to do it again. With no edits there is nothing to review yet.
  if (input.submit && cr.ops.length) {
    Object.assign(cr, await locked(cr, async (c) => {
      if (c.status !== 'draft') return c; // withdrawn meanwhile
      await refuseArchived(c.ontologyId);
      if (!await sourcesPublic(c)) throw new HttpError(409, SOURCE_GONE);
      await setStatus(c, 'review', 'submitted for review', author.id);
      await save(c);
      return advanceNow(c, author);
    }));
  }
  return cr;
}

/** LLM drafts edits from a plain-language request; falls back to a simple parser. */
export async function draftFromNaturalLanguage(project: OntologyProject, working: OntologyGraph, text: string, kind: ChangeRequestKind) {
  const { value, simulated } = await llm.json<Proposal>({
    task: 'draft-change',
    system: CHANGE_DRAFTER,
    schema: ProposalSchema,
    messages: [
      {
        role: 'user',
        content: `Current ontology:\n\n${ontologyDigest(working)}\n\nRequest type: ${kind}\nRequest:\n${text}\n\nPropose the edits. Include competency question tests only if the request implies questions the data must answer.`,
      },
    ],
    fallback: () => heuristicProposal(working, text),
  });
  const { ops, warnings } = proposalToOps(working, value.terms, `change request: ${value.title}`);
  return {
    ops,
    warnings,
    simulated,
    title: value.title,
    tests: value.competencyQuestionTests.length ? value.competencyQuestionTests : undefined,
    analysis: { summary: value.summary, rationale: value.rationale, risks: value.risks, recommendation: value.terms.length ? 'change-ontology' : 'use-existing-terms' } as AiAnalysis,
  };
}

/**
 * Offline fallback: understands simple requests like
 * "Add a class Shift as a subclass of Session" or "deprecate vol:Placement in favour of vol:Role".
 */
export function heuristicProposal(graph: OntologyGraph, text: string): Proposal {
  const terms: Proposal['terms'] = [];
  const t = text.trim();
  const dep = t.match(/deprecat\w*\s+(?:the\s+)?(?:term\s+|class\s+|property\s+)?["“]?([\w:-]+(?: [\w-]+)?)["”]?(?:.*?(?:in favou?r of|replaced by|use)\s+["“]?([\w:-]+)["”]?)?/i);
  if (dep) {
    terms.push({ action: 'deprecate', kind: 'class', existing: dep[1], replacedBy: dep[2], reason: t });
  } else {
    const re = /add(?:ing)?\s+(?:a\s+|an\s+)?(?:new\s+)?(class|concept|type|property|relationship|attribute|field)?\s*(?:called\s+|named\s+)?["“]?([A-Za-z][\w -]{1,40}?)["”]?(?:\s+(?:as\s+)?(?:a\s+)?(?:subclass|kind|type)\s+of\s+["“]?([\w: -]+?)["”]?)?(?=[,.;]|\s+(?:to|for|with|that|which)\b|$)/gi;
    for (const m of t.matchAll(re)) {
      const word = (m[1] ?? 'class').toLowerCase();
      const label = m[2].trim();
      const isProp = ['property', 'relationship', 'attribute', 'field'].includes(word);
      const kind = isProp ? (word === 'relationship' ? 'objectProperty' : 'datatypeProperty') : 'class';
      terms.push({
        action: 'add',
        kind,
        localName: toLocalName(label, kind),
        label: label.toLowerCase(),
        definition: isProp ? `The ${label.toLowerCase()} of something, as requested: ${t}` : `A ${m[3] ? m[3].toLowerCase() : 'thing'} that is a ${label.toLowerCase()}, as requested: ${t}`,
        superClasses: m[3] ? [m[3].trim()] : undefined,
        range: kind === 'datatypeProperty' ? ['xsd:string'] : undefined,
        reason: t,
      });
    }
  }
  return {
    title: t.length > 70 ? `${t.slice(0, 67)}…` : t,
    summary: terms.length ? `Proposes ${terms.length} edit(s) based on the request.` : 'No edits could be inferred automatically; an editor should draft them.',
    rationale: 'Drafted by the offline assistant from the wording of the request. An editor should check the definitions.',
    terms,
    competencyQuestionTests: [],
    conflicts: [],
    risks: [],
  };
}

/* ------------------------------------------------------------------------ */
/* Triage: apply, diff, classify, validate, analyse                         */
/* ------------------------------------------------------------------------ */

/** Lets whatever else is waiting run between two long steps on the main thread (see MAX_EDITS). */
const breathe = () => new Promise<void>((done) => setImmediate(done));

/** `base` is the working draft to check against, when the caller has already read it. */
export async function preview(project: OntologyProject, ops: ChangeOp[], tests: ChangeRequest['tests'], author?: User, base?: OntologyGraph) {
  const before = base ?? (await ontologyStore.working(project));
  const { graph: after, warnings } = applyChangeOps(before, ops, { author: author?.name, date: clock.iso().slice(0, 10) });
  await breathe();
  const diff = diffOntologies(before, after);
  // Edits the rules each find minor can together change what existing classes entail: the reasoner compares both.
  const rules = classifyChange(diff, before, after);
  const classification = entailmentsCanRaise(rules.level) ? withEntailments(rules, await entailmentReasons(before, after, { hierarchy: hierarchyInWorker })) : rules;
  // The request's own tests are marked as such, so readers can tell them from use cases' questions.
  const cqs = [...await competencyTests(project.id), ...(tests ?? []).map((t) => ({ ...t, source: OWN_TEST }))];
  const checked = await validate(after, { cqs, reasoner: 'owl', owlReasoner: reasonInWorker, fair: await fairContext(after.ontologyIRI, project.id), imports: await hostedImportClosure(after), before });
  // Across federations: advisory, except that breaking one the ontology committed to (or not being able to check it) fails the change.
  const federations = await federationImpact(project, after);
  const withFederations: ValidationReport = federations.length
    ? { ...checked, federations, passed: checked.passed && !federations.some((i) => i.committed && (breaks(i) || i.error !== undefined)) }
    : checked;
  // What the ontology's process adds about its imports (governance importChecks); applied again whenever a decision reads it.
  const validation = applyImportRules(withFederations, project.governance?.importChecks);
  return { before, after, diff, classification, validation, warnings };
}

/** Decided requests: their checks stand as stored (for merged and released ones, as checked at the merge). */
const DECIDED: ChangeRequestStatus[] = ['merged', 'released', 'rejected', 'withdrawn'];

/**
 * A request's checks as its ontology's process sees them: an open request's under the import rules as they are now
 * (they may have changed since the check), a decided one's as they were.
 */
export function validationUnderPolicy(cr: Pick<ChangeRequest, 'status' | 'validation'>, policy: OntologyProject['governance'] | undefined): ValidationReport | undefined {
  if (!cr.validation) return undefined;
  return DECIDED.includes(cr.status) ? cr.validation : applyImportRules(cr.validation, policy?.importChecks);
}

/** Whether an open request's stored checks pass under the process as it is now. */
function validationPassed(cr: Pick<ChangeRequest, 'status' | 'validation'>, policy: OntologyProject['governance'] | undefined) {
  return !!validationUnderPolicy(cr, policy)?.passed;
}

/**
 * Whether an open request's last check found that its edits can't be applied to the working draft, or couldn't finish,
 * so what it would do isn't known. Such a request never merges, even where the policy doesn't require validation.
 */
const UNCHECKED_CODES = ['change-not-applicable', 'triage-failed'];
const couldNotCheck = (cr: Pick<ChangeRequest, 'status' | 'validation'>) =>
  DECIDED.includes(cr.status) ? undefined : cr.validation?.lint.find((i) => UNCHECKED_CODES.includes(i.code))?.message;

/**
 * Classifies and validates a request against the current working draft. It
 * computes on a snapshot and then, holding the lock, writes only its own
 * results onto the latest stored request, so a status change made meanwhile (a withdrawal, a merge) is kept;
 * if the edits themselves changed meanwhile, its now-stale results are dropped.
 */
export async function triage(cr: ChangeRequest, opts: { analyse?: boolean } = {}): Promise<ChangeRequest> {
  // The draft can keep moving while a check runs: the request is checked again, and the last time holding the lock (see triageOnce).
  for (let attempt = 1; ; attempt++) {
    const out = await triageOnce(cr, opts, attempt >= TRIAGE_TRIES);
    if (!out.again) return out.cr;
    cr = out.cr;
  }
}

/** How many times triage checks a request again because the draft moved while it was checking. */
const TRIAGE_TRIES = 3;

/** A validation report for a check that didn't happen: it claims nothing, and doesn't pass. */
function uncheckedValidation(code: string, message: string): ValidationReport {
  return {
    lint: [{ severity: 'error', code, message }],
    fair: { score: 0, checks: [], byPrinciple: { F: { passed: 0, total: 0, score: 0 }, A: { passed: 0, total: 0, score: 0 }, I: { passed: 0, total: 0, score: 0 }, R: { passed: 0, total: 0, score: 0 } } },
    // Nothing was checked, so nothing is claimed: a "consistent" here was read as a real verdict.
    reasoner: {
      engine: 'none',
      available: false,
      checked: 'none',
      consistent: false,
      unsatisfiable: [],
      inferredSubClassOf: [],
      explanation: 'The change could not be validated, so the ontology was not checked.',
      durationMs: 0,
    },
    competencyQuestions: [],
    passed: false,
  };
}

/**
 * The working draft and the commit it is, for a check. Read as the commit, then the draft, then the commit again: if
 * the draft moved during the read, it is read again. If it never holds still, the earlier commit is named, so the
 * results are never taken to describe a later draft than they do.
 */
async function readDraft(project: OntologyProject): Promise<{ graph: OntologyGraph; head: string }> {
  for (let attempt = 1; ; attempt++) {
    const head = await ontologyStore.head(project);
    const graph = await ontologyStore.working(project);
    if ((await ontologyStore.head(project)) === head || attempt >= TRIAGE_TRIES) return { graph, head };
  }
}

/**
 * One check. Results are written only if they describe the draft as it is when they are written. If the draft moved
 * meanwhile, results a newer check stored for the current draft stand; otherwise the request is checked again
 * (`again`). The last try holds the ontology's lock throughout, so the draft (which only changes under that lock:
 * merges and releases) can't move while it runs; it skips the AI analysis, so the lock is never held for an LLM call.
 * Merges and edits wait for it (up to the lock's wait time), which only happens when two tries in a row saw the draft move.
 */
function triageOnce(cr: ChangeRequest, opts: { analyse?: boolean }, lastTry: boolean): Promise<{ cr: ChangeRequest; again?: boolean }> {
  return lastTry ? withOntologyLocks(cr.ontologyId, () => checkAndWrite(cr, { ...opts, analyse: false }, true)) : checkAndWrite(cr, opts, false);
}

async function checkAndWrite(cr: ChangeRequest, opts: { analyse?: boolean }, lastTry: boolean): Promise<{ cr: ChangeRequest; again?: boolean }> {
  // Triage works on stored requests only: one never stored (or since discarded) is never written back.
  const stored = await get<ChangeRequest>('changeRequests', cr.id);
  if (!stored) return { cr };
  if (stored.status === 'merged' || stored.status === 'released') return { cr: stored };
  // Which results were stored when this check began: any written after are newer than this check's.
  const seqAtStart = stored.triageSeq ?? 0;
  const project = await getProject(cr.ontologyId);
  const author = await getUser(cr.authorId);
  const opsKey = JSON.stringify(cr.ops);
  let result: Pick<ChangeRequest, 'diff' | 'classification' | 'validation' | 'warnings' | 'kgcl' | 'analysis' | 'overtakenBy'> = {};
  let event: TimelineEvent;
  // The draft this check ran against, read together with it, so a check that then fails still says which draft it
  // failed on. Unknown only if the draft couldn't be read at all.
  let checkedHead: string | undefined;
  let draft: OntologyGraph | undefined;
  try {
    const base = await readDraft(project);
    checkedHead = base.head;
    draft = base.graph;
    const p = await preview(project, cr.ops, cr.tests, author, base.graph);
    result.diff = trimDiff(p.diff);
    // The same edits checked before: differences the reasoner found then stand if it gives no verdict now.
    const earlier = JSON.stringify(stored.ops) === opsKey ? stored.classification : undefined;
    result.classification = withDeclaredLevel(keepEarlierEntailments(earlier, p.classification), cr.declaredLevel);
    result.validation = p.validation;
    result.warnings = [...new Set([...(cr.warnings ?? []), ...p.warnings])];
    result.kgcl = toKGCL(cr.ops, p.after.prefixes);
    result.overtakenBy = p.validation.passed ? undefined : await failedSinceMerge(stored, opsKey, p.validation, base.graph);
    event = ev(
      'triaged',
      `Classified as ${result.classification.level.toUpperCase()} (${result.classification.reasons
        .filter((r) => r.level === result.classification!.level)
        .map((r) => r.rule)
        .slice(0, 3)
        .join(', ')}). Validation ${p.validation.passed ? 'passed' : 'failed'}.`,
    );
    if (opts.analyse !== false && project.governance.automation.autoTriage) result.analysis = await analyse(project, { ...cr, ...result }, p.after);
  } catch (err) {
    const message = err instanceof ChangeOpError ? `Edit ${err.opIndex + 1} cannot be applied: ${err.message.replace(/^op #\d+: /, '')}` : (err as Error).message;
    // Replace both the previous check and any partial results from this attempt.
    result = {
      validation: uncheckedValidation(err instanceof ChangeOpError ? 'change-not-applicable' : 'triage-failed', message),
      diff: undefined, classification: undefined, kgcl: undefined, analysis: undefined,
      overtakenBy: err instanceof ChangeOpError && draft ? await alreadyChanged(stored, cr.ops[err.opIndex], draft) : undefined,
    };
    event = ev('validated', message);
  }
  let again = false;
  const out = await locked(cr, async (latest) => {
    // Once merged, the classification describes the committed edit. Reapplying it would check it against itself.
    if (latest.status === 'merged' || latest.status === 'released' || JSON.stringify(latest.ops) !== opsKey) return latest;
    const now = await ontologyStore.head(project);
    if (checkedHead !== now) {
      // Results a newer check stored for the draft as it is now stand, over a check that couldn't read the draft too.
      // (Only newer ones: a check that fails, at merge time say, still replaces results from before it began.)
      if (latest.triagedHead === now && (checkedHead !== undefined || (latest.triageSeq ?? 0) > seqAtStart)) return latest;
      if (checkedHead !== undefined) {
        // These results describe an older draft: check again. (On the last try the draft can't have moved, as it held
        // the lock; if it somehow did, what is stored is left as it is rather than replaced with older results.)
        again = !lastTry;
        return latest;
      }
    }
    Object.assign(latest, result);
    latest.triagedHead = checkedHead;
    latest.triageSeq = (latest.triageSeq ?? 0) + 1;
    latest.timeline.push(event);
    return await save(latest);
  });
  return { cr: out, again };
}

const mergedAt = (c: ChangeRequest) => c.timeline.findLast((e) => e.type === 'status' && e.message.startsWith('merged'))?.at ?? '';
/** Changes merged into this one's ontology since a time, the latest first. */
const mergedSince = async (cr: ChangeRequest, since: string) =>
  (await listCRs(cr.ontologyId)).filter((c) => c.id !== cr.id && ['merged', 'released'].includes(c.status) && mergedAt(c) >= since).sort((a, b) => mergedAt(b).localeCompare(mergedAt(a)));

/** Every term an edit names: the one it is about first, then any other. */
function termsNamed(op: ChangeOp, g: OntologyGraph): Set<string> {
  const out = new Set<string>();
  const visit = (x: unknown) => {
    if (typeof x === 'string') {
      if (/^\S+:\S+$/.test(x)) out.add(expandIRI(x, g.prefixes));
    } else if (x && typeof x === 'object') Object.values(x).forEach(visit);
  };
  const { localName, newLocalName, iri, ...rest } = op as unknown as Record<string, unknown>;
  for (const name of [localName, newLocalName]) if (typeof name === 'string') out.add(`${g.namespace}${name}`);
  visit(iri);
  visit(rest);
  return out;
}

/** The latest of these changes to have touched one of the terms, and which ones (by name). */
function touching(changes: ChangeRequest[], terms: Set<string>): ChangeRequest['overtakenBy'] {
  for (const iri of terms)
    for (const c of changes) {
      const t = c.diff?.terms.find((x) => x.iri === iri);
      if (t) return { id: c.id, number: c.number, terms: [t.label ?? iri.replace(/^.*[#/]/, '')] };
    }
  return undefined;
}

/** Whether an edit can't be applied because of a change that merged since this one was written. */
async function alreadyChanged(cr: ChangeRequest, op: ChangeOp, draft: OntologyGraph): Promise<ChangeRequest['overtakenBy']> {
  // Its edits date from the change it proposes again, if it does.
  const wrote = cr.proposesAgain ? await get<ChangeRequest>('changeRequests', cr.proposesAgain.id) : undefined;
  return touching(await mergedSince(cr, (wrote ?? cr).createdAt), termsNamed(op, draft));
}

/** When checks that passed fail on the same edits, the change that merged in between: one on the same terms, or the only one. */
async function failedSinceMerge(stored: ChangeRequest, opsKey: string, now: ValidationReport, draft: OntologyGraph): Promise<ChangeRequest['overtakenBy']> {
  if (JSON.stringify(stored.ops) !== opsKey) return undefined;
  if (!stored.validation?.passed) return stored.overtakenBy;
  const since = stored.timeline.findLast((e) => e.type === 'triaged')?.at;
  if (!since) return undefined;
  const merged = await mergedSince(stored, since);
  const same = touching(merged, new Set(stored.ops.flatMap((op) => [...termsNamed(op, draft)])));
  // A question or a federation can start to fail for reasons of its own, so only a fault in the ontology is put down to a lone merge.
  const fault = now.lint.some((i) => i.severity === 'error') || !now.reasoner.consistent || now.reasoner.unsatisfiable.length > 0;
  return same ?? (merged.length === 1 && fault ? { id: merged[0].id, number: merged[0].number, terms: [] } : undefined);
}

function trimDiff(d: ChangeRequest['diff']) {
  if (!d) return d;
  return { ...d, addedNTriples: d.addedNTriples.slice(0, 400), removedNTriples: d.removedNTriples.slice(0, 400) };
}

async function analyse(project: OntologyProject, cr: ChangeRequest, after: OntologyGraph): Promise<AiAnalysis> {
  const c = (iri: string) => compactIRI(iri, after.prefixes);
  const v = cr.validation!;
  const lintErrors = v.lint.filter((i) => i.severity === 'error');
  const { value } = await llm.json({
    task: 'triage',
    system: `${TRIAGE}\n\n${UNTRUSTED_TEXT}`,
    schema: AnalysisSchema,
    effort: 'medium',
    messages: [
      {
        role: 'user',
        content: `${requestText(cr)}\n\nEdits:\n${cr.ops.map((o) => `- ${describeOp(o, c)}`).join('\n')}\n\nRule-based classification: ${cr.classification?.level}\n${cr.classification?.reasons.map((r) => `- [${r.level}] ${r.rule}: ${r.message}`).join('\n')}\n\nValidation: ${v.passed ? 'passed' : 'FAILED'}; reasoner consistent=${v.reasoner.engine === 'none' ? 'unknown (nothing could be checked)' : v.reasoner.consistent}${v.reasoner.available ? '' : ' (no OWL verdict)'}, unsatisfiable=${v.reasoner.unsatisfiable.map(c).join(', ') || 'none'}; lint errors: ${lintErrors.map((i) => i.message).join('; ') || 'none'}; FAIR ${Math.round(v.fair.score * 100)}%.\n\nOntology after the change:\n${ontologyDigest(after, 250, FEW_NAMED_CHARS)}`,
      },
    ],
    fallback: () => fallbackAnalysis(cr, c),
  });
  return { ...cr.analysis, ...value, summary: value.summary || cr.analysis?.summary || '' };
}

function fallbackAnalysis(cr: ChangeRequest, c: (iri: string) => string) {
  const level = cr.classification?.level ?? 'minor';
  const v = cr.validation;
  const risks: string[] = [];
  if (level === 'major') risks.push('This is a breaking change: existing data or queries may stop working or give different answers. Consider deprecating instead, and ship migration notes.');
  if (v?.reasoner.engine === 'none') risks.push('No consistency check could finish, so it is not known whether the ontology stays consistent.');
  else if (v && !v.reasoner.consistent) risks.push('The ontology would become logically inconsistent.');
  if (v?.reasoner.unsatisfiable.length) risks.push(`Unsatisfiable classes: ${v.reasoner.unsatisfiable.map(c).join(', ')}.`);
  for (const i of v?.lint.filter((x) => x.severity === 'error').slice(0, 3) ?? []) risks.push(i.message);
  return {
    summary: cr.ops.map((o) => describeOp(o, c)).join(' ') || 'No edits yet.',
    recommendation: (v?.passed ? 'change-ontology' : 'needs-discussion') as AiAnalysis['recommendation'] & string,
    existingTerms: [] as string[],
    rationale: v?.passed
      ? `The edits apply cleanly, keep the ontology consistent and pass the strict modelling checks. The rule-based classification is ${level}.`
      : 'The edits do not yet pass validation; see the validation panel for what to fix.',
    risks,
    suggestedLevel: level,
  };
}

/* ------------------------------------------------------------------------ */
/* Lifecycle                                                                 */
/* ------------------------------------------------------------------------ */

export const reviewsFor = async (crId: string) => await list<Review>('reviews', crId);
export const votesFor = async (subjectId: string) => await list<Vote>('votes', subjectId);

const roundOf = (cr: ChangeRequest) => cr.round ?? 1;
const editsVersionOf = (cr: ChangeRequest) => cr.editsVersion ?? 1;
/** Reviews and votes stored before rounds existed are placed by time: current if given since the edits last changed, otherwise earlier. */
const legacy = (cr: ChangeRequest, at: string) => (at >= (cr.opsUpdatedAt ?? cr.createdAt) ? 1 : 0);
const reviewRound = (cr: ChangeRequest, r: Review) => r.round ?? legacy(cr, r.at);
const voteVersion = (cr: ChangeRequest, v: Vote) => v.editsVersion ?? legacy(cr, v.at);

/** A change request's reviews and votes, with which of them count now. */
export async function roundState(cr: ChangeRequest) {
  const round = roundOf(cr);
  const reviews = await reviewsFor(cr.id);
  const { counted, stale } = reviewsInRound(reviews, round, (r) => reviewRound(cr, r));
  const votes = await votesFor(cr.id);
  // Votes are on the edits: a resubmission of the same edits keeps the ballot, new edits ask again, and a "no" stands.
  const { counted: currentVotes, stale: staleVotes } = votesOnEdits(votes, editsVersionOf(cr), (v) => voteVersion(cr, v));
  return { round, reviews, counted, stale, votes, currentVotes, staleVotes };
}

/** Whether this person's review or vote counts now; someone whose review is from an earlier round is asked again. */
export const hasCurrentReview = async (cr: ChangeRequest, userId: string) => (await roundState(cr)).counted.some((r) => r.userId === userId);
/** Whether this person has said anything in the current round, a comment included (so they aren't asked twice). */
export const hasRespondedThisRound = async (cr: ChangeRequest, userId: string) =>
  (await hasCurrentReview(cr, userId)) || (await reviewsFor(cr.id)).some((r) => r.userId === userId && reviewRound(cr, r) === roundOf(cr));
/** Whether this person has voted on the current edits. A "no" on earlier edits still counts, but its voter is asked to look again. */
export const hasVotedOnTheseEdits = async (cr: ChangeRequest, userId: string) =>
  (await votesFor(cr.id)).some((v) => v.userId === userId && voteVersion(cr, v) === editsVersionOf(cr));

/** Decisions name the round they were made on: one made on a version that has since changed is refused, so nobody approves edits they haven't seen. */
function checkRound(cr: ChangeRequest, expectedRound: number | undefined) {
  if (expectedRound !== undefined && expectedRound !== roundOf(cr))
    throw new HttpError(409, `This request has changed since you opened it (it was resubmitted or its edits changed). Look at the latest version and decide again.`);
}

/** The next place in this request's order of decisions (call holding the lock: the request is saved with it). */
function nextSeq(cr: ChangeRequest) {
  cr.decisionSeq = (cr.decisionSeq ?? 0) + 1;
  return cr.decisionSeq;
}

/** Whether a review or vote was given on the request as it is now: in its current round (a review) or on its current edits (a vote). */
export const sayIsCurrent = (cr: ChangeRequest, x: Review | Vote) => ('decision' in x ? reviewRound(cr, x) === roundOf(cr) : voteVersion(cr, x) === editsVersionOf(cr));

/**
 * People whose own review or vote (not autopilot's) counts now: a review in the current round or an
 * objection that stands, a vote on the current edits or a "no" that stands (see reviewsInRound and
 * votesOnEdits). Autopilot doesn't speak for them.
 */
export async function peopleWhoSpoke(cr: ChangeRequest): Promise<Set<string>> {
  const own = <T extends Review | Vote>(xs: T[]) => xs.filter((x) => !x.autopilot && !x.withdrawnAt);
  const reviews = reviewsInRound(own(await reviewsFor(cr.id)), roundOf(cr), (r) => reviewRound(cr, r)).counted;
  const votes = votesOnEdits(own(await votesFor(cr.id)), editsVersionOf(cr), (v) => voteVersion(cr, v)).counted;
  return new Set([...reviews, ...votes].map((x) => x.userId));
}

/**
 * Each person's say, as governance counts it. What a person said themselves always wins over
 * autopilot, whichever came later: if their own review or vote counts now, nothing autopilot did
 * (in force, withdrawn or no longer standing) can hide it. Only someone whose own say doesn't count
 * now is represented by autopilot, by its latest say, if that was given on the request as it is now,
 * is not withdrawn and still stands (see autopilotStands); otherwise they have no say, and an older
 * one never comes back into force.
 */
async function effectiveSay<T extends Review | Vote>(cr: ChangeRequest, items: T[], counted: (own: T[]) => T[], revision: () => Promise<string>, spoke: Set<string>): Promise<T[]> {
  // A person's own is withdrawn only when they leave as a simulated member (retireSimulatedMembers).
  const out = counted(items.filter((x) => !x.autopilot && !x.withdrawnAt));
  const latestAuto = new Map<string, T>();
  for (const x of items.filter((y) => y.autopilot && !('decision' in y && y.decision === 'comment')).sort(decisionOrder)) latestAuto.set(x.userId, x);
  for (const [userId, x] of latestAuto)
    if (!spoke.has(userId) && !x.withdrawnAt && sayIsCurrent(cr, x) && (await autopilotStands(x, cr, await revision(), spoke))) out.push(x);
  return out;
}

export async function governanceFor(cr: ChangeRequest, opts: { status?: ChangeRequest['status']; voteClosed?: boolean; nameOf?: (userId: string) => string | undefined } = {}) {
  const project = await getProject(cr.ontologyId);
  const { round, reviews, votes } = await roundState(cr);
  // Only autopilot's says depend on the change's revision, so it is worked out only if there are any.
  let rev: string | undefined;
  const revision = async () => (rev ??= await revisionOf(cr, project));
  const spoke = [...reviews, ...votes].some((x) => x.autopilot) ? await peopleWhoSpoke(cr) : new Set<string>();
  const counted = await effectiveSay(cr, reviews, (own) => reviewsInRound(own, round, (r) => reviewRound(cr, r)).counted, revision, spoke);
  const currentVotes = await effectiveSay(cr, votes, (own) => votesOnEdits(own, editsVersionOf(cr), (v) => voteVersion(cr, v)).counted, revision, spoke);
  return evaluate({
    policy: policyForChange(project.governance, cr),
    level: cr.classification?.level ?? 'minor',
    kind: 'change',
    status: opts.status ?? cr.status,
    statusSince: cr.statusSince,
    reviewStartedAt: cr.reviewStartedAt ?? cr.statusSince,
    authorId: cr.authorId,
    reviews: counted,
    votes: currentVotes,
    members: await members(cr.ontologyId),
    validationOk: validationPassed(cr, project.governance),
    validationProblems: validationUnderPolicy(cr, project.governance)?.processFailures,
    checksPassed: validationUnderPolicy(cr, project.governance)?.checksPassed,
    couldNotCheck: couldNotCheck(cr),
    noEdits: !cr.ops.length,
    overtakenBy: cr.overtakenBy,
    nameOf: opts.nameOf,
    now: nowFor(cr.ontologyId),
    voteClosed: opts.voteClosed,
    // A "no" standing from earlier edits, or autopilot's vote, can't settle the vote early: the voter hasn't been asked about these edits, or autopilot may take it back.
    provisionalVoteIds: currentVotes.filter((v) => v.autopilot || voteVersion(cr, v) !== editsVersionOf(cr)).map((v) => v.id),
    coAuthorIds: cr.revisedBy,
    independentConfirmation: needsConfirmation(cr)
      ? 'A definition was reworded, so someone other than the author must confirm it still means the same thing.'
      : undefined,
  });
}

/** The evaluation that decided a change, to keep with it: a policy or members that change later don't rewrite it. */
const recorded = (g: GovernanceEvaluation): GovernanceEvaluation => ({ ...g, ...(g.vote && { vote: { ...g.vote, open: false } }) });

/** A decided change shows the evaluation recorded then; one still open is evaluated live, as is one from before there was a record. */
async function decisionOn(cr: ChangeRequest): Promise<Pick<ChangeRequestDetail, 'governance' | 'approvalSource'>> {
  if (!DECIDED.includes(cr.status)) return { governance: await governanceFor(cr), approvalSource: 'live' };
  return cr.approval ? { governance: cr.approval, approvalSource: 'recorded' } : { governance: await governanceFor(cr), approvalSource: 'current-policy' };
}

/** Names for whoever a record mentions who has no role here now: the member list, which names everyone else, has lost them. */
export async function formerMembers(ontologyId: string, ids: (string | undefined)[], viewer?: User): Promise<Record<string, FormerMember> | undefined> {
  if (!viewer) return undefined;
  const here = new Set((await members(ontologyId)).map((m) => m.userId));
  const out: Record<string, FormerMember> = {};
  for (const id of new Set(ids)) {
    const u = id && !here.has(id) ? await getUser(id) : undefined;
    if (u) out[u.id] = { name: u.name, avatarUrl: u.avatarUrl, simulated: u.simulated };
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Does an approved request still meet the rule that approved it? Approvals and votes can be
 * withdrawn (by autopilot, when an app's CI fails) or lapse between approval and merge.
 */
export async function approvalHolds(cr: ChangeRequest): Promise<{ ok: boolean; reason?: string }> {
  if (cr.status !== 'approved' || !cr.approvedFrom) return { ok: true };
  const g = await governanceFor(cr, { status: cr.approvedFrom, voteClosed: cr.approvedFrom === 'voting' });
  return g.outcome === 'approved' ? { ok: true } : { ok: false, reason: g.unmet[0] ?? g.next };
}

type Governed = Awaited<ReturnType<typeof governanceFor>>;

/**
 * A change held before merging, until an editor approves what it publishes, is still an approved change: this is its
 * evaluation at the stage that approved it. Its status says "needs work", which is only how it is stored.
 */
async function whileHeld(cr: ChangeRequest, nameOf?: (userId: string) => string | undefined): Promise<Governed | undefined> {
  if (cr.status !== 'needs-work' || !cr.heldForPublication) return undefined;
  const from = cr.approvedFrom ?? (cr.approvedAs?.voted ? 'voting' : 'review');
  return governanceFor(cr, { status: from, voteClosed: from === 'voting', nameOf });
}

/** Whether only that approval is missing: whatever else could stop it still can (a request for changes, a veto, failing checks). */
const heldAndApproved = async (cr: ChangeRequest) => (await whileHeld(cr))?.outcome === 'approved' && (await sourcesPublic(cr));

/**
 * Send an approved request back to the stage that approved it because the approval no longer
 * holds. A review keeps its original review period; a vote reopens for a new voting period.
 */
async function revokeApproval(cr: ChangeRequest, reason?: string) {
  const back = cr.approvedFrom ?? 'review';
  const startedAt = cr.reviewStartedAt;
  await setStatus(cr, back, `${back === 'voting' ? 'vote reopened' : 'back in review'}: the approval no longer holds${reason ? ` (${reason})` : ''}`);
  if (startedAt) cr.reviewStartedAt = startedAt;
  cr.approvedFrom = undefined;
  cr.approvedAs = undefined;
  await logActivity({ ontologyId: cr.ontologyId, type: `cr.${back}`, message: `#${cr.number} ${cr.title} → ${back} again (the approval no longer holds)`, link: `/o/${cr.ontologyId}/changes/${cr.id}` });
}

const PUBLISH_STEP = 'It was drafted from use cases, so an editor approves exactly what it publishes before it merges.';

/** What a change waits for, for its page: who is awaited by name, and the steps governance's rules don't know about. */
async function awaited(cr: ChangeRequest, hold: string | undefined): Promise<Pick<ChangeRequestDetail, 'governance' | 'approvalSource' | 'awaitingPublication'>> {
  if (DECIDED.includes(cr.status)) return decisionOn(cr);
  const approvalSource = 'live';
  const people = await members(cr.ontologyId);
  const names = new Map(await Promise.all(people.map(async (m) => [m.userId, (await getUser(m.userId))?.name] as const)));
  const nameOf = (id: string) => names.get(id);
  const { governance: policy } = await getProject(cr.ontologyId);
  /** Whoever can edit, by name when they are few. */
  const editors = () => {
    const held = people.filter((m) => m.roles.some((x) => ['editor', 'steward', 'owner'].includes(x))).map((m) => nameOf(m.userId));
    const who = held.length && held.length <= 3 && held.every(Boolean) ? (held as string[]) : (['editor', 'steward', 'owner'] as const).map((x) => policyRoleWord(policy, x));
    return new Intl.ListFormat('en-GB', { type: 'disjunction' }).format(who);
  };
  const held = await whileHeld(cr, nameOf);
  if (held?.outcome === 'approved' && (await sourcesPublic(cr)))
    return { approvalSource, governance: { ...held, unmet: [PUBLISH_STEP], next: `Approved. Waiting for ${editors()} to approve exactly what it publishes.` }, awaitingPublication: true };
  const g = await governanceFor(cr, { nameOf });
  if (cr.status === 'approved') return { approvalSource, governance: { ...g, next: hold ? 'Approved. It can merge once the release vote is over.' : g.rule.autoMerge ? 'Approved. It will merge by itself.' : `Approved. Waiting for ${editors()} to merge it.` } };
  // Every merge checks open changes again, so an approval of what it publishes on an older draft is no longer good.
  const cleared = !!cr.privacyCleared && (!cr.privacyCleared.base || cr.privacyCleared.base === cr.triagedHead);
  return { approvalSource, governance: needsPublicationApproval(cr) && !cleared && cr.ops.length ? { ...g, unmet: [...g.unmet, PUBLISH_STEP] } : g };
}

export async function detail(cr: ChangeRequest, viewer?: User): Promise<ChangeRequestDetail> {
  const { round, reviews, stale, votes, staleVotes } = await roundState(cr);
  const hold = cr.status === 'approved' ? await mergeHold(cr.ontologyId) : undefined;
  const again = await proposedAgain(cr);
  return {
    ...cr,
    // Shown as `governance` once it counts.
    approval: undefined,
    round,
    editsVersion: editsVersionOf(cr),
    reviews: reviews.map((r) => ({ ...r, round: reviewRound(cr, r), stale: stale.has(r.id) })),
    votes: votes.map((v) => ({ ...v, editsVersion: voteVersion(cr, v), stale: staleVotes.has(v.id) })),
    people: await formerMembers(cr.ontologyId, [...reviews, ...votes].map((x) => x.userId).concat(cr.timeline.flatMap((e) => e.actorId ?? [])), viewer),
    ...(await awaited(cr, hold)),
    mergeHold: hold,
    ...(again && { proposedAgainAs: { id: again.id, number: again.number } }),
    author: publicUser(await getUser(cr.authorId)),
    appChecks: await checksFor(cr),
    revision: await revisionOf(cr),
  };
}

/** The change that proposes a rejected or withdrawn one again, unless that was withdrawn too. */
const proposedAgain = async (cr: ChangeRequest) =>
  ['rejected', 'withdrawn'].includes(cr.status) ? (await listCRs(cr.ontologyId)).find((c) => c.proposesAgain?.id === cr.id && c.status !== 'withdrawn') : undefined;

/**
 * Copies a rejected or withdrawn change's edits into a new draft that names it. Nothing said about the old one counts on
 * the new one, and whoever wrote the edits still can't sign them off. Edits that no longer apply are kept, and the draft
 * says which (its check runs as for any new request), so they can be changed rather than lost.
 */
export async function proposeAgain(cr: ChangeRequest, actor: User): Promise<ChangeRequest> {
  if (cr.authorId !== actor.id) await requireRole(cr.ontologyId, actor, ['editor', 'steward', 'owner'], 'propose someone else’s change again');
  if (await crWithheld(cr, actor)) throw new HttpError(404, 'No such change request');
  if (!['rejected', 'withdrawn'].includes(cr.status)) throw new HttpError(409, 'Only a rejected or withdrawn change can be proposed again');
  if (!cr.ops.length) throw new HttpError(409, 'It has no edits to propose again');
  const cited = cr.useCaseIds ?? [];
  // Where it came from still decides who may see it and whether what it publishes needs approving. A fork makes its own
  // proposals, and a report from the public page is only opened once, so neither is claimed again.
  const origin: ChangeRequestOrigin = cr.origin.type === 'fork' ? { type: 'direct' } : cr.origin.type === 'public-report' ? { type: 'public-report', termIri: cr.origin.termIri, version: cr.origin.version } : cr.origin;
  return createChangeRequest(await getProject(cr.ontologyId), actor, {
    title: cr.title,
    description: cr.description,
    kind: cr.kind,
    origin,
    ops: cr.ops,
    tests: cr.tests,
    warnings: cr.warnings,
    aiDrafting: cr.aiDrafting,
    declaredLevel: cr.declaredLevel,
    again: { of: { id: cr.id, number: cr.number }, writers: [...new Set([cr.authorId, ...(cr.revisedBy ?? [])])].filter((id) => id !== actor.id) },
    commit: (draft, store) =>
      withConsentLock(cr.ontologyId, async () => {
        if (!(await sourcesPublic(cr))) throw new HttpError(409, SOURCE_GONE);
        await store();
        if (cited.length) await linkChangeRequest(draft, cited, actor);
      }),
    atSave: async () => {
      const already = await proposedAgain(cr);
      if (already) throw new HttpError(409, `#${already.number} already proposes these edits again.`);
    },
  });
}

/** Closes a report, or a request nobody has added edits to, with an answer: there is nothing to approve or merge. */
export function closeWithAnswer(cr: ChangeRequest, actor: User, answer: string) {
  return locked(cr, async (c) => {
    if (c.authorId !== actor.id) await requireRole(c.ontologyId, actor, ['editor', 'steward', 'owner'], 'close this with an answer');
    await mayTakePart(await getProject(c.ontologyId), actor);
    if (DECIDED.includes(c.status)) throw new HttpError(409, `This request is already ${c.status}`);
    if (c.ops.length && !isReport(c)) throw new HttpError(409, 'It proposes edits, so it is approved, rejected or withdrawn. Only a report, or a request with no edits, can be closed with an answer.');
    // Edits people are deciding on aren't an editor's to end: that is withdrawing someone else's change.
    if (c.ops.length && c.authorId !== actor.id && (c.heldForPublication || !['draft', 'triage', 'needs-work'].includes(c.status)))
      await requireRole(c.ontologyId, actor, ['steward', 'owner'], 'close someone else’s change while it is being decided');
    c.approval ??= recorded(await governanceFor(c));
    const at = clock.iso();
    c.closedWith = { by: actor.id, at, answer };
    // Kept as a comment, so it reads as part of the discussion, and its author is told someone answered.
    const said: Review = { id: newId('rev'), changeRequestId: c.id, userId: actor.id, roles: await rolesFor(c.ontologyId, actor.id), decision: 'comment', comment: answer, at, round: roundOf(c), seq: nextSeq(c) };
    c.timeline.push(ev('comment', `answered and closed it: “${answer}”`, actor.id));
    await setStatus(c, 'withdrawn', 'closed this with an answer', actor.id);
    await transaction(async () => {
      await put('reviews', said, c.id);
      await save(c);
    });
    await logActivity({ ontologyId: c.ontologyId, actorId: actor.id, type: 'cr.closed', message: `answered and closed #${c.number} ${c.title}`, link: `/o/${c.ontologyId}/changes/${c.id}` });
    return c;
  });
}

export async function submit(cr: ChangeRequest, actor: User) {
  const check = async (c: ChangeRequest) => {
    if (c.authorId !== actor.id && !(await rolesFor(c.ontologyId, actor.id)).some((r) => ['steward', 'editor', 'owner'].includes(r)))
      throw new HttpError(403, 'Only the author or an editor can submit this');
    await refuseArchived(c.ontologyId);
    await mayTakePart(await getProject(c.ontologyId), actor);
    if (!['draft', 'needs-work'].includes(c.status)) throw new HttpError(409, `Cannot submit a request that is ${c.status}`);
    if (!c.ops.length) throw new HttpError(409, 'It has no edits, so there is nothing to approve. Add edits first, or close it with an answer.');
    // Submitting it again would throw away the approvals it already has.
    if (await heldAndApproved(c)) throw new HttpError(409, 'It is already approved. An editor needs to approve exactly what it publishes, and then it merges.');
    if (!await sourcesPublic(c)) throw new HttpError(409, SOURCE_GONE);
  };
  await check(cr);
  return withTriageBudget(actor, async () => {
    // Classify against the draft as it is now, not as it was when the request was written.
    await triage(cr);
    const after = await locked(cr, async (c) => {
      await check(c);
      if (c.status === 'needs-work') {
        // A new round: approvals and requests for changes on the version that was sent back stop
        // counting and reviewers are asked again, so nothing merges on them. Objections stand, and
        // votes stay with the edits they were cast on.
        c.round = roundOf(c) + 1;
        const objections = (await roundState(c)).counted.filter((r) => r.decision === 'object' && !r.withdrawnAt).length;
        c.timeline.push(
          ev('status', `resubmitted: earlier approvals and requests for changes no longer count, and reviewers are asked to review again${objections ? ` (${objections === 1 ? 'an objection stands' : `${objections} objections stand`} until withdrawn)` : ''}`, actor.id),
        );
        await setStatus(c, 'review', 'resubmitted for review', actor.id);
      } else await setStatus(c, 'review', 'submitted for review', actor.id);
      // Concord drafted it without being asked, so whoever puts it forward takes it on as a writer: like the person who
      // clicks "Draft changes", their own approval doesn't count as someone else's.
      if (c.authorId === CONCORD_DRAFTER_ID && !(c.revisedBy ?? []).includes(actor.id)) c.revisedBy = [...(c.revisedBy ?? []), actor.id];
      await save(c);
      return advanceNow(c, actor);
    });
    if (after.status !== 'review') return after;
    // Apps connected through GitHub get a run started for this version of the change.
    nudgeRunsSoon(after.ontologyId);
    // Connected apps may already have results for this version of the change.
    await onStatusChanged(after);
    return refresh(after);
  });
}

interface EditsPatch {
  title?: string;
  description?: string;
  ops?: ChangeOp[];
  /** The edits the caller loaded; optional for existing API clients. */
  basis?: string;
}

/** Identifies the edits a revision started from, to tell whether someone changed them meanwhile. */
const editsBasis = (cr: ChangeRequest) => `${cr.opsUpdatedAt ?? cr.createdAt} ${JSON.stringify(cr.ops)}`;

/**
 * `aiDrafting`, for callers that propose edits a model drafted elsewhere (a fork): replaces what is recorded. `ai`, for
 * edits a connected agent sent: added to what is recorded. `check` runs on the latest copy, under the lock the edit is
 * stored with, and refuses it by throwing.
 */
interface InternalPatch {
  aiDrafting?: ChangeRequest['aiDrafting'] | null;
  ai?: ChangeRequest['aiDrafting'];
  note?: string;
  check?: (c: ChangeRequest) => void | Promise<void>;
}
export async function updateOps(cr: ChangeRequest, actor: User, patch: EditsPatch, internal: InternalPatch = {}) {
  const { title, description, ops, basis } = patch;
  if (basis !== undefined && typeof basis !== 'string') throw new HttpError(400, 'basis must be a string');
  checkEditCount(ops);
  await canEdit(cr, actor);
  return withTriageBudget(actor, () => updateOpsNow(cr, actor, { title, description, ops, basis, ai: internal.ai, note: internal.note, check: internal.check, ...('aiDrafting' in internal ? { aiSet: internal.aiDrafting } : {}) }));
}

async function canEdit(cr: ChangeRequest, actor: User) {
  if (cr.authorId !== actor.id) await requireRole(cr.ontologyId, actor, ['editor', 'steward', 'owner'], 'edit this change request');
  // Being its author isn't enough for a simulated member who has left: anyone can act as them.
  await mayTakePart(await getProject(cr.ontologyId), actor);
  if (['merged', 'released', 'rejected', 'withdrawn'].includes(cr.status)) throw new HttpError(409, `Cannot edit a ${cr.status} request`);
}

async function updateOpsNow(
  cr: ChangeRequest,
  actor: User,
  patch: EditsPatch & { tests?: ChangeRequest['tests']; warnings?: string[]; note?: string; ai?: ChangeRequest['aiDrafting']; aiSet?: ChangeRequest['aiDrafting'] | null; check?: InternalPatch['check'] },
) {
  // Every path that replaces the edits (an AI revision included) comes through here.
  checkEditCount(patch.ops);
  await locked(cr, async (c) => {
    await canEdit(c, actor);
    await patch.check?.(c);
    // Checked under the lock the edit is stored with, so a withdrawal during an AI revision counts.
    if (!await sourcesPublic(c)) throw new HttpError(409, SOURCE_GONE);
    // A revision computed from edits someone has since replaced would silently undo their work.
    if (patch.basis !== undefined && editsBasis(c) !== patch.basis)
      throw new HttpError(409, 'Someone changed the edits while they were being revised. Look at the latest edits and try again.');
    if (patch.note) c.timeline.push(ev('ai-analysis', patch.note, actor.id));
    if (patch.tests) c.tests = patch.tests;
    if (patch.warnings) c.warnings = patch.warnings;
    // An approval of what it publishes covers exactly what was approved: a new title or new edits need a new one.
    if ((patch.title && patch.title !== c.title) || patch.ops) c.privacyCleared = undefined;
    if (patch.title) c.title = patch.title;
    if (patch.description !== undefined) c.description = patch.description;
    // Only a change to the edits starts a new round (the same edits again, say from an AI revision that changed
    // nothing, don't). Any difference counts, even one with the same effect: telling those apart means applying
    // both lists, which is slow on large lists and easy to get wrong. New edits cost the request its approvals,
    // never its opposition (votes against and objections stand), so rewriting edits gains an author nothing.
    if (patch.ops && JSON.stringify(patch.ops) !== JSON.stringify(c.ops)) {
      c.ops = patch.ops;
      c.opsUpdatedAt = clock.iso();
      c.round = roundOf(c) + 1;
      c.editsVersion = editsVersionOf(c) + 1;
      // The new edits get a review period of their own.
      c.reviewStartedAt = c.opsUpdatedAt;
      // Whoever writes the edits can't also be the independent reviewer of them.
      if (actor.id !== c.authorId && !(c.revisedBy ?? []).includes(actor.id)) c.revisedBy = [...(c.revisedBy ?? []), actor.id];
      // An AI revision adds a pass to what's disclosed; a person's own edits are recorded beside it, never hiding it.
      c.aiDrafting = 'aiSet' in patch ? patch.aiSet ?? undefined : patch.ai ? addPass(c.aiDrafting, patch.ai) : editedByPerson(c.aiDrafting, actor.id);
      if (!c.aiDrafting) delete c.aiDrafting;
      c.timeline.push(ev('ops-updated', 'updated the proposed edits (earlier approvals and votes for no longer count; votes against and objections stand)', actor.id));
      if (c.status === 'voting' || c.status === 'approved' || c.heldForPublication) await setStatus(c, 'review', 'returned to review after the edits changed', actor.id);
      c.approvedAs = undefined;
    }
    await save(c);
  });
  await triage(cr);
  // New edits on an open change: apps connected through GitHub get a run for them.
  nudgeRunsSoon(cr.ontologyId);
  return advance(cr, actor);
}

/**
 * `expectedRound` is the round the decision was made on (see checkRound); the API requires it for
 * anything but a comment. `stillMeant`, for a say autopilot makes: checked on the latest copy, under
 * the lock, just before writing. Autopilot decides before it gets the lock, and someone may have
 * spoken meanwhile; if it returns false, nothing is written.
 */
export async function addReview(
  cr: ChangeRequest,
  actor: User,
  decision: Review['decision'],
  comment?: string,
  expectedRound?: number,
  autopilot?: AutopilotMark,
  stillMeant?: (c: ChangeRequest) => Promise<boolean>,
) {
  const out = await locked(cr, async (c) => {
    if (stillMeant && !(await stillMeant(c))) return c;
    if (!OPEN.includes(c.status) && decision !== 'comment') throw new HttpError(409, `This request is ${c.status}`);
    const roles = await rolesFor(c.ontologyId, actor.id);
    if (decision !== 'comment' && !roles.length) throw new HttpError(403, 'Only members of this ontology can review it');
    const { governance: policy } = await getProject(c.ontologyId);
    // Whoever wrote the edits can't send them back or object to them (which would let them reset others' reviews): they edit or withdraw instead.
    if ((decision === 'request-changes' || decision === 'object') && [c.authorId, ...(c.revisedBy ?? [])].includes(actor.id))
      throw new HttpError(403, 'You wrote these edits, so you can’t request changes to them or object to them. Edit them, or withdraw the request.');
    if (decision !== 'comment') checkRound(c, expectedRound);
    if (decision === 'approve' && !c.ops.length) throw new HttpError(409, 'It has no edits, so there is nothing to approve. Add edits first, or close it with an answer.');
    // One person's veto ends it for everyone, so the author has to be told why. (A release's veto asks the same.)
    if (decision === 'object' && !comment?.trim() && roles.some((role) => effectiveRule(policyForChange(policy, c), c.classification?.level ?? 'minor', 'change').vetoRoles.includes(role)))
      throw new HttpError(400, 'Your role has a veto here, so your objection rejects this change. Say why: send the reason as "comment".');
    const review: Review = { id: newId('rev'), changeRequestId: c.id, userId: actor.id, roles, decision, comment, at: clock.iso(), round: roundOf(c), seq: nextSeq(c), ...(autopilot && { autopilot }) };
    const verb = { approve: 'approved', 'request-changes': 'requested changes', object: 'objected', comment: 'commented' }[decision];
    c.timeline.push(ev(decision === 'comment' ? 'comment' : 'review', `${verb}${comment ? `: “${comment}”` : ''}`, actor.id));
    // The review only counts if the request it was given on is still the stored one.
    await transaction(async () => {
      await put('reviews', review, c.id);
      await save(c);
    });
    await logActivity({ ontologyId: c.ontologyId, actorId: actor.id, type: `cr.${decision}`, message: `${verb}${autopilot ? ' (autopilot)' : ''} on #${c.number} ${c.title}`, link: `/o/${c.ontologyId}/changes/${c.id}` });
    return advanceNow(c, actor);
  });
  // Their own say replaces anything autopilot said for them, at every stage.
  if (!autopilot && decision !== 'comment') return afterOwnSay(out, actor.id);
  return out;
}

export async function addVote(
  cr: ChangeRequest,
  actor: User,
  choice: Vote['choice'],
  comment?: string,
  expectedRound?: number,
  autopilot?: AutopilotMark,
  stillMeant?: (c: ChangeRequest) => Promise<boolean>,
) {
  const out = await locked(cr, async (c) => {
    if (stillMeant && !(await stillMeant(c))) return c;
    if (c.status !== 'voting') throw new HttpError(409, 'There is no open vote on this request');
    checkRound(c, expectedRound);
    const g = await governanceFor(c);
    const roles = await rolesFor(c.ontologyId, actor.id);
    const at = clock.iso();
    if (g.vote?.closesAt && at >= g.vote.closesAt) throw new HttpError(409, 'The vote on this request has closed');
    if (!g.rule.vote || !canCastVote(roles, g.rule.vote.voterRoles)) {
      const { governance } = await getProject(c.ontologyId);
      const voters = g.rule.vote?.voterRoles.map((role) => policyRoleWord(governance, role)).join(' / ');
      throw new HttpError(403, `Only ${voters || 'voters'} can vote on this`);
    }
    const vote: Vote = { id: newId('vote'), subjectType: 'change-request', subjectId: c.id, userId: actor.id, roles, choice, comment, at, round: roundOf(c), editsVersion: editsVersionOf(c), seq: nextSeq(c), ...(autopilot && { autopilot }) };
    c.timeline.push(ev('vote', `voted ${choice}${comment ? `: “${comment}”` : ''}`, actor.id));
    await transaction(async () => {
      await put('votes', vote, c.id);
      await save(c);
    });
    await logActivity({ ontologyId: c.ontologyId, actorId: actor.id, type: 'cr.vote', message: `voted ${choice}${autopilot ? ' (autopilot)' : ''} on #${c.number} ${c.title}`, link: `/o/${c.ontologyId}/changes/${c.id}` });
    return advanceNow(c, actor);
  });
  if (!autopilot) return afterOwnSay(out, actor.id);
  return out;
}

/** Someone reviewed or voted themselves: withdraw what autopilot said for them on this change. */
async function afterOwnSay(cr: ChangeRequest, userId: string): Promise<ChangeRequest> {
  if (![...(await reviewsFor(cr.id)), ...(await votesFor(cr.id))].some((x) => x.userId === userId && x.autopilot && !x.withdrawnAt)) return cr;
  await applyAutopilot(cr.id, userId);
  return refresh(cr);
}

/**
 * Re-evaluate governance and apply any transition it allows. Safe to call any
 * time. `by` is whoever's action prompted it, whose budget an automatic merge
 * comes out of.
 */
export function advance(cr: ChangeRequest, by?: User): Promise<ChangeRequest> {
  return locked(cr, (c) => advanceNow(c, by));
}

/** Says why, as the page does. The veto's own reason is the objection just before it. */
function rejectedMessage(g: GovernanceEvaluation): string {
  if (g.vetoedBy.length) return 'rejected (vetoed)';
  return `rejected: ${rejectionText(g).replace(/\.$/, '') || 'the vote did not pass'}`;
}

async function advanceNow(cr: ChangeRequest, by?: User): Promise<ChangeRequest> {
  const startStatus = cr.status;
  // A request whose use case is no longer public stops where it is: it can't be approved into the ontology.
  if (OPEN.includes(cr.status) && !await sourcesPublic(cr)) {
    if (cr.status !== 'needs-work') {
      cr.approvedAs = undefined;
      await setStatus(cr, 'needs-work', SOURCE_GONE);
      await save(cr);
    }
    return cr;
  }
  // Approved, and held until an editor approves what it publishes: it stays there unless the approval has gone. Any
  // comment used to send it back through review, which could open its vote a second time.
  const held = await whileHeld(cr);
  if (held?.outcome === 'approved') return await save(cr);
  if (held) {
    if (held.outcome === 'needs-work') {
      cr.heldForPublication = undefined;
      cr.approvedAs = cr.approval = undefined;
      cr.timeline.push(ev('status', `needs work — ${held.unmet[0] ?? ''}`));
    // A veto ends it below. A vote that no longer passes, because someone who voted has left, reopens under its own rules.
    } else if (!held.vetoedBy.length) await revokeApproval(cr, held.unmet[0] ?? held.next);
  }
  for (let i = 0; i < 4; i++) {
    if (!OPEN.includes(cr.status)) break;
    if (cr.status === 'triage') {
      await setStatus(cr, 'review', 'entered review');
      continue;
    }
    // An approval that no longer meets its rule (a say withdrawn, e.g. by autopilot after an app's
    // CI failed) goes back to the stage that gave it.
    if (cr.status === 'approved') {
      const held = await approvalHolds(cr);
      if (!held.ok) {
        await revokeApproval(cr, held.reason);
        continue;
      }
    }
    const g = await governanceFor(cr);
    if (g.outcome === cr.status) break;
    // Approved stays approved (a passed vote isn't reopened) unless something
    // now blocks it: a request for changes, a veto, failed validation, or an
    // objection that sends it to a vote it hasn't had.
    if (cr.status === 'approved' && !await approvalLost(cr, g.outcome)) break;
    if (cr.status === 'needs-work' && g.outcome !== 'rejected') {
      // needs-work only leaves via an explicit resubmit/revision, or once the blockers clear
      if (g.outcome === 'needs-work') break;
      await setStatus(cr, 'review', 'blocking issues resolved; back in review');
      continue;
    }
    const messages: Partial<Record<ChangeRequestStatus, string>> = {
      voting: `vote opened (${g.next})`,
      approved: `approved — ${g.next}`,
      rejected: rejectedMessage(g),
      'needs-work': `needs work — ${g.unmet[0] ?? ''}`,
      review: 'returned to review',
    };
    const voted = cr.status === 'voting';
    // An approval by vote is settled here, though it may merge later: its tally is the one to keep.
    cr.approval = g.outcome === 'rejected' || (voted && g.outcome === 'approved') ? recorded(g) : undefined;
    await setStatus(cr, g.outcome, messages[g.outcome] ?? g.outcome);
    cr.approvedAs = g.outcome === 'approved' ? { level: cr.classification?.level ?? 'minor', confirmation: needsConfirmation(cr), voted } : undefined;
    await logActivity({ ontologyId: cr.ontologyId, type: `cr.${g.outcome}`, message: `#${cr.number} ${cr.title} → ${g.outcome}`, link: `/o/${cr.ontologyId}/changes/${cr.id}` });
  }
  await save(cr);
  if (cr.status !== startStatus && (cr.status === 'review' || cr.status === 'voting')) {
    // Autopilot may approve or vote now, which can move the request on; pick up where it got to.
    await onStatusChanged(cr);
    await refresh(cr);
  }
  if (cr.status === 'approved' && (await governanceFor(cr)).rule.autoMerge) {
    // The governance clock retries deferred merges on the original person's budget.
    const payer = by ?? (cr.autoMergeBy ? await getUser(cr.autoMergeBy) : undefined);
    if (!payer || triageBudgetAvailable(payer)) {
      try {
        return await merge(cr, undefined, payer);
      } catch (err) {
        if (!(err instanceof ReleaseVoteOpen)) throw err;
      }
    }
    if (payer && cr.autoMergeBy !== payer.id) {
      cr.autoMergeBy = payer.id;
      await save(cr);
    }
  }
  return cr;
}

/* ------------------------------------------------------------------------ */
/* Publication approval                                                     */
/* ------------------------------------------------------------------------ */

/**
 * The ontology is published, but use cases may be private, and nothing can
 * reliably spot every name or title in text. So a request drafted from use
 * cases publishes only what a person approved: an editor is shown exactly
 * what merging it would publish (its title and edit list, which also go into
 * the commit and the release notes, and every statement it adds) and approves
 * those exact bytes. Any change afterwards needs a new approval. Name
 * matching only highlights what looks private; it never decides.
 */
export const needsPublicationApproval = (cr: Pick<ChangeRequest, 'origin'>) => cr.origin.type === 'synthesis';

const NT = /^(<[^>]*>|_:\S+) <([^>]*)> (.*) \.$/;
/** A literal's text, for reading; IRIs and blank nodes stay exactly as they are. */
function literalText(object: string): string | undefined {
  const lit = /^"((?:[^"\\]|\\.)*)"/.exec(object);
  return lit ? (JSON.parse(`"${lit[1]}"`) as string) : undefined;
}
/** Stands in for today's date when fingerprinting, so only the dates merging generates (dcterms:created and the like) are left out. */
const DATE_STAND_IN = '0001-01-01';

/**
 * What merging adds to the edits themselves: the date, and where they came from. No author: dcterms:contributor
 * would publish the requester's name on every new term. Where it came from is recorded as generated provenance
 * (dcterms:provenance), apart from sources people state. merge() and the change request's Turtle diff both use it.
 */
export const mergeContext = (project: Pick<OntologyProject, 'slug'>, cr: Pick<ChangeRequest, 'number'>, date: string) => ({ date, provenance: `${project.slug}#${cr.number}` });

/** What merging this request now would publish, worked out exactly as merge() does it. */
async function publicationOf(cr: ChangeRequest, given?: OntologyProject) {
  const project = given ?? (await getProject(cr.ontologyId));
  const { graph: working, head: base } = await ontologyStore.workingAt(project);
  const ctx = (date: string) => mergeContext(project, cr, date);
  const after = applyChangeOps(working, cr.ops, ctx(clock.iso().slice(0, 10))).graph;
  await breathe();
  const added = diffOntologies(working, after).addedNTriples;
  await breathe();
  const kgcl = toKGCL(cr.ops, after.prefixes);
  // The same edits applied with a stand-in date: what's approved doesn't change from one day to the next, but
  // any date someone wrote is part of it. The edits themselves and the draft they apply to are too.
  const again = applyChangeOps(working, cr.ops, ctx(DATE_STAND_IN)).graph;
  await breathe();
  const dated = diffOntologies(working, again).addedNTriples.sort();
  const fingerprint = createHash('sha256').update(JSON.stringify([cr.title, kgcl, dated, cr.ops, base])).digest('base64url');
  return { fingerprint, title: cr.title, kgcl, added, after, base };
}

/** For the editor approving it: what would be published, every statement in full, with what looks private highlighted. */
export async function publicationPreview(cr: ChangeRequest): Promise<Publication> {
  // Drafted from a use case that is no longer shared: what it would publish is no longer anyone's to read.
  if (!await sourcesPublic(cr)) throw new HttpError(409, SOURCE_GONE);
  const p = await publicationOf(cr);
  const secrets = await secretsOf(cr);
  const hint = (text: string) => (secrets ? findSecrets(text, secrets)[0] : undefined);
  const statements = p.added.map((t) => {
    const m = NT.exec(t);
    const st: PublicationStatement = m ? { subject: m[1].replace(/^<|>$/g, ''), predicate: m[2], object: literalText(m[3]) ?? m[3].replace(/^<|>$/g, ''), nt: t } : { subject: '', predicate: '', object: t, nt: t };
    const h = hint(st.object) ?? hint(st.subject) ?? hint(t);
    return h ? { ...st, hint: h } : st;
  });
  const hints: Publication['hints'] = [];
  const t = hint(p.title);
  if (t) hints.push({ where: 'the title', kind: t });
  for (const line of p.kgcl) {
    const k = hint(line);
    if (k) hints.push({ where: `the edit list (${line.slice(0, 60)})`, kind: k });
  }
  return { fingerprint: p.fingerprint, title: p.title, kgcl: p.kgcl, statements, hints };
}

/**
 * An editor approves exactly what they were shown. If the request changed
 * since (its edits, its title, or the draft it merges into), the fingerprint
 * they send no longer matches and nothing is approved.
 */
export async function approvePublication(cr: ChangeRequest, actor: User, fingerprint: unknown): Promise<ChangeRequest> {
  await requireRole(cr.ontologyId, actor, ['editor', 'steward', 'owner'], 'approve what a change request publishes');
  if (!needsPublicationApproval(cr)) throw new HttpError(409, 'This request doesn’t need its publication approved');
  if (typeof fingerprint !== 'string' || !fingerprint) throw new HttpError(400, 'Say which version you reviewed (its fingerprint)');
  // On the latest stored request, holding its ontology's lock like every other change to it.
  const mergeNext = await locked(cr, async (c) => {
    if (c.status !== 'draft' && !OPEN.includes(c.status)) throw new HttpError(409, `This request is ${c.status}`);
    if (!await sourcesPublic(c)) throw new HttpError(409, SOURCE_GONE);
    const p = await publicationOf(c);
    if (p.fingerprint !== fingerprint) throw new HttpError(409, 'This request changed after you reviewed it. Review what it publishes again.');
    c.privacyCleared = { by: actor.id, at: clock.iso(), fingerprint, title: p.title, kgcl: p.kgcl, base: p.base };
    c.timeline.push(ev('comment', 'approved exactly what this request publishes', actor.id));
    const held = c.heldForPublication;
    c.heldForPublication = undefined;
    c.privacyFindings = undefined;
    if (held && c.status === 'needs-work') await setStatus(c, 'approved', 'approved again once its publication was approved', actor.id);
    const resume = !!held && c.status === 'approved';
    if (resume && (await governanceFor(c)).rule.autoMerge) c.autoMergeBy = actor.id;
    await save(c);
    return resume;
  });
  if (!mergeNext) return cr;
  try {
    return await merge(cr, actor);
  } catch (err) {
    // Approval was saved. The response shows the hold even if voting began during validation.
    if (!(err instanceof ReleaseVoteOpen)) throw err;
    return refresh(cr);
  }
}

// A passed ballot awaiting publication still covers a fixed set of changes.
async function mergeHold(ontologyId: string) {
  if ((await getProject(ontologyId)).governance.automation.holdMergesDuringReleaseVote === false) return;
  const vote = (await list<Release>('releases', ontologyId)).find((r) => r.status === 'voting');
  if (vote) return releaseVoteHoldMessage(vote.version);
}

class ReleaseVoteOpen extends HttpError {}

async function checkMergeHold(ontologyId: string) {
  const reason = await mergeHold(ontologyId);
  if (reason) throw new ReleaseVoteOpen(409, reason);
}

/**
 * Merge into the working draft. Re-applies the edits on the current head (a
 * rebase). Merges into one ontology run one at a time (across processes too),
 * so each is checked and applied against the draft the previous one committed,
 * and nothing else can change the request meanwhile. A manual merge comes out
 * of the merger's budget, an automatic one out of `chargeTo`'s.
 */
export async function merge(cr: ChangeRequest, actor: User | undefined, chargeTo: User | undefined = actor): Promise<ChangeRequest> {
  if (actor) await requireRole(cr.ontologyId, actor, ['editor', 'steward', 'owner'], 'merge changes');
  await checkMergeHold(cr.ontologyId); // Before reserving validation budget.
  const run = async () => {
    await withOntologyLocks(cr.ontologyId, async () => mergeNow(await refresh(cr), actor));
    if (cr.status === 'merged') {
      // With the hold off, a merge during a release vote changes what the release would publish. End that ballot
      // now, recording why, rather than whenever the governance clock next looks (it used to stay open until then).
      const vote = (await list<Release>('releases', cr.ontologyId)).find((r) => r.status === 'voting');
      if (vote) await (await import('./releases.js')).advanceRelease(vote);
      // Re-check other open requests against the new head so their diffs stay accurate (no LLM: rule-based only).
      for (const other of (await listCRs(cr.ontologyId)).filter((o) => o.id !== cr.id && ['review', 'voting', 'needs-work'].includes(o.status))) {
        await triage(other, { analyse: false });
      }
      // The working draft moved, so every open change is a new version for connected apps.
      nudgeRunsSoon(cr.ontologyId);
    }
    return cr;
  };
  return chargeTo ? withTriageBudget(chargeTo, run) : run();
}

async function mergeNow(cr: ChangeRequest, actor: User | undefined): Promise<ChangeRequest> {
  if (cr.status !== 'approved') throw new HttpError(409, `Only approved requests can be merged (this one is ${cr.status})`);
  // Checked under the consent lock (see merge), so no use case can be withdrawn between here and the commit.
  if (!await sourcesPublic(cr)) {
    cr.approvedAs = undefined;
    await setStatus(cr, 'needs-work', SOURCE_GONE);
    return await save(cr);
  }
  const project = await getProject(cr.ontologyId);
  const author = await getUser(cr.authorId);
  // Re-check against the draft as it is now, combined with everything merged
  // since this was approved: it must still apply, still pass validation, still
  // have no blocking reviews, and be no bigger a change than it was approved as.
  const opsKey = JSON.stringify(cr.ops);
  const base = await ontologyStore.head(project);
  await triage(cr, { analyse: false });
  if (cr.status !== 'approved' || JSON.stringify(cr.ops) !== opsKey) throw new HttpError(409, 'This request changed while it was being merged, so it was not merged.');
  const { graph: working, head } = await ontologyStore.workingAt(project);
  if (head !== base) throw new HttpError(409, 'The working draft changed while this was being merged, so it was not merged. Try again.');
  // The revision this merge checked: it only lands if nobody has changed the request since.
  const checkedRev = cr.rev;
  const notApplicable = cr.validation?.lint.find((i) => i.code === 'change-not-applicable');
  if (notApplicable) return await draftMovedOn(cr, notApplicable.message);
  const held = await approvalHolds(cr);
  if (!held.ok) return approvalGone(cr, held.reason, actor);
  const blocked = await mergeBlocker(cr);
  if (blocked) {
    cr.approvedAs = undefined;
    cr.approval = blocked.status === 'rejected' ? recorded(await governanceFor(cr)) : undefined;
    await setStatus(cr, blocked.status, blocked.message);
    await save(cr);
    return blocked.status === 'review' ? advanceNow(cr) : cr;
  }
  let p: Awaited<ReturnType<typeof publicationOf>>;
  try {
    p = await publicationOf(cr, project);
  } catch (err) {
    return await draftMovedOn(cr, (err as Error).message);
  }
  if (p.base !== base) throw new HttpError(409, 'The working draft changed while this was being merged, so it was not merged. Try again.');
  // Drafted from use cases: published only as an editor approved it, byte for byte.
  if (needsPublicationApproval(cr) && cr.privacyCleared?.fingerprint !== p.fingerprint) {
    const pv = await publicationPreview(cr);
    cr.privacyFindings = [...pv.hints, ...pv.statements.filter((st) => st.hint).map((st) => ({ where: `${st.predicate} of ${st.subject}`, kind: st.hint! }))];
    cr.heldForPublication = true;
    cr.privacyCleared = undefined;
    await setStatus(cr, 'needs-work', 'held back before merging: it was drafted from use cases, so an editor must approve exactly what it publishes first.');
    return await save(cr);
  }
  // The draft moves, and the request is marked merged, in one transaction, and
  // only if neither the draft nor the request has changed since they were checked,
  // and its approval still holds. App results are written by other requests (and
  // processes) without this lock, in transactions of their own, so the approval is
  // checked again here, where none of them can land in between.
  // Commits are published with the ontology, so they carry no names: the change request records who asked.
  let lost: { reason?: string } | undefined;
  let sourceGone = false;
  try {
    await ontologyStore.commitWorking(project, p.after, `#${cr.number} ${p.title}\n\n${p.kgcl.join('\n')}`, { name: 'Concord' }, base, async (commit) => {
      // Drafting can open a ballot while we validate. Check in the transaction that moves the draft.
      await checkMergeHold(project.id);
      const latest = await refresh(cr);
      if (latest.rev !== checkedRev || latest.status !== 'approved')
        throw new HttpError(409, 'This request changed while it was being merged (it was edited, reviewed or withdrawn), so it was not merged.');
      // Consent, once more where no withdrawal can land in between (it commits in a transaction too): the consent
      // lock is a lease across instances, and one that lapsed must not let this commit from a withdrawn use case.
      if (!(await sourcesPublic(latest))) {
        sourceGone = true;
        throw new HttpError(409, SOURCE_GONE);
      }
      const still = await approvalHolds(latest);
      if (!still.ok) {
        lost = still;
        throw new HttpError(409, 'The approval no longer holds');
      }
      const governance = await governanceFor(latest);
      if (await approvalLost(latest, governance.outcome))
        throw new HttpError(409, 'This request changed while it was being merged (it was edited, reviewed or withdrawn), so it was not merged.');
      // Capture sign-offs before moving the draft invalidates autopilot's revision or membership changes.
      const say = await ownSay(latest, governance.approvedBy);
      latest.approvedAs = {
        ...(latest.approvedAs ?? { level: latest.classification?.level ?? 'minor', confirmation: needsConfirmation(latest) }),
        approvers: await Promise.all(governance.approvedBy.map(async (userId) => ({ userId, name: (await getUser(userId))?.name, ...(say.autopilot.has(userId) ? { autopilot: true as const } : {}) }))),
      };
      // A vote's tally was kept when it closed. Otherwise: the sign-offs that let it merge.
      if (!latest.approval) latest.approval = recorded(await governanceFor(latest, latest.approvedFrom ? { status: latest.approvedFrom, voteClosed: latest.approvedFrom === 'voting' } : {}));
      latest.aiDisclosure = disclosureAtMerge(latest, say.people.size);
      latest.kgcl = p.kgcl;
      latest.privacyFindings = undefined;
      latest.mergedCommit = commit;
      latest.autoMergeBy = undefined;
      await setStatus(latest, 'merged', `merged into the working draft${actor ? '' : ' automatically'}`, actor?.id);
      await stamp(latest);
    });
  } catch (err) {
    if (sourceGone) {
      // Nothing was committed. As when the check before the merge fails.
      const now = await refresh(cr);
      now.approvedAs = undefined;
      await setStatus(now, 'needs-work', SOURCE_GONE);
      return await save(now);
    }
    if (!lost) throw err;
    // Nothing was committed: the draft didn't move. Send it back to the stage that approved it.
    return approvalGone(await refresh(cr), lost.reason, actor);
  }
  if (project.stage === 'discovery') {
    project.stage = 'drafting';
    await updateProject(project);
  }
  await logActivity({ ontologyId: cr.ontologyId, actorId: actor?.id, type: 'cr.merged', message: `merged #${cr.number} ${cr.title} into the working draft`, link: `/o/${cr.ontologyId}/changes/${cr.id}` });
  return cr;
}

/** The approval stopped holding before the merge could land: back to the stage that gave it. */
async function approvalGone(cr: ChangeRequest, reason: string | undefined, actor: User | undefined): Promise<ChangeRequest> {
  await revokeApproval(cr, reason);
  await save(cr);
  if (actor) throw new HttpError(409, `The approval no longer holds${reason ? `: ${reason}` : ''}`);
  return cr;
}

/** The draft moved on underneath this request: approvals given for the old draft no longer count, and it needs revising before it can be approved again. */
async function draftMovedOn(cr: ChangeRequest, why: string) {
  cr.opsUpdatedAt = clock.iso();
  // A new round, so the approvals really stop counting (votes stay with the edits, which haven't changed).
  cr.round = roundOf(cr) + 1;
  cr.approvedAs = undefined;
  await setStatus(cr, 'needs-work', `could not be merged on the latest draft: ${cr.overtakenBy ? `#${cr.overtakenBy.number} merged first and already changes ${cr.overtakenBy.terms.map((t) => `“${t}”`).join(', ') || 'the same terms'}` : why}. Earlier approvals no longer count`);
  return await save(cr);
}

/**
 * Whether governance's current outcome for an approved request takes the approval away. A request
 * for changes, a veto or failing validation always does. Otherwise an approval from a vote that
 * passed stands (governance can't see a vote that already closed), and any other approval needs
 * governance to still say exactly "approved": e.g. if the only approver switches to an objection,
 * it goes back to review.
 */
async function approvalLost(cr: ChangeRequest, outcome: ChangeRequestStatus) {
  if (outcome === 'needs-work' || outcome === 'rejected') return true;
  if (cr.approvedAs?.voted ?? (await passedVote(cr))) return false;
  return outcome !== 'approved';
}

/**
 * For requests approved before Concord recorded whether a vote approved them:
 * whether the last vote opened on them (since the edits last changed) passed.
 */
async function passedVote(cr: ChangeRequest): Promise<boolean> {
  const since = cr.opsUpdatedAt ?? cr.createdAt;
  const opened = [...cr.timeline].reverse().find((e) => e.type === 'status' && e.message.startsWith('vote opened') && e.at >= since);
  return !!opened && (await governanceFor({ ...cr, status: 'voting', statusSince: opened.at })).outcome === 'approved';
}

/** Why an approved request, just re-checked against the latest draft, can't be merged now (or undefined if it can). */
/**
 * Who gave their own say for a change about to merge: approvers whose counted review autopilot didn't make, and
 * people other than its writers who voted yes themselves. Also which approvers autopilot spoke for.
 */
async function ownSay(cr: ChangeRequest, approvedBy: string[]): Promise<{ people: Set<string>; autopilot: Set<string> }> {
  // Only people's own reviews and votes, as governance counts them: what a person said themselves wins over
  // autopilot whichever came later (effectiveSay), so a later autopilot record never hides their approval.
  const own = <T extends Review | Vote>(xs: T[]) => xs.filter((x) => !x.autopilot && !x.withdrawnAt);
  const counted = reviewsInRound(own(await reviewsFor(cr.id)), roundOf(cr), (r) => reviewRound(cr, r)).counted;
  const currentVotes = votesOnEdits(own(await votesFor(cr.id)), editsVersionOf(cr), (v) => voteVersion(cr, v)).counted;
  const latestOf = <T extends { userId: string; seq?: number; at: string }>(xs: T[]) => {
    const m = new Map<string, T>();
    for (const x of [...xs].sort(decisionOrder)) m.set(x.userId, x);
    return m;
  };
  const reviews = latestOf(counted);
  const people = new Set(approvedBy.filter((id) => reviews.get(id)?.decision === 'approve'));
  // Counted as approving, but not by their own review: autopilot approved for them.
  const autopilot = new Set(approvedBy.filter((id) => !people.has(id)));
  const writers = new Set([cr.authorId, ...(cr.revisedBy ?? [])]);
  // Where a policy lets authors approve their own changes, that approval counts there but is nobody else's review.
  for (const id of writers) people.delete(id);
  for (const v of latestOf(currentVotes).values()) if (v.choice === 'yes' && !writers.has(v.userId)) people.add(v.userId);
  return { people, autopilot };
}

async function mergeBlocker(cr: ChangeRequest): Promise<{ status: ChangeRequestStatus; message: string } | undefined> {
  if (!cr.ops.length) return { status: 'needs-work', message: 'needs work: it has no edits, so there is nothing to merge' };
  // Only where the policy requires validation, as when the change was approved. Under a policy that doesn't, a change
  // approved with failing checks used to be sent back here every time it was merged, so it could never land.
  const policy = (await getProject(cr.ontologyId)).governance;
  if (policy.requireValidation && !validationPassed(cr, policy))
    return { status: 'needs-work', message: 'needs work: combined with the changes merged since it was approved, it fails validation (see the validation panel)' };
  const g = await governanceFor(cr);
  if (cr.approvedAs && await approvalLost(cr, g.outcome))
    return {
      status: g.outcome,
      message:
        g.outcome === 'rejected'
          ? 'rejected (vetoed)'
          : g.outcome === 'voting'
            ? `vote opened: ${g.next}`
            : g.outcome === 'review'
              ? `back in review: ${g.next}`
              : `needs work — ${g.unmet[0] ?? ''}`,
    };
  const level = cr.classification?.level ?? 'minor';
  const was = cr.approvedAs;
  if (!was) {
    // Approved before Concord recorded what it was approved as: a vote that passed still stands; otherwise check it afresh, as if in review.
    if (await passedVote(cr)) return undefined;
    const fresh = await governanceFor({ ...cr, status: 'review' });
    return fresh.outcome === 'approved' ? undefined : { status: 'review', message: `back in review: on the latest draft it needs more than it was approved with (${fresh.unmet[0] ?? fresh.next})` };
  }
  const confirm = needsConfirmation(cr) && !was.confirmation;
  if (RANK[level] > RANK[was.level] || confirm)
    return {
      status: 'review',
      message: `back in review: on the latest draft this is a ${level} change${confirm ? ' that rewords a definition' : ''}, but it was approved as ${was.level}${was.confirmation ? '' : ' with no rewording'}`,
    };
  return undefined;
}

export function withdraw(cr: ChangeRequest, actor: User) {
  return locked(cr, async (c) => {
    if (c.authorId !== actor.id) await requireRole(c.ontologyId, actor, ['steward', 'owner'], 'withdraw someone else’s request');
    await mayTakePart(await getProject(c.ontologyId), actor);
    if (['merged', 'released'].includes(c.status)) throw new HttpError(409, 'Already merged');
    c.approval ??= recorded(await governanceFor(c));
    await setStatus(c, 'withdrawn', 'withdrew this request', actor.id);
    return await save(c);
  });
}

export async function revise(cr: ChangeRequest, actor: User, instruction: string) {
  await canEdit(cr, actor);
  if (!await sourcesPublic(cr)) throw new HttpError(409, SOURCE_GONE);
  return withTriageBudget(actor, () => reviseNow(cr, actor, instruction));
}

async function reviseNow(cr: ChangeRequest, actor: User, instruction: string) {
  const basis = editsBasis(cr);
  const project = await getProject(cr.ontologyId);
  const working = await ontologyStore.working(project);
  const c = (iri: string) => compactIRI(iri, working.prefixes);
  const feedback = (await Promise.all((await reviewsFor(cr.id))
    .filter((r) => r.comment)
    .map(async (r) => `- ${(await getUser(r.userId))?.name ?? 'Reviewer'} (${r.decision}): ${r.comment}`)))
    .join('\n');
  const issues = [
    ...(cr.validation?.lint.filter((i) => i.severity !== 'info').map((i) => `- ${i.severity}: ${i.message}`) ?? []),
    ...(validationUnderPolicy(cr, project.governance)?.processFailures?.map((f) => `- error: ${f}`) ?? []),
  ].join('\n');
  const system = `${REVISER}\n\n${UNTRUSTED_TEXT}`;
  const { value, simulated } = await llm.json<Proposal>({
    task: 'revise',
    system,
    schema: ProposalSchema,
    messages: [
      {
        role: 'user',
        content: `Ontology:\n${ontologyDigest(working)}\n\n${requestText(cr)}\n\nCurrent edits:\n${cr.ops.map((o) => `- ${describeOp(o, c)}`).join('\n')}\n\nReviewer feedback:\n${feedback || '(none)'}\n\nValidation issues:\n${issues || '(none)'}\n\nInstruction from ${actor.name}: ${instruction}\n\nReturn the complete revised set of edits (not just the differences).`,
      },
    ],
    fallback: () => heuristicProposal(working, instruction),
  });
  // A model returns the whole revised set. The offline assistant reads only the instruction, never the edits already
  // there, so what it drafts is added to them: it used to replace them all, losing the author's work.
  const redrafted = value.terms.length ? proposalToOps(working, value.terms, `change request #${cr.number}`) : undefined;
  const compiled = !redrafted
    ? { ops: cr.ops, warnings: ['The offline assistant could not revise these edits; please edit them directly.'] }
    : simulated
      ? { ops: [...cr.ops, ...redrafted.ops], warnings: [...redrafted.warnings, 'The AI was not available, so the offline assistant added what it understood and left the other edits as they were.'] }
      : redrafted;
  // Written onto the latest stored request, and only if nobody changed the edits (or closed the request) meanwhile.
  return updateOpsNow(cr, actor, {
    ops: compiled.ops,
    basis,
    tests: value.competencyQuestionTests.length ? value.competencyQuestionTests : undefined,
    warnings: compiled.warnings,
    note: `AI revision requested by ${actor.name}: “${instruction}”. ${value.rationale}`,
    ...(value.terms.length ? { ai: drafted('revise', simulated, system) } : {}),
  });
}

/** Periodic sweep: time-based transitions (review periods ending, votes closing). */
/** Moves on every open request whose time has come: everywhere, or (seeding the demo, on a clock of its own) in one ontology. */
export async function tick(ontologyId?: string): Promise<number> {
  let changed = 0;
  for (const cr of await list<ChangeRequest>('changeRequests', ontologyId)) {
    // Sent back by someone whose say has since been withdrawn: nobody else will prompt it to move on.
    const freed = cr.status === 'needs-work' && !cr.heldForPublication && (await reviewsFor(cr.id)).some((r) => r.withdrawnAt && !r.autopilot);
    if (!freed && !['review', 'voting', 'approved'].includes(cr.status)) continue;
    const before = cr.status;
    const after = await advance(cr);
    if (after.status !== before) changed++;
  }
  return changed;
}

/**
 * Commits are authored by "Concord" (they're published), so for signed-in
 * users the history names whoever opened the change request each commit merged.
 */
export async function withRequesters<T extends { author: string; subject: string }>(ontologyId: string, log: T[]): Promise<T[]> {
  const crs = new Map((await list<ChangeRequest>('changeRequests', ontologyId)).map((c) => [c.number, c]));
  return (await Promise.all(log.map(async (e) => {
    const n = /^#(\d+)\b/.exec(e.subject)?.[1];
    const name = n ? (await getUser(crs.get(Number(n))?.authorId ?? ''))?.name : undefined;
    return name ? { ...e, author: name } : e;
  })));
}
