import { expect, it } from 'vitest';
import type { ApprovalRule, GovernancePolicy } from '@concord/shared';
import { ruleSummary } from './PolicyRules';

const policy = {
  odiPrivilege: 'none', roleLabels: { steward: 'Chair', owner: 'Team Contact' },
} satisfies Pick<GovernancePolicy, 'odiPrivilege' | 'roleLabels'>;
const change: ApprovalRule = {
  approverRoles: ['steward'], minApprovals: 1, lazyConsensus: true, reviewPeriodDays: 7, vetoRoles: [], autoMerge: true,
  vote: { voterRoles: ['member', 'editor', 'steward'], threshold: 0.51, quorum: 0, durationDays: 7, onlyIfOpposed: true },
};

it('describes the Call for Consensus and the extra Chair sign-off for major changes', () => {
  expect(ruleSummary(change, 'minor', policy)).toBe('no sign-off unless someone objects (then 1 sign-off from Chair) · 7 days open for comment · accepted if nobody objects · a vote only if someone objects (51% in favour) · merged automatically');
  expect(ruleSummary({ ...change, reviewPeriodDays: 14 }, 'major', policy)).toBe('1 sign-off from Chair · 14 days open for comment · a vote only if someone objects (51% in favour) · merged automatically');
});

it('describes the release ballot without a turnout requirement', () => {
  const release: ApprovalRule = {
    approverRoles: ['owner'], minApprovals: 1, lazyConsensus: false, reviewPeriodDays: 0, vetoRoles: [], autoMerge: false,
    vote: { voterRoles: ['reviewer'], threshold: 0.51, quorum: 0, durationDays: 28 },
  };
  for (const level of ['minor', 'major'] as const)
    expect(ruleSummary(release, level, policy, 'release')).toBe('1 sign-off from Team Contact · a vote (51% in favour)');
});

it('keeps default role names and nonzero quorum for policies without labels', () => {
  const vote = { voterRoles: ['member' as const], threshold: 0.5, quorum: 0.33, durationDays: 5 };
  const summary = ruleSummary({ ...change, vote }, 'major', { odiPrivilege: 'none' });
  expect(summary).toContain('1 sign-off from Steward');
  expect(summary).toContain('a vote (50% in favour, 33% turnout)');
});
