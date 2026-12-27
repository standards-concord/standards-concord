import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { aiUseSummary, canVoteOnRelease, onlyOversightApproves, oversightMustApprove, policyRoleLabel, policyRoleWord, releaseVoteHoldMessage, type MemberProfile, type ReleaseDetail } from '@concord/shared';
import { ArrowLeft, ClipboardList, ExternalLink, FileText, Minus, RefreshCw, Rocket, Scale, ShieldAlert, Sparkles, ThumbsDown, ThumbsUp } from 'lucide-react';
import { api, ApiError, type VoteChoice } from '../../api';
import { useAction, useAsync } from '../../lib/hooks';
import { useSession } from '../../lib/session';
import { formatDate, publicPageUrl } from '../../lib/format';
import { GitHubIcon, LevelBadge } from '../../components/badges';
import { GovernancePanel } from '../../components/GovernancePanel';
import { ApprovalRecord } from '../../components/ApprovalRecord';
import { PolicyGlance } from '../../components/PolicyRules';
import { CollapsibleCard, Disclosure } from '../../components/Disclosure';
import { Markdown } from '../../components/Markdown';
import { EntailmentReasons } from '../../components/EntailmentReasons';
import { ReasonDialog } from '../../components/ReasonDialog';
import { ReleaseDoi } from '../../components/Doi';
import { Button, Card, CardHeader, CopyButton, ErrorCard, InlineError, Loading } from '../../components/ui';
import { UseCaseRefLink } from '../../components/UseCaseSharing';
import { useOntology } from './Layout';
import { MergePolicyNotice } from './MergePolicyNotice';
import { ReleaseStatus } from './Releases';
import { usePageTitle } from '../../lib/pageTitle';
import { canPublishRelease, releaseBallotPassed, voteOnlyIfOpposed } from '../../lib/governanceRules';

export function ReleaseDetailPage() {
  const { releaseId = '' } = useParams();
  const { id, ontology, view, userById: memberById, hasRole, myRoles, reload } = useOntology();
  const { session } = useSession();
  const state = useAsync(() => api.release(releaseId), [releaseId], { keep: `release|${releaseId}` });
  usePageTitle('item', state.data && `Release ${state.data.version}`);
  const act = useAction(async (fn: () => Promise<ReleaseDetail>) => {
    try {
      state.setData(await fn());
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) await state.reload();
      throw err;
    }
    void reload();
  });
  if (state.error && !state.data) return <ErrorCard error={state.error} onRetry={state.reload} />;
  if (!state.data) return <Loading />;
  const r = state.data;
  const g = r.governance;
  // Someone who has left the group is no longer in the member list, but keeps their name here.
  const userById = (uid?: string) => memberById(uid) ?? (uid ? r.people?.[uid] : undefined);
  const voterRoles = g.rule.vote?.voterRoles ?? [];
  // The same check the server uses to accept and count a vote.
  const canVote = canVoteOnRelease(ontology.governance, r.level, g.rule, myRoles);
  // Oversight approves a major release by voting yes on it; without a voting role too, that yes isn't in the count.
  const oversees = canVote && oversightMustApprove(ontology.governance, r.level) && myRoles.includes('odi');
  // Their latest: an earlier vote they changed is still on the record.
  const myVote = r.votes.filter((v) => v.userId === session?.user?.id && !v.veto).sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0) || b.at.localeCompare(a.at))[0];
  // A call for consensus that has ended can only still get oversight's approval.
  const callEnded = !g.vote && g.reviewPeriodOver && !oversees;
  const vote = (c: VoteChoice) => act.run(() => api.voteRelease(r.id, c));
  // Alone, there is nobody whose release to stop: they just don't publish it.
  const canVeto = ontology.members.length > 1 && myRoles.some((role) => g.rule.vetoRoles.includes(role));
  const canPublish = canPublishRelease(myRoles, session?.user?.isPlatformAdmin);
  const canWrite = hasRole('editor', 'steward', 'owner');

  return (
    <div>
      <Link to={`/o/${id}/releases`} className="mb-4 inline-flex items-center gap-1 text-sm text-muted hover:text-fg">
        <ArrowLeft className="size-4" /> Releases
      </Link>
      <div role="group" aria-label="Release status" className="mb-5 flex flex-wrap items-center gap-2">
        <h2 className="font-mono text-2xl font-semibold">v{r.version}</h2>
        <LevelBadge level={r.level} />
        <ReleaseStatus r={r} />
      </div>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-6">
          <Card className="p-5">
            <h3 className="mb-2 text-sm font-semibold">Release notes</h3>
            {r.notes ? <Markdown text={r.notes} /> : <p className="text-sm text-muted">No notes.</p>}
            {r.migrationScript && (
              <p className="mt-3 text-sm">
                <a className="font-medium text-accent hover:underline" href={`${publicPageUrl(ontology.slug, r.version)}/migration.rq`}>Migration script (migration.rq)</a>: a SPARQL update to run on data made for the version before.
              </p>
            )}
            <p className="mt-4 border-t border-line pt-3 text-xs text-muted">
              {/* The policy's automation drafts releases as "system"; that used to read "Drafted by someone". */}
              {r.createdBy === 'system' ? 'Drafted automatically' : `Drafted by ${userById(r.createdBy)?.name ?? 'someone'}`} on {formatDate(r.createdAt)}
              {r.publishedAt && ` · published ${formatDate(r.publishedAt, true)}`}
              {r.status === 'published' && (
                <>
                  {' · '}
                  <a href={publicPageUrl(ontology.slug, r.version)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-accent hover:underline" data-testid="release-public-page">
                    Public page <ExternalLink className="size-3" aria-hidden />
                  </a>
                </>
              )}
            </p>
            <Disclosure className="mt-2" tone="muted" title="Technical details" summary="version IRI">
              <div className="space-y-1 text-xs text-muted">
                <div className="flex items-center gap-1.5">
                  Version IRI: <code className="font-mono">{r.versionIRI}</code> <CopyButton text={r.versionIRI} variant="ghost" />
                </div>
              </div>
            </Disclosure>
          </Card>
          {/* Also shown apart from the notes: a steward's own notes don't list them. Compared against the version before this one. */}
          <EntailmentReasons reasons={r.entailments} prior={r.status === 'draft' || r.status === 'voting' ? ontology.currentVersion : undefined} />
          <RequirementsCard r={r} canWrite={canWrite} onChange={() => void state.reload()} />
          {aiUseSummary(r.aiUse) && (
            <Card>
              <CardHeader icon={Sparkles} title="How AI was used in this version" subtitle="Recorded when each change merged and when the version was published." />
              <p className="px-5 pb-5 text-sm" data-testid="release-ai-use">{aiUseSummary(r.aiUse)}</p>
            </Card>
          )}
          <Card>
            <CardHeader title={`Included changes (${r.changeRequests.length})`} />
            <ul className="divide-y divide-line">
              {r.changeRequests.map((c) => (
                <li key={c.id}>
                  <Link to={`/o/${id}/changes/${c.id}`} className="flex items-center gap-2 px-5 py-3 text-sm hover:bg-surface-2">
                    <span className="text-muted">#{c.number}</span>
                    <span className="flex-1">{c.title}</span>
                    <LevelBadge level={c.classification?.level} />
                  </Link>
                </li>
              ))}
            </ul>
          </Card>
        </div>
        <div className="space-y-4">
          {r.status === 'voting' && (
            <MergePolicyNotice message={ontology.governance.automation.holdMergesDuringReleaseVote === false
              ? 'This ontology’s policy allows merges during a release vote. A new merge means the release needs a fresh decision.'
              : releaseVoteHoldMessage(r.version)} />
          )}
          {r.status === 'published' ? (
            <>
              <Card className="p-5">
                <p className="text-sm">
                  Published {formatDate(r.publishedAt, true)}.{' '}
                  {r.githubUrl && (
                    <a href={r.githubUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-accent hover:underline">
                      <GitHubIcon className="size-3.5" /> View on GitHub <ExternalLink className="size-3" />
                    </a>
                  )}
                </p>
                <ReleaseDoi ontologyId={id} release={r} canEdit={!ontology.demo && hasRole('owner', 'steward')} onChanged={() => void state.reload()} />
                {/* Today's rules, not a record of the rules at the time: kept outside the approval history on purpose. */}
                <PolicyGlance policy={ontology.governance} ontologyId={id} kind="release" title="Current release policy" className="mt-4 border-t border-line pt-3" />
              </Card>
              <ApprovalHistory r={r} userById={userById} />
            </>
          ) : r.status === 'rejected' ? (
            <>
              <Card className="p-5">
                {r.veto ? (
                  <VetoNote veto={r.veto} name={userById(r.veto.userId)?.name ?? 'A former member'}>
                    {!r.veto.ended && r.veto.userId === session?.user?.id && (
                      <Button size="sm" loading={act.pending} onClick={() => void act.run(() => api.liftVeto(r.id))}>
                        Lift the veto
                      </Button>
                    )}
                    <InlineError error={act.error} />
                  </VetoNote>
                ) : (
                  <p className="text-sm text-muted">This release attempt was rejected. Draft a new release to try again.</p>
                )}
                <PolicyGlance policy={ontology.governance} ontologyId={id} kind="release" title="Current release policy" className="mt-4 border-t border-line pt-3" />
              </Card>
              <ApprovalHistory r={r} userById={userById} />
            </>
          ) : r.redraftReason ? (
            <Card className="space-y-3 p-5 text-sm">
              <p>{r.redraftReason}</p>
              {canPublish && <Link className="text-accent hover:underline" to={`/o/${id}/releases`}>Go to Releases to redraft</Link>}
            </Card>
          ) : (
            <Card>
              <CardHeader icon={Scale} title="Release approval" />
              <div className="space-y-4 p-5">
                {view.data && !view.data.metadata.license && (
                  <p className="text-sm" data-testid="release-no-licence">
                    {view.data.metadata.licenseStatus === 'unknown' ? 'Nobody has said which licence this ontology is under.' : 'This ontology has no licence.'} You can still publish it. Its public page will say so, and people will not know whether they may copy, change or build on it. <Link className="text-accent underline" to={`/o/${id}`}>Add a licence</Link> on the Overview page, under Ontology details.
                  </p>
                )}
                <GovernancePanel
                  g={g}
                  roleLabels={ontology.governance.roleLabels}
                  userById={memberById}
                  subject="release"
                  actions={
                    <div className="space-y-3">
                      {r.status === 'voting' && !releaseBallotPassed(r) && (
                        <>
                          <div className="grid grid-cols-3 gap-2">
                            <Button variant={myVote?.choice === 'yes' ? 'primary' : 'secondary'} icon={ThumbsUp} disabled={!canVote || callEnded || act.pending} onClick={() => void vote('yes')}>
                              Yes
                            </Button>
                            <Button variant={myVote?.choice === 'no' ? 'danger' : 'secondary'} icon={ThumbsDown} disabled={!canVote || callEnded || act.pending} onClick={() => void vote('no')}>
                              No
                            </Button>
                            <Button variant={myVote?.choice === 'abstain' ? 'subtle' : 'secondary'} icon={Minus} disabled={!canVote || callEnded || act.pending} onClick={() => void vote('abstain')}>
                              Abstain
                            </Button>
                          </div>
                          {/* A Call for Consensus on the release: nobody has to vote, and a No is the objection. */}
                          {!g.vote && !g.reviewPeriodOver && voteOnlyIfOpposed(g.rule, r.level) && (
                            <p className="text-xs text-muted">Silence counts as agreement. A No is an objection and turns this into a vote.</p>
                          )}
                          {oversees && <p className="text-xs text-muted">{onlyOversightApproves(ontology.governance, r.level) ? 'Your Yes approves' : 'Your Yes is also how oversight approves'} this release.</p>}
                          {!canVote && <p className="text-xs text-muted">Only {voterRoles.map((role) => policyRoleLabel(ontology.governance, role)).join(', ')} can vote on releases at this level.</p>}
                        </>
                      )}
                      <Button variant="primary" icon={Rocket} className="w-full" loading={act.pending} disabled={!canPublish || (g.rule.autoMerge && r.status === 'voting' && !releaseBallotPassed(r))} onClick={() => void act.run(() => api.publishRelease(r.id, r.version))}>
                        Publish v{r.version}
                      </Button>
                      {g.rule.autoMerge && r.status === 'voting' ? (
                        <p className="text-xs text-muted">Published automatically as soon as the decision passes.</p>
                      ) : !canPublish && (
                        <p className="text-xs text-muted">
                          A {policyRoleWord(ontology.governance, 'steward')} or {policyRoleWord(ontology.governance, 'owner')} publishes releases once approval conditions are met.
                        </p>
                      )}
                      {canVeto && <VetoButton version={r.version} onVeto={(reason) => act.run(() => api.vetoRelease(r.id, reason, r.changeRequestIds))} error={act.error} />}
                      <InlineError error={act.error} />
                    </div>
                  }
                />
                <PolicyGlance policy={ontology.governance} ontologyId={id} kind="release" />
              </div>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

/** Stops the release, for someone the policy gives a veto. Asks for the reason, which everyone sees. */
function VetoButton({ version, onVeto, error }: { version: string; onVeto: (reason: string) => Promise<unknown>; error?: unknown }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="ghost" icon={ShieldAlert} className="w-full" onClick={() => setOpen(true)}>
        Veto this release
      </Button>
      <ReasonDialog open={open} onClose={() => setOpen(false)} title={`Veto v${version}?`} hint="Everyone who can see the release sees this." confirm="Veto the release" danger onConfirm={onVeto} error={error}>
        This rejects the release, whatever the votes say. The same changes can’t be drafted again until you lift the veto or something else merges.
      </ReasonDialog>
    </>
  );
}

function VetoNote({ veto, name, children }: { veto: NonNullable<ReleaseDetail['veto']>; name: string; children: ReactNode }) {
  return (
    <div className="space-y-3 text-sm" data-testid="release-veto">
      <p>
        <strong className="font-medium">{name}</strong> vetoed this release on {formatDate(veto.at)}.
      </p>
      <blockquote className="border-l-2 border-line pl-3 whitespace-pre-wrap">{veto.reason}</blockquote>
      <p className="text-muted">
        {!veto.ended
          ? 'The same changes can’t be released while the veto stands. Merge a change that settles it, or ask them to lift it.'
          : veto.ended === 'moved-on'
            ? 'The ontology has moved on since, so this veto no longer holds anything back.'
            : `${veto.liftedAt ? `The veto was lifted on ${formatDate(veto.liftedAt)}.` : 'They no longer hold a role with a veto.'} Draft a new release to try again.`}
      </p>
      {children}
    </div>
  );
}

/**
 * How a decided (published or rejected) release was approved or turned down, read-only. It shows the
 * evaluation recorded at the decision, so later policy or membership changes don't rewrite it. Older
 * releases without that record say plainly that they're checked against today's rules.
 */
function ApprovalHistory({ r, userById }: { r: ReleaseDetail; userById: (id?: string) => Pick<MemberProfile, 'name'> | undefined }) {
  if (r.approvalSource === 'bootstrap')
    return (
      <CollapsibleCard icon={Scale} title="How this was approved" summary="The first release, published when the ontology was set up" keepMounted>
        <p className="p-5 text-sm text-muted" data-testid="approval-source">
          This was the ontology’s first release, published when it was set up in Concord. No approval rules applied to it; every release since follows the policy.
        </p>
      </CollapsibleCard>
    );
  const published = r.status === 'published';
  const decidedAt = published ? r.publishedAt : r.statusSince;
  const verb = published ? 'published' : 'rejected';
  const recorded = r.approvalSource === 'recorded';
  const title = recorded
    ? published
      ? 'How this was approved'
      : 'Why this was rejected'
    : published
      ? 'Approval, checked against today’s policy'
      : 'Rejection, checked against today’s policy';
  return (
    <CollapsibleCard
      icon={Scale}
      title={title}
      summary={recorded ? `Recorded when it was ${verb} on ${formatDate(decidedAt)}` : `No record was kept when this was ${verb}`}
      defaultOpen={!published}
      keepMounted
    >
      <div className="space-y-4 p-5">
        <p className="text-xs text-muted" data-testid="approval-source">
          {recorded
            ? `The rules, approvals and vote as they stood when this release was ${verb} on ${formatDate(decidedAt, true)}. Later changes to the policy or members don’t change this record.`
            : `Concord didn’t keep a record of this decision when the release was ${verb}, so the rules and counts below apply today’s policy and members. They may not match what was required at the time.`}
        </p>
        <ApprovalRecord g={r.governance} outcome={published ? 'approved' : 'rejected'} decidedAt={decidedAt} votes={r.votes} userById={userById} subject="release" timing={recorded ? 'recorded' : 'unavailable'} />
      </div>
    </CollapsibleCard>
  );
}

/** The release's use cases and requirements document, and the use cases it closes. */
function RequirementsCard({ r, canWrite, onChange }: { r: ReleaseDetail; canWrite: boolean; onChange: () => void }) {
  const { id } = useOntology();
  const gen = useAction(async () => {
    await api.generateRequirements(r.id);
    onChange();
  });
  const doc = r.requirements;
  return (
    <Card>
      <CardHeader
        icon={ClipboardList}
        title="Use cases and requirements"
        subtitle={
          r.status === 'published'
            ? 'Published with this release.'
            : 'Drafted with the release. It is frozen and committed when the release is published.'
        }
        actions={
          canWrite &&
          r.status !== 'published' && (
            <Button size="sm" icon={RefreshCw} loading={gen.pending} onClick={() => void gen.run()}>
              {doc ? 'Rewrite' : 'Write it now'}
            </Button>
          )
        }
      />
      <div className="space-y-4 p-5 text-sm">
        {doc ? (
          <Link to={`/o/${id}/requirements/${doc.version}`} className="inline-flex items-center gap-1.5 font-medium text-accent hover:underline">
            <FileText className="size-4" /> {doc.title}
            {doc.status === 'draft' && <span className="font-normal text-muted">(draft)</span>}
          </Link>
        ) : (
          <p className="text-muted">{r.status === 'published' ? 'No document was written for this release.' : 'Being written… refresh in a moment.'}</p>
        )}
        {!!r.useCases?.length && (
          <div>
            <p className="mb-1.5 text-xs font-semibold tracking-wide text-muted uppercase">{r.status === 'published' ? 'Use cases this release closed' : 'Use cases this release will close'}</p>
            <ul className="space-y-1.5">
              {r.useCases.map((u) => (
                <li key={u.id}>
                  <UseCaseRefLink ontologyId={id} r={u} />
                </li>
              ))}
            </ul>
          </div>
        )}
        <InlineError error={gen.error} />
      </div>
    </Card>
  );
}
