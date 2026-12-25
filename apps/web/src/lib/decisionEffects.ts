import { oversightMustApprove, policyRoleLabel, type ChangeRequestDetail, type GovernancePolicy, type Role } from '@concord/shared';
import { pct, plural } from './format';
import { acceptedOnSilence, voteOnlyIfOpposed } from './governanceRules';

/*
 * What each button on a change does under its group's policy, in a few words. They follow evaluate() in
 * apps/server/src/services/governance.ts, which decides.
 */

type Change = Pick<ChangeRequestDetail, 'governance'>;

export function approveEffect({ governance: g }: Change, policy: GovernancePolicy, roles: readonly Role[], wroteEdits: boolean): string {
  const { rule } = g;
  if (wroteEdits && !rule.selfApproval) return 'You wrote these edits, so your approval doesn’t count.';
  if (oversightMustApprove(policy, g.level) && roles.includes('odi')) return 'Gives the approval oversight has to give.';
  if (rule.approverRoles.length && !rule.approverRoles.some((r) => roles.includes(r)))
    return `Your approval is recorded but only ${rule.approverRoles.map((r) => policyRoleLabel(policy, r)).join(', ')} approvals count towards the threshold.`;
  if (g.requiredApprovals > 0) return `Counts as a sign-off (${g.approvals} of ${g.requiredApprovals} so far).`;
  return acceptedOnSilence(rule, g.level) ? 'Shows support. It passes anyway unless someone objects.' : 'Shows support. No sign-off is needed.';
}

/** Any member's request stops a change, whatever their role: whether contributors' should is for each group's owner to say. */
export const requestChangesEffect = 'Stops it and sends it back to the author. Any member can do this.';

export function objectEffect({ governance: { rule, level } }: Change): string {
  if (rule.vote && voteOnlyIfOpposed(rule, level)) return 'Sends it to a vote, instead of passing if nobody objects.';
  if (rule.vote) return 'Shown to everyone who votes. It doesn’t stop the vote.';
  if (acceptedOnSilence(rule, level) && rule.minApprovals > 0) return `Then it needs ${plural(rule.minApprovals, 'sign-off')}, instead of passing if nobody objects.`;
  return 'Recorded for everyone to see. It doesn’t stop the change.';
}

export const vetoEffect = 'Rejects it, whatever anyone else says.';

export function voteEffect({ governance: { rule } }: Change): string {
  const v = rule.vote;
  if (!v) return '';
  return `It passes if at least ${pct(v.threshold)} of the Yes and No votes are Yes${v.quorum ? ` and ${pct(v.quorum)} of voters take part` : ''}.${v.quorum ? ' Abstaining only counts as taking part.' : ''}`;
}
