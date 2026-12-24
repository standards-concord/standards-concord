import type { ApprovalRule, ChangeLevel, GovernancePolicy, Role } from '@concord/shared';
import { policyRoleLabel, ROLE_INFO } from '@concord/shared';

const LEVELS: ChangeLevel[] = ['major', 'minor', 'patch'];
const list = (xs: string[]) => new Intl.ListFormat('en-GB').format(xs);
const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
const pct = (n: number) => `${Math.round(n * 100)}%`;
/** More than this and the sentence stops being one: the policy itself has the rest. */
const MOST = 6;

/** The activity feed's sentence for a saved policy: what changed, from what to what. */
export function policyChange(before: GovernancePolicy | undefined, after: GovernancePolicy): string {
  const what = before ? differences(before, after) : [];
  const renamed = before && before.name !== after.name ? `the governance policy from “${before.name}” to “${after.name}”` : `the governance policy “${after.name}”`;
  const shown = what.length > MOST ? [...what.slice(0, MOST - 1), `and ${what.length - MOST + 1} more differences`] : what;
  return `changed ${renamed}${shown.length ? `: ${shown.join('; ')}` : ''}`;
}

function differences(before: GovernancePolicy, after: GovernancePolicy): string[] {
  const out: string[] = [];
  for (const kind of ['changes', 'releases'] as const) {
    // The same difference at several levels is said once.
    const levels = new Map<string, ChangeLevel[]>();
    for (const level of LEVELS) for (const d of ruleDifferences(before, after, before[kind][level], after[kind][level])) levels.set(d, [...(levels.get(d) ?? []), level]);
    for (const [d, at] of levels) out.push(`${at.length === LEVELS.length ? 'all' : list(at)} ${kind} ${d}`);
  }
  const oversight = { none: 'has no special powers', veto: 'can veto', 'final-say': 'has the final say on major changes and releases' };
  if (before.odiPrivilege !== after.odiPrivilege) out.push(`oversight ${oversight[after.odiPrivilege]} (before, it ${oversight[before.odiPrivilege].replace('can', 'could').replace('has', 'had')})`);
  if (before.ownership.model !== after.ownership.model) out.push(after.ownership.model === 'group' ? 'several people can now own the ontology' : 'the ontology now has one owner at a time');
  const transfer = { 'owner-decides': 'the owner decides', 'member-vote': 'members vote', 'odi-approval': 'oversight approves' };
  if (before.ownership.transfer !== after.ownership.transfer) out.push(`for a new owner, ${transfer[after.ownership.transfer]} (before, ${transfer[before.ownership.transfer]})`);
  const on = (p: GovernancePolicy) => ({
    'only changes that pass their checks can be approved': !!p.requireValidation,
    'AI triage': !!p.automation.autoTriage,
    'drafting releases automatically': !!p.automation.autoDraftRelease,
    'holding merges during a release vote': p.automation.holdMergesDuringReleaseVote !== false,
    'reminders': !!p.automation.reminders,
    'autopilot': p.automation.appAutopilot !== false,
    'drafting changes from new use cases': !!p.automation.autoDraftChanges,
    'failing changes whose imports can’t be loaded': !!p.importChecks?.failOnUnresolved,
    'failing changes for problems in what they import': !!p.importChecks?.failOnImportedUnsatisfiable,
  });
  const [was, is] = [on(before), on(after)];
  for (const k of Object.keys(is) as (keyof typeof is)[]) if (was[k] !== is[k]) out.push(`${k}: ${is[k] ? 'on' : 'off'}`);
  for (const role of Object.keys(ROLE_INFO) as Role[]) {
    const [a, b] = [policyRoleLabel(before, role), policyRoleLabel(after, role)];
    if (a !== b) out.push(`${a} is now called ${b}`);
  }
  return out;
}

/** One rule's differences, each reading on from "minor changes". */
function ruleDifferences(before: GovernancePolicy, after: GovernancePolicy, a: ApprovalRule, b: ApprovalRule): string[] {
  const out: string[] = [];
  const names = (p: GovernancePolicy, roles: Role[]) => list(roles.map((r) => policyRoleLabel(p, r))) || 'nobody';
  const differ = (x: Role[], y: Role[]) => [...x].sort().join() !== [...y].sort().join();
  if (!!a.vote !== !!b.vote) out.push(b.vote ? 'now go to a vote' : 'no longer go to a vote');
  if (a.minApprovals !== b.minApprovals) out.push(`need ${b.minApprovals} sign-off${b.minApprovals === 1 ? '' : 's'} (before, ${a.minApprovals})`);
  if (differ(a.approverRoles, b.approverRoles)) out.push(`are signed off by ${names(after, b.approverRoles)} (before, ${names(before, a.approverRoles)})`);
  if (differ(a.vetoRoles, b.vetoRoles)) out.push(`can be vetoed by ${names(after, b.vetoRoles)} (before, ${names(before, a.vetoRoles)})`);
  if (a.vote && b.vote) {
    if (differ(a.vote.voterRoles, b.vote.voterRoles)) out.push(`are voted on by ${names(after, b.vote.voterRoles)} (before, ${names(before, a.vote.voterRoles)})`);
    if (a.vote.threshold !== b.vote.threshold) out.push(`need ${pct(b.vote.threshold)} of the vote (before, ${pct(a.vote.threshold)})`);
    if (a.vote.quorum !== b.vote.quorum) out.push(`need ${pct(b.vote.quorum)} of voters to vote (before, ${pct(a.vote.quorum)})`);
    if (a.vote.durationDays !== b.vote.durationDays) out.push(`have ${days(b.vote.durationDays)} to vote (before, ${days(a.vote.durationDays)})`);
    if (!!a.vote.onlyIfOpposed !== !!b.vote.onlyIfOpposed) out.push(b.vote.onlyIfOpposed ? 'go to a vote only if someone objects' : 'always go to a vote');
  }
  if (a.lazyConsensus !== b.lazyConsensus) out.push(b.lazyConsensus ? 'now pass if nobody objects' : 'no longer pass on silence');
  if (a.reviewPeriodDays !== b.reviewPeriodDays) out.push(`are open for comment for ${days(b.reviewPeriodDays)} (before, ${days(a.reviewPeriodDays)})`);
  if (!!a.selfApproval !== !!b.selfApproval) out.push(b.selfApproval ? 'can be signed off by their own author' : 'can no longer be signed off by their own author');
  if (a.autoMerge !== b.autoMerge) out.push(b.autoMerge ? 'go through by themselves once approved' : 'wait for someone to put them through once approved');
  return out;
}
