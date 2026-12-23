import { describe, expect, it } from 'vitest';
import { canCastVote, canVoteOnRelease, changeGaps, policyGapFix, policyGaps, policyGapText, type ApprovalRule, type ChangeLevel, type GovernancePolicy, type Membership, type PolicyGap, type Review, type Role, type Vote } from '@concord/shared';
import { effectiveRule, evaluate, GOVERNANCE_TEMPLATES, template, type EvalInput } from '../src/services/governance.js';

/** The warnings are only useful if they agree with the evaluator that decides, so they are checked against it. */

const T0 = '2026-03-01T00:00:00.000Z';
const LATER = new Date('2027-03-01T00:00:00Z');
const LEVELS: ChangeLevel[] = ['patch', 'minor', 'major'];
const member = (userId: string, ...roles: Role[]) => ({ ontologyId: 'o', userId, roles, addedAt: T0 }) as Membership;
const review = (userId: string, decision: Review['decision'], seq: number) => ({ id: `r-${userId}`, changeRequestId: 'c', userId, roles: [], decision, at: T0, seq }) as Review;
const yes = (userId: string) => ({ id: `v-${userId}`, subjectType: 'change-request', subjectId: 'c', userId, roles: [], choice: 'yes', at: T0 }) as unknown as Vote;

/** Whether a change passes when everyone who may approve and vote does: the most the group can do. */
function changeCanPass(policy: GovernancePolicy, level: ChangeLevel, members: Membership[], authorId: string, objectorId?: string): boolean {
  const reviews = members.filter((m) => m.userId !== objectorId).map((m, i) => review(m.userId, 'approve', i + 1));
  if (objectorId) reviews.push(review(objectorId, 'object', 99));
  const base = { policy, level, kind: 'change', statusSince: T0, reviewStartedAt: T0, authorId, reviews, members, validationOk: true, now: LATER } satisfies Partial<EvalInput>;
  const reviewed = evaluate({ ...base, status: 'review', votes: [] });
  if (reviewed.outcome !== 'voting') return reviewed.outcome === 'approved';
  return evaluate({ ...base, status: 'voting', votes: members.filter((m) => m.userId !== objectorId && canCastVote(m.roles, reviewed.rule.vote!.voterRoles)).map((m) => yes(m.userId)) }).outcome === 'approved';
}
function releaseCanPass(policy: GovernancePolicy, level: ChangeLevel, members: Membership[]): boolean {
  const rule = effectiveRule(policy, level, 'release');
  // A draft with no vote is published by a steward or owner (services/releases.ts).
  if (!rule.vote) return true;
  const votes = members.filter((m) => canVoteOnRelease(policy, level, rule, m.roles)).map((m) => yes(m.userId));
  return evaluate({ policy, level, kind: 'release', status: 'voting', statusSince: T0, reviewStartedAt: T0, authorId: 'system', reviews: [], votes, members, validationOk: true, now: LATER }).outcome === 'approved';
}

let seed = 7;
const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
const pick = <T,>(xs: T[]) => xs[rnd(xs.length)];
const someRoles = (from: Role[]) => from.filter(() => rnd(3) === 0);
const ROLES: Role[] = ['owner', 'steward', 'editor', 'reviewer', 'member', 'odi'];
const rule = (): ApprovalRule => ({
  approverRoles: someRoles(ROLES),
  minApprovals: rnd(4),
  reviewPeriodDays: rnd(3),
  lazyConsensus: rnd(2) === 0,
  vetoRoles: [],
  autoMerge: true,
  ...(rnd(3) === 0 && { selfApproval: true }),
  ...(rnd(2) === 0 && { vote: { voterRoles: someRoles([...ROLES, 'agent']), quorum: 0.5, threshold: 0.5, durationDays: 3, ...(rnd(2) === 0 && { onlyIfOpposed: true }) } }),
});

describe('rules a group cannot meet', () => {
  it('match what the evaluator decides, for every template and a thousand random policies and groups', () => {
    const policies = Object.values(GOVERNANCE_TEMPLATES).map((t) => structuredClone(t));
    for (let i = 0; i < 1000; i++)
      policies.push({ ...template('steward-led'), odiPrivilege: pick(['none', 'veto', 'final-say']), changes: { patch: rule(), minor: rule(), major: rule() }, releases: { patch: rule(), minor: rule(), major: rule() } });
    const wrong: string[] = [];
    let found = 0;
    policies.forEach((policy, p) => {
      for (let g = 0; g < 4; g++) {
        // An author and an objector from outside the group's running, and up to four people with roles.
        const people = [member('p0', 'owner', ...someRoles(ROLES.slice(1))), ...Array.from({ length: rnd(4) }, (_, i) => member(`p${i + 1}`, ...(someRoles(ROLES.slice(1)).length ? someRoles(ROLES.slice(1)) : (['member'] as Role[]))))];
        const members = [...people, member('author', 'contributor'), member('objector', 'contributor')];
        const gaps = policyGaps(policy, members);
        found += gaps.length;
        for (const level of LEVELS) {
          const of = (kind: PolicyGap['kind'], scope: PolicyGap['scope']) => gaps.some((x) => x.kind === kind && x.level === level && x.scope === scope);
          const passes = changeCanPass(policy, level, members, 'author');
          const say = (what: string) => wrong.push(`policy ${p} ${level}: ${what} ${JSON.stringify({ rule: policy.changes[level], members: people.map((m) => m.roles), gaps })}`);
          if (of('change', 'always') === passes) say('change always');
          if (passes && of('change', 'opposed') === changeCanPass(policy, level, members, 'author', 'objector')) say('change opposed');
          const approvers = people.filter((m) => m.roles.some((r) => (policy.changes[level].approverRoles.length ? policy.changes[level].approverRoles : ['owner', 'steward', 'editor', 'reviewer']).includes(r)));
          if (passes && of('change', 'own') !== approvers.some((m) => !changeCanPass(policy, level, members, m.userId))) say('own changes');
          if (of('release', 'always') === releaseCanPass(policy, level, members)) say(`release ${JSON.stringify(policy.releases[level])}`);
        }
      }
    });
    expect(wrong.slice(0, 5)).toEqual([]);
    expect(found).toBeGreaterThan(500);
  });

  it('explain the case that brought this up: two people under steward-led', () => {
    const policy = template('steward-led');
    const two = [member('ann', 'owner', 'steward', 'editor', 'member'), member('bo', 'member')];
    const gaps = policyGaps(policy, two);
    const minor = gaps.find((g) => g.level === 'minor')!;
    expect(minor).toMatchObject({ kind: 'change', need: 'approvals', scope: 'always', have: 1, needed: 2 });
    expect(policyGapText(policy, minor)).toBe('Minor changes need 2 sign-offs, but only 1 person here has a role that can give one (Steward, Editor or Reviewer).');
    expect(policyGapFix(policy, minor)).toBe('Give one more person one of those roles, or lower the minimum approvals.');
    // With a reviewer, changes from anyone else pass, but not their own.
    const own = policyGaps(policy, [two[0], member('bo', 'reviewer')]).find((g) => g.level === 'minor')!;
    expect(own).toMatchObject({ scope: 'own', have: 1, needed: 2 });
    expect(policyGapText(policy, own)).toBe('Minor changes written by an approver need 2 sign-offs from other people, but only 1 other person here has a role that can give one (Steward, Editor or Reviewer).');
  });

  it('raise nothing for one person under the solo template, nor for a full group under steward-led', () => {
    expect(policyGaps(template('solo-maintainer'), [member('ann', 'owner', 'steward', 'editor', 'member')])).toEqual([]);
    expect(policyGaps(template('steward-led'), [member('a', 'owner', 'steward', 'member'), member('b', 'steward', 'editor'), member('c', 'reviewer', 'member')])).toEqual([]);
  });

  it('say so when nobody can vote or nobody holds oversight', () => {
    const policy = template('odi-stewarded');
    const gaps = policyGaps(policy, [member('a', 'owner', 'steward'), member('b', 'steward', 'reviewer'), member('c', 'reviewer', 'editor')]);
    expect(gaps.map((g) => `${g.kind} ${g.level} ${g.need}`)).toEqual(['change major approvals', 'change major vote', 'change major oversight', 'release major vote', 'release major oversight']);
    expect(policyGapText(policy, gaps[1])).toBe('Major changes go to a vote, but nobody here has a role that can vote (Voting member).');
    expect(policyGapText(policy, gaps[4])).toBe('Major releases need oversight’s approval, but nobody here has the Oversight role.');
  });
});

describe('what one change cannot get', () => {
  const policy = template('steward-led');
  const members = [member('ann', 'owner', 'steward', 'editor', 'member'), member('bo', 'reviewer')];
  const at = (status: 'review' | 'merged' | 'voting', authorId: string, coAuthorIds: string[] = []) =>
    changeGaps(policy, members, {
      evaluation: evaluate({ policy, level: 'minor', kind: 'change', status, statusSince: T0, reviewStartedAt: T0, authorId, coAuthorIds, reviews: [], votes: [], members, validationOk: true, now: LATER }),
      status,
      writerIds: [authorId, ...coAuthorIds],
    });

  it('counts only people who did not write it, and only while it is open', () => {
    expect(at('review', 'someone-else')).toEqual([]);
    expect(at('review', 'ann')).toMatchObject([{ need: 'approvals', scope: 'this', have: 1, needed: 2 }]);
    expect(policyGapText(policy, at('review', 'ann')[0])).toBe('This change needs 2 sign-offs from people who didn’t write it, but only 1 other person here has a role that can give one (Steward, Editor or Reviewer).');
    expect(at('review', 'someone-else', ['bo'])).toHaveLength(1);
    expect(at('merged', 'ann')).toEqual([]);
  });
});

describe('oversight and releases', () => {
  // A release has no reviews, so under "final say" no major release could pass, whoever held oversight.
  it('lets a major release pass when oversight votes yes, and waits for them once everyone else has voted', () => {
    const policy = template('odi-stewarded');
    const members = [member('a', 'owner', 'steward', 'member'), member('o', 'odi')];
    const at = (votes: Vote[], now = new Date('2026-03-02T00:00:00Z')) => evaluate({ policy, level: 'major', kind: 'release', status: 'voting', statusSince: T0, reviewStartedAt: T0, authorId: 'a', reviews: [], votes, members, validationOk: true, now });
    expect(at([yes('a')]).outcome).toBe('voting');
    expect(at([yes('a')]).unmet).toContain('Oversight must approve major releases.');
    expect(at([yes('a')], LATER).outcome).toBe('rejected');
    expect(at([yes('a'), yes('o')]).outcome).toBe('approved');
    // Their yes approves it but isn't a member's vote.
    expect(at([yes('a'), yes('o')]).vote).toMatchObject({ eligible: 1, yes: 1 });
  });
});
