import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { policyRoleLabel, type ChangeRequestDetail, type Review } from '@concord/shared';
import { MessageSquare, RotateCcw } from 'lucide-react';
import { api } from '../../api';
import { useAction } from '../../lib/hooks';
import { standingConcerns, standingObjections } from '../../lib/objections';
import { restoreFocus } from '../../lib/focus';
import { useSession } from '../../lib/session';
import { Markdown } from '../../components/Markdown';
import { Button, Field, InlineError, Textarea } from '../../components/ui';
import { useOntology } from './Layout';

const DECIDED = ['merged', 'released', 'rejected', 'withdrawn'];

/** Who objects or asks for changes, and why, next to the decision: in Discussion alone they were easy to miss. */
export function Concerns({ cr, nameOf }: { cr: ChangeRequestDetail; nameOf: (id: string) => string | undefined }) {
  const { ontology } = useOntology();
  const { session } = useSession();
  const over = DECIDED.includes(cr.status);
  const said = standingConcerns(cr).filter((r) =>
    // The outcome above already quotes the veto that decided it.
    over ? !(cr.status === 'rejected' && cr.approvalSource === 'recorded' && cr.governance.vetoedBy.includes(r.userId))
    // Once someone leaves, only their objection still matters.
    : r.decision === 'object' || !cr.people?.[r.userId]);
  if (!said.length) return null;
  const verb = (r: Review) => (r.decision === 'object' ? (over ? 'objected' : 'objects') : 'asked for changes');
  const { lazyConsensus, vetoRoles } = cr.governance.rule;
  // An objection without a veto stops nothing, unless silence was all the change needed. People expect it to.
  const ignored = !over && !lazyConsensus && said.every((r) => r.decision === 'object') ? standingObjections(cr) : [];
  const canRequest = ['review', 'triage', 'needs-work'].includes(cr.status) && !cr.awaitingPublication;
  const vetoes = vetoRoles.map((r) => policyRoleLabel(ontology.governance, r)).join(' or ');
  return (
    <div className="space-y-2">
    <ul aria-label="Objections and requests for changes" className="space-y-3">
      {said.map((r) => (
        <li key={r.id} className="border-l-2 border-warn pl-3 text-sm">
          <span>
            <strong className="font-medium">{nameOf(r.userId) ?? 'A former member'}</strong> {verb(r)}
            {r.comment?.trim() ? ':' : ', without saying why.'}
          </span>
          {r.comment?.trim() && <Markdown text={r.comment} className="mt-0.5 break-words" />}
        </li>
      ))}
    </ul>
    {ignored.length > 0 && (
      <p className="text-xs text-muted">
        The rules here let it go ahead all the same{vetoes ? `: only an objection from ${vetoes} stops it` : ''}.{' '}
        {!canRequest ? 'It is for those deciding to weigh.' : ignored.some((r) => r.userId === session?.user?.id) ? 'To hold it until it is changed, choose Request changes.' : 'Anyone reviewing it can choose Request changes to hold it until this is settled.'}
      </p>
    )}
    </div>
  );
}

/** A decided change isn't the end of it: its edits can be proposed again, and what came of it is linked both ways. */
export function AfterDecision({ cr }: { cr: ChangeRequestDetail }) {
  const { id, ontology, hasRole } = useOntology();
  const { session } = useSession();
  const nav = useNavigate();
  const again = useAction(async () => nav(`/o/${id}/changes/${(await api.proposeAgain(cr.id)).id}`));
  if (cr.withheld || !['rejected', 'withdrawn'].includes(cr.status)) return null;
  if (cr.proposedAgainAs)
    return (
      <p className="text-sm">
        Proposed again as <Link className="text-accent hover:underline" to={`/o/${id}/changes/${cr.proposedAgainAs.id}`}>#{cr.proposedAgainAs.number}</Link>.
      </p>
    );
  if (!cr.ops.length || ontology.archivedAt || !session?.user || !(cr.authorId === session.user.id || hasRole('editor', 'steward', 'owner'))) return null;
  return (
    <div className="space-y-2">
      <Button icon={RotateCcw} className="w-full" loading={again.pending} onClick={() => void again.run()}>
        Propose again
      </Button>
      <p className="text-xs text-muted">Copies these edits into a new draft, to change before you submit it. This one stays as it is.</p>
      <InlineError error={again.error} />
    </div>
  );
}

/** A comment on a change at any stage: while it is voted on, and after it is decided. */
export function CommentBox({ cr, onUpdate }: { cr: ChangeRequestDetail; onUpdate: (d: ChangeRequestDetail) => void }) {
  const { ontology } = useOntology();
  const { session } = useSession();
  const [text, setText] = useState('');
  const send = useAction(async () => {
    const from = document.activeElement;
    const sent = text.trim();
    try {
      onUpdate(await api.review(cr.id, 'comment', sent, cr.round ?? 1));
      setText((now) => (now.trim() === sent ? '' : now));
    } finally {
      restoreFocus(from, document.getElementById('discussion-comment'));
    }
  });
  if (cr.withheld || ontology.archivedAt || !session?.user) return null;
  return (
    <div className="space-y-2 border-t border-line p-5">
      <Field label="Add a comment">
        <Textarea id="discussion-comment" rows={2} value={text} onChange={(e) => setText(e.target.value)} />
      </Field>
      <Button size="sm" icon={MessageSquare} loading={send.pending} disabled={!text.trim()} onClick={() => void send.run()}>
        Post comment
      </Button>
      <InlineError error={send.error} />
    </div>
  );
}
