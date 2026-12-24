import { policyRoleLabel, type ChangeRequestDetail, type GovernancePolicy } from '@concord/shared';
import { CircleSlash } from 'lucide-react';
import { standingObjections } from '../lib/objections';

/**
 * Who objects, why, and what that does here. An objection from someone without a veto used to appear only under
 * Discussion, so a change could merge past it without anyone deciding noticing, the objector included.
 */
export function StandingObjections({ cr, policy, nameOf, mine }: { cr: ChangeRequestDetail; policy: GovernancePolicy; nameOf: (id: string) => string; mine?: string }) {
  const objections = standingObjections(cr);
  if (!objections.length) return null;
  const rule = cr.governance.rule;
  // Under lazy consensus with a vote, any objection sends the change to that vote; the next step above says so.
  const counts = rule.lazyConsensus;
  const vetoes = rule.vetoRoles.map((r) => policyRoleLabel(policy, r));
  const yours = objections.some((o) => o.userId === mine);
  return (
    <section aria-label="Objections" className="rounded-lg border border-warn/40 bg-warn-soft p-3">
      <h3 className="flex items-center gap-2 font-medium">
        <CircleSlash aria-hidden className="size-4 shrink-0" /> {objections.length === 1 ? 'An objection stands' : `${objections.length} objections stand`}
      </h3>
      <ul className="mt-1.5 space-y-1.5">
        {objections.map((o) => (
          <li key={o.id} className="break-words">
            <span className="font-medium">{o.userId === mine ? 'You' : nameOf(o.userId)}</span>
            {o.comment ? <>: {o.comment}</> : ' gave no reason.'}
          </li>
        ))}
      </ul>
      {!counts && (
        <p className="mt-1.5 text-xs">
          The rules here let it go ahead all the same{vetoes.length ? `: only an objection from ${vetoes.join(' or ')} stops it` : ''}.{' '}
          {yours ? 'To hold it until it is changed, choose Request changes.' : 'Anyone reviewing it can choose Request changes to hold it until this is settled.'}
        </p>
      )}
    </section>
  );
}
