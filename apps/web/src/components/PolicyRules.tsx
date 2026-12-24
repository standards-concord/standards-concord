import { Link } from 'react-router';
import type { ApprovalRule, ChangeLevel, GovernancePolicy, Role } from '@concord/shared';
import { policyRoleLabel } from '@concord/shared';
import { pct, plural } from '../lib/format';
import { LevelBadge } from './badges';
import { Disclosure } from './Disclosure';
import { acceptedOnSilence, voteOnlyIfOpposed } from '../lib/governanceRules';

/** Read-only descriptions of a governance policy, shared by the Governance page and the decision cards. */

const LEVELS: ChangeLevel[] = ['patch', 'minor', 'major'];

/**
 * One plain-language line per rule, following how the server actually evaluates it
 * (services/governance.ts): lazy consensus skips sign-offs and the vote for patch and minor
 * levels unless someone objects, any oversight power adds an oversight veto, and "final say" means
 * oversight must approve major changes and releases.
 *
 * A release has no reviews. Without a vote, an owner or steward publishes it whenever they like, and one that must go to a
 * vote goes at once: sign-offs and days for comment only count where silence can carry it (see policyGaps.ts). Listing
 * them told groups that a release was held for a sign-off and three days when anyone who runs it could publish it.
 */
export function ruleSummary(r: ApprovalRule, level: ChangeLevel = 'minor', policy?: Pick<GovernancePolicy, 'odiPrivilege' | 'roleLabels'>, kind: 'change' | 'release' = 'change'): string {
  const roleLabel = (role: Role) => policyRoleLabel(policy, role);
  const lazySkips = acceptedOnSilence(r, level);
  const signOffs = r.approverRoles.length ? `${plural(r.minApprovals, 'sign-off')} from ${r.approverRoles.map(roleLabel).join(' or ')}` : `${plural(r.minApprovals, 'sign-off')}, but no role is allowed to give them`;
  const parts: string[] = [];
  const reviewed = kind === 'change' || (!!r.vote && voteOnlyIfOpposed(r, level));
  const onlyOversight = policy?.odiPrivilege === 'final-say' && level === 'major' && !r.vote;
  if (!reviewed) {
    if (!r.vote && !onlyOversight) parts.push(`${roleLabel('owner')} or ${roleLabel('steward')} publishes it when it is ready, with no vote`);
  } else if (r.minApprovals > 0) parts.push(lazySkips ? `no sign-off unless someone objects (then ${signOffs})` : signOffs);
  else parts.push('no sign-off needed');
  if (kind === 'change' && r.minApprovals > 0 && r.selfApproval) parts.push('authors can approve their own');
  if (reviewed && r.reviewPeriodDays > 0) parts.push(`${plural(r.reviewPeriodDays, 'day')} open for comment`);
  if (reviewed && lazySkips) parts.push('accepted if nobody objects');
  if (r.vote) {
    const vote = voteOnlyIfOpposed(r, level) ? 'a vote only if someone objects' : 'a vote';
    const turnout = r.vote.quorum ? `, ${pct(r.vote.quorum)} turnout` : '';
    parts.push(`${vote} (${pct(r.vote.threshold)} in favour${turnout})`);
  }
  const odi = policy && policy.odiPrivilege !== 'none';
  if (odi && policy.odiPrivilege === 'final-say' && level === 'major') parts.push('Oversight must approve');
  const veto = [...r.vetoRoles, ...(odi && !r.vetoRoles.includes('odi') ? (['odi'] as Role[]) : [])];
  if (veto.length) parts.push(`${veto.map(roleLabel).join(' or ')} can block it`);
  if (r.autoMerge && (kind === 'change' || r.vote || onlyOversight)) parts.push(kind === 'release' ? 'published automatically' : 'merged automatically');
  return parts.join(' · ');
}

export function RuleList({ rules, policy, label, kind = 'change' }: { rules: Record<ChangeLevel, ApprovalRule>; policy: GovernancePolicy; label: string; kind?: 'change' | 'release' }) {
  return (
    <ul className="space-y-1.5 text-sm" aria-label={label}>
      {LEVELS.map((l) => (
        <li key={l} className="flex items-start gap-2">
          <LevelBadge level={l} className="mt-0.5 w-14 shrink-0 justify-center" />
          <span>{ruleSummary(rules[l], l, policy, kind)}</span>
        </li>
      ))}
    </ul>
  );
}

/** Rules that apply to every change and release, whatever its level. */
export function alwaysRules(policy: GovernancePolicy): string[] {
  return [
    policy.odiPrivilege === 'veto' && 'Oversight can veto any change or release',
    policy.odiPrivilege === 'final-say' && 'Oversight can veto anything and must approve major changes and releases',
    policy.requireValidation && 'changes that fail validation can never be approved',
    policy.importChecks?.failOnUnresolved && 'an import that can’t be loaded fails validation',
    policy.importChecks?.failOnImportedUnsatisfiable && 'an unsatisfiable class in an imported ontology fails validation',
  ].filter(Boolean) as string[];
}

/**
 * The whole policy, read-only and one click away, where people review, vote and approve. People whose
 * role doesn't need the Governance section still see how every kind of change or release is decided.
 */
export function PolicyGlance({ policy, ontologyId, kind = 'change', title, className = 'border-t border-line pt-3' }: { policy: GovernancePolicy; ontologyId: string; kind?: 'change' | 'release'; title?: string; className?: string }) {
  const always = alwaysRules(policy);
  return (
    <Disclosure tone="muted" title={title ?? `How ${kind === 'release' ? 'releases' : 'changes'} are decided`} summary={policy.name} className={className}>
      <div className="space-y-3">
        <RuleList rules={kind === 'release' ? policy.releases : policy.changes} policy={policy} kind={kind} label={kind === 'release' ? 'What each kind of release needs' : 'What each kind of change needs'} />
        {always.length > 0 && (
          <p className="text-xs text-muted">
            <span className="font-medium text-fg">Always: </span>
            {always.join('; ')}.
          </p>
        )}
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
          <Link to={`/o/${ontologyId}/governance`} className="text-accent hover:underline">
            Read the full policy
          </Link>
          <Link to={`/o/${ontologyId}/governance#roles`} className="text-accent hover:underline">
            Who holds which role
          </Link>
        </p>
      </div>
    </Disclosure>
  );
}
