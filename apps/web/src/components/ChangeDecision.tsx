import type { ReactNode } from 'react';
import type { ChangeRequestDetail, GovernancePolicy, MemberProfile } from '@concord/shared';
import { changeOutcome, outcomeIsRecomputed } from '../lib/changeOutcome';
import { ApprovalRecord } from './ApprovalRecord';
import { Disclosure } from './Disclosure';
import { GovernancePanel } from './GovernancePanel';

const RECOMPUTED = 'Concord didn’t keep a record of this decision at the time, so the rules and counts here apply today’s policy and members. They may not match what counted then.';

/** How a change that is no longer open was decided: the record kept at the time, or for an older one, plainly not that. */
export function ChangeDecision({ cr, roleLabels, userById, notice }: { cr: ChangeRequestDetail; roleLabels?: GovernancePolicy['roleLabels']; userById: (id?: string) => Pick<MemberProfile, 'name'> | undefined; notice?: ReactNode }) {
  const outcome = changeOutcome(cr, (id) => userById(id)?.name);
  // Withdrawn, so never decided: there is no approval to show, only how far it had got.
  if (cr.status === 'withdrawn' || !cr.approvalSource) return <GovernancePanel g={cr.governance} roleLabels={roleLabels} outcome={outcome} notice={notice} />;
  const recorded = cr.approvalSource === 'recorded';
  const merged = cr.status === 'merged' || cr.status === 'released';
  const at = [...cr.timeline].reverse().find((e) => e.type === 'status' && (merged ? /^merged\b/ : /^rejected\b/).test(e.message))?.at ?? cr.statusSince;
  const counted = cr.governance.vote?.voters;
  const votes = cr.votes.filter((v) => !v.withdrawnAt && (counted ? counted.includes(v.userId) : !v.stale));
  return (
    <div className="space-y-4 text-sm">
      <div className="rounded-lg bg-accent-soft p-3">
        <p data-testid="decision-outcome">{outcome}</p>
        {outcomeIsRecomputed(cr) && <p className="mt-2 text-xs text-muted">{RECOMPUTED}</p>}
      </div>
      {notice}
      <Disclosure title="Approval details" tone="muted">
        <div className="space-y-4">
          <p className="text-xs text-muted" data-testid="approval-source">
            {recorded ? `Recorded when this change was ${merged ? 'approved' : 'rejected'}${cr.governance.policyName ? `, under the policy “${cr.governance.policyName}”` : ''}. Later changes to the policy or members don’t change it.` : RECOMPUTED}
          </p>
          <ApprovalRecord g={cr.governance} outcome={merged ? 'approved' : 'rejected'} decidedAt={at} votes={votes} userById={userById} subject="change" timing={recorded ? 'recorded' : 'unavailable'} />
        </div>
      </Disclosure>
    </div>
  );
}
