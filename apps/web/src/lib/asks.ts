import type { ChangeRequest, GovernancePolicy, Membership, Review, Role } from '@concord/shared';

/*
 * What is waiting for someone is decided on the server (apps/server/src/services/waiting.ts) and read with
 * api.waiting. These two only help a change's own page explain oversight's part.
 */

/** Whether oversight must approve this change before it can pass (governance.ts evaluate()). */
export function needsOdiApproval(policy: GovernancePolicy, cr: ChangeRequest): boolean {
  return policy.odiPrivilege === 'final-say' && (cr.classification?.level ?? 'minor') === 'major';
}

const roleOf = (members: Membership[], userId: string): Role[] => members.find((m) => m.userId === userId)?.roles ?? [];

/**
 * Whether someone who holds the oversight role has approved the current edits. As on the server, only each
 * person's latest decision since the edits last changed counts, and roles are read from today's members.
 */
export function odiApproved(reviews: Pick<Review, 'userId' | 'decision' | 'at'>[], members: Membership[], since: string): boolean {
  const latest = new Map<string, string>();
  for (const r of [...reviews].sort((a, b) => a.at.localeCompare(b.at))) if (r.decision !== 'comment' && r.at >= since) latest.set(r.userId, r.decision);
  return [...latest].some(([userId, decision]) => decision === 'approve' && roleOf(members, userId).includes('odi'));
}
