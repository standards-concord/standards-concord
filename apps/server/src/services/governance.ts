import type {
  ApprovalRule,
  ChangeLevel,
  ChangeRequest,
  ChangeRequestStatus,
  GovernanceEvaluation,
  GovernancePolicy,
  GovernanceTemplateId,
  Membership,
  Review,
  Role,
  Vote,
} from '@concord/shared';
import { canCastVote, onlyOversightApproves, oversightMustApprove, policyRoleWord, releaseVote } from '@concord/shared';
import { addDays } from '../clock.js';

/* ------------------------------------------------------------------------ */
/* Policy templates (the "drop-down of ways to govern")                      */
/* ------------------------------------------------------------------------ */

const rule = (r: Partial<ApprovalRule>): ApprovalRule => ({
  approverRoles: ['steward', 'editor', 'reviewer'],
  minApprovals: 1,
  reviewPeriodDays: 0,
  lazyConsensus: false,
  vetoRoles: ['owner'],
  autoMerge: true,
  ...r,
});

const vote = (threshold: number, quorum: number, durationDays: number, voterRoles: Role[] = ['member']) => ({
  voterRoles,
  threshold,
  quorum,
  durationDays,
});

const automation = { autoTriage: true, autoDraftRelease: true, holdMergesDuringReleaseVote: true, reminders: true, appAutopilot: true, autoDraftChanges: false };

/**
 * The W3C example's Working Group: Participants, Editors and Chairs vote. A simple majority with no quorum is
 * Concord's choice: the Process (5.2.3) leaves vote thresholds and quorum to each group's charter.
 */
const wgVoters: Role[] = ['member', 'editor', 'steward'];
const cfcVote = { voterRoles: wgVoters, threshold: 0.51, quorum: 0, durationDays: 7, onlyIfOpposed: true };
/**
 * A release's Call for Consensus. Its vote opens with the call (a release has no separate comment period), so it
 * closes 14 days after the call opened: a No in the first week leaves at least a week to vote.
 */
const releaseCfc = { voterRoles: wgVoters, threshold: 0.51, quorum: 0, durationDays: 14, onlyIfOpposed: true };
const wgReleaseVote = { voterRoles: wgVoters, threshold: 0.51, quorum: 0, durationDays: 14 };

export const GOVERNANCE_TEMPLATES: Record<GovernanceTemplateId, GovernancePolicy> = {
  'solo-maintainer': {
    templateId: 'solo-maintainer',
    name: 'Solo maintainer',
    description:
      'For an ontology one person looks after. The owner approves every change, their own included, and publishes releases. Checks still have to pass, and anyone else’s change still waits for the owner. Move to another policy when others join.',
    changes: {
      patch: rule({ approverRoles: ['owner'], selfApproval: true }),
      minor: rule({ approverRoles: ['owner'], selfApproval: true }),
      major: rule({ approverRoles: ['owner'], selfApproval: true }),
    },
    releases: {
      patch: rule({ approverRoles: ['owner', 'steward'] }),
      minor: rule({ approverRoles: ['owner', 'steward'] }),
      major: rule({ approverRoles: ['owner', 'steward'] }),
    },
    ownership: { model: 'single', transfer: 'owner-decides' },
    odiPrivilege: 'none',
    automation,
    requireValidation: true,
  },
  'steward-led': {
    templateId: 'steward-led',
    name: 'Steward-led',
    description:
      'A small editorial team moves quickly. Editors fix typos alone, two reviewers sign off new terms, and breaking changes go to a members vote. Good for early drafts.',
    changes: {
      patch: rule({ approverRoles: ['steward', 'editor'], minApprovals: 1, reviewPeriodDays: 0 }),
      minor: rule({ minApprovals: 2, reviewPeriodDays: 2 }),
      major: rule({ approverRoles: ['steward'], minApprovals: 1, reviewPeriodDays: 5, vote: vote(0.5, 0.5, 5) }),
    },
    releases: {
      patch: rule({ approverRoles: ['steward'], minApprovals: 1 }),
      minor: rule({ approverRoles: ['steward'], minApprovals: 1 }),
      major: rule({ approverRoles: ['steward', 'owner'], minApprovals: 1, vote: vote(0.5, 0.5, 5) }),
    },
    ownership: { model: 'single', transfer: 'owner-decides' },
    odiPrivilege: 'none',
    automation,
    requireValidation: true,
  },
  'lazy-consensus': {
    templateId: 'lazy-consensus',
    name: 'Lazy consensus (Apache / IETF style)',
    description:
      'Silence is consent. A change is accepted once its comment period ends with no objections. Any objection turns it into a vote, so nobody has to be pulled into a meeting.',
    changes: {
      patch: rule({ minApprovals: 0, reviewPeriodDays: 1, lazyConsensus: true, vetoRoles: [] , vote: vote(0.5, 0.25, 3, ['member', 'editor', 'reviewer'])}),
      minor: rule({ minApprovals: 0, reviewPeriodDays: 3, lazyConsensus: true, vetoRoles: [], vote: vote(0.5, 0.25, 5, ['member', 'editor', 'reviewer']) }),
      major: rule({ minApprovals: 1, reviewPeriodDays: 7, lazyConsensus: true, vetoRoles: ['owner'], vote: vote(2 / 3, 0.5, 7, ['member', 'editor', 'reviewer']) }),
    },
    releases: {
      patch: rule({ approverRoles: ['steward'], minApprovals: 0, lazyConsensus: true, reviewPeriodDays: 1, vetoRoles: [] }),
      minor: rule({ approverRoles: ['steward'], minApprovals: 0, lazyConsensus: true, reviewPeriodDays: 3, vetoRoles: [] }),
      major: rule({ approverRoles: ['steward'], minApprovals: 1, reviewPeriodDays: 7, vote: vote(2 / 3, 0.5, 7, ['member', 'editor', 'reviewer']) }),
    },
    ownership: { model: 'group', transfer: 'member-vote' },
    odiPrivilege: 'none',
    automation,
    requireValidation: true,
  },
  'working-group': {
    templateId: 'working-group',
    name: 'Working group (formal vote)',
    description:
      'Editors and reviewers do the detailed work; a chair (steward) confirms consensus, and breaking changes and major releases need a two-thirds working group vote with quorum.',
    changes: {
      patch: rule({ approverRoles: ['editor', 'steward'], minApprovals: 1, reviewPeriodDays: 1 }),
      minor: rule({ approverRoles: ['editor', 'reviewer', 'steward'], minApprovals: 2, reviewPeriodDays: 7 }),
      major: rule({ approverRoles: ['steward'], minApprovals: 1, reviewPeriodDays: 14, vote: vote(2 / 3, 0.5, 7, ['member', 'editor', 'reviewer', 'steward']) }),
    },
    releases: {
      patch: rule({ approverRoles: ['steward'], minApprovals: 1 }),
      minor: rule({ approverRoles: ['steward'], minApprovals: 1, reviewPeriodDays: 3 }),
      major: rule({ approverRoles: ['steward'], minApprovals: 1, reviewPeriodDays: 7, vote: vote(2 / 3, 0.5, 7, ['member', 'editor', 'reviewer', 'steward']) }),
    },
    ownership: { model: 'group', transfer: 'member-vote' },
    odiPrivilege: 'none',
    automation,
    requireValidation: true,
  },
  'w3c-process': {
    templateId: 'w3c-process',
    name: 'W3C Working Group',
    description:
      'One of several ways to agree changes. This example is inspired by the W3C Process, not a full encoding of it. Editors handle fixes. New terms pass if nobody objects. Breaking changes also need the Chair’s approval. The Chair can call a vote on objections. The Working Group decides releases too: a release passes if nobody objects within a week, and a major release needs a Working Group vote. Releases are drafted and published automatically.',
    changes: {
      patch: rule({ approverRoles: ['editor', 'steward'], minApprovals: 1, reviewPeriodDays: 0, vetoRoles: [] }),
      minor: rule({ approverRoles: ['steward'], minApprovals: 1, reviewPeriodDays: 7, lazyConsensus: true, vetoRoles: [], vote: { ...cfcVote } }),
      major: rule({ approverRoles: ['steward'], minApprovals: 1, reviewPeriodDays: 14, lazyConsensus: true, vetoRoles: [], vote: { ...cfcVote } }),
    },
    // Decided within the Working Group and published as soon as the decision passes: nobody presses Publish.
    releases: {
      patch: rule({ approverRoles: ['steward'], minApprovals: 0, reviewPeriodDays: 7, lazyConsensus: true, vetoRoles: [], vote: { ...releaseCfc } }),
      minor: rule({ approverRoles: ['steward'], minApprovals: 0, reviewPeriodDays: 7, lazyConsensus: true, vetoRoles: [], vote: { ...releaseCfc } }),
      major: rule({ approverRoles: ['steward'], minApprovals: 0, vetoRoles: [], vote: { ...wgReleaseVote } }),
    },
    ownership: { model: 'group', transfer: 'owner-decides' },
    odiPrivilege: 'none',
    automation,
    requireValidation: true,
    roleLabels: { owner: 'Team Contact', steward: 'Chair', editor: 'Editor', member: 'Participant', contributor: 'Commenter' },
    basedOn: [
      { label: 'W3C Process Document, 18 August 2025', url: 'https://www.w3.org/policies/process/20250818/' },
      { label: 'Worked example: Dataset Exchange Working Group charter', url: 'https://www.w3.org/2026/04/dx-wg-charter.html' },
    ],
  },
  'membership-vote': {
    templateId: 'membership-vote',
    name: 'Membership vote',
    description:
      'Every new term and every breaking change is put to the membership. Slower, but every member has a direct say. Editors can still fix typos on their own.',
    changes: {
      patch: rule({ approverRoles: ['editor', 'steward'], minApprovals: 1 }),
      minor: rule({ approverRoles: ['reviewer', 'editor'], minApprovals: 1, reviewPeriodDays: 3, vote: vote(0.5, 0.33, 5) }),
      major: rule({ approverRoles: ['reviewer', 'editor'], minApprovals: 1, reviewPeriodDays: 7, vote: vote(2 / 3, 0.5, 7) }),
    },
    releases: {
      patch: rule({ approverRoles: ['steward'], minApprovals: 1 }),
      minor: rule({ approverRoles: ['steward'], minApprovals: 1, vote: vote(0.5, 0.33, 5) }),
      major: rule({ approverRoles: ['steward'], minApprovals: 1, vote: vote(2 / 3, 0.5, 7) }),
    },
    ownership: { model: 'group', transfer: 'member-vote' },
    odiPrivilege: 'none',
    automation,
    requireValidation: true,
  },
  'odi-stewarded': {
    templateId: 'odi-stewarded',
    name: 'Independent oversight',
    description:
      'For standards an independent body oversees. The community works as in steward-led, and oversight can veto any change and must approve major changes, releases and ownership transfers.',
    changes: {
      patch: rule({ approverRoles: ['steward', 'editor'], minApprovals: 1 }),
      minor: rule({ minApprovals: 2, reviewPeriodDays: 3, vetoRoles: ['owner', 'odi'] }),
      major: rule({ approverRoles: ['steward', 'odi'], minApprovals: 2, reviewPeriodDays: 7, vetoRoles: ['owner', 'odi'], vote: vote(0.5, 0.5, 7) }),
    },
    releases: {
      patch: rule({ approverRoles: ['steward'], minApprovals: 1 }),
      minor: rule({ approverRoles: ['steward', 'odi'], minApprovals: 1 }),
      major: rule({ approverRoles: ['odi'], minApprovals: 1, vetoRoles: ['odi'], vote: vote(0.5, 0.5, 7) }),
    },
    ownership: { model: 'single', transfer: 'odi-approval' },
    odiPrivilege: 'final-say',
    automation,
    requireValidation: true,
  },
};

export const listTemplates = () => Object.values(GOVERNANCE_TEMPLATES).map((t) => structuredClone(t));
export const template = (id: GovernanceTemplateId | undefined) =>
  structuredClone(GOVERNANCE_TEMPLATES[id ?? 'steward-led'] ?? GOVERNANCE_TEMPLATES['steward-led']);

/* ------------------------------------------------------------------------ */
/* Evaluation                                                                */
/* ------------------------------------------------------------------------ */

export interface EvalInput {
  policy: GovernancePolicy;
  level: ChangeLevel;
  kind: 'change' | 'release';
  status: ChangeRequestStatus | 'draft' | 'voting' | 'published' | 'rejected';
  /** When the subject entered its current status. */
  statusSince: string;
  /** When review started (for change requests: when it entered 'review'). */
  reviewStartedAt: string;
  authorId: string;
  /** Others who wrote the current edits; their approvals don't count either. */
  coAuthorIds?: string[];
  reviews: Review[];
  votes: Vote[];
  members: Membership[];
  validationOk: boolean;
  /** What the process's own rules (its import checks) fail, in words, said when validation must pass. */
  validationProblems?: string[];
  /** Whether the change's own checks pass, before the process's import rules. */
  checksPassed?: boolean;
  /** Why the change's check couldn't be made (its edits don't apply, or it stopped): whatever the policy says, such a change is never approved. */
  couldNotCheck?: string;
  /** The change has no edits, so there is nothing to approve yet: whatever the policy says, it is never approved. */
  noEdits?: boolean;
  now: Date;
  /** Treat an open vote as closed (re-checking an approval that came from a vote). */
  voteClosed?: boolean;
  /**
   * Votes that count now but may still change on their own or without the voter having been asked about the
   * subject as it is now: a "no" standing from earlier edits, or one autopilot cast. They count in the tally,
   * but can't settle a vote early (see settledBallot): their voters are treated as not having voted yet.
   */
  provisionalVoteIds?: string[];
  /**
   * Set when the change needs someone other than the author to sign it off
   * whatever the policy says (e.g. a reworded definition, whose meaning must
   * be confirmed unchanged): lazy consensus or zero-approval rules then need one.
   */
  independentConfirmation?: string;
  /** The change that merged first and stopped this one from passing its checks, when that is known. */
  overtakenBy?: ChangeRequest['overtakenBy'];
  /** People's names, to say who is awaited. Without it only roles are named: what is stored should not carry names. */
  nameOf?: (userId: string) => string | undefined;
}

const either = (xs: string[]) => new Intl.ListFormat('en-GB', { type: 'disjunction' }).format(xs);
const all = (xs: string[]) => new Intl.ListFormat('en-GB', { type: 'conjunction' }).format(xs);
/** More people than this are named by their role. */
const FEW = 3;

const pct = (n: number) => `${Math.round(n * 100)}%`;

/** Mirrors the web app's lib/governanceRules. The rule's vote is held only if someone objects (a Call for Consensus); a major vote is mandatory unless the rule says otherwise. */
export const voteOnlyIfOpposed = (rule: Pick<ApprovalRule, 'lazyConsensus' | 'vote'>, level: ChangeLevel) =>
  !!rule.vote && rule.lazyConsensus && (level !== 'major' || !!rule.vote.onlyIfOpposed);

/** Effective rule after applying the oversight powers setting. */
export function effectiveRule(policy: GovernancePolicy, level: ChangeLevel, kind: 'change' | 'release'): ApprovalRule {
  const base = structuredClone(kind === 'change' ? policy.changes[level] : policy.releases[level]);
  if (policy.odiPrivilege !== 'none' && !base.vetoRoles.includes('odi')) base.vetoRoles.push('odi');
  // A release has no reviews, so without a vote oversight would have nowhere to give the approval it must give.
  if (kind === 'release') base.vote = structuredClone(releaseVote(policy, level));
  return base;
}

/**
 * Order of decisions: by the sequence number a change request gives each review and vote, which the
 * clock can't disturb; older ones without it (and releases' votes) by time, before any that have one.
 */
export const decisionOrder = (a: { seq?: number; at: string }, b: { seq?: number; at: string }) => (a.seq ?? 0) - (b.seq ?? 0) || a.at.localeCompare(b.at);

/**
 * Which reviews of a change request count in its current round, and which are stale.
 *
 * Each person's latest decision counts if it was given in the current round. A round moves on when the
 * author resubmits or the edits change, so approvals and requests for changes from an earlier round stop
 * counting and the reviewer is asked again (as GitHub dismisses stale reviews). An objection is different:
 * it is a formal position the author can't dismiss, so it stands until the objector changes their review.
 */
export function reviewsInRound<T extends Review>(reviews: T[], round: number, roundOf: (r: T) => number): { counted: T[]; stale: Set<string> } {
  const ordered = reviews.map((r, i) => ({ r, i, n: roundOf(r) })).sort((a, b) => a.n - b.n || decisionOrder(a.r, b.r) || a.i - b.i);
  const latest = new Map<string, { r: T; n: number }>();
  for (const x of ordered) if (x.r.decision !== 'comment') latest.set(x.r.userId, x);
  const counted = [...latest.values()].filter((x) => x.n === round || x.r.decision === 'object').map((x) => x.r);
  const keep = new Set(counted.map((r) => r.id));
  const stale = new Set(ordered.filter((x) => x.r.decision !== 'comment' && x.n !== round && !keep.has(x.r.id)).map((x) => x.r.id));
  return { counted, stale };
}

/**
 * Which votes count on a change request's current edits. A vote is on the edits it was cast on, so when
 * the edits change, "yes" and "abstain" stop counting and the voter is asked again. A "no" stands until
 * the voter changes it, like an objection: otherwise rewriting the edits, even to the same effect, would
 * be a way for an author to erase opposition. Only each person's latest vote can count.
 */
export function votesOnEdits<T extends Vote>(votes: T[], editsVersion: number, versionOf: (v: T) => number): { counted: T[]; stale: Set<string> } {
  const ordered = votes.map((v, i) => ({ v, i, n: versionOf(v) })).sort((a, b) => a.n - b.n || decisionOrder(a.v, b.v) || a.i - b.i);
  const latest = new Map<string, { v: T; n: number }>();
  for (const x of ordered) latest.set(x.v.userId, x);
  const counted = [...latest.values()].filter((x) => x.n === editsVersion || x.v.choice === 'no').map((x) => x.v);
  const keep = new Set(counted.map((v) => v.id));
  const stale = new Set(ordered.filter((x) => x.n !== editsVersion && !keep.has(x.v.id)).map((x) => x.v.id));
  return { counted, stale };
}

/** Latest review per person (a later approval supersedes an earlier request for changes). */
function latestReviews(reviews: Review[]): Review[] {
  const byUser = new Map<string, Review>();
  for (const r of [...reviews].sort(decisionOrder)) {
    if (r.decision === 'comment') continue;
    byUser.set(r.userId, r);
  }
  return [...byUser.values()];
}

function rolesOf(members: Membership[], userId: string): Role[] {
  return members.find((m) => m.userId === userId)?.roles ?? [];
}

/**
 * Whether a vote's result is already certain: true for every way the eligible members who haven't voted yet
 * could still vote (yes, no, abstain or not at all), with the votes cast so far. It passes for certain when
 * quorum is already met, and the share of yes stays at the threshold even if everyone left votes no (and
 * oversight, where it must approve, already has). It fails for certain when even all of them voting yes
 * couldn't reach the threshold. Abstentions only count towards quorum. Votes that may still change without the
 * voter acting on the subject as it is now (a "no" standing from earlier edits, autopilot's) are left out of the
 * counts given here, so their voters count as not having voted yet. Quorum alone never settles a
 * failure, since everyone left could still vote. Closing settles it: nobody can vote or change their vote
 * after that, just as when everyone has voted. With no eligible voters nothing is settled, as people may
 * still join, and the vote runs to its closing date.
 */
export function settledBallot(b: { eligible: number; yes: number; no: number; cast: number; quorumMet: boolean; threshold: number; oversightApproved: boolean }): 'pass' | 'fail' | undefined {
  if (b.eligible <= 0) return undefined;
  const left = Math.max(0, b.eligible - b.cast);
  const best = b.yes + b.no + left > 0 && (b.yes + left) / (b.yes + b.no + left) >= b.threshold - 1e-9;
  if (!best) return 'fail';
  const worst = b.yes > 0 && b.yes / (b.yes + b.no + left) >= b.threshold - 1e-9;
  if (b.quorumMet && worst && b.oversightApproved) return 'pass';
  return undefined;
}

/** Why a change's edits can't be applied: the one that merged first, when that is what happened. */
const cannotApply = ({ overtakenBy: by, couldNotCheck }: EvalInput) =>
  by ? `#${by.number} merged first and already ${by.terms.length ? `changes ${all(by.terms.map((t) => `“${t}”`))}` : 'changes what this one edits'}, so these edits no longer apply.` : `The change could not be checked against the working draft: ${couldNotCheck}`;

export function evaluate(input: EvalInput): GovernanceEvaluation {
  const { policy, level, kind, members, now } = input;
  const r = effectiveRule(policy, level, kind);
  const roleList = (roles: Role[]) => roles.map((role) => policyRoleWord(policy, role)).join(', ');
  const unmet: string[] = [];

  const latest = latestReviews(input.reviews);
  // A release has no reviews, so its veto is kept with its votes. It is not a vote: it is never in the tally.
  const ballots = input.votes.filter((v) => !v.veto);
  const approverRoles: Role[] = r.approverRoles.length ? r.approverRoles : ['owner', 'steward', 'editor', 'reviewer'];
  const writers = new Set([input.authorId, ...(input.coAuthorIds ?? [])]);
  const counts = (rev: Review) => (r.selfApproval || !writers.has(rev.userId)) && rolesOf(members, rev.userId).some((role) => approverRoles.includes(role));
  const approvedBy = latest.filter((rev) => rev.decision === 'approve' && counts(rev)).map((rev) => rev.userId);
  const approvals = approvedBy.length;

  const odiFinalSay = oversightMustApprove(policy, level);
  // A release has no reviews, so oversight approves one by voting yes on it. Without this no major release could
  // ever pass under "final say", whoever held oversight.
  const odiApproved =
    latest.some((rev) => rev.decision === 'approve' && rolesOf(members, rev.userId).includes('odi')) ||
    (kind === 'release' && [...new Map([...ballots].sort(decisionOrder).map((v) => [v.userId, v])).values()].some((v) => v.choice === 'yes' && rolesOf(members, v.userId).includes('odi')));

  const reviewVetoes = latest
    .filter((rev) => (rev.decision === 'object' || rev.decision === 'request-changes') && rolesOf(members, rev.userId).some((role) => r.vetoRoles.includes(role)))
    .filter((rev) => rev.decision === 'object')
    .map((rev) => rev.userId);
  const vetoedBy = [
    ...reviewVetoes,
    ...input.votes.filter((v) => kind === 'release' && v.veto && !v.withdrawnAt && rolesOf(members, v.userId).some((role) => r.vetoRoles.includes(role))).map((v) => v.userId),
  ];
  const objections = latest.filter((rev) => rev.decision === 'object' && !vetoedBy.includes(rev.userId));
  // Someone who has left can't look at a revision, so what they asked for stops counting, as their approval and vote
  // do. Their objection still counts as opposition: it can only send a change to a vote, which ends, and otherwise
  // removing whoever objected would let the change pass as if nobody had.
  const changesRequested = latest.filter((rev) => rev.decision === 'request-changes' && rolesOf(members, rev.userId).length > 0);
  // A standing vote against is opposition too (it outlasts new edits, see votesOnEdits), so lazy consensus
  // mustn't read it as silence: like an objection, it sends the change to a vote.
  const lastVote = new Map<string, Vote>();
  for (const v of [...ballots].sort(decisionOrder)) lastVote.set(v.userId, v);
  const votesAgainst = [...lastVote.values()].filter((v) => v.choice === 'no' && members.some((m) => m.userId === v.userId));
  const opposed = objections.length > 0 || votesAgainst.length > 0;
  const opposition = objections.length ? 'An objection was raised' : 'A vote against stands';

  const reviewPeriodEndsAt = addDays(input.reviewStartedAt, r.reviewPeriodDays);
  const reviewPeriodOver = now.getTime() >= new Date(reviewPeriodEndsAt).getTime();
  const policyApprovals = r.lazyConsensus && !opposed ? Math.min(r.minApprovals, level === 'major' ? r.minApprovals : 0) : r.minApprovals;
  const requiredApprovals = input.independentConfirmation ? Math.max(policyApprovals, 1) : policyApprovals;
  const validationOk = !input.couldNotCheck && (!policy.requireValidation || input.validationOk);

  /** Who holds one of these roles and is still awaited, by name and role, if they are few enough to name. */
  const named = (roles: Role[], awaited: (m: Membership) => boolean): string[] | undefined => {
    const who = members.filter((m) => m.roles.some((role) => roles.includes(role)) && awaited(m)).map((m) => {
      const name = input.nameOf?.(m.userId);
      return name && `${name} (${policyRoleWord(policy, roles.find((role) => m.roles.includes(role))!)})`;
    });
    return who.length && who.length <= FEW && who.every((w) => !!w) ? (who as string[]) : undefined;
  };
  const missing = requiredApprovals - approvals;
  const awaitedApprovals = () => {
    const who = named(approverRoles, (m) => !approvedBy.includes(m.userId) && (!!r.selfApproval || !writers.has(m.userId)));
    if (who?.length === missing) return `Waiting for ${all(who)} to approve.`;
    return `Waiting for ${missing} more ${missing === 1 ? 'approval' : 'approvals'} from ${either(who && who.length > missing ? who : approverRoles.map((role) => policyRoleWord(policy, role)))}.`;
  };

  // Votes
  let voteState: GovernanceEvaluation['vote'];
  let voteNeeded = !!r.vote;
  /** Who can still vote, by name when they are few. */
  let toVote = '';
  // Major changes still go to a vote by default, even under lazy consensus.
  if (r.vote && r.lazyConsensus && !opposed && (level !== 'major' || r.vote.onlyIfOpposed)) voteNeeded = false;
  if (r.vote && voteNeeded) {
    const eligibleIds = members
      .filter((m) => canCastVote(m.roles, r.vote!.voterRoles))
      .map((m) => m.userId);
    const latestVotes = new Map<string, Vote>();
    for (const v of [...ballots].sort(decisionOrder)) if (eligibleIds.includes(v.userId)) latestVotes.set(v.userId, v);
    const vs = [...latestVotes.values()];
    const left = eligibleIds.filter((id) => !latestVotes.has(id));
    const names = left.length <= FEW ? left.map((id) => input.nameOf?.(id)) : [];
    toVote = names.length && names.every((x) => !!x) ? `Still to vote: ${all(names as string[])}.` : `${left.length} ${left.length === 1 ? 'person has' : 'people have'} not voted yet.`;
    const yes = vs.filter((v) => v.choice === 'yes').length;
    const no = vs.filter((v) => v.choice === 'no').length;
    const abstain = vs.filter((v) => v.choice === 'abstain').length;
    const cast = vs.length;
    const eligible = eligibleIds.length;
    const open = input.status === 'voting' && !input.voteClosed;
    const opensAt = open ? input.statusSince : undefined;
    const closesAt = open ? addDays(input.statusSince, r.vote.durationDays) : undefined;
    const quorumMet = eligible > 0 && cast / eligible >= r.vote.quorum - 1e-9;
    // Only votes their voters gave on the subject as it is now settle a vote early; the rest might still go any way.
    const provisional = new Set(input.provisionalVoteIds ?? []);
    const firm = vs.filter((v) => !provisional.has(v.id));
    const firmYes = firm.filter((v) => v.choice === 'yes').length;
    const firmNo = firm.filter((v) => v.choice === 'no').length;
    voteState = {
      open,
      opensAt,
      closesAt,
      eligible,
      cast,
      yes,
      no,
      abstain,
      voters: vs.map((v) => v.userId),
      quorumMet,
      thresholdMet: yes + no > 0 && yes / (yes + no) >= r.vote.threshold - 1e-9,
      settled: settledBallot({
        eligible,
        yes: firmYes,
        no: firmNo,
        cast: firm.length,
        quorumMet: eligible > 0 && firm.length / eligible >= r.vote.quorum - 1e-9,
        threshold: r.vote.threshold,
        oversightApproved: !odiFinalSay || odiApproved,
      }),
    };
  }

  let outcome: ChangeRequestStatus = (input.status as ChangeRequestStatus) ?? 'review';
  let next = '';

  const terminal = ['merged', 'released', 'rejected', 'withdrawn', 'published', 'draft'];
  if (terminal.includes(input.status)) {
    const unfit = input.status === 'draft' && kind === 'change' && input.couldNotCheck;
    if (unfit) unmet.push(cannotApply(input));
    next =
      input.status === 'draft'
        ? input.kind === 'release'
          ? 'Publish it when it includes everything this version should.'
          : input.noEdits
            ? 'It has no edits yet. Add some, or close it with an answer.'
            : unfit
              ? 'Change the edits so they fit the working draft, then submit it for review.'
              : 'The author needs to submit this for review.'
        : input.status === 'merged'
          ? 'Waiting to be included in the next release.'
          : 'No further action.';
  } else if (vetoedBy.length) {
    outcome = 'rejected';
    unmet.push(`Vetoed by a holder of a veto role (${roleList(r.vetoRoles)}).`);
    next = kind === 'release' ? 'This release was vetoed. Merge a change that settles the objection, then draft a new release.' : 'This change was vetoed. The author can revise it and submit a new request.';
  } else if (input.noEdits) {
    outcome = 'needs-work';
    unmet.push('It has no edits, so there is nothing to approve.');
    next = 'Add edits, or close it with an answer.';
  } else if (!validationOk && (input.overtakenBy || input.couldNotCheck)) {
    outcome = 'needs-work';
    unmet.push(input.couldNotCheck ? cannotApply(input) : `#${input.overtakenBy!.number} merged first, and with it this change no longer passes its checks.`);
    next = /has changed since this edit was proposed/.test(input.couldNotCheck ?? '')
      ? 'Someone else’s change to the same text was merged first. Open Edit on yours to see what the draft says now, and save the wording you want.'
      : input.overtakenBy ? `Edit this change so that it fits with #${input.overtakenBy.number}, or withdraw it.` : 'Edit this change so that it fits the working draft, or withdraw it.';
  } else if (!validationOk) {
    outcome = 'needs-work';
    // When the process's import rules fail, say which, after the usual sentence if the change's own checks fail too.
    const own = 'Validation must pass: the ontology must stay consistent with no lint errors.';
    unmet.push(!input.validationProblems?.length ? own : `${input.checksPassed ? 'Validation must pass.' : own} ${input.validationProblems.join(' ')}`);
    next = 'Fix the validation errors (or ask the AI to revise the change).';
  } else if (changesRequested.length) {
    outcome = 'needs-work';
    unmet.push(`${changesRequested.length} ${changesRequested.length === 1 ? 'person' : 'people'} requested changes.`);
    const author = members.some((m) => m.userId === input.authorId) ? input.nameOf?.(input.authorId) : undefined;
    next = `Waiting for ${author ?? 'the author'} to edit it or answer, then resubmit it.`;
  } else if (input.status === 'voting' && voteState) {
    const closed = input.voteClosed || (voteState.closesAt ? now.getTime() >= new Date(voteState.closesAt).getTime() : false);
    const everyoneVoted = voteState.cast >= voteState.eligible && voteState.eligible > 0;
    if (!voteState.quorumMet) unmet.push(`Quorum: ${voteState.cast}/${voteState.eligible} have voted, ${pct(r.vote!.quorum)} needed.`);
    if (!voteState.thresholdMet && kind === 'release' && onlyOversightApproves(policy, level)) unmet.push('Oversight must approve major releases.');
    else if (!voteState.thresholdMet) unmet.push(`Threshold: ${pct(r.vote!.threshold)} of yes/no votes must be yes.`);
    // Everyone has voted for it but oversight hasn't approved yet: it stays open until its closing date for that.
    const awaitingOversight = !closed && odiFinalSay && !odiApproved && voteState.quorumMet && voteState.thresholdMet;
    if (everyoneVoted && awaitingOversight) {
      outcome = 'voting';
      unmet.push(`Oversight must approve major ${kind === 'release' ? 'releases' : 'changes'}.`);
      next = `Everyone has voted, and the vote would pass. Oversight has until ${voteState.closesAt} to approve it.`;
    } else if (closed || everyoneVoted) {
      outcome = voteState.quorumMet && voteState.thresholdMet && (!odiFinalSay || odiApproved) ? 'approved' : 'rejected';
      const wants = `Oversight must approve major ${kind === 'release' ? 'releases' : 'changes'}.`;
      if (odiFinalSay && !odiApproved && !unmet.includes(wants)) unmet.push(wants);
      next = outcome === 'approved' ? 'The vote passed.' : 'The vote did not pass.';
    } else if (voteState.settled) {
      // The votes still to come can't change the result, so the vote closes now rather than at its closing date.
      outcome = voteState.settled === 'pass' ? 'approved' : 'rejected';
      const left = voteState.eligible - voteState.cast;
      next = `${outcome === 'approved' ? 'The vote passed.' : 'The vote did not pass.'} It closed early: the ${left === 1 ? 'one vote' : `${left} votes`} still to come could not change the result.`;
    } else {
      outcome = 'voting';
      next = `Voting closes ${voteState.closesAt}, or as soon as the votes still to come can't change the result. ${toVote}`;
    }
  } else {
    // review (or triage / needs-work being re-evaluated)
    if (!reviewPeriodOver) unmet.push(`Review period: open for comment until ${reviewPeriodEndsAt}.`);
    if (approvals < requiredApprovals)
      unmet.push(
        `Approvals: ${approvals}/${requiredApprovals} from ${roleList(approverRoles)}${r.selfApproval ? '' : ' (not the author or anyone who rewrote the edits)'}.${requiredApprovals > policyApprovals && input.independentConfirmation ? ` ${input.independentConfirmation}` : ''}`,
      );
    if (odiFinalSay && !odiApproved) unmet.push(`Oversight must approve major ${kind === 'release' ? 'releases' : 'changes'}.`);
    const reviewDone = reviewPeriodOver && approvals >= requiredApprovals && (!odiFinalSay || odiApproved || voteNeeded);
    if (reviewDone) {
      if (voteNeeded) {
        outcome = 'voting';
        next = r.lazyConsensus && opposed ? `${opposition}, so this goes to a vote.` : 'Review is complete, so the vote opens now.';
      } else {
        outcome = 'approved';
        next = r.lazyConsensus && approvals === 0 ? 'No objections were raised during the comment period (lazy consensus).' : 'Approved by reviewers.';
      }
    } else {
      outcome = 'review';
      const then = voteNeeded ? ' Then it goes to a vote.' : '';
      const odi = odiFinalSay && !odiApproved ? named(['odi'], () => true) : undefined;
      if (reviewPeriodOver && missing <= 0) next = `Waiting for ${odi ? either(odi) : 'oversight'} to approve it.`;
      else if (opposed && r.lazyConsensus && voteNeeded)
        // The comment period may be over and an approval still missing, or the other way round.
        next =
          missing <= 0
            ? `${opposition}; it will go to a vote when the comment period ends (${reviewPeriodEndsAt}).`
            : `${opposition}, so it goes to a vote once ${reviewPeriodOver ? '' : `the comment period ends (${reviewPeriodEndsAt}) and `}it is approved. ${awaitedApprovals()}`;
      else if (missing > 0) next = `${awaitedApprovals()}${reviewPeriodOver ? '' : ` It is open for comment until ${reviewPeriodEndsAt}.`}${then}`;
      else if (r.lazyConsensus && !opposed && requiredApprovals === 0) next = `Accepted if nobody objects by ${reviewPeriodEndsAt}.`;
      else next = `Waiting for the review period to end (${reviewPeriodEndsAt}).${then}`;
    }
  }

  return {
    rule: r,
    level,
    approvals,
    approvedBy,
    requiredApprovals,
    reviewPeriodEndsAt,
    reviewPeriodOver,
    vote: voteState,
    vetoedBy,
    ...(odiFinalSay && { oversight: odiApproved ? ('approved' as const) : ('missing' as const) }),
    policyName: policy.name,
    validationOk,
    outcome,
    unmet,
    next,
  };
}

/** Who may act on a subject, for UI hints and API checks. */
export function canApprove(rule: ApprovalRule, roles: Role[]) {
  return roles.some((r) => rule.approverRoles.includes(r) || rule.vetoRoles.includes(r));
}
export function canVote(rule: ApprovalRule, roles: Role[]) {
  return !!rule.vote && canCastVote(roles, rule.vote.voterRoles);
}
