import type { ReactNode } from 'react';
import { sameChangeRules, shownStatus, type ChangeRequest, type GovernancePolicy, type OwnershipTransferView, type ReleaseListItem } from '@concord/shared';
import { Button, Dialog } from '../../components/ui';

/** What is being decided in the group now, read as the owner saves. */
export interface OpenDecisions {
  changes: ChangeRequest[];
  releases: ReleaseListItem[];
  transfer?: OwnershipTransferView | null;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const them = (n: number) => (n === 1 ? 'it' : 'them');

/** What saving `after` does to each open decision, or nothing where the edit doesn't touch how they are decided. */
export function effectsOfSaving(before: GovernancePolicy, after: GovernancePolicy, open: OpenDecisions): { key: string; what: string; changes?: ChangeRequest[] }[] {
  const out: ReturnType<typeof effectsOfSaving> = [];
  if (!sameChangeRules(before, after)) {
    // One held for an editor to approve what it publishes is stored as needing work, but is approved.
    const byVote = open.changes.filter((c) => c.status === 'voting' || (shownStatus(c) === 'approved' && c.approvedFrom === 'voting'));
    const inReview = open.changes.filter((c) => c.status === 'review');
    const approved = open.changes.filter((c) => shownStatus(c) === 'approved' && c.approvedFrom !== 'voting');
    if (byVote.length) out.push({ key: 'votes', what: byVote.length === 1 ? 'Keeps the rules its vote opened with:' : 'Keep the rules their votes opened with:', changes: byVote });
    if (inReview.length) out.push({ key: 'review', what: `In review, and decided by the new rules from now on. That can approve ${them(inReview.length)} at once, or ask for more:`, changes: inReview });
    if (approved.length) out.push({ key: 'approved', what: `Approved but not merged yet. The new rules apply, so ${approved.length === 1 ? 'it goes' : 'any of them goes'} back to review if they ask for more:`, changes: approved });
  }
  if (!same(before.releases, after.releases) || before.odiPrivilege !== after.odiPrivilege)
    for (const r of open.releases)
      if (r.status === 'voting') out.push({ key: r.id, what: `The vote on release ${r.version} follows the new rules at once. The votes already cast count under them, so it can close now. If the new rules hold no vote on it, it ends and the release has to be drafted again.` });
  if (open.transfer?.status === 'open') out.push({ key: 'transfer', what: `The decision on making ${open.transfer.to.name} an owner carries on by the rules it opened with.` });
  return out;
}

/** Shown when an owner saves a policy while things are being decided: what becomes of each, before it happens. */
export function PolicySaveDialog({ effects, pending, error, onSave, onClose }: { effects: ReturnType<typeof effectsOfSaving>; pending: boolean; error?: ReactNode; onSave: () => void; onClose: () => void }) {
  return (
    <Dialog
      open
      onClose={() => !pending && onClose()}
      title="Decisions still open"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            Keep editing
          </Button>
          <Button variant="primary" loading={pending} onClick={onSave}>
            Save the policy
          </Button>
        </>
      }
    >
      <p className="mb-3 text-sm text-muted">This is what saving the new policy does to them.</p>
      <ul className="space-y-3 text-sm">
        {effects.map((e) => (
          <li key={e.key}>
            {e.what}
            {e.changes && (
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                {e.changes.map((c) => (
                  <li key={c.id} className="break-words">
                    #{c.number} {c.title}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
      {error}
    </Dialog>
  );
}
