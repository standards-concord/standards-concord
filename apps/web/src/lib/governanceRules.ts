import type { ApprovalRule, ChangeLevel, Membership, ReleaseListItem, Role } from '@concord/shared';

/** A passed ballot stays in the voting state until someone publishes the release. */
export const releaseBallotPassed = (r: Pick<ReleaseListItem, 'status' | 'governance'>) =>
  r.status === 'voting' && r.governance?.outcome === 'approved';

/** The release page and Overview use the same permission to offer publication. */
export function canPublishRelease(roles: readonly Role[], isAdmin = false): boolean {
  return isAdmin || roles.some((r) => r === 'steward' || r === 'owner');
}

/** Who may give the oversight role in the member list: whoever has it or, while nobody does, an owner. The server checks the same. */
export function mayGrantOversight(members: readonly Pick<Membership, 'roles'>[], roles: readonly Role[], isAdmin = false): boolean {
  return isAdmin || roles.includes(members.some((m) => m.roles.includes('odi')) ? 'odi' : 'owner');
}

/**
 * Whether silence decides it: under lazy consensus, a patch or minor change (or release) with no objections
 * needs no sign-off and no vote once its review period ends. Major levels still need their sign-offs. Mirrors evaluate() in apps/server/src/services/governance.ts.
 */
export function acceptedOnSilence(rule: Pick<ApprovalRule, 'lazyConsensus'>, level: ChangeLevel): boolean {
  return rule.lazyConsensus && level !== 'major';
}

/** A major vote is mandatory by default, even under lazy consensus. */
export const voteOnlyIfOpposed = (rule: Pick<ApprovalRule, 'lazyConsensus' | 'vote'>, level: ChangeLevel) =>
  !!rule.vote && rule.lazyConsensus && (level !== 'major' || !!rule.vote.onlyIfOpposed);
