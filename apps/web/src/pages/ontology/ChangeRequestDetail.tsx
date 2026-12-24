import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { aiDrafter, canCastVote, changeGaps, isReport, policyForChange, policyRoleLabel, sameChangeRules, type ChangeOp, type ChangeRequestDetail } from '@concord/shared';
import { ArrowLeft, Check, CircleSlash, ClipboardList, GitMerge, Lightbulb, MessageSquare, Send, ShieldCheck, ThumbsDown, ThumbsUp, TriangleAlert, Undo2, X, Minus, CheckCheck, ShieldAlert, History, Scale, PenLine, ScanSearch, FileDiff, Sparkles } from 'lucide-react';
import { api, ApiError, type ReviewDecision, type VoteChoice } from '../../api';
import { useAction, useAsync } from '../../lib/hooks';
import { useSession } from '../../lib/session';
import { formatDate, plural, relativeTime, titleCase } from '../../lib/format';
import { makeLabeler } from '../../lib/ontology';
import { LevelBadge, OriginIcon, RoleChips } from '../../components/badges';
import { GovernancePanel } from '../../components/GovernancePanel';
import { PolicyGaps } from '../../components/PolicyGaps';
import { PolicyGlance } from '../../components/PolicyRules';
import { OpCards, TermChanges } from '../../components/OpsView';
import { ChangeRequestEditDialog, type RequestEdit, type RequestPatch } from '../../components/ChangeRequestEdit';
import { changeEditsBasis } from '../../lib/changeRequestEdits';
import { expandIRI } from '@concord/core/names';
import { termNamespace } from '@concord/core/term-rules';
import { TurtleDiff } from '../../components/code/TurtleDiff';
import { ValidationDetails, validationVerdict } from '../../components/Validation';
import { AppChecksCard, AutopilotBadge } from '../../components/AppChecks';
import { voteStanding } from '../../lib/voteStanding';
import { ChangeStatusBubble } from '../../components/Phase';
import { Markdown } from '../../components/Markdown';
import { Disclosure, Popover } from '../../components/Disclosure';
import { Avatar, Badge, Button, Card, CardHeader, Dialog, ErrorCard, InlineError, Loading, Textarea, cx } from '../../components/ui';
import { UseCaseRefLink } from '../../components/UseCaseSharing';
import { useOntology } from './Layout';
import { MergePolicyNotice } from './MergePolicyNotice';
import { needsOdiApproval, odiApproved } from '../../lib/asks';
import { ChangeDecision } from '../../components/ChangeDecision';
import { approveEffect, objectEffect, requestChangesEffect, vetoEffect, voteEffect } from '../../lib/decisionEffects';
import { restoreFocus } from '../../lib/focus';
import { usePageTitle } from '../../lib/pageTitle';
import { ReasonDialog } from '../../components/ReasonDialog';
import { AfterDecision, CommentBox, Concerns } from './ChangeVoices';

/** Where the keyboard goes when the button that was pressed has gone, e.g. once a decision settles the change. */
const decisionPanel = () => document.getElementById('decision');

/** What approving a change drafted from use cases would publish, shared by the card that shows it and the button that approves it. */
function usePublication(cr: ChangeRequestDetail, onUpdate: (d: ChangeRequestDetail) => void) {
  const needed = cr.origin.type === 'synthesis' && !cr.withheld && !['merged', 'released', 'rejected', 'withdrawn'].includes(cr.status);
  const pub = useAsync(async () => (needed ? api.publication(cr.id) : undefined), [needed, cr.id, cr.opsUpdatedAt, cr.title, cr.status, cr.privacyCleared?.fingerprint]);
  const approve = useAction(async (fingerprint: string) => {
    const pressed = document.activeElement;
    try {
      onUpdate(await api.approvePublication(cr.id, fingerprint));
    } catch (e) {
      await pub.reload(); // Changed since it was shown (409): show what is there now.
      throw e;
    } finally {
      restoreFocus(pressed, decisionPanel());
    }
  });
  return { needed, pub, approve };
}
type Publication = ReturnType<typeof usePublication>;

function ApprovePublishing({ publication: { pub, approve }, className }: { publication: Publication; className?: string }) {
  const p = pub.data;
  return (
    <Button variant="primary" icon={Check} className={className} loading={approve.pending} disabled={!p} onClick={() => p && void approve.run(p.fingerprint)}>
      Approve exactly this for publishing
    </Button>
  );
}

/**
 * A request drafted from use cases (which may be private) is published only
 * as an editor approved it: this shows exactly what merging it would publish,
 * highlights what looks like a use case title or a person's name (a hint,
 * never a verdict), and approves that exact version.
 */
function PublicationApproval({ cr, publication }: { cr: ChangeRequestDetail; publication: Publication }) {
  const { hasRole, userById } = useOntology();
  const { pub, approve } = publication;
  const p = pub.data;
  const approved = !!p && cr.privacyCleared?.fingerprint === p.fingerprint;
  const hinted = p ? p.hints.length + p.statements.filter((st) => st.hint).length : 0;
  const kind = (k: 'use case title' | 'name') => (k === 'name' ? 'a person’s name' : 'a use case title');
  const short = (iri: string) => iri.replace(/^.*[#/]/, '') || iri;
  return (
    <Card>
      <CardHeader icon={ShieldCheck} title="What this publishes" subtitle="Drafted from use cases, which may be private. An editor approves exactly this before it is merged." />
      <div className="space-y-3 p-5 text-sm" data-testid="publication">
        {pub.error && !p ? (
          <ErrorCard title="Couldn’t work out what this publishes" error={pub.error} onRetry={() => void pub.reload()} />
        ) : !p ? (
          <Loading label="Working out what this publishes…" />
        ) : (
          <>
            {approved ? (
              <p className="rounded-lg bg-ok-soft p-2.5 text-ok" data-testid="publication-approved">
                Approved by {userById(cr.privacyCleared!.by)?.name ?? 'an editor'} {relativeTime(cr.privacyCleared!.at, Date.now())}. Any change needs approving again.
              </p>
            ) : hinted ? (
              <p className="rounded-lg bg-warn-soft p-2.5 text-warn" role="note">
                {plural(hinted, 'item')} may name a use case or a person (highlighted). The check can miss things, so read it all.
              </p>
            ) : (
              <p className="text-muted">Nothing below looks private, but the check can miss things, so read it all.</p>
            )}
            <dl className="space-y-2">
              <div>
                <dt className="text-xs font-medium text-muted">Title (in the commit and the release notes)</dt>
                <dd className={cx('mt-0.5 break-words', p.hints.some((h) => h.where === 'the title') && 'rounded bg-warn-soft px-1')}>{p.title}</dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-muted">Statements added to the public ontology ({p.statements.length})</dt>
                <dd>
                  <ul className="mt-1 max-h-72 space-y-1 overflow-auto">
                    {p.statements.map((st, i) => (
                      <li key={i} data-statement data-hint={st.hint ?? undefined} className={cx('break-words rounded px-1 font-mono text-xs', st.hint && 'bg-warn-soft')}>
                        <span className="block font-sans">
                          <span className="font-medium">{short(st.subject)}</span> · {short(st.predicate)} · {st.object}
                        </span>
                        {/* Exactly as published: full IRIs, language and datatype. A private name can sit anywhere in an IRI. */}
                        <code className="block text-muted" data-nt>
                          {st.nt}
                        </code>
                        {st.hint && <span className="sr-only"> (may be {kind(st.hint)})</span>}
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
              {p.kgcl.length > 0 && (
                <div>
                  <dt className="text-xs font-medium text-muted">Edit list (in the commit and the release notes)</dt>
                  <dd>
                    <ul className="mt-1 space-y-0.5 font-mono text-xs">
                      {p.kgcl.map((k, i) => (
                        <li key={i} className="break-words">
                          {k}
                        </li>
                      ))}
                    </ul>
                  </dd>
                </div>
              )}
            </dl>
            {/* Once nothing else is awaited, the button is in the Decision panel instead. */}
            {!approved && !cr.awaitingPublication && hasRole('editor', 'steward', 'owner') && <ApprovePublishing publication={publication} />}
            {!cr.awaitingPublication && <InlineError error={approve.error} />}
          </>
        )}
      </div>
    </Card>
  );
}

type Ask = 'veto' | 'object' | 'request-changes' | 'answer';

/** A button and, beside it, what pressing it does under this group's rules. */
function Choice({ effect, button }: { effect: string; button: (describedBy: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="grid grid-cols-[10.75rem_minmax(0,1fr)] items-center gap-3">
      {button(id)}
      <p id={id} className="text-xs text-muted">{effect}</p>
    </div>
  );
}

function ActionBar({ cr, onUpdate, publication }: { cr: ChangeRequestDetail; onUpdate: (d: ChangeRequestDetail) => void; publication: Publication }) {
  const { hasRole, myRoles, ontology } = useOntology();
  const { session } = useSession();
  const uid = session?.user?.id;
  const [comment, setComment] = useState('');
  const [reviseOpen, setReviseOpen] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [ask, setAsk] = useState<Ask>();
  const pressed = useRef<Element>(null);
  const [sent, setSent] = useState(0);
  const askFor = (a: Ask) => {
    pressed.current = document.activeElement;
    act.clearError();
    setAsk(a);
  };
  const act = useAction(async (fn: () => Promise<ChangeRequestDetail>, said?: string) => {
    const from = ask ? pressed.current : document.activeElement;
    try {
      onUpdate(await fn());
    } catch (e) {
      if (!ask) restoreFocus(from, decisionPanel()); // An open dialog keeps the keyboard, and shows what went wrong.
      throw e;
    }
    setAsk(undefined);
    setSent((n) => n + 1);
    restoreFocus(from, decisionPanel());
    // Clear only what was sent with it: text typed while the request was on its way is kept, not wiped.
    setComment((now) => (said !== undefined && now.trim() === said ? '' : now));
  });
  /** The last instruction that no edit came of, so it isn't mistaken for one that worked. */
  const [notUnderstood, setNotUnderstood] = useState<string>();
  const revise = useAction(async () => {
    setNotUnderstood(undefined);
    const revised = await api.revise(cr.id, instruction.trim());
    onUpdate(revised);
    if (JSON.stringify(revised.ops) === JSON.stringify(cr.ops)) return setNotUnderstood(instruction);
    setReviseOpen(false);
    setInstruction('');
  });

  const isAuthor = cr.authorId === uid;
  const canEdit = isAuthor || hasRole('editor', 'steward', 'owner');
  const open = ['draft', 'triage', 'review', 'voting', 'approved', 'needs-work'].includes(cr.status);
  const voterRoles = cr.governance.rule.vote?.voterRoles ?? [];
  // The same check the server uses to accept and count a vote.
  const canVote = cr.status === 'voting' && canCastVote(myRoles, voterRoles);
  const myLatestVote = [...cr.votes].reverse().find((v) => v.userId === uid);
  const myVote = myLatestVote?.stale ? undefined : myLatestVote;
  // A "no" stands when the edits change; anything else is asked again.
  const myVoteOnEarlierEdits = !!myLatestVote && (myLatestVote.editsVersion ?? 1) !== (cr.editsVersion ?? 1);
  const myReview = [...cr.reviews].reverse().find((r) => r.userId === uid && r.decision !== 'comment');
  const c = comment.trim() || undefined;
  // Decisions name the round on screen, so one made on a version that has since changed is refused.
  const review = (d: ReviewDecision, said = c) => act.run(() => api.review(cr.id, d, said, cr.round ?? 1), c);
  const vote = (ch: VoteChoice) => act.run(() => api.voteChangeRequest(cr.id, ch, c, cr.round ?? 1), c);
  // Whoever wrote the edits can't send them back or object to them; they edit or withdraw instead.
  const wroteEdits = isAuthor || !!cr.revisedBy?.includes(uid ?? '');
  const canPublish = hasRole('editor', 'steward', 'owner');
  // Under final say the vote can open before oversight approves, but cannot pass without it.
  const odiNeeded = needsOdiApproval(policyForChange(ontology.governance, cr), cr);
  // Reviews from an earlier round (before a resubmission or new edits) don't count, as on the server.
  const odiDone = odiNeeded && odiApproved(cr.reviews.filter((r) => !r.stale), ontology.members ?? [], '');

  // Whoever holds a veto rejects the change by objecting, so that is what the button says.
  const veto = !wroteEdits && cr.governance.rule.vetoRoles.some((r) => myRoles.includes(r));
  // A member of the group reviews; proposing a first change makes someone one, which this page may not have loaded yet.
  const reviewing = ['review', 'triage', 'needs-work'].includes(cr.status) && !cr.awaitingPublication;
  const empty = !cr.ops.length;

  if (!open) return null;
  const withdrawButton = (isAuthor || hasRole('steward', 'owner')) && (
    <Button size="sm" variant="ghost" icon={X} disabled={act.pending} onClick={() => confirm('Withdraw this change request?') && void act.run(() => api.withdraw(cr.id))}>
      Withdraw
    </Button>
  );
  // Nothing about it is shown to them, so there is nothing to decide on.
  if (cr.withheld) return withdrawButton ? <div className="space-y-3">{withdrawButton}<InlineError error={act.error} /></div> : <p className="text-xs text-muted">Nothing for you to do here.</p>;

  const vetoChoice = veto && (
    <Choice
      effect={vetoEffect}
      button={(by) => (
        <Button variant="ghost" icon={ShieldAlert} className="text-danger" aria-describedby={by} disabled={act.pending} onClick={() => askFor('veto')}>
          Veto
        </Button>
      )}
    />
  );

  return (
    <div className="space-y-3">
      {cr.awaitingPublication && canPublish && (
        <div className="space-y-2" data-testid="publication-hold">
          <p className="text-xs text-muted">Read all of “What this publishes” first.</p>
          <ApprovePublishing publication={publication} className="w-full" />
          <InlineError error={publication.approve.error} />
        </div>
      )}
      {(cr.status === 'draft' || cr.status === 'needs-work') && canEdit && !empty && !cr.awaitingPublication && (
        <Button variant="primary" icon={Send} className="w-full" loading={act.pending} onClick={() => void act.run(() => api.submitChangeRequest(cr.id))}>
          {cr.status === 'draft' ? 'Submit for review' : 'Resubmit'}
        </Button>
      )}
      <div className="space-y-2">
        <Textarea rows={2} value={comment} onChange={(e) => setComment(e.target.value)} aria-label="Comment" placeholder={cr.status === 'voting' || (reviewing && !empty) ? 'Add a comment, on its own or with your decision…' : 'Add a comment…'} />
        <Button size="sm" variant="ghost" icon={MessageSquare} disabled={act.pending || !c} onClick={() => void review('comment')}>
          Comment
        </Button>
      </div>
      {/* Reviewers can still act while it needs work, e.g. approve once their concern is answered. */}
      {reviewing && !empty && (myRoles.length > 0 || isAuthor) && (
        <>
          <div className="space-y-2">
            <Choice
              effect={approveEffect(cr, policyForChange(ontology.governance, cr), myRoles, wroteEdits)}
              button={(by) => (
                <Button variant="primary" icon={Check} aria-describedby={by} disabled={act.pending} onClick={() => void review('approve')}>
                  Approve
                </Button>
              )}
            />
            {!wroteEdits && (
              <Choice
                effect={requestChangesEffect}
                button={(by) => (
                  <Button icon={Undo2} aria-describedby={by} disabled={act.pending} onClick={() => askFor('request-changes')}>
                    Request changes
                  </Button>
                )}
              />
            )}
            {!wroteEdits && !veto && (
              <Choice
                effect={objectEffect(cr)}
                button={(by) => (
                  <Button variant="ghost" icon={CircleSlash} className="text-danger" aria-describedby={by} disabled={act.pending} onClick={() => askFor('object')}>
                    Object
                  </Button>
                )}
              />
            )}
            {vetoChoice}
          </div>
          {wroteEdits && <p className="text-xs text-muted">To change them, edit them or withdraw the request.</p>}
          {myReview?.stale ? (
            <p role="status" className="rounded-lg bg-warn-soft px-3 py-2 text-xs">
              Your “{myReview.decision.replace('-', ' ')}” was for an earlier round, before this was resubmitted or its edits changed, so it no longer counts. Please review it again.
            </p>
          ) : (
            myReview && <p className="text-xs text-muted">You previously chose “{myReview.decision.replace('-', ' ')}”.</p>
          )}
        </>
      )}
      {cr.status === 'voting' && (
        <>
          <div className="grid grid-cols-3 gap-2">
            <Button variant={myVote?.choice === 'yes' ? 'primary' : 'secondary'} icon={ThumbsUp} disabled={act.pending || !canVote} onClick={() => void vote('yes')}>
              Yes
            </Button>
            <Button variant={myVote?.choice === 'no' ? 'danger' : 'secondary'} icon={ThumbsDown} disabled={act.pending || !canVote} onClick={() => void vote('no')}>
              No
            </Button>
            <Button variant={myVote?.choice === 'abstain' ? 'subtle' : 'secondary'} icon={Minus} disabled={act.pending || !canVote} onClick={() => void vote('abstain')}>
              Abstain
            </Button>
          </div>
          <p className="text-xs text-muted">{voteEffect(cr)}</p>
          {!canVote && <p className="text-xs text-muted">Only {voterRoles.map((role) => policyRoleLabel(ontology.governance, role)).join(', ')} can vote on this.</p>}
          {odiNeeded && !odiDone && myRoles.includes('odi') && (
            <div className="space-y-1.5 border-t border-line pt-3" data-testid="odi-approval">
              <p className="text-xs text-muted">This major change cannot pass the vote until oversight approves it.</p>
              <Button variant="primary" icon={ShieldCheck} className="w-full" disabled={act.pending} onClick={() => void review('approve')}>
                Approve as oversight
              </Button>
            </div>
          )}
          {odiNeeded && odiDone && <p className="text-xs text-muted">Oversight has approved this change.</p>}
          {myVote && !myVoteOnEarlierEdits && <p className="text-xs text-muted">You voted “{myVote.choice}”. You can change your vote while it’s open.</p>}
          {myVote && myVoteOnEarlierEdits && (
            <p role="status" className="text-xs text-warn">You voted “no” on earlier edits. It still counts until you change it, so look at the new edits and vote again if your view has changed.</p>
          )}
          {!myVote && myLatestVote && (
            <p role="status" className="text-xs text-warn">You voted “{myLatestVote.choice}” on earlier edits, which no longer counts. Please look at the new edits and vote again.</p>
          )}
        </>
      )}
      {(cr.status === 'voting' || cr.status === 'approved' || cr.awaitingPublication) && vetoChoice}
      {cr.mergeHold && <MergePolicyNotice message={cr.mergeHold} />}
      {cr.status === 'approved' && (
        <Button variant="primary" icon={GitMerge} className="w-full" loading={act.pending} disabled={!!cr.mergeHold || !hasRole('editor', 'steward', 'owner')} onClick={() => void act.run(() => api.merge(cr.id))}>
          Merge into working draft
        </Button>
      )}
      {cr.status === 'approved' && !hasRole('editor', 'steward', 'owner') && <p className="text-xs text-muted">An editor or steward will merge this.</p>}
      <div className="flex flex-wrap gap-2 border-t border-line pt-3">
        {['draft', 'review', 'needs-work', 'triage'].includes(cr.status) && !cr.awaitingPublication && (
          <Button size="sm" icon={PenLine} onClick={() => setReviseOpen(true)}>
            Ask AI to revise
          </Button>
        )}
        {(empty || (isReport(cr) && (isAuthor || hasRole('steward', 'owner') || (['draft', 'triage', 'needs-work'].includes(cr.status) && !cr.awaitingPublication)))) && canEdit && (
          <Button size="sm" icon={CheckCheck} disabled={act.pending} onClick={() => askFor('answer')}>
            Close with an answer
          </Button>
        )}
        {withdrawButton}
      </div>
      {!ask && <InlineError error={act.error} />}
      <ReasonDialog
        open={ask === 'veto' || ask === 'object' || ask === 'request-changes'}
        onClose={() => setAsk(undefined)}
        title={ask === 'veto' ? 'Veto this change?' : ask === 'object' ? 'Object to this change?' : 'Request changes?'}
        hint="Everyone who can see the change sees this."
        confirm={ask === 'veto' ? 'Veto the change' : ask === 'object' ? 'Object' : 'Request changes'}
        danger={ask === 'veto'}
        initial={comment.trim()}
        onConfirm={(why) => review(ask === 'request-changes' ? 'request-changes' : 'object', why)}
        error={act.error}
        sent={sent}
      >
        {ask === 'veto' ? 'This rejects the change, whatever anyone else says. Its edits can be proposed again as a new change.' : ask === 'object' ? objectEffect(cr) : requestChangesEffect}
      </ReasonDialog>
      <ReasonDialog
        open={ask === 'answer'}
        onClose={() => setAsk(undefined)}
        title="Close with an answer"
        label="Answer"
        hint="Everyone who can see the request sees this."
        confirm="Close the request"
        initial={comment.trim()}
        max={4000}
        onConfirm={(answer) => act.run(() => api.closeChangeRequest(cr.id, answer), c)}
        error={act.error}
        sent={sent}
      >
        Nothing in the ontology changes.
      </ReasonDialog>
      <Dialog
        open={reviseOpen}
        onClose={() => setReviseOpen(false)}
        title="Ask the AI to revise the proposed changes"
        footer={
          <>
            <Button variant="ghost" onClick={() => setReviseOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" icon={PenLine} loading={revise.pending} disabled={!instruction.trim()} onClick={() => void revise.run()}>
              Revise
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-muted">Describe what should change. The AI rewrites the operations, then the request is re-classified and re-validated.</p>
          <Textarea rows={5} value={instruction} onChange={(e) => setInstruction(e.target.value)} placeholder="e.g. Make Shift a subclass of Event rather than Session, and add a definition that mentions the location." />
          {cr.reviews.filter((r) => r.decision === 'request-changes' && r.comment).length > 0 && (
            <div className="text-xs">
              <div className="mb-1 font-medium text-muted">Reviewer feedback</div>
              {cr.reviews
                .filter((r) => r.decision === 'request-changes' && r.comment)
                .map((r) => (
                  <button key={r.id} className="mb-1 block w-full rounded-md bg-surface-2 p-2 text-left hover:bg-accent-soft" onClick={() => setInstruction((x) => (x ? `${x}\n${r.comment}` : r.comment!))}>
                    “{r.comment}” <span className="text-accent">— use this</span>
                  </button>
                ))}
            </div>
          )}
          {notUnderstood !== undefined && notUnderstood === instruction && (
            <p role="alert" className="rounded-md bg-warn-soft px-3 py-2 text-sm">
              Nothing was changed: no edit could be drafted from that. Name each term to add and what it is, for example “Add a class Shed as a subclass of Building”.
            </p>
          )}
          <InlineError error={revise.error} />
        </div>
      </Dialog>
    </div>
  );
}

const DECISION: Record<string, { label: string; tone: 'ok' | 'warn' | 'danger' | 'neutral' }> = {
  approve: { label: 'Approved', tone: 'ok' },
  'request-changes': { label: 'Requested changes', tone: 'warn' },
  object: { label: 'Objected', tone: 'danger' },
  comment: { label: 'Commented', tone: 'neutral' },
};

const RECOMMENDATION: Record<string, string> = {
  'change-ontology': 'Change the ontology',
  'use-existing-terms': 'Use existing terms',
  'local-extension': 'Local extension',
  'needs-discussion': 'Needs discussion',
};

/** The level badge opens the rule-based reasons for the classification, so the explanation sits on the badge itself. */
function ClassificationBubble({ cr }: { cr: ChangeRequestDetail }) {
  const c = cr.classification;
  if (!c) return <LevelBadge level={undefined} />;
  return (
    <Popover label={`Level: ${c.level}. Why it’s ${c.level}`} className="rounded-pill focus-visible:outline-offset-2" trigger={<LevelBadge level={c.level} />}>
      <h4 className="mb-1 text-sm font-semibold">Why it’s {c.level}</h4>
      <p className="mb-3 text-xs text-muted">
        Rule-based semantic versioning classification{c.reasons.some((r) => r.rule === 'entailment-added' || r.rule === 'entailment-removed') ? ', checked against what the reasoner entails before and after the change' : ''}. The level decides which governance rules apply.
      </p>
      <ul className="space-y-2 text-sm">
        {c.reasons.map((r, i) => (
          <li key={i} className="flex items-start gap-2">
            <LevelBadge level={r.level} className="mt-0.5" />
            <span>
              {r.message}
              <span className="block font-mono text-[0.7rem] text-subtle">{r.rule}</span>
            </span>
          </li>
        ))}
        {!c.reasons.length && <li className="text-muted">No reasons recorded.</li>}
      </ul>
    </Popover>
  );
}

type View = 'changes' | 'diff' | 'checks' | 'discussion';

/** ARIA tabs with the standard keyboard pattern: one tab stop, arrow keys, Home and End move between tabs and select them. */
/** Loads the change's before-and-after Turtle when the Diff tab opens, and again when the edits change. */
function TurtleDiffPanel({ crId, editsVersion }: { crId: string; editsVersion?: number }) {
  const state = useAsync(() => api.turtleDiff(crId), [crId, editsVersion]);
  if (state.error) return <ErrorCard error={state.error} onRetry={state.reload} />;
  if (!state.data) return <Loading label="Building the diff…" />;
  if ('error' in state.data) return <p className="text-sm text-muted">{state.data.error}</p>;
  return <TurtleDiff before={state.data.before} after={state.data.after} />;
}

function Tabs({ view, onChange, items }: { view: View; onChange: (v: View) => void; items: { id: View; label: string; note?: string; tone?: 'danger' | 'warn' }[] }) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Move from the focused tab, not the selected one: keys can arrive before the selection re-renders.
    const focused = items.findIndex((t) => `cr-tab-${t.id}` === (e.target as HTMLElement).id);
    const i = focused >= 0 ? focused : items.findIndex((t) => t.id === view);
    const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: items.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const t = items[(next + items.length) % items.length];
    onChange(t.id);
    document.getElementById(`cr-tab-${t.id}`)?.focus();
  };
  return (
    <div role="tablist" aria-label="Change request views" className="flex gap-1 overflow-x-auto border-b border-line" onKeyDown={onKeyDown}>
      {items.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          id={`cr-tab-${t.id}`}
          aria-selected={view === t.id}
          aria-controls={`cr-panel-${t.id}`}
          tabIndex={view === t.id ? 0 : -1}
          onClick={() => onChange(t.id)}
          className={cx('-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm whitespace-nowrap', view === t.id ? 'border-accent font-medium text-fg' : 'border-transparent text-muted hover:text-fg')}
        >
          {t.label}
          {t.note && <span className={cx('text-xs', t.tone === 'danger' ? 'text-danger' : t.tone === 'warn' ? 'text-warn' : 'text-muted')}>{t.note}</span>}
        </button>
      ))}
    </div>
  );
}

export function ChangeRequestPage() {
  const { crId = '' } = useParams();
  const { id, ontology, view, userById, hasRole } = useOntology();
  const { now, session } = useSession();
  const state = useAsync(() => api.changeRequest(crId), [crId], { keep: `changeRequest|${crId}` });
  usePageTitle('item', state.data && `#${state.data.number}: ${state.data.title}`);
  // The author has now seen what others said here, so it stops being news to them (lib/waiting.tsx).
  const seen = state.data && !state.data.withheld && state.data.authorId === session?.user?.id ? state.data.timeline.length : 0;
  useEffect(() => {
    if (seen) api.markSeen(crId, seen).catch(() => undefined); // Tried again the next time it is opened.
  }, [crId, seen]);
  const [editing, setEditing] = useState<RequestEdit>();
  const saveEdit = useAction(async (patch: RequestPatch) => {
    if (!editing) return;
    try {
      state.setData(await api.updateChangeRequest(editing.cr.id, { ...patch, ...(patch.ops !== undefined && { basis: changeEditsBasis(editing.cr) }) }));
      setEditing(undefined);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        state.setData(await api.changeRequest(editing.cr.id));
        setEditing(undefined);
      }
      throw error;
    }
  });
  const [params, setParams] = useSearchParams();
  const tab = (['changes', 'diff', 'checks', 'discussion'].includes(params.get('view') ?? '') ? params.get('view') : 'changes') as View;
  const setTab = (v: View) => {
    const n = new URLSearchParams(params);
    if (v === 'changes') n.delete('view');
    else n.set('view', v);
    setParams(n, { replace: true });
  };

  const label = useMemo(() => {
    const extra: Record<string, string> = {};
    for (const op of (state.data?.ops ?? []) as ChangeOp[]) {
      if ('localName' in op && op.localName) extra[`${ontology.namespace}${op.localName}`] = op.label;
      if (op.op === 'reuseConcept') extra[expandIRI(op.iri, view.data?.prefixes ?? {})] = op.label;
    }
    return makeLabeler(view.data, extra);
  }, [state.data?.ops, view.data, ontology.namespace]);

  if (state.error && !state.data) return <ErrorCard error={state.error} onRetry={state.reload} />;
  if (!state.data) return <Loading />;
  const cr = state.data;
  const canEdit = !!session?.user && !cr.withheld && ['draft', 'triage', 'review', 'voting', 'approved', 'needs-work'].includes(cr.status) && (cr.authorId === session.user.id || hasRole('editor', 'steward', 'owner'));
  const namespace = view.data ? termNamespace(view.data.metadata, view.data.prefixes) : ontology.namespace;
  const startEdit = (edit: RequestEdit) => { saveEdit.clearError(); setEditing(edit); };
  const author = cr.author ?? userById(cr.authorId);
  // Someone who has left the group is no longer in the member list, but keeps their name here.
  const personOf = (uid?: string) => (uid ? userById(uid) ?? cr.people?.[uid] ?? (uid === cr.authorId ? author : undefined) : undefined);
  const nameOf = (uid: string) => personOf(uid)?.name ?? 'Someone';
  const avatarOf = (uid: string) => personOf(uid)?.avatarUrl;
  const closed = ['merged', 'released', 'rejected', 'withdrawn'].includes(cr.status);
  // On a decided change the record says what counted then, so who has left since makes no difference.
  const hasLeft = (uid: string) => !closed && !!cr.people?.[uid];

  return (
    <div>
      <Link to={`/o/${id}/changes`} className="mb-4 inline-flex items-center gap-1 text-sm text-muted hover:text-fg">
        <ArrowLeft className="size-4" /> Change requests
      </Link>
      <div className="mb-5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="min-w-0 break-words text-xl font-semibold">
            <span className="font-normal text-muted">#{cr.number}</span> {cr.title}
          </h2>
          {canEdit && <Button size="sm" variant="ghost" icon={PenLine} aria-label="Edit title and reason" onClick={() => startEdit({ kind: 'title', cr })}>Edit</Button>}
          <ChangeStatusBubble status={cr.status} hasVote={!!cr.governance.rule.vote} awaitingPublication={cr.awaitingPublication} closed={!!cr.closedWith} />
          <ClassificationBubble cr={cr} />
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
          <span className="flex items-center gap-1.5">
            <Avatar name={author?.name} src={author?.avatarUrl} size={18} simulated={author?.simulated} /> {author?.name ?? 'Unknown'}
          </span>
          {/* Where it came from and what kind it is, only when they aren't the default (proposed directly, a feature). */}
          {cr.origin.type !== 'direct' && <OriginIcon origin={cr.origin} withLabel />}
          {cr.kind !== 'feature' && <span>{titleCase(cr.kind)}</span>}
          <span>opened {relativeTime(cr.createdAt, now())}</span>
          {cr.origin.type === 'meeting' && (
            <Link className="text-accent hover:underline" to={`/o/${id}/meetings/${cr.origin.meetingId}`}>
              view meeting
            </Link>
          )}
          {cr.origin.type === 'fork' && (
            <Link className="text-accent hover:underline" to={`/o/${id}/forks/${cr.origin.forkSlug}`}>
              view fork
            </Link>
          )}
          {cr.origin.type === 'federation' && (
            <Link className="text-accent hover:underline" to={`/f/${cr.origin.federationSlug}`}>
              view federation
            </Link>
          )}
          {cr.origin.type === 'code-list-edit' && (
            <Link className="text-accent hover:underline" to={`/o/${id}/browse?term=${encodeURIComponent(cr.origin.scheme)}`}>view code list</Link>
          )}
          {cr.origin.type === 'term-edit' && (
            <Link className="text-accent hover:underline" to={`/o/${id}/browse?term=${encodeURIComponent(cr.origin.termIri)}`}>
              view term
            </Link>
          )}
        </div>
        {cr.proposesAgain && (
          <p className="mt-2 text-sm">
            Proposes <Link className="text-accent hover:underline" to={`/o/${id}/changes/${cr.proposesAgain.id}`}>#{cr.proposesAgain.number}</Link> again.
          </p>
        )}
        {!cr.withheld && <AiDraftingNote cr={cr} />}
        {cr.withheld ? (
          <p role="note" className="mt-2 text-sm text-muted">
            This change request was drafted from, or cites, a use case that is no longer shared with you (its author may have withdrawn it), so its details are not shown. It can't be merged; a new request can be opened instead.
          </p>
        ) : (
          cr.status === 'needs-work' && !cr.awaitingPublication && !!cr.ops.length && <p className="mt-2 text-xs font-medium text-warn">Sent back for more work: revise and resubmit.</p>
        )}
      </div>

      {!editing && <InlineError error={saveEdit.error} />}
      {editing && editing.cr.id === cr.id && <ChangeRequestEditDialog edit={editing} namespace={namespace} view={view.data} label={label} userId={session?.user?.id} pending={saveEdit.pending} error={saveEdit.error} onCancel={() => { if (!saveEdit.pending) { setEditing(undefined); saveEdit.clearError(); } }} onSave={(patch) => void saveEdit.run(patch)} />}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 space-y-6">
          <Tabs
            view={tab}
            onChange={setTab}
            items={[
              { id: 'changes', label: 'Changes', note: `${cr.ops.length}` },
              ...(cr.withheld || !cr.ops.length ? [] : [{ id: 'diff' as const, label: 'Diff' }]),
              {
                id: 'checks',
                label: 'Checks',
                note: !cr.validation ? 'not run' : validationVerdict(cr.validation, 'inline'),
                tone: cr.validation && !cr.validation.passed ? 'danger' : undefined,
              },
              { id: 'discussion', label: 'Discussion', note: `${cr.reviews.length + cr.votes.length}` },
            ]}
          />
          {tab === 'changes' && (
            <div role="tabpanel" id="cr-panel-changes" aria-labelledby="cr-tab-changes" tabIndex={0} className="space-y-6 outline-none focus-visible:outline-2 focus-visible:outline-accent">
            {cr.description && (
              <Card className="p-5">
                {cr.origin.type === 'public-report' ? (
                  // Written by someone without an account: shown as it was typed, never rendered.
                  <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{cr.description}</p>
                ) : (
                  <Markdown text={cr.description} />
                )}
              </Card>
            )}

            {cr.analysis && (
              <Card>
                <CardHeader icon={ScanSearch} title="AI analysis" actions={cr.analysis.recommendation && <Badge tone="accent">{RECOMMENDATION[cr.analysis.recommendation]}</Badge>} />
                <div className="space-y-3 p-5 text-sm">
                  {/* No summary: it restated Proposed changes. Cautions stay visible; the reasoning is behind the disclosure. */}
                  {cr.analysis.existingTerms?.length ? (
                    <p className="flex items-start gap-2 rounded-lg bg-warn-soft p-2.5 text-xs" role="note">
                      <Lightbulb className="mt-0.5 size-3.5 shrink-0 text-warn" />
                      <span>
                        <strong className="font-medium">Existing terms may already cover this:</strong> {cr.analysis.existingTerms.map(label).join(', ')}. Consider reusing them instead of adding new ones.
                      </span>
                    </p>
                  ) : null}
                  {cr.analysis.suggestedLevel && cr.analysis.suggestedLevel !== cr.classification?.level && (
                    <p className="flex items-start gap-2 rounded-lg bg-warn-soft p-2.5 text-xs" role="note">
                      <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warn" />
                      <span>
                        The AI would rate this <LevelBadge level={cr.analysis.suggestedLevel} />, but the rule-based classification (<LevelBadge level={cr.classification?.level} />) decides which rules apply.
                      </span>
                    </p>
                  )}
                  <Disclosure tone="muted" title="Rationale and risks" summary={cr.analysis.risks?.length ? `${cr.analysis.risks.length} ${cr.analysis.risks.length === 1 ? 'risk' : 'risks'}` : undefined}>
                    <div className="space-y-3">
                      <div>
                        <div className="mb-1 text-sm font-semibold">Rationale</div>
                        <Markdown text={cr.analysis.rationale} className="text-muted" />
                      </div>
                      {cr.analysis.risks?.length ? (
                        <div>
                          <div className="mb-1 text-sm font-semibold">Risks</div>
                          <ul className="list-disc space-y-0.5 pl-5">
                            {cr.analysis.risks.map((r, i) => (
                              <li key={i}>{r}</li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                    </div>
                  </Disclosure>
                </div>
              </Card>
            )}

            {!!cr.useCases?.length && (
              <Card>
                <CardHeader icon={ClipboardList} title={`Addresses ${cr.useCases.length === 1 ? 'a use case' : `${cr.useCases.length} use cases`}`} subtitle="They close automatically when this change is released." />
                <ul className="divide-y divide-line" data-testid="cr-use-cases">
                  {cr.useCases.map((u) => (
                    <li key={u.id} className="px-5 py-3">
                      <UseCaseRefLink ontologyId={id} r={u} />
                    </li>
                  ))}
                </ul>
              </Card>
            )}

            <Card>
              <CardHeader
                title={`Proposed changes (${cr.ops.length})`}
              />
              <div className="p-5">
                <div className="space-y-4">
                  <OpCards ops={cr.ops} label={label} onEdit={canEdit ? (index) => startEdit({ kind: 'op', cr, index }) : undefined} onRemove={canEdit && (cr.ops.length > 1 || cr.status === 'draft') ? (index) => startEdit({ kind: 'remove', cr, index }) : undefined} />
                  {cr.diff?.terms.length ? (
                    <details>
                      <summary className="cursor-pointer text-xs font-medium text-accent">Effect on terms ({cr.diff.terms.length})</summary>
                      <div className="mt-2">
                        <TermChanges diff={cr.diff} />
                      </div>
                    </details>
                  ) : null}
                </div>
              </div>
            </Card>

            </div>
          )}
          {tab === 'diff' && (
            <div role="tabpanel" id="cr-panel-diff" aria-labelledby="cr-tab-diff" tabIndex={0} className="outline-none focus-visible:outline-2 focus-visible:outline-accent">
              <Card>
                <CardHeader icon={FileDiff} title="Turtle diff" subtitle={cr.status === 'merged' || cr.status === 'released' ? 'The ontology file before and after this change.' : 'The ontology file as it is now, and with this change merged.'} />
                <div className="p-5">
                  <TurtleDiffPanel crId={cr.id} editsVersion={cr.editsVersion} />
                </div>
              </Card>
            </div>
          )}
          {tab === 'checks' && (
            <div role="tabpanel" id="cr-panel-checks" aria-labelledby="cr-tab-checks" tabIndex={0} className="space-y-6 outline-none focus-visible:outline-2 focus-visible:outline-accent">
            <Card>
              <CardHeader icon={ShieldCheck} title="Validation" subtitle="Run automatically on the working draft with this change applied." />
              <div className="p-5">
                {cr.validation ? (
                  <ValidationDetails report={cr.validation} label={label} showQueries={hasRole('editor', 'steward', 'owner')} />
                ) : (
                  <p className="text-sm text-muted">Not validated yet — validation runs when the request is submitted.</p>
                )}
              </div>
            </Card>
            <AppChecksCard cr={cr} ontologyId={id} />
            </div>
          )}
          {tab === 'discussion' && (
            <div role="tabpanel" id="cr-panel-discussion" aria-labelledby="cr-tab-discussion" tabIndex={0} className="space-y-6 outline-none focus-visible:outline-2 focus-visible:outline-accent">
            <Card>
              <CardHeader icon={History} title="Reviews and timeline" />
              <ol className="relative space-y-4 p-5">
                {[
                  ...cr.reviews.map((r) => ({ at: r.at, kind: 'review' as const, r })),
                  ...cr.votes.map((v) => ({ at: v.at, kind: 'vote' as const, v })),
                  // Reviews (comments included) and votes are listed from their own records above, so skip their timeline copies.
                  ...cr.timeline.filter((e) => e.type !== 'review' && e.type !== 'vote' && e.type !== 'comment').map((e) => ({ at: e.at, kind: 'event' as const, e })),
                ]
                  .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
                  .map((item, i) => (
                    <li key={i} className="flex gap-3">
                      {item.kind === 'event' ? (
                        <span className="mt-1.5 ml-2 size-2 shrink-0 rounded-full bg-line-strong" />
                      ) : (
                        <Avatar name={nameOf(item.kind === 'review' ? item.r.userId : item.v.userId)} src={avatarOf(item.kind === 'review' ? item.r.userId : item.v.userId)} size={24} />
                      )}
                      <div className="min-w-0 flex-1 text-sm">
                        {item.kind === 'review' && (
                          <>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <strong className="font-medium">{nameOf(item.r.userId)}</strong>
                              {item.r.withdrawnAt && !item.r.autopilot ? (
                                <Badge tone="neutral" title="Taken back when they left the group as a simulated member, so it no longer counts.">{DECISION[item.r.decision].label} · withdrawn</Badge>
                              ) : item.r.stale ? (
                                <Badge tone="neutral" title="Given before this was resubmitted or its edits changed, so it no longer counts.">
                                  {DECISION[item.r.decision].label} · earlier round
                                </Badge>
                              ) : (
                                <Badge tone={DECISION[item.r.decision].tone}>{DECISION[item.r.decision].label}</Badge>
                              )}
                              <AutopilotBadge say={item.r} revision={cr.revision} />
                              {item.r.decision !== 'comment' && !item.r.stale && !item.r.withdrawnAt && hasLeft(item.r.userId) && <LeftBadge objection={item.r.decision === 'object'} />}
                              <RoleChips roles={item.r.roles} />
                              <span className="text-xs text-subtle">{relativeTime(item.at, now())}</span>
                            </div>
                            {item.r.comment && <div className="mt-1 rounded-lg border border-line bg-surface-2/50 p-2.5"><Markdown text={item.r.comment} /></div>}
                          </>
                        )}
                        {item.kind === 'vote' && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <strong className="font-medium">{nameOf(item.v.userId)}</strong> voted
                            {item.v.withdrawnAt && !item.v.autopilot ? (
                              <Badge tone="neutral" title="Taken back when they left the group as a simulated member, so it no longer counts.">{item.v.choice} · withdrawn</Badge>
                            ) : voteStanding(item.v, cr.editsVersion) === 'earlier' ? (
                              <Badge tone="neutral" title="Cast before the edits changed, so it no longer counts.">{item.v.choice} · earlier edits</Badge>
                            ) : voteStanding(item.v, cr.editsVersion) === 'earlier-still-counts' ? (
                              <Badge tone="danger" title="Cast before the edits changed. A vote against stands until the voter changes it.">{item.v.choice} · earlier edits, still counts</Badge>
                            ) : (
                              <Badge tone={item.v.choice === 'yes' ? 'ok' : item.v.choice === 'no' ? 'danger' : 'neutral'}>{item.v.choice}</Badge>
                            )}
                            <AutopilotBadge say={item.v} revision={cr.revision} />
                            {!item.v.stale && !item.v.withdrawnAt && hasLeft(item.v.userId) && <LeftBadge />}
                            <span className="text-xs text-subtle">{relativeTime(item.at, now())}</span>
                            {item.v.comment && <p className="w-full text-muted">{item.v.comment}</p>}
                          </div>
                        )}
                        {item.kind === 'event' && (
                          <p className="text-muted">
                            {item.e.actorId && <strong className="font-medium text-fg">{nameOf(item.e.actorId)} </strong>}
                            {item.e.message} <span className="text-xs text-subtle" title={formatDate(item.at, true)}>{relativeTime(item.at, now())}</span>
                          </p>
                        )}
                      </div>
                    </li>
                  ))}
              </ol>
              {/* While it is open, the Decision panel has one. */}
              {['merged', 'released', 'rejected', 'withdrawn'].includes(cr.status) && <CommentBox cr={cr} onUpdate={state.setData} />}
            </Card>
            </div>
          )}
        </div>

        <DecisionColumn cr={cr} onUpdate={state.setData} personOf={personOf} />
      </div>
    </div>
  );
}

/** On a review or vote by someone no longer in the group, while the change is open: what became of it. */
function LeftBadge({ objection }: { objection?: boolean }) {
  return objection ? (
    <Badge tone="neutral" title="They have left the group. Where a change passes if nobody objects, their objection still sends it to a vote.">has left</Badge>
  ) : (
    <Badge tone="neutral" title="They have left the group.">has left, no longer counts</Badge>
  );
}

function DecisionColumn({ cr, onUpdate, personOf }: { cr: ChangeRequestDetail; onUpdate: (d: ChangeRequestDetail) => void; personOf: (id?: string) => { name: string } | undefined }) {
  const { id, ontology, userById } = useOntology();
  const { session } = useSession();
  const publication = usePublication(cr, onUpdate);
  const nameOf = (id: string) => personOf(id)?.name;
  const closed = ['merged', 'released', 'rejected', 'withdrawn'].includes(cr.status);
  // While a vote is open, the policy whose rules it opened with.
  const policy = policyForChange(ontology.governance, cr);
  const notice = (
    <>
      <ChangeGaps cr={cr} />
      {cr.closedWith && <Markdown text={cr.closedWith.answer} className="break-words border-l-2 border-line-strong pl-3" />}
      <Concerns cr={cr} nameOf={nameOf} />
      <AfterDecision cr={cr} />
    </>
  );
  return (
    <div className="space-y-4 lg:sticky lg:top-20 lg:self-start">
      {publication.needed && <PublicationApproval cr={cr} publication={publication} />}
      <Card>
        <CardHeader icon={Scale} title="Decision" subtitle={`${(closed && cr.approvalSource === 'recorded' && cr.governance.policyName) || policy.name} · ${plural(cr.reviews.filter((r) => r.decision !== 'comment').length, 'review')}`} />
        <div id="decision" tabIndex={-1} role="group" aria-label="Decision" className="space-y-4 p-5">
          {closed ? (
            <ChangeDecision cr={cr} roleLabels={ontology.governance.roleLabels} userById={personOf} notice={notice} />
          ) : (
            <GovernancePanel g={cr.governance} roleLabels={ontology.governance.roleLabels} userById={userById} notice={notice} actions={session?.user && <ActionBar cr={cr} onUpdate={onUpdate} publication={publication} />} />
          )}
          {!closed && cr.voteRules && !sameChangeRules(cr.voteRules, ontology.governance) && (
            <p className="text-xs text-muted">The group’s policy has changed since this vote opened. This change keeps the rules it opened with.</p>
          )}
          <PolicyGlance policy={closed ? ontology.governance : policy} ontologyId={id} />
        </div>
      </Card>
    </div>
  );
}

/** When nobody here can give what this change still needs, says so, instead of leaving it to wait with no explanation. */
function ChangeGaps({ cr }: { cr: ChangeRequestDetail }) {
  const { id, ontology, hasRole } = useOntology();
  const canFix = hasRole('owner', 'steward');
  const gaps = changeGaps(policyForChange(ontology.governance, cr), ontology.members, { evaluation: cr.governance, status: cr.status, writerIds: [cr.authorId, ...(cr.revisedBy ?? [])] });
  return (
    <PolicyGaps title="This change can’t be approved as things are" gaps={gaps} policy={ontology.governance} canFix={canFix}>
      <Link className="text-accent hover:underline" to={`/o/${id}/governance#roles`}>
        {canFix ? 'Open members and rules' : 'See members and rules'}
      </Link>
      {!canFix && <span className="text-xs text-muted">An owner or steward can invite people or change the rule.</span>}
    </PolicyGaps>
  );
}

/** Names joined as people say them: "A", "A and B", "A, B and C". */
const names = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/**
 * Says when a model drafted the edits, and once the change has merged, whether someone other than its author
 * approved them themselves (recorded at merge). Nothing is shown for edits a person wrote.
 */
function AiDraftingNote({ cr }: { cr: ChangeRequestDetail }) {
  const d = cr.aiDrafting;
  if (!d) return null;
  const approvers = cr.approvedAs?.approvers ?? [];
  const people = approvers.filter((a) => !a.autopilot).map((a) => a.name ?? 'a former member');
  const autopilot = approvers.filter((a) => a.autopilot).map((a) => a.name ?? 'a former member');
  const edited = d.editedBy?.length ? ' A person has changed them since.' : '';
  const outcome =
    cr.aiDisclosure === 'ai-reviewed'
      ? people.length ? ` Approved by ${names(people)}.` : ' Someone other than the author voted for them.'
      : cr.aiDisclosure === 'ai-unreviewed'
        ? ` ${autopilot.length ? `Approved by autopilot for ${names(autopilot)}; no` : 'No'} one other than the author approved them themselves.`
        : '';
  return (
    <p role="note" data-testid="ai-drafting" className="mt-2 flex items-start gap-1.5 text-xs text-muted">
      <Sparkles className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span>Edits drafted by {aiDrafter(d)}.{edited}{outcome}</span>
    </p>
  );
}
