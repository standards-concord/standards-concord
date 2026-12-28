import { useId, useState } from 'react';
import { Link } from 'react-router';
import type { CallVote, Meeting } from '@concord/shared';
import { Vote as VoteIcon } from 'lucide-react';
import { api } from '../api';
import { useAction, useAsync } from '../lib/hooks';
import { Button, Card, CardHeader, InlineError, Select } from './ui';

/** Where a change request put to the call stands, in words (the call's page and the call board say the same). */
export function callVoteState(v: CallVote): string {
  if (v.status === 'voting' && v.open) return `${v.cast ?? 0} of ${v.eligible ?? 0} who may vote ${v.cast === 1 ? 'has' : 'have'} voted`;
  if (v.status === 'voting') return 'Being decided';
  if (v.status === 'review') return 'In review: its vote hasn’t opened yet';
  if (v.status === 'needs-work') return 'Sent back for changes';
  if (v.status === 'triage') return 'Being checked';
  if (v.status === 'draft') return 'Not submitted yet';
  if (v.status === 'approved' || v.status === 'merged' || v.status === 'released') return 'Decided: approved';
  if (v.status === 'rejected') return 'Decided: rejected';
  if (v.status === 'withdrawn') return 'Withdrawn';
  return v.status ? `Now ${v.status}` : 'Being decided';
}

/**
 * Voting in the call (docs/call-votes.md): a facilitator puts one of the ontology's change requests to the call, and
 * the board and the call's chat show it. People vote on the change request's page, signed in, as for any vote.
 */
export function CallVoteCard({ m, ontologyId, mayPut, onChange }: { m: Meeting; ontologyId: string; mayPut: boolean; onChange: (m: Meeting) => void }) {
  const titleId = useId();
  const pickId = useId();
  const v = m.callVote;
  const open = useAsync(() => (mayPut ? api.changeRequests(ontologyId) : Promise.resolve([])), [ontologyId, mayPut]);
  // Only one anyone may see can be shown in the call (the server refuses the others too).
  const choices = (open.data ?? []).filter((c) => (c.status === 'review' || c.status === 'voting') && !c.withheld).sort((a, b) => b.number - a.number);
  const [pick, setPick] = useState('');
  const put = useAction(async () => onChange(await api.putVoteToCall(m.id, pick)));
  const take = useAction(async () => onChange(await api.takeVoteFromCall(m.id)));
  return (
    <Card as="section" labelledBy={titleId}>
      <CardHeader icon={VoteIcon} title={<span id={titleId}>Vote in the call</span>} subtitle="Put a change request to the call: the call board shows it, and the chat gets its link. People vote on its page, signed in, as for any vote." />
      <div className="space-y-3 px-5 py-3 text-sm">
        {v ? (
          <div className="space-y-1" data-testid="call-vote">
            <p className="font-medium">
              <Link to={`/o/${ontologyId}/changes/${v.changeRequestId}`} className="text-accent hover:underline">
                Change request #{v.number}: {v.title}
              </Link>
            </p>
            <p className="text-muted" data-testid="call-vote-state" aria-live="polite">
              {callVoteState(v)}
              {v.open && v.closesAt && <>. It closes {new Date(v.closesAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}, or sooner once the result is certain.</>}
            </p>
            <p className="text-xs text-subtle">Put to the call by {v.by}. Votes said in the call or typed in its chat don’t count.</p>
            {mayPut && (
              <Button size="sm" variant="ghost" loading={take.pending} onClick={() => void take.run()}>
                Take it off the call board
              </Button>
            )}
          </div>
        ) : (
          <p className="text-muted">No change request is put to the call.</p>
        )}
        {mayPut && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void put.run();
            }}
          >
            <div className="min-w-0 flex-1">
              <label htmlFor={pickId} className="block text-xs font-medium">
                {v ? 'Put another change request to the call' : 'Change request to vote on'}
              </label>
              <Select id={pickId} value={pick} onChange={(e) => setPick(e.target.value)} className="w-full">
                <option value="">{open.loading ? 'Loading…' : choices.length ? 'Choose one being decided' : 'None is being decided'}</option>
                {choices.map((c) => (
                  <option key={c.id} value={c.id}>
                    #{c.number} {c.title} ({c.status === 'voting' ? 'voting' : 'in review'})
                  </option>
                ))}
              </Select>
            </div>
            <Button type="submit" size="sm" variant="primary" loading={put.pending} disabled={!pick}>
              Put to the call
            </Button>
          </form>
        )}
        <InlineError error={put.error || take.error || open.error} />
      </div>
    </Card>
  );
}
