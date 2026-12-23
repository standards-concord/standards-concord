import type { ApprovalRule, ChangeLevel, GovernanceEvaluation, GovernancePolicy, Membership, Role } from './index.js';
import { canCastVote, policyRoleLabel } from './index.js';

/**
 * Rules a group's present members can't meet, so that a change or release they apply to would wait for ever or
 * always fail. It follows evaluate() and the release rules in apps/server/src/services/{governance,releases}.ts,
 * including where they ask for less than the policy seems to:
 * - lazy consensus waives sign-offs and the vote for patch and minor changes unless someone objects (at major level
 *   sign-offs always count, and the vote is only waived where the rule says so);
 * - authors don't count towards sign-offs unless the rule lets them approve their own changes;
 * - releases have no reviews. One without a vote is published by a steward or owner whatever its other settings say
 *   (unless oversight has the final say on it), and sign-offs only matter to a major release that passes on silence, where nobody can give them;
 * - a veto role nobody holds blocks nothing.
 */
export interface PolicyGap {
  kind: 'change' | 'release';
  level: ChangeLevel;
  need: 'approvals' | 'vote' | 'oversight' | 'release-approvals';
  /**
   * When it bites: for every one, only for changes that an approver wrote, only once someone objects, or (from
   * changeGaps) for one particular change.
   */
  scope: 'always' | 'own' | 'opposed' | 'this';
  /** Roles that could meet it. */
  roles: Role[];
  /** How many people could, and how many it takes. */
  have: number;
  needed: number;
  /** With scope 'this': the rule lets the change's writers approve it, so `have` counts them. */
  writersCount?: boolean;
}

type Rolled = Pick<Membership, 'userId' | 'roles'>;
const LEVELS: ChangeLevel[] = ['patch', 'minor', 'major'];
/** An empty list of approver roles means these, as on the server. */
const approverRoles = (r: ApprovalRule): Role[] => (r.approverRoles.length ? r.approverRoles : ['owner', 'steward', 'editor', 'reviewer']);
const holders = (members: readonly Rolled[], roles: Role[]) => members.filter((m) => m.roles.some((r) => roles.includes(r)));
const voters = (members: readonly Rolled[], roles: Role[]) => members.filter((m) => canCastVote(m.roles, roles)).length;
const onlyIfOpposed = (r: ApprovalRule, level: ChangeLevel) => !!r.vote && r.lazyConsensus && (level !== 'major' || !!r.vote.onlyIfOpposed);

export function policyGaps(policy: GovernancePolicy, members: readonly Rolled[]): PolicyGap[] {
  const gaps: PolicyGap[] = [];
  const oversightMissing = policy.odiPrivilege === 'final-say' && !holders(members, ['odi']).length;
  // Someone who didn't write a change has to be there to object to it.
  const someoneCanObject = members.length > 1;
  for (const level of LEVELS) {
    const r = policy.changes[level];
    const add = (gap: Omit<PolicyGap, 'kind' | 'level'>) => gaps.push({ kind: 'change', level, ...gap });
    const roles = approverRoles(r);
    const have = holders(members, roles).length;
    const needed = r.minApprovals;
    const waived = r.lazyConsensus && level !== 'major';
    if (have < needed) {
      if (!waived) add({ need: 'approvals', scope: 'always', roles, have, needed });
      else if (someoneCanObject) add({ need: 'approvals', scope: 'opposed', roles, have, needed });
    } else if (needed > 0 && have === needed && !waived && !r.selfApproval) add({ need: 'approvals', scope: 'own', roles, have: have - 1, needed });
    if (r.vote && !voters(members, r.vote.voterRoles)) {
      if (!onlyIfOpposed(r, level)) add({ need: 'vote', scope: 'always', roles: r.vote.voterRoles, have: 0, needed: 1 });
      else if (someoneCanObject) add({ need: 'vote', scope: 'opposed', roles: r.vote.voterRoles, have: 0, needed: 1 });
    }
    if (level === 'major' && oversightMissing) add({ need: 'oversight', scope: 'always', roles: ['odi'], have: 0, needed: 1 });
  }
  for (const level of LEVELS) {
    const r = policy.releases[level];
    const add = (gap: Omit<PolicyGap, 'kind' | 'level'>) => gaps.push({ kind: 'release', level, ...gap });
    // On a release only a voter can object, so a vote held only then is never short of voters.
    if (r.vote && !onlyIfOpposed(r, level)) {
      if (!voters(members, r.vote.voterRoles)) add({ need: 'vote', scope: 'always', roles: r.vote.voterRoles, have: 0, needed: 1 });
    } else if (r.vote && level === 'major' && r.minApprovals > 0) add({ need: 'release-approvals', scope: 'always', roles: approverRoles(r), have: 0, needed: r.minApprovals });
    if (level === 'major' && oversightMissing) add({ need: 'oversight', scope: 'always', roles: ['odi'], have: 0, needed: 1 });
  }
  return gaps;
}

/** The same for one change that is still being decided: what its evaluation asks for that nobody here can give. */
export function changeGaps(
  policy: GovernancePolicy,
  members: readonly Rolled[],
  change: { evaluation: Pick<GovernanceEvaluation, 'rule' | 'level' | 'requiredApprovals' | 'vote'>; status: string; writerIds: readonly string[] },
): PolicyGap[] {
  const { evaluation: g, status, writerIds } = change;
  if (!['draft', 'triage', 'review', 'needs-work', 'voting'].includes(status)) return [];
  const gaps: PolicyGap[] = [];
  const add = (gap: Pick<PolicyGap, 'need' | 'roles' | 'have' | 'needed' | 'writersCount'>) => gaps.push({ kind: 'change', level: g.level, scope: 'this', ...gap });
  const roles = approverRoles(g.rule);
  const have = holders(members, roles).filter((m) => g.rule.selfApproval || !writerIds.includes(m.userId)).length;
  // Once the vote is open, sign-offs have been given.
  if (status !== 'voting' && have < g.requiredApprovals) add({ need: 'approvals', roles, have, needed: g.requiredApprovals, ...(g.rule.selfApproval && { writersCount: true }) });
  if (g.vote && g.rule.vote && !voters(members, g.rule.vote.voterRoles)) add({ need: 'vote', roles: g.rule.vote.voterRoles, have: 0, needed: 1 });
  if (g.level === 'major' && policy.odiPrivilege === 'final-say' && !holders(members, ['odi']).length) add({ need: 'oversight', roles: ['odi'], have: 0, needed: 1 });
  return gaps;
}

const LEVEL_WORDS: Record<ChangeLevel, string> = { patch: 'Patch', minor: 'Minor', major: 'Major' };
const either = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`);
const signOffs = (n: number) => `${n} sign-off${n === 1 ? '' : 's'}`;
const holding = (n: number, other = '') => (n === 0 ? `nobody ${other ? 'else ' : ''}here has` : n === 1 ? `only 1 ${other}person here has` : `only ${n} ${other}people here have`);

/** What is wrong, in a sentence. */
export function policyGapText(policy: Pick<GovernancePolicy, 'roleLabels'>, gap: PolicyGap): string {
  const roles = either(gap.roles.map((r) => policyRoleLabel(policy, r)));
  const things = `${LEVEL_WORDS[gap.level]} ${gap.kind}s`;
  const subject = gap.scope === 'this' ? 'This change' : gap.scope === 'opposed' ? `If someone objects, ${things.toLowerCase()}` : things;
  const verb = (one: string, many: string) => (gap.scope === 'this' ? one : many);
  const byOthers = gap.scope === 'this' && !gap.writersCount;
  switch (gap.need) {
    case 'approvals':
      if (gap.scope === 'own') return `${things} written by an approver need ${signOffs(gap.needed)} from other people, but ${holding(gap.have, 'other ')} a role that can give one (${roles}).`;
      return `${subject} ${verb('needs', 'need')} ${signOffs(gap.needed)}${byOthers ? ' from people who didn’t write it' : ''}, but ${holding(gap.have, byOthers ? 'other ' : '')} a role that can give one (${roles}).`;
    case 'vote':
      return `${subject} ${verb('goes', 'go')} to a vote, but nobody here has a role that can vote${roles ? ` (${roles})` : ': the rule names none'}.`;
    case 'oversight':
      return `${subject} ${verb('needs', 'need')} oversight’s approval, but nobody here has the ${roles} role.`;
    case 'release-approvals':
      return `${things} pass if nobody objects, but the rule also asks for ${signOffs(gap.needed)}, and releases have no sign-offs to give.`;
  }
}

/** What an owner or steward can do about it. */
export function policyGapFix(policy: Pick<GovernancePolicy, 'roleLabels'>, gap: PolicyGap): string {
  const short = gap.needed - gap.have;
  switch (gap.need) {
    case 'approvals':
      return `Give ${short === 1 ? 'one more person' : `${short} more people`} one of those roles, ${gap.scope === 'this' ? `or change the rule for ${gap.level} changes` : gap.scope === 'own' ? 'lower the minimum approvals, or let approvers approve their own changes' : 'or lower the minimum approvals'}.`;
    case 'vote':
      return 'Give people a voting role, or change who votes.';
    case 'oversight':
      return `Give someone the ${policyRoleLabel(policy, 'odi')} role, or change the oversight powers.`;
    case 'release-approvals':
      return 'Set the minimum approvals to 0, or hold a vote every time.';
  }
}
