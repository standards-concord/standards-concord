import { policyRoleLabel, type OwnershipTransferView } from '@concord/shared';
import { Check, Crown, Minus, ThumbsDown, ThumbsUp, X } from 'lucide-react';
import { api, type VoteChoice } from '../../api';
import { Button, Card, CardHeader, InlineError } from '../../components/ui';
import { useAction } from '../../lib/hooks';
import { duration, formatDate, inFavour, pct, plural } from '../../lib/format';
import { useSession } from '../../lib/session';
import { useOntology } from './Layout';

/** A proposed new owner, decided here by the members' votes or by oversight. */
export function OpenOwnershipTransfer({ transfer: t, onChange }: { transfer: OwnershipTransferView; onChange: (t: OwnershipTransferView) => void }) {
  const { id, ontology, reload } = useOntology();
  const { now } = useSession();
  const act = useAction(async (fn: () => Promise<OwnershipTransferView>) => {
    onChange(await fn());
    await reload();
  });
  const left = Date.parse(t.closesAt) - now();
  const single = ontology.governance.ownership.model === 'single';
  const vote = (choice: VoteChoice) => void act.run(() => api.voteOnTransfer(id, t.id, choice));
  return (
    <section aria-label="Proposed new owner">
      <Card>
        <CardHeader icon={Crown} title={`Make ${t.to.name} ${single ? 'the owner' : 'an owner'}?`} subtitle={`Proposed by ${t.from.name} on ${formatDate(t.at)}`} />
        <div className="space-y-3 p-5 text-sm">
          <p>{single ? `${t.to.name} would take over from ${t.from.name}, who keeps their other roles.` : `${t.to.name} would join the present owners.`}</p>
          <p className="text-muted">
            {t.needs === 'member-vote' ? 'Members decide by vote.' : 'Oversight decides.'} {left > 0 ? `Closes in ${duration(left)}, on ${formatDate(t.closesAt, true)}.` : 'Its time is up, and it is about to close.'}
          </p>
          {t.tally && t.rule && (
            <>
              <p aria-label="Votes so far" role="group">
                <strong className="font-medium">
                  {t.tally.yes} yes, {t.tally.no} no{t.tally.abstain ? `, ${t.tally.abstain} abstaining` : ''}
                </strong>
                . {t.tally.cast} of {plural(t.tally.eligible, 'voter')} voted.
              </p>
              <p className="text-xs text-muted">
                It passes with {inFavour(t.rule.threshold)}{t.rule.quorum ? `, if ${pct(t.rule.quorum)} vote` : ''}. It closes early once the result is certain. Voters: {t.rule.voterRoles.map((r) => policyRoleLabel(ontology.governance, r)).join(', ')}. Concord shows the count, not
                who voted which way.
              </p>
            </>
          )}
          {t.canVote && (
            <div role="group" aria-label="Your vote" className="grid max-w-md grid-cols-3 gap-2">
              <Button variant={t.myVote === 'yes' ? 'primary' : 'secondary'} aria-pressed={t.myVote === 'yes'} icon={ThumbsUp} disabled={act.pending} onClick={() => vote('yes')}>
                Yes
              </Button>
              <Button variant={t.myVote === 'no' ? 'danger' : 'secondary'} aria-pressed={t.myVote === 'no'} icon={ThumbsDown} disabled={act.pending} onClick={() => vote('no')}>
                No
              </Button>
              <Button variant={t.myVote === 'abstain' ? 'subtle' : 'secondary'} aria-pressed={t.myVote === 'abstain'} icon={Minus} disabled={act.pending} onClick={() => vote('abstain')}>
                Abstain
              </Button>
            </div>
          )}
          {t.myVote && t.canVote && <p className="text-xs text-muted">You voted {t.myVote}. You can change it while the vote is open.</p>}
          {t.canDecide && (
            <div role="group" aria-label="Oversight decision" className="flex flex-wrap gap-2">
              <Button variant="primary" icon={Check} disabled={act.pending} onClick={() => void act.run(() => api.decideTransfer(id, t.id, true))}>
                Approve
              </Button>
              <Button variant="danger" icon={X} disabled={act.pending} onClick={() => void act.run(() => api.decideTransfer(id, t.id, false))}>
                Decline
              </Button>
            </div>
          )}
          {t.canCancel && (
            <Button size="sm" variant="ghost" icon={X} disabled={act.pending} onClick={() => confirm(`Cancel the proposal to make ${t.to.name} an owner?`) && void act.run(() => api.cancelTransfer(id, t.id))}>
              Cancel proposal
            </Button>
          )}
          <InlineError error={act.error} />
        </div>
      </Card>
    </section>
  );
}

/** How the last proposal ended, kept with the transfer form. */
export function LastOwnershipTransfer({ transfer: t }: { transfer: OwnershipTransferView }) {
  if (t.status === 'open') return null;
  const verb = { completed: 'became an owner', declined: 'was turned down', cancelled: 'did not go ahead', expired: 'ran out of time' }[t.status];
  return (
    <p className="mt-3 text-xs text-muted">
      Last proposal: {t.status === 'completed' ? `${t.to.name} ${verb}` : `making ${t.to.name} an owner ${verb}`} on {formatDate(t.decidedAt)}
      {t.reason && ` (${t.reason})`}.
    </p>
  );
}
