import type { ChangeRequestDetail, Review } from '@concord/shared';

/** Objections and requests for changes that stand: each person's latest say, if it is one and still counts. */
export function standingConcerns(cr: Pick<ChangeRequestDetail, 'reviews'>): Review[] {
  const latest = new Map<string, Review>();
  // What people say themselves wins over what autopilot says for them, as on the server.
  for (const r of cr.reviews.filter((x) => x.decision !== 'comment' && !x.autopilot && !x.withdrawnAt).sort((a, b) => (a.round ?? 1) - (b.round ?? 1) || (a.seq ?? 0) - (b.seq ?? 0) || a.at.localeCompare(b.at))) latest.set(r.userId, r);
  return [...latest.values()].filter((r) => !r.stale && (r.decision === 'object' || r.decision === 'request-changes'));
}

/** Objections that stand but don't block: the objector holds no role with a veto here. */
export function standingObjections(cr: Pick<ChangeRequestDetail, 'reviews' | 'governance'>): Review[] {
  return standingConcerns(cr).filter((r) => r.decision === 'object' && !cr.governance.vetoedBy.includes(r.userId));
}
