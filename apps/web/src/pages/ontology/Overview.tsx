import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { ownW3idName, policyGaps, policyGapText, shownStatus, type ChangeRequestStatus } from '@concord/shared';
import { Circle, CircleCheck } from 'lucide-react';
import { scrollBehavior } from '../../lib/motion';
import { api } from '../../api';
import { useAsync, useLocalStorage } from '../../lib/hooks';
import { useOntologies } from '../../lib/ontologies';
import { forgetKept } from '../../lib/kept';
import { formatDate, plural, relativeTime, ringRoles } from '../../lib/format';
import { useSession } from '../../lib/session';
import { WaitingWhy } from '../../components/Waiting';
import { ActivityFeed } from '../../components/ActivityFeed';
import { LevelBadge, RoleChips, RoleRingLegend, StatusPill } from '../../components/badges';
import { Disclosure } from '../../components/Disclosure';
import { ValidationDetails } from '../../components/Validation';
import { ImportsSection } from '../../components/Imports';
import { W3idAddressStatus } from '../../components/W3idAddress';
import { GithubHomeRow, GithubSetUpNotice } from '../../components/GithubHome';
import { EditOntologyDetailsDialog } from '../../components/OntologyDetails';
import { WhoseDialog } from '../../components/WhoseStandard';
import { LicenceDialog, LicenceText } from '../../components/LicenceSetting';
import { ProfileDialog } from '../../components/ProfileSetting';
import { PROFILE_HINT } from '../../lib/profile';
import { Avatar, Button, ErrorCard, Loading } from '../../components/ui';
import { RUNNING_A_GROUP } from '../../lib/install';
import { useOntology } from './Layout';

/** Links inside sentences are underlined in every look, so they never rely on colour alone. */
const proseLink = 'text-accent underline decoration-1 underline-offset-[0.18em] hover:decoration-2';

/** Change requests still moving through the process, in the order people need to act on them. */
const IN_PROGRESS: ChangeRequestStatus[] = ['voting', 'review', 'triage', 'needs-work', 'approved', 'draft'];

/**
 * The ontology's front page. It reads top to bottom like a short report: what this is, what is
 * waiting for you, what is changing, and how healthy the draft is. People and activity sit beside it.
 */
export function OverviewTab() {
  const { id, ontology: o, view, label, myRoles, hasRole, reload, updateDetails } = useOntology();
  const ontologies = useOntologies();
  const { session, now } = useSession();
  const me = session?.user?.id;
  const [hiddenSteps, setHiddenSteps] = useLocalStorage(`concord:first-steps:${me ?? 'guest'}:${o.id}`, false);
  const [editingDetails, setEditingDetails] = useState(false);
  const [settingProfile, setSettingProfile] = useState(false);
  const [settingWhose, setSettingWhose] = useState(false);
  const mayEdit = !o.archivedAt && hasRole('owner', 'steward', 'editor');
  const metadata = view.data?.metadata;
  const [settingLicence, setSettingLicence] = useState(false);
  // An owner whose own w3id.org address doesn't work yet sees how to ask for it without opening anything.
  const addressWaits = hasRole('owner') && !o.demo && !!ownW3idName(o.ontologyIRI) && !!o.w3id && o.w3id.state !== 'live';
  // Back from GitHub after giving it a home there: the details are open, so the repository is in view.
  const [params] = useSearchParams();
  const backFromGithub = params.has('github') || params.has('github_error');
  const firstSteps = !!me && !o.archivedAt && myRoles.some((role) => ['owner', 'steward', 'editor'].includes(role)) && o.stats.releases === 0;
  const validation = useAsync(() => api.validation(id, 'working'), [id], { keep: `validation|${id}|working` });
  const changes = useAsync(() => api.changeRequests(id), [id], { keep: `changeRequests|${id}|` });
  const waitingHere = useAsync(() => api.waiting(id), [id, me], { keep: `waiting|${id}` });
  const useCases = useAsync(() => api.useCases(id), [id], { keep: `useCases|${id}` });
  const loc = useLocation();
  const wantsHealth = loc.hash === '#health';
  const healthRef = useRef<HTMLElement>(null);
  const [moreActivity, setMoreActivity] = useState(false);
  // loc.key changes on every navigation, so following the report link again (already on #health) still scrolls and reopens lint.
  const healthKey = wantsHealth ? loc.key : undefined;
  const scrollToHealth = () => healthRef.current?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
  useEffect(() => {
    // The section is there straight away (it shows "Validating…" while loading), so focus moves on arrival,
    // not later when the report settles. Focus as well as the view, so keyboard and screen-reader users land there too.
    if (!healthKey) return;
    scrollToHealth();
    healthRef.current?.focus({ preventScroll: true });
  }, [healthKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const settled = Boolean(validation.data || validation.error);
  useEffect(() => {
    // When the report arrives the page above may have changed height: keep the section in view, but only if
    // focus is still on it. Never pull focus back from somewhere the reader has since moved to.
    if (healthKey && settled && document.activeElement === healthRef.current) scrollToHealth();
  }, [healthKey, settled]); // eslint-disable-line react-hooks/exhaustive-deps

  const members = o.members ?? [];
  const shownMembers = members.slice(0, 14);
  const inProgress = (changes.data ?? [])
    .filter((cr) => IN_PROGRESS.includes(cr.status) && (cr.status !== 'draft' || cr.authorId === me))
    .sort((a, b) => IN_PROGRESS.indexOf(a.status) - IN_PROGRESS.indexOf(b.status) || b.updatedAt.localeCompare(a.updatedAt));
  // Never ask for something that may have been done since this list was kept.
  const waiting = (!waitingHere.saved && waitingHere.data) || [];
  const asks = waiting.filter((w) => w.kind === 'change');
  const otherAsks = waiting.filter((w) => w.kind !== 'change');
  // One is enough to say what kind of person is missing; Governance lists them all. The most common kind of change first.
  const gaps = policyGaps(o.governance, members);
  const gap = gaps.find((g) => g.kind === 'change' && g.level === 'minor') ?? gaps[0];
  const questionCount = useCases.data?.filter((u) => !u.withdrawnAt && u.status !== 'archived').reduce((n, u) => n + u.competencyQuestions.length, 0);

  return (
    <div className="grid gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <div className="min-w-0 space-y-10">
        <GithubSetUpNotice />
        {typeof loc.state?.notice === 'string' && <p role="status" className="rounded-lg border border-line bg-surface-2 px-3 py-2 text-sm">{loc.state.notice}</p>}
        {firstSteps && !hiddenSteps && (
          <section aria-labelledby="first-steps-title">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 id="first-steps-title" className="text-xl font-bold">First steps</h2>
              <Button variant="ghost" size="sm" onClick={() => setHiddenSteps(true)}>Hide these steps</Button>
            </div>
            <p className="mt-2 text-sm text-muted">A new standard usually starts like this. Each step ticks itself when it's done.</p>
            <ol className="mt-4 space-y-4" aria-label="First steps">
              {[
                { title: 'Describe a use case.', text: 'Say what the data needs to do, in your own words. Concord turns it into requirements.', link: 'Describe a use case', to: 'use-cases', done: (o.stats.activeUseCases ?? 0) > 0 },
                { title: 'Propose the first terms.', text: 'Draft classes and properties from your use cases, or describe a change in plain language.', link: 'Propose a change', to: 'changes?new=1', done: (o.stats.classes ?? 0) > 0 || (changes.data ?? []).some((c) => !c.withheld && c.status !== 'withdrawn') },
                { title: 'Bring in your working group.', text: gap ? `Add the people who will review and decide. Still needed: ${policyGapText(o.governance, gap)}` : 'Enough people hold roles to follow your policy.', link: 'Members and roles', to: 'governance#roles', done: !gap },
                { title: 'Publish the first version.', text: 'A release gives the standard a permanent address and a public page.', link: 'Releases', to: 'releases', done: false },
              ].map((step, i) => (
                <li key={step.to} className="flex items-start gap-3">
                  {step.done ? <CircleCheck className="mt-0.5 size-5 shrink-0 text-ok" aria-hidden /> : <Circle className="mt-0.5 size-5 shrink-0 text-muted" aria-hidden />}
                  <span className="sr-only">{step.done ? 'Done' : 'To do'}</span>
                  <div className="min-w-0 text-sm leading-relaxed">
                    <p className="font-semibold">{i + 1}. {step.title}</p>
                    <p>{step.text} <Link className={proseLink} to={`/o/${id}/${step.to}`}>{step.link}</Link>.</p>
                  </div>
                </li>
              ))}
            </ol>
            <p className="mt-4 text-sm text-muted">Decisions follow the {o.governance.name} policy. Change it under <Link className={proseLink} to={`/o/${id}/governance`}>Governance</Link>. <a className={proseLink} href={RUNNING_A_GROUP} target="_blank" rel="noreferrer">Guide to running a group</a></p>
          </section>
        )}
        <section aria-label="About this ontology">
          <p className="max-w-[68ch] text-lg leading-relaxed">{o.description || <span className="text-muted">No description yet.</span>}</p>
          <p className="mt-3 max-w-[68ch] text-sm leading-relaxed text-muted" data-testid="overview-summary">
            {/* Just the counts: the version is in the header, and the policy and releases are a click away in the section nav. */}
            {o.stats.classes === undefined || o.stats.properties === undefined ? (
              // The server withholds counts while the working draft is reviewed before publishing.
              <>The working draft is being reviewed before it is published.</>
            ) : (
              <>
                <Link to={`/o/${id}/browse`} className={proseLink}>
                  {plural(o.stats.classes, 'class', 'classes')}
                </Link>
                {' · '}
                <Link to={`/o/${id}/browse`} className={proseLink}>
                  {plural(o.stats.properties, 'property', 'properties')}
                </Link>
                {!!view.data?.conceptSchemes?.length && <>{' · '}<Link to={`/o/${id}/browse`} className={proseLink}>{plural(view.data.conceptSchemes.length, 'code list')}</Link></>}
                {o.stats.useCases !== undefined && (
                  <>
                    {' · '}
                    <Link to={`/o/${id}/use-cases`} className={proseLink}>
                      {plural(o.stats.useCases, 'use case')}
                    </Link>
                  </>
                )}
              </>
            )}
          </p>
          <Disclosure className="mt-4 max-w-[68ch] border-t border-line pt-3" tone="muted" title="Ontology details" defaultOpen={addressWaits || backFromGithub}>
            <dl className="grid gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[9rem_1fr]">
              {/* Only what isn't said already: the counts are in the line above, the version in the header. */}
              <Row term="Prefix">
                <span className="font-mono text-xs break-all">{o.prefix}: {o.namespace}</span>
              </Row>
              <Row term="Ontology IRI">
                <span className="font-mono text-xs break-all">{o.ontologyIRI}</span>
                <W3idAddressStatus o={o} canAsk={hasRole('owner')} canCheck={hasRole('owner', 'steward')} onChanged={() => void reload()} />
              </Row>
              {(o.stats.individuals ?? 0) > 0 && <Row term="Individuals">{o.stats.individuals}</Row>}
              {o.domain && <Row term="Subject area">{o.domain}</Row>}
              {view.data && (
                <Row term="Profile">
                  {view.data.metadata.profile ? 'Yes. ' : 'No. '}
                  <span className="text-muted">{view.data.metadata.profile ? 'Its rules about other vocabularies’ classes hold only for data that follows it.' : PROFILE_HINT}</span>
                  {me && <Button variant="ghost" size="sm" className="ml-1" onClick={() => setSettingProfile(true)}>{view.data.metadata.profile ? 'Stop being a profile' : 'Make it a profile'}</Button>}
                </Row>
              )}
              {metadata && (
                <>
                  {(metadata.publisher || mayEdit) && <Row term="Publisher">{metadata.publisher ?? <span className="text-muted">Not said yet, so the public page doesn’t say whose standard this is.</span>}</Row>}
                  {metadata.creators.length > 0 && <Row term="Creators">{metadata.creators.join(', ')}</Row>}
                  {metadata.contributors.length > 0 && <Row term="Contributors">{metadata.contributors.join(', ')}</Row>}
                </>
              )}
              {view.data && (
                <Row term="Licence">
                  <LicenceText metadata={view.data.metadata} />
                  {me && <Button variant="ghost" size="sm" className="ml-1" onClick={() => setSettingLicence(true)}>{view.data.metadata.license ? 'Change the licence' : 'Add a licence'}</Button>}
                </Row>
              )}
              <Row term="Created">{formatDate(o.createdAt)}</Row>
              <GithubHomeRow o={o} isOwner={hasRole('owner')} canRetry={hasRole('owner', 'steward')} />
            </dl>
            {(mayEdit || hasRole('owner', 'steward') || (firstSteps && hiddenSteps)) && <div className="mt-3 flex flex-wrap items-center gap-3">
              {hasRole('owner', 'steward') && <Button variant="ghost" size="sm" onClick={() => setEditingDetails(true)}>Edit details</Button>}
              {mayEdit && metadata && <Button variant="ghost" size="sm" onClick={() => setSettingWhose(true)}>Change publisher or credits</Button>}
              {firstSteps && hiddenSteps && <button type="button" className={proseLink} onClick={() => setHiddenSteps(false)}>Show first steps</button>}
            </div>}
          </Disclosure>
        </section>

        {waiting.length > 0 && (
          <section className="overview-asks bg-accent p-6 text-accent-fg" aria-labelledby="asks-title" data-testid="overview-asks">
            <h2 id="asks-title" className="text-xl font-bold">
              {otherAsks.length ? (waiting.length === 1 ? 'One item is waiting for you' : `${waiting.length} items are waiting for you`) : asks.length === 1 ? 'One change is waiting for you' : `${asks.length} changes are waiting for you`}
            </h2>
            <ul className="mt-3 space-y-2">
              {[...asks.slice(0, 5), ...otherAsks.slice(0, 5)].map((item) => (
                <li key={item.id}>
                  <Link to={item.link} className="underline decoration-1 underline-offset-[0.2em] hover:decoration-2">
                    {item.action} {item.subject}
                  </Link>
                  <span className="block text-sm">
                    <WaitingWhy item={item} />
                  </span>
                </li>
              ))}
            </ul>
            {asks.length > 5 && (
              <Link to={`/o/${id}/changes`} className="mt-3 inline-block text-sm underline underline-offset-[0.2em]">
                See all {asks.length}
              </Link>
            )}
            {otherAsks.length > 5 && (
              <Link to="/#waiting" className="mt-3 block text-sm underline underline-offset-[0.2em]">
                See everything waiting for you
              </Link>
            )}
          </section>
        )}

        <section aria-labelledby="changes-title">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 id="changes-title" className="text-xl font-bold">
              Changes in progress
            </h2>
            <Link to={`/o/${id}/changes?status=all`} className="text-sm text-accent hover:underline">
              All change requests
            </Link>
          </div>
          {changes.error && !changes.data ? (
            <ErrorCard className="mt-3" error={changes.error} onRetry={changes.reload} />
          ) : !changes.data ? (
            <Loading className="mt-3" />
          ) : inProgress.length === 0 && changes.saved ? (
            <Loading className="mt-3" />
          ) : inProgress.length === 0 ? (
            <p className="mt-2 text-sm text-muted">
              Nothing is in progress.{' '}
              <Link to={`/o/${id}/changes`} className={proseLink}>
                Propose a change
              </Link>{' '}
              or{' '}
              <Link to={`/o/${id}/use-cases`} className={proseLink}>
                describe a use case
              </Link>
              .
            </p>
          ) : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-sm" data-testid="changes-in-progress" aria-label="Changes in progress">
                <thead className="border-b border-fg text-xs text-muted">
                  <tr>
                    <th scope="col" className="py-2 pr-3 font-semibold">
                      Change
                    </th>
                    <th scope="col" className="py-2 pr-3 font-semibold">
                      Stage
                    </th>
                    <th scope="col" className="hidden py-2 pr-3 font-semibold sm:table-cell">
                      Size
                    </th>
                    <th scope="col" className="py-2 text-right font-semibold">
                      Updated
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {inProgress.slice(0, 8).map((cr) => (
                    <tr key={cr.id}>
                      <td className="py-2.5 pr-3">
                        <Link to={`/o/${id}/changes/${cr.id}`} className="hover:text-accent hover:underline">
                          <span className="text-muted">#{cr.number}</span> {cr.title}
                        </Link>
                      </td>
                      <td className="py-2.5 pr-3 whitespace-nowrap">
                        {cr.status === 'draft' ? <span className="text-muted">Your draft</span> : <StatusPill status={shownStatus(cr)} />}
                      </td>
                      <td className="hidden py-2.5 pr-3 sm:table-cell">
                        <LevelBadge level={cr.classification?.level} />
                      </td>
                      <td className="py-2.5 text-right whitespace-nowrap text-muted">{relativeTime(cr.updatedAt, now())}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {inProgress.length > 8 && (
                <Link to={`/o/${id}/changes`} className="mt-2 inline-block text-sm text-accent hover:underline">
                  {inProgress.length - 8} more in progress
                </Link>
              )}
            </div>
          )}
        </section>

        <ImportsSection ontologyId={id} ontologyIRI={o.ontologyIRI} report={validation.data} canPropose={!!session?.user} />

        <section id="health" ref={healthRef} tabIndex={-1} className="scroll-mt-20 outline-none" aria-labelledby="health-title">
          <h2 id="health-title" className="text-xl font-bold">
            Health of the working draft
          </h2>
          <p className="mt-1 text-sm text-muted">Checked again on every change.</p>
          <div className="mt-4">
            {validation.error && !validation.data ? (
              <ErrorCard error={validation.error} onRetry={validation.reload} />
            ) : !validation.data ? (
              <Loading label="Validating…" />
            ) : (
              <ValidationDetails
                report={validation.data}
                label={label}
                headingLevel={3}
                openLintKey={healthKey}
                showQueries={hasRole('editor', 'steward', 'owner')}
                questionCount={questionCount}
                lintNote={
                  <>
                    Quality checks run again on every{' '}
                    <Link to={`/o/${id}/changes`} className={proseLink}>
                      change request
                    </Link>
                    . A change that adds an error can’t be approved. Errors that are already here don’t stop other changes or a release, so you can fix them bit by bit.
                  </>
                }
              />
            )}
          </div>
        </section>
      </div>

      {settingWhose && metadata && <WhoseDialog metadata={metadata} onClose={() => setSettingWhose(false)} />}
      {settingLicence && <LicenceDialog onClose={() => setSettingLicence(false)} />}
      {settingProfile && <ProfileDialog onClose={() => setSettingProfile(false)} />}
      {editingDetails && <EditOntologyDetailsDialog key={o.id} ontology={o} onClose={() => setEditingDetails(false)} onSaved={async (details) => {
        forgetKept(`ontology|${details.id}`);
        forgetKept(`ontology|${details.slug}`);
        updateDetails(details);
        // setData forgets the old per-browser list before reloading and keeping its new copy.
        ontologies.setData((all) => (all ?? []).map((item) => item.id === details.id ? details : item));
        await Promise.all([reload(), ontologies.reload()]);
      }} />}
      <aside className="min-w-0 space-y-10" aria-label="People and activity">
        <section aria-labelledby="members-title" data-testid="overview-members">
          <div className="flex items-baseline justify-between gap-2">
            <h2 id="members-title" className="text-base font-bold">
              Members ({members.length})
            </h2>
            <Link to={`/o/${id}/governance#roles`} className="text-sm text-accent hover:underline">
              {hasRole('owner', 'steward') ? 'Manage' : 'View members'}
            </Link>
          </div>
          {members.length ? (
            <>
              {/* Room between avatars for the role rings, which sit 3px outside them. */}
              <ul className="mt-3 flex flex-wrap gap-2" aria-label="Members">
                {shownMembers.map((m) => (
                  <li key={m.userId}>
                    <Avatar name={m.user?.name ?? m.userId} src={m.user?.avatarUrl} simulated={m.user?.simulated} size={32} roles={ringRoles(m.roles, o.ownerIds.includes(m.userId))} />
                  </li>
                ))}
              </ul>
              {members.length > 14 && <p className="mt-2 text-sm text-muted">and {members.length - 14} more</p>}
              <RoleRingLegend className="mt-2.5" roles={shownMembers.flatMap((m) => ringRoles(m.roles, o.ownerIds.includes(m.userId)).slice(0, 1))} />
              <Disclosure className="mt-3" tone="muted" title="Who does what">
                <ul className="divide-y divide-line">
                  {members.map((m) => (
                    <li key={m.userId} className="py-2.5 first:pt-0">
                      <div className="truncate text-sm font-medium">
                        {m.user?.name ?? m.userId}
                        {o.ownerIds.includes(m.userId) && <span className="ml-1.5 text-xs text-muted">(owner)</span>}
                      </div>
                      {m.user?.organisation && <div className="truncate text-xs text-muted">{m.user.organisation}</div>}
                      <RoleChips roles={m.roles} className="mt-1" />
                    </li>
                  ))}
                </ul>
              </Disclosure>
            </>
          ) : (
            <p className="mt-2 text-sm text-muted">No members yet.</p>
          )}
        </section>

        <section aria-labelledby="activity-title" data-testid="overview-activity">
          <h2 id="activity-title" className="text-base font-bold">
            Recent activity
          </h2>
          <div className="-mx-2 mt-2">
            <ActivityFeed ontologyId={id} limit={moreActivity ? 50 : 3} compact />
          </div>
          <button className="mt-1 text-sm text-accent hover:underline" onClick={() => setMoreActivity((m) => !m)}>
            {moreActivity ? 'Show less' : 'Show more activity'}
          </button>
        </section>
      </aside>
    </div>
  );
}

function Row({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted">{term}</dt>
      <dd>{children}</dd>
    </>
  );
}
