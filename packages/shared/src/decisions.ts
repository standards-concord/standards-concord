import type { ApprovalRule, ChangeLevel, ChangeRequest, GovernanceEvaluation, GovernancePolicy } from './index.js';

/** The rules a vote on a change opened with, kept with the change until its edits go back to review. */
export interface VoteRules {
  /** The policy's name then. */
  name: string;
  /** For every level: a change re-checked against the draft can turn out to be a bigger one while its vote is open. */
  changes: Record<ChangeLevel, ApprovalRule>;
  odiPrivilege: GovernancePolicy['odiPrivilege'];
}

/** What a policy says about deciding changes, to keep with a vote or to compare two policies by. */
export const voteRulesOf = (policy: Pick<GovernancePolicy, 'name' | 'changes' | 'odiPrivilege'>): VoteRules => ({ name: policy.name, changes: policy.changes, odiPrivilege: policy.odiPrivilege });

/** The policy a change is decided by: the present one, with the rules its vote opened with where it has gone to a vote. */
export function policyForChange<P extends GovernancePolicy>(policy: P, cr: Pick<ChangeRequest, 'voteRules'>): P {
  return cr.voteRules ? { ...policy, ...cr.voteRules } : policy;
}

/** Whether two policies decide changes by the same rules, or a policy still has those a vote opened with. */
export function sameChangeRules(a: Pick<GovernancePolicy, 'changes' | 'odiPrivilege'>, b: Pick<GovernancePolicy, 'changes' | 'odiPrivilege'>): boolean {
  // Key order and missing settings make no difference.
  const plain = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(plain) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined).sort(([k], [l]) => (k < l ? -1 : 1)).map(([k, v]) => [k, plain(v)])) : x;
  return a.odiPrivilege === b.odiPrivilege && JSON.stringify(plain(a.changes)) === JSON.stringify(plain(b.changes));
}

const pct = (n: number) => `${Math.round(n * 100)}%`;

/** "4 in favour, 1 against, 2 abstentions", or undefined where there was no vote. */
export function tallyText(g: Pick<GovernanceEvaluation, 'vote'>): string | undefined {
  const v = g.vote;
  return v && `${v.yes} in favour, ${v.no} against${v.abstain ? `, ${v.abstain} abstention${v.abstain === 1 ? '' : 's'}` : ''}`;
}

/**
 * Why a vote failed, in sentences a reader needs beside the tally. Empty where the record can't say (an older
 * decision, worked out again from today's rules) and for a veto, which has its own words.
 */
export function whyRejected(g: Pick<GovernanceEvaluation, 'rule' | 'vote' | 'vetoedBy' | 'unmet' | 'next'> & Partial<Pick<GovernanceEvaluation, 'oversight'>>): string[] {
  if (g.vetoedBy.length || !g.unmet?.length) return [];
  // A release closed for another reason than its votes: more merged meanwhile, or the policy dropped the vote.
  if (g.unmet.length === 1 && g.unmet[0] === g.next) return [g.next];
  const v = g.vote;
  const rule = g.rule.vote;
  const why: string[] = [];
  if (v && rule) {
    // One that enough people voted against closes early, before turnout matters.
    if (!v.quorumMet && v.settled !== 'fail')
      why.push(v.eligible ? `Too few people voted: ${v.cast} of the ${v.eligible} who could, and at least ${pct(rule.quorum)} had to.` : 'Nobody held a role that could vote.');
    if (!v.thresholdMet && v.yes + v.no > 0 && rule.threshold > 0.01) why.push(`At least ${pct(rule.threshold)} of the yes and no votes had to be in favour.`);
    else if (!v.thresholdMet && v.quorumMet && !v.yes && rule.threshold > 0.01) why.push('Nobody voted for it.');
  }
  // Where the vote was lost anyway, oversight's approval would have changed nothing.
  if (g.oversight === 'missing' && (!v || v.thresholdMet || (rule?.threshold ?? 1) <= 0.01)) why.push('Oversight had to approve it, and did not.');
  return why;
}

/** The vote and why it failed, on one line: "1 in favour, 0 against. Too few people voted: ...". Empty if neither is known. */
export function rejectionText(g: Parameters<typeof whyRejected>[0]): string {
  const why = whyRejected(g);
  const tally = why.length === 1 && why[0] === g.next ? undefined : tallyText(g);
  return [tally && `${tally}.`, ...why].filter(Boolean).join(' ');
}
