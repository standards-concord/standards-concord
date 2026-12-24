import type { ChangeRequestDetail } from '@concord/shared';

/**
 * Objections that stand but don't block: the objector holds no role with a veto here. Each person's latest say counts,
 * so an objection ends when its author approves or asks for changes instead.
 */
export function standingObjections(cr: Pick<ChangeRequestDetail, 'reviews' | 'governance'>) {
  const latest = new Map<string, ChangeRequestDetail['reviews'][number]>();
  for (const r of cr.reviews) if (r.decision !== 'comment' && !r.withdrawnAt && !r.stale) latest.set(r.userId, r);
  return [...latest.values()].filter((r) => r.decision === 'object' && !cr.governance.vetoedBy.includes(r.userId));
}
