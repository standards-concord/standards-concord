import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ApprovalRule, ChangeLevel, GovernancePolicy, OwnershipTransferView, Role } from '@concord/shared';
import { policyGaps, policyRoleLabel, ROLE_INFO } from '@concord/shared';
import { Archive, Crown, EyeOff, GitPullRequest, LogOut, Package, Pencil, Save, UserPlus, Users, Scale, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { useAction, useAsync } from '../../lib/hooks';
import { mayGrantOversight } from '../../lib/governanceRules';
import { plural, ringRoles } from '../../lib/format';
import { LevelBadge, RoleChips } from '../../components/badges';
import { CollapsibleCard, Disclosure } from '../../components/Disclosure';
import { Avatar, Badge, Button, Card, CardHeader, Chip, ErrorCard, InlineError, Input, Loading, Select, Toggle, cx } from '../../components/ui';
import { useOntology } from './Layout';
import { PolicyGaps } from '../../components/PolicyGaps';
import { alwaysRules, RuleList, ruleSummary } from '../../components/PolicyRules';
import { scrollBehavior } from '../../lib/motion';
import { useSession } from '../../lib/session';
import { InvitationLinks } from './InvitationLinks';
import { effectsOfSaving, PolicySaveDialog } from './PolicySave';
import { LastOwnershipTransfer, OpenOwnershipTransfer } from './OwnershipTransfer';

const LEVELS: ChangeLevel[] = ['patch', 'minor', 'major'];
const ALL_ROLES = Object.keys(ROLE_INFO) as Role[];

function RolePicker({ policy, value, onChange, disabled }: { policy: GovernancePolicy; value: Role[]; onChange: (r: Role[]) => void; disabled?: boolean }) {
  return (
    <div className="flex flex-wrap gap-1">
      {ALL_ROLES.filter((r) => r !== 'agent').map((r) => (
        <Chip key={r} active={value.includes(r)} disabled={disabled} onClick={() => onChange(value.includes(r) ? value.filter((x) => x !== r) : [...value, r])}>
          {policyRoleLabel(policy, r)}
        </Chip>
      ))}
    </div>
  );
}

function NumberInput({ value, onChange, min = 0, max, step = 1, suffix, disabled }: { value: number; onChange: (n: number) => void; min?: number; max?: number; step?: number; suffix?: string; disabled?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <Input type="number" style={{ width: 84 }} value={Number.isFinite(value) ? value : 0} min={min} max={max} step={step} disabled={disabled} onChange={(e) => onChange(Number(e.target.value))} />
      {suffix && <span className="text-xs text-muted">{suffix}</span>}
    </span>
  );
}

function RulesTable({
  policy,
  rules,
  onChange,
  disabled,
  levels = LEVELS,
  kind,
}: {
  policy: GovernancePolicy;
  rules: Record<ChangeLevel, ApprovalRule>;
  onChange: (r: Record<ChangeLevel, ApprovalRule>) => void;
  disabled?: boolean;
  /** Which levels to show as columns; one level at a time while editing, all three to compare. */
  levels?: ChangeLevel[];
  kind: 'change' | 'release';
}) {
  const set = (level: ChangeLevel, patch: Partial<ApprovalRule>) => onChange({ ...rules, [level]: { ...rules[level], ...patch } });
  const setVote = (level: ChangeLevel, patch: Partial<NonNullable<ApprovalRule['vote']>>) => {
    const v = rules[level].vote ?? { voterRoles: ['member'], quorum: 0.5, threshold: 0.66, durationDays: 7 };
    set(level, { vote: { ...v, ...patch } });
  };
  const row = (title: string, hint: string, cell: (l: ChangeLevel, r: ApprovalRule) => ReactNode) => (
    <tr className="border-t border-line align-top">
      <th className="w-48 py-3 pr-4 text-left font-normal">
        <div className="text-sm font-medium">{title}</div>
        <div className="text-xs text-muted">{hint}</div>
      </th>
      {levels.map((l) => (
        <td key={l} className="min-w-56 px-3 py-3">
          {cell(l, rules[l])}
        </td>
      ))}
    </tr>
  );
  return (
    <div className="overflow-x-auto">
      {kind === 'release' && (
        <p className="mb-3 text-sm text-muted">
          Releases have no sign-offs. Without a vote, only the veto roles below count: a {policyRoleLabel(policy, 'steward')} or {policyRoleLabel(policy, 'owner')} publishes when it is ready.
        </p>
      )}
      <table className="w-full text-sm">
        <thead>
          <tr>
            <th />
            {levels.map((l) => (
              <th key={l} className="px-3 pb-2 text-left">
                <LevelBadge level={l} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {row('Approver roles', 'Whose approvals count', (l, r) => <RolePicker policy={policy} value={r.approverRoles} onChange={(v) => set(l, { approverRoles: v })} disabled={disabled} />)}
          {row('Minimum approvals', '0 = none needed', (l, r) => <NumberInput value={r.minApprovals} onChange={(n) => set(l, { minApprovals: n })} disabled={disabled} />)}
          {kind === 'change' && row('Own changes', 'An approver can approve what they wrote', (l, r) => <Toggle checked={!!r.selfApproval} onChange={(v) => set(l, { selfApproval: v || undefined })} disabled={disabled} ariaLabel={`Own changes (${l})`} />)}
          {row('Review period', 'Open for comment before approval', (l, r) => <NumberInput value={r.reviewPeriodDays} onChange={(n) => set(l, { reviewPeriodDays: n })} suffix="days" disabled={disabled} />)}
          {row('Lazy consensus', 'Approved automatically if no objections by the end of the review period', (l, r) => <Toggle checked={r.lazyConsensus} onChange={(v) => set(l, { lazyConsensus: v })} disabled={disabled} ariaLabel={`Lazy consensus (${l})`} />)}
          {row('Vote', 'Also require a vote. At a threshold of 50%, a tie passes', (l, r) => (
            <div className="space-y-2">
              <Toggle checked={!!r.vote} onChange={(v) => (v ? setVote(l, {}) : set(l, { vote: undefined }))} label={r.vote ? 'On' : 'Off'} disabled={disabled} ariaLabel={`Vote (${l})`} />
              {r.vote && (
                <div className="space-y-2 rounded-lg bg-surface-2 p-2.5">
                  {l === 'major' && r.lazyConsensus && (
                    <Toggle ariaLabel="Vote only if someone objects (major)" label="Only if someone objects" checked={!!r.vote.onlyIfOpposed} onChange={(v) => setVote(l, { onlyIfOpposed: v })} disabled={disabled} />
                  )}
                  <div className="text-xs text-muted">Voters</div>
                  <RolePicker policy={policy} value={r.vote.voterRoles} onChange={(v) => setVote(l, { voterRoles: v })} disabled={disabled} />
                  <div className="grid grid-cols-1 gap-2 text-xs">
                    <label className="flex items-center justify-between gap-2">
                      Quorum <NumberInput value={Math.round(r.vote.quorum * 100)} onChange={(n) => setVote(l, { quorum: n / 100 })} max={100} suffix="%" disabled={disabled} />
                    </label>
                    <label className="flex items-center justify-between gap-2">
                      Threshold <NumberInput value={Math.round(r.vote.threshold * 100)} onChange={(n) => setVote(l, { threshold: n / 100 })} max={100} suffix="%" disabled={disabled} />
                    </label>
                    <label className="flex items-center justify-between gap-2">
                      Duration <NumberInput value={r.vote.durationDays} onChange={(n) => setVote(l, { durationDays: n })} min={1} suffix="days" disabled={disabled} />
                    </label>
                  </div>
                </div>
              )}
            </div>
          ))}
          {row('Veto roles', 'A single objection from these blocks it', (l, r) => <RolePicker policy={policy} value={r.vetoRoles} onChange={(v) => set(l, { vetoRoles: v })} disabled={disabled} />)}
          {row('Auto-merge', 'Merge as soon as approved', (l, r) => <Toggle checked={r.autoMerge} onChange={(v) => set(l, { autoMerge: v })} disabled={disabled} ariaLabel={`Auto-merge (${l})`} />)}
        </tbody>
      </table>
    </div>
  );
}

/** What evaluate() on the server does with the say of someone who is no longer a member. */
const stopsCounting = (whose: 'Your' | 'Their') =>
  `${whose} approvals, requests for changes and votes stop counting on anything still open. Only an objection still counts, to stop a change passing on silence.`;

function Members({ transfer: latest, onTransfer, inviteKey }: { transfer?: OwnershipTransferView | null; onTransfer: () => Promise<unknown>; /** A new one opens the section at its invitation form. */ inviteKey?: number }) {
  const { id, ontology, hasRole, holdsRole, reload } = useOntology();
  const { session } = useSession();
  // Anyone trying the demo can act as a simulated member, so a group run by a real person can't add one.
  const demo = !!session?.providers.demo && !ontology.realOwner;
  const personas = useAsync(() => demo ? api.personas() : Promise.resolve([]), [demo]);
  const [adding, setAdding] = useState('');
  const [transferTo, setTransferTo] = useState('');
  const [transferResult, setTransferResult] = useState<string>();
  const [editing, setEditing] = useState<string>();
  const [memberSearch, setMemberSearch] = useState('');
  const [left, setLeft] = useState(false);
  const canManage = hasRole('owner', 'steward');
  // Someone can still be taken out of an archived ontology, or take it over.
  const isOwner = holdsRole('owner');
  const { ownership } = ontology.governance;
  const me = ontology.members.find((m) => m.userId === session?.user?.id);
  const owners = ontology.members.filter((m) => m.roles.includes('owner'));
  const onlyOwner = !!me?.roles.includes('owner') && owners.length === 1;
  // The server checks the same: only an owner makes owners, one at a time under a single owner, and by whatever a transfer needs.
  const canAddOwner = isOwner && ownership.model === 'group' && (ownership.transfer === 'owner-decides' || !!session?.user?.isPlatformAdmin);
  const ownerChipLocked = (roles: Role[]) => (roles.includes('owner') ? owners.length === 1 : !canAddOwner);
  const overseen = ontology.members.some((m) => m.roles.includes('odi'));
  const canGrantOversight = mayGrantOversight(ontology.members, me?.roles ?? [], session?.user?.isPlatformAdmin);
  const act = useAction(async (fn: () => Promise<unknown>) => {
    await fn();
    // A change of members can end an open proposal.
    await Promise.all([reload(), onTransfer()]);
  });
  const leave = useAction(async (userId: string) => {
    await api.removeMember(id, userId);
    setLeft(true);
    await Promise.all([reload(), onTransfer()]);
  });
  const transfer = useAction(async () => {
    const name = ontology.members.find((m) => m.userId === transferTo)?.user?.name ?? 'They';
    const r = await api.transferOwnership(id, transferTo);
    setTransferResult(
      r.status === 'transferred' ? `${name} is now ${ownership.model === 'single' ? 'the owner' : 'an owner'}.` : r.status === 'vote-opened' ? `A vote on making ${name} an owner is open, at the top of this page.` : `Oversight has been asked to approve ${name}. The proposal is at the top of this page.`,
    );
    setTransferTo('');
    await Promise.all([reload(), onTransfer()]);
  });
  const memberIds = new Set(ontology.members.map((m) => m.userId));
  const candidates = (personas.data ?? []).filter((p) => !memberIds.has(p.id));
  const ordered = [...ontology.members].sort((a, b) =>
    Number(b.roles.some((r) => r !== 'member') || ontology.ownerIds.includes(b.userId)) - Number(a.roles.some((r) => r !== 'member') || ontology.ownerIds.includes(a.userId)) ||
    (b.lastActiveAt ?? b.addedAt).localeCompare(a.lastActiveAt ?? a.addedAt));
  const summary = `${plural(ordered.length, 'member')}: ${ordered.slice(0, 8).map((m) => m.user?.name ?? m.userId).join(', ')}${ordered.length > 8 ? ` and ${ordered.length - 8} others` : ''}`;
  // Small groups have no search box, so nothing typed into it earlier may go on filtering them.
  const searchable = ontology.members.length > 12;
  const query = searchable ? memberSearch.trim().toLocaleLowerCase() : '';
  const shown = ontology.members.filter((m) => !query || [m.user?.name, m.user?.organisation].some((v) => v?.toLocaleLowerCase().includes(query)));

  return (
    <CollapsibleCard
      id="roles"
      icon={Users}
      title="Members and roles"
      subtitle="A person can hold several roles. Roles decide whose approvals and votes count."
      summary={summary}
      defaultOpen={window.location.hash === '#roles'}
      openKey={inviteKey}
    >
      {searchable && <div className="px-5 pb-3"><Input type="search" aria-label="Find a member" placeholder="Find a member" value={memberSearch} onChange={(e) => setMemberSearch(e.target.value)} /></div>}
      {!shown.length && <p className="px-5 pb-3 text-sm text-muted">No members match.</p>}
      <div className="divide-y divide-line">
        {shown.map((m) => (
          <div key={m.userId} role="group" aria-label={m.user?.name ?? m.userId} className="flex flex-wrap items-start gap-3 px-5 py-3">
            <Avatar name={m.user?.name} src={m.user?.avatarUrl} simulated={m.user?.simulated} size={32} roles={ringRoles(m.roles, ontology.ownerIds.includes(m.userId))} />
            <div className="min-w-44 flex-1">
              <div className="text-sm font-medium">
                {m.user?.name ?? m.userId} {ontology.ownerIds.includes(m.userId) && <Crown className="inline size-3.5 text-warn" />}
              </div>
              <div className="text-xs text-muted">{m.user?.organisation}</div>
            </div>
            <div className="flex flex-[2] flex-wrap items-center gap-1">
              {editing === m.userId ? (
                ALL_ROLES.map((r) => (
                  <Chip
                    key={r}
                    active={m.roles.includes(r)}
                    disabled={!canManage || act.pending || (r === 'owner' && ownerChipLocked(m.roles)) || (r === 'odi' && !m.roles.includes('odi') && !canGrantOversight)}
                    onClick={() => void act.run(() => api.setMemberRoles(id, m.userId, m.roles.includes(r) ? m.roles.filter((x) => x !== r) : [...m.roles, r]))}
                  >
                    {policyRoleLabel(ontology.governance, r)}
                  </Chip>
                ))
              ) : (
                <RoleChips roles={m.roles} labels={ontology.governance.roleLabels} />
              )}
              {canManage && (isOwner || !m.roles.includes('owner')) && (
                <button className="ml-1 text-xs font-medium text-accent hover:underline" onClick={() => setEditing(editing === m.userId ? undefined : m.userId)}>
                  {editing === m.userId ? 'Done' : 'Edit roles'}
                </button>
              )}
              {editing === m.userId && isOwner && ownerChipLocked(m.roles) && (
                <p className="w-full text-xs text-muted">{m.roles.includes('owner') ? 'An ontology always has an owner. Use Transfer ownership below to hand it over.' : ownership.model === 'single' ? 'This policy has one owner at a time. Transfer ownership, below, puts them in the present owner’s place. To have several, change Ownership in the policy first.' : 'To make someone an owner, use Transfer ownership below.'}</p>
              )}
              {editing === m.userId && canManage && !m.roles.includes('odi') && !canGrantOversight && (
                <p className="w-full text-xs text-muted">Only {overseen ? `someone with the ${policyRoleLabel(ontology.governance, 'odi')} role` : 'an owner'} can give someone the {policyRoleLabel(ontology.governance, 'odi')} role.</p>
              )}
            </div>
            {holdsRole('owner', 'steward') && m.userId !== me?.userId && (!m.roles.includes('owner') || (isOwner && owners.length > 1)) && (
              <button className="p-1 text-muted hover:text-danger" title="Remove member" onClick={() => confirm(`Remove ${m.user?.name ?? 'this member'}? They lose their roles here. ${stopsCounting('Their')} What they contributed stays, under their name.`) && void act.run(() => api.removeMember(id, m.userId))}>
                <Trash2 className="size-4" />
              </button>
            )}
          </div>
        ))}
      </div>
      {canManage && (
        <InvitationLinks openKey={inviteKey}>
          {demo && (
            <Disclosure className="mt-5" title="Add a simulated member">
              <div className="flex flex-wrap items-center gap-2">
                <Select aria-label="Person to add" value={adding} onChange={(e) => setAdding(e.target.value)} className="w-auto min-w-56" disabled={!candidates.length}>
                  <option value="">{candidates.length ? 'Choose a person…' : 'Everyone is already a member'}</option>
                  {candidates.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                      {p.organisation ? ` — ${p.organisation}` : ''}
                    </option>
                  ))}
                </Select>
                <Button
                  icon={UserPlus}
                  disabled={!adding}
                  loading={act.pending}
                  onClick={() =>
                    void act.run(async () => {
                      await api.setMemberRoles(id, adding, ['contributor']);
                      setAdding('');
                    })
                  }
                >
                  Add as contributor
                </Button>
              </div>
            </Disclosure>
          )}
        </InvitationLinks>
      )}
      <InlineError error={act.error || personas.error} />
      <Disclosure className="border-t border-line px-5 py-4" title="Transfer ownership">
        <p className="mb-3 text-xs text-muted">
          Under this policy: {ownership.transfer === 'owner-decides' ? 'the owner decides' : ownership.transfer === 'member-vote' ? 'members decide by vote' : 'oversight must approve the transfer'}.{' '}
          {ownership.model === 'single' ? 'The new owner takes over from the present one, who keeps their other roles.' : 'The new owner joins the present ones.'}
        </p>
        <div className="flex flex-wrap gap-2">
          <Select aria-label="New owner" value={transferTo} onChange={(e) => setTransferTo(e.target.value)} className="w-auto min-w-56" disabled={!isOwner || latest?.status === 'open'}>
            <option value="">Choose the new owner…</option>
            {ontology.members
              .filter((m) => !m.roles.includes('owner'))
              .map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.user?.name}
                </option>
              ))}
          </Select>
          <Button icon={Crown} disabled={!transferTo || !isOwner} loading={transfer.pending} onClick={() => void transfer.run()}>
            {ownership.transfer === 'owner-decides' || session?.user?.isPlatformAdmin ? 'Transfer' : 'Propose'}
          </Button>
        </div>
        {!isOwner && <p className="mt-2 text-xs text-muted">Only an owner can start a transfer.</p>}
        {isOwner && latest?.status === 'open' && <p className="mt-2 text-xs text-muted">A proposal is open at the top of this page. Only one can be open at a time.</p>}
        {transferResult && <p role="status" className="mt-2 text-sm text-ok">{transferResult}</p>}
        <InlineError error={transfer.error} />
        {latest && <LastOwnershipTransfer transfer={latest} />}
      </Disclosure>
      {me && (
        <div className="flex flex-wrap items-center gap-3 border-t border-line px-5 py-4">
          <Button
            icon={LogOut}
            disabled={onlyOwner}
            loading={leave.pending}
            onClick={() => confirm(`Leave ${ontology.title}? You lose your roles here${me.roles.some((r) => r !== 'contributor') ? ', and need an invitation to get them back' : ''}. ${stopsCounting('Your')} What you contributed stays, under your name.`) && void leave.run(me.userId)}
          >
            Leave this group
          </Button>
          {onlyOwner && <p className="text-xs text-muted">You are the only owner. Transfer ownership before you leave.</p>}
        </div>
      )}
      {left && !me && <p role="status" className="border-t border-line px-5 py-4 text-sm text-ok">You have left this group.</p>}
      <InlineError error={leave.error} />
    </CollapsibleCard>
  );
}

const OWNERSHIP: Record<GovernancePolicy['ownership']['model'], string> = { single: 'Single owner', group: 'Group of owners' };
const OVERSIGHT: Record<GovernancePolicy['odiPrivilege'], string> = { none: 'no oversight powers', veto: 'oversight can veto', 'final-say': 'oversight has the final say' };

function PolicySummary({ policy, preview }: { policy: GovernancePolicy; preview?: boolean }) {
  const always = alwaysRules(policy);
  const roleNames = ALL_ROLES.filter((r) => policyRoleLabel(policy, r) !== ROLE_INFO[r].label)
    .map((r) => `${policyRoleLabel(policy, r)} (${ROLE_INFO[r].label})`);
  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-center gap-2">
        <div className="text-sm font-semibold">In short</div>
        {preview && <Badge tone="warn">Preview of unsaved changes</Badge>}
      </div>
      <p className="mt-1 text-sm">
        <strong className="font-medium">{policy.name}.</strong> <span className="text-muted">{policy.description}</span>
      </p>
      {!!policy.basedOn?.length && (
        <p className="mt-2 text-sm text-muted">
          Based on:{' '}
          {policy.basedOn.map(({ label, url }, i) => (
            <Fragment key={url}>
              {i > 0 && ' · '}
              <a className="text-accent hover:underline" href={url} target="_blank" rel="noreferrer noopener">{label}</a>
            </Fragment>
          ))}
        </p>
      )}
      {roleNames.length > 0 && (
        <p className="mt-2 text-sm text-muted" aria-label="Role names in this policy">Role names in this policy: {roleNames.join(', ')}</p>
      )}
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <div>
          <h3 className="mb-1.5 text-sm font-semibold">Change requests</h3>
          <RuleList rules={policy.changes} policy={policy} label="What each kind of change needs" />
        </div>
        <div>
          <h3 className="mb-1.5 text-sm font-semibold">Releases</h3>
          <RuleList rules={policy.releases} policy={policy} label="What each kind of release needs" kind="release" />
        </div>
      </div>
      {always.length > 0 && (
        <p className="mt-3 border-t border-line pt-3 text-xs text-muted">
          <span className="font-medium text-fg">Always: </span>
          {always.join('; ')}.
        </p>
      )}
    </Card>
  );
}

/** Read view: one line per level. Edit view: one level at a time, or all three side by side to compare. */
function RulesSection({
  rules,
  policy,
  editing,
  onChange,
  label,
  kind,
}: {
  rules: Record<ChangeLevel, ApprovalRule>;
  policy: GovernancePolicy;
  editing: boolean;
  onChange: (r: Record<ChangeLevel, ApprovalRule>) => void;
  label: string;
  kind: 'change' | 'release';
}) {
  const [level, setLevel] = useState<ChangeLevel | 'all'>('minor');
  if (!editing)
    return (
      <div className="space-y-4 p-5">
        <RuleList rules={rules} policy={policy} label={label} kind={kind} />
        <Disclosure tone="muted" title="Compare all levels" summary="every setting, side by side">
          <RulesTable policy={policy} rules={rules} onChange={onChange} disabled kind={kind} />
        </Disclosure>
      </div>
    );
  return (
    <div className="p-5">
      <div className="mb-4 flex flex-wrap items-center gap-1.5" role="group" aria-label="Level to edit">
        {LEVELS.map((l) => (
          <Chip key={l} active={level === l} onClick={() => setLevel(l)}>
            Edit {l}
          </Chip>
        ))}
        <Chip active={level === 'all'} onClick={() => setLevel('all')}>
          Compare all
        </Chip>
      </div>
      <RulesTable policy={policy} rules={rules} onChange={onChange} levels={level === 'all' ? LEVELS : [level]} kind={kind} />
      {kind === 'release' && <p className="mt-3 text-xs text-muted">A release has no reviews of its own, as its changes were reviewed one by one. Approvals and the review period count only where a vote is held just when someone objects. Without a vote, an owner or steward can publish as soon as a release is drafted.</p>}
      {level !== 'all' && <p className="mt-3 text-xs text-muted">In short: {ruleSummary(rules[level], level, policy, kind)}</p>}
    </div>
  );
}

const TRANSFER: Record<GovernancePolicy['ownership']['transfer'], string> = { 'owner-decides': 'The owner decides', 'member-vote': 'Voting members vote', 'odi-approval': 'Oversight must approve' };

/**
 * Versions published before anyone approved what goes public, held until an
 * owner or steward approves exactly what each publishes. What looks private is
 * highlighted (a hint: the check misses things), and the whole Turtle is there
 * to read. The working draft can be fixed with ordinary change requests first.
 */
function HeldVersions() {
  const { id, hasRole } = useOntology();
  const canReview = hasRole('owner', 'steward');
  const holds = useAsync(() => (canReview ? api.publicHolds(id) : Promise.resolve([])), [id, canReview]);
  const heading = useRef<HTMLSpanElement>(null);
  const [status, setStatus] = useState('');
  const approve = useAction(async (version: string, fingerprint: string) => {
    try {
      await api.approvePublicHold(id, version, fingerprint);
      setStatus(`${version === 'draft' ? 'The working draft' : `Version ${version}`} is published again.`);
    } finally {
      // Approved, or changed since it was shown: either way, show what is there now.
      await holds.reload();
      requestAnimationFrame(() => heading.current?.focus());
    }
  });
  if (!canReview) return null;
  if (holds.error && !holds.data) return <ErrorCard title="Couldn’t load the versions waiting for approval" error={holds.error} onRetry={() => void holds.reload()} />;
  if (!holds.data || (!holds.data.length && !status)) return null;
  const kind = (k: 'use case title' | 'name') => (k === 'name' ? 'a person’s name' : 'a use case title');
  return (
    <section aria-labelledby="held-h">
      <Card>
        <CardHeader
          icon={EyeOff}
          title={
            <span id="held-h" ref={heading} tabIndex={-1} className="outline-none">
              Waiting for approval before they are public ({holds.data.length})
            </span>
          }
        />
        <p className="px-5 pt-3 pb-2 text-sm text-muted">
          Older versions of Concord published changes drafted from use cases without anyone approving them. Until you approve exactly what each version publishes, its public page and downloads say it is being reviewed. Fix the working draft with a change request first if it needs it; a release can only be approved as it is.
        </p>
        <p role="status" className="sr-only">
          {status}
        </p>
        {!holds.data.length && <p className="px-5 pb-3 text-sm text-muted">Nothing is waiting for approval.</p>}
        <ul className="divide-y divide-line">
          {holds.data.map((h) => (
            <li key={h.version} className="space-y-2 px-5 py-3" data-held={h.version}>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-medium">{h.version === 'draft' ? 'Working draft' : `Version ${h.version}`}</span>
                <span className="text-xs text-muted">{plural(h.statements, 'statement')}</span>
              </div>
              {h.error && (
                <p className="text-sm text-warn" role="note">
                  {h.error}
                </p>
              )}
              {h.hints.length ? (
                <>
                  <p className="text-sm text-warn">{plural(h.hints.length, 'item')} may name a use case or a person. The check can miss things, so read it all.</p>
                  <ul className="max-h-60 space-y-1 overflow-auto">
                    {h.hints.map((x, i) => (
                      <li key={i} className="break-words rounded bg-warn-soft px-1 font-mono text-xs" data-hint={x.kind}>
                        {x.subject}
                        {x.predicate && ` · ${x.predicate}`} · <span className="font-sans">{x.object}</span>
                        <span className="sr-only"> (may be {kind(x.kind)})</span>
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <p className="text-sm text-muted">Nothing looks private, but the check can miss things, so read it all.</p>
              )}
              <div className="space-y-1" data-held-content>
                <p className="text-xs text-muted">Approving publishes exactly these, as shown here:</p>
                {(
                  [
                    ['turtle', 'The ontology (Turtle; every download is made from it)', h.turtle],
                    ['notes', 'Release notes', h.notes],
                    ['snapshot', 'Use case snapshot shown on the page', h.snapshot],
                  ] as const
                ).map(([key, label, text]) => (
                  <details key={key} data-part={key} className="rounded border border-line">
                    <summary className="cursor-pointer px-2 py-1 text-sm">
                      {label}
                      {!text && <span className="text-muted"> (none)</span>}
                    </summary>
                    {text && <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words border-t border-line p-2 font-mono text-xs">{text}</pre>}
                  </details>
                ))}
              </div>
              <Button size="sm" variant="primary" loading={approve.pending} disabled={!h.fingerprint} onClick={() => void approve.run(h.version, h.fingerprint)}>
                Approve exactly this for publishing
              </Button>
            </li>
          ))}
        </ul>
        <div className="px-5 pb-3">
          <InlineError error={approve.error} />
        </div>
      </Card>
    </section>
  );
}

export function GovernanceTab() {
  const { id, ontology, hasRole, reload } = useOntology();
  const templates = useAsync(() => api.governanceTemplates(), []);
  const [policy, setPolicy] = useState<GovernancePolicy>(ontology.governance);
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  // The page refreshes the ontology in the background (it opens from the copy this device kept). Only a
  // policy that really changed resets the form: an identical refreshed copy used to wipe unsaved edits.
  const savedPolicy = useMemo(() => JSON.stringify(ontology.governance), [ontology.governance]);
  useEffect(() => setPolicy(JSON.parse(savedPolicy) as GovernancePolicy), [savedPolicy]);
  const dirty = useMemo(() => JSON.stringify(policy) !== savedPolicy, [policy, savedPolicy]);
  // Only owners can save a policy (the server checks the same), so only they get the edit controls.
  const canEdit = hasRole('owner');
  const transfer = useAsync(() => api.ownershipTransfer(id), [id], { keep: `ownership|${id}` });
  const [inviteKey, setInviteKey] = useState<number>();
  // Of the policy as edited, so an owner sees what nobody could meet before saving it.
  const gaps = useMemo(() => policyGaps(policy, ontology.members), [policy, ontology.members]);
  const alone = ontology.members.filter((m) => m.roles.some((r) => !['contributor', 'agent'].includes(r))).length === 1;
  const invite = () => {
    setInviteKey((k) => (k ?? 0) + 1);
    const section = document.getElementById('roles');
    section?.scrollIntoView({ behavior: scrollBehavior() });
    section?.querySelector<HTMLElement>('button[aria-expanded]')?.focus({ preventScroll: true });
  };
  const [effects, setEffects] = useState<ReturnType<typeof effectsOfSaving>>([]);
  const save = useAction(async (confirmed: boolean) => {
    if (!confirmed) {
      // Read now, not when the page opened: a vote may have started since.
      const [changes, releases, owner] = await Promise.all([api.changeRequests(id), api.releases(id), api.ownershipTransfer(id)]);
      const next = effectsOfSaving(ontology.governance, policy, { changes, releases, transfer: owner });
      if (next.length) return setEffects(next);
    }
    await api.setGovernance(id, policy);
    await reload();
    setEffects([]);
    setEditing(false);
    setSaved(true);
    setTimeout(() => setSaved(false), 2500);
  });
  const discard = () => {
    setPolicy(ontology.governance);
    setEditing(false);
  };
  useEffect(() => {
    if (window.location.hash !== '#roles') return;
    // Move focus as well as the view, so keyboard and screen-reader users land on the members list too.
    const section = document.getElementById('roles');
    section?.scrollIntoView({ behavior: scrollBehavior() });
    section?.querySelector<HTMLElement>('button[aria-expanded]')?.focus({ preventScroll: true });
  }, []);

  const edit = (p: Partial<GovernancePolicy>) => setPolicy((x) => ({ ...x, ...p, templateId: p.templateId ?? 'custom', name: p.name ?? (p.templateId ? x.name : x.templateId === 'custom' ? x.name : `${x.name} (customised)`) }));
  const holdMerges = policy.automation.holdMergesDuringReleaseVote !== false;
  const automations = [policy.automation.autoTriage, policy.automation.autoDraftRelease, holdMerges, policy.automation.reminders, policy.automation.appAutopilot !== false, policy.automation.autoDraftChanges === true, policy.requireValidation];

  const saveBar = editing && (
    <div className="flex flex-wrap items-center gap-2">
      {dirty ? <span className="text-sm text-warn">Unsaved changes</span> : <span className="text-sm text-muted">No changes yet</span>}
      <Button variant="ghost" onClick={discard}>
        {dirty ? 'Discard' : 'Cancel'}
      </Button>
      <Button variant="primary" icon={Save} disabled={!dirty} loading={save.pending} onClick={() => void save.run(false)}>
        Save policy
      </Button>
    </div>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Governance</h2>
          <p className="max-w-2xl text-sm text-muted">How changes and releases get approved — so decisions can happen asynchronously, without needing a meeting.</p>
        </div>
        <div className="flex items-center gap-2">
          {saved && <span className="text-sm text-ok">Saved</span>}
          {editing ? (
            saveBar
          ) : canEdit ? (
            <Button icon={Pencil} onClick={() => setEditing(true)}>
              Edit policy
            </Button>
          ) : null}
        </div>
      </div>
      {!canEdit && <p className="rounded-lg bg-surface-2 px-4 py-2.5 text-sm text-muted">You can read the policy; only the ontology’s owners can change it.</p>}
      {editing && <p className="rounded-lg bg-accent-soft px-4 py-2.5 text-sm">Editing the policy. Nothing changes for anyone until you save; the summary below previews your edits.</p>}
      <InlineError error={effects.length ? undefined : save.error} />
      {effects.length > 0 && <PolicySaveDialog effects={effects} pending={save.pending} error={<InlineError error={save.error} />} onSave={() => void save.run(true)} onClose={() => setEffects([])} />}
      <HeldVersions />
      {transfer.data?.status === 'open' && <OpenOwnershipTransfer transfer={transfer.data} onChange={transfer.setData} />}

      <PolicySummary policy={policy} preview={editing && dirty} />
      <PolicyGaps
        title="Rules nobody here can meet"
        intro={`With the present members, some changes or releases could never be approved under ${editing && dirty ? 'this policy' : 'these rules'}.`}
        gaps={gaps}
        policy={policy}
        canFix={hasRole('owner', 'steward')}
      >
        {hasRole('owner', 'steward') && (
          <Button size="sm" icon={UserPlus} onClick={invite}>
            Invite someone
          </Button>
        )}
        {canEdit && !editing && (
          <Button size="sm" icon={Pencil} onClick={() => setEditing(true)}>
            Change the rules
          </Button>
        )}
        {canEdit && alone && policy.templateId !== 'solo-maintainer' && <span className="text-xs text-muted">Working alone? The Solo maintainer template lets the owner approve their own changes.</span>}
        {!canEdit && hasRole('steward') && <span className="text-xs text-muted">Only an owner can change the rules.</span>}
      </PolicyGaps>

      {/* Only while editing: to read the policy, "In short" above already names it and says what it means. */}
      {editing && (
        <CollapsibleCard icon={Scale} title="Policy template" subtitle="W3C Working Group is one of several example templates. Pick one and change any rule below." summary={<>Using <strong className="font-medium">{policy.name}</strong></>} defaultOpen>
          <div className="p-5">
            {templates.error && !templates.data ? (
              <ErrorCard error={templates.error} onRetry={templates.reload} />
            ) : !templates.data ? (
              <Loading />
            ) : (
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {templates.data.map((t) => (
                  <button
                    key={t.templateId}
                    // Templates set how changes are decided; the import rules are about what the checks require, so they stay as they are.
                    onClick={() => setPolicy((x) => ({ ...structuredClone(t), ...(x.importChecks ? { importChecks: x.importChecks } : {}) }))}
                    aria-pressed={policy.templateId === t.templateId}
                    className={cx('rounded-xl border p-4 text-left transition-colors', policy.templateId === t.templateId ? 'border-accent bg-accent-soft/50' : 'border-line hover:border-line-strong')}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold">{t.name}</span>
                      {policy.templateId === t.templateId && <Badge tone="accent">Selected</Badge>}
                    </div>
                    <p className="mt-1 text-xs text-muted">{t.description}</p>
                  </button>
                ))}
                {policy.templateId === 'custom' && (
                  <div className="rounded-xl border border-accent bg-accent-soft/50 p-4">
                    <div className="text-sm font-semibold">{policy.name}</div>
                    <p className="mt-1 text-xs text-muted">A customised policy.</p>
                  </div>
                )}
              </div>
            )}
          </div>
        </CollapsibleCard>
      )}

      <CollapsibleCard icon={GitPullRequest} title="Change request rules" subtitle="Rules by semantic version level. Patch = editorial, minor = backwards-compatible additions, major = breaking.">
        <RulesSection rules={policy.changes} policy={policy} editing={editing} onChange={(changes) => edit({ changes })} label="Change request rules by level" kind="change" />
      </CollapsibleCard>

      <CollapsibleCard icon={Package} title="Release rules" subtitle="How a new version is approved, by release level.">
        <RulesSection rules={policy.releases} policy={policy} editing={editing} onChange={(releases) => edit({ releases })} label="Release rules by level" kind="release" />
      </CollapsibleCard>

      <CollapsibleCard
        icon={Crown}
        title="Ownership, oversight and automation"
        subtitle="Who owns the ontology, what oversight can do, and which steps run automatically."
        summary={`${OWNERSHIP[policy.ownership.model]} · ${OVERSIGHT[policy.odiPrivilege]} · ${automations.filter(Boolean).length} of ${automations.length} automations on`}
      >
        {!editing ? (
          <dl className="grid gap-x-6 gap-y-2 p-5 text-sm sm:grid-cols-[12rem_1fr]">
            <dt className="text-muted">Ownership model</dt>
            <dd>{OWNERSHIP[policy.ownership.model]}</dd>
            <dt className="text-muted">Ownership transfer</dt>
            <dd>{TRANSFER[policy.ownership.transfer]}</dd>
            <dt className="text-muted">Oversight powers</dt>
            <dd>{OVERSIGHT[policy.odiPrivilege].replace(/^./, (c) => c.toUpperCase())}</dd>
            <dt className="text-muted">Automation</dt>
            <dd>
              <ul className="space-y-0.5">
                <li>{policy.automation.autoTriage ? 'On' : 'Off'}: AI triage of every request on arrival</li>
                <li>{policy.automation.autoDraftRelease ? 'On' : 'Off'}: draft a release when approved changes accumulate</li>
                <li>{holdMerges ? 'On' : 'Off'}: hold merges during a release vote</li>
                <li>{policy.automation.reminders ? 'On' : 'Off'}: remind people in their private feed before a review or vote closes</li>
                <li>{policy.automation.appAutopilot !== false ? 'On' : 'Off'}: autopilot, so members can have Concord approve or vote yes for them when their apps pass a change</li>
                <li>{policy.automation.autoDraftChanges ? 'On' : 'Off'}: draft change requests from new public use cases</li>
                <li>{policy.requireValidation ? 'On' : 'Off'}: changes that fail validation can never be approved</li>
              </ul>
            </dd>
            <dt className="text-muted">Imports</dt>
            <dd>
              <ul className="space-y-0.5" aria-label="Import checks">
                <li>{policy.importChecks?.failOnUnresolved ? 'On' : 'Off'}: an import that can’t be loaded fails validation</li>
                <li>{policy.importChecks?.failOnImportedUnsatisfiable ? 'On' : 'Off'}: an unsatisfiable class in an imported ontology fails validation</li>
              </ul>
            </dd>
          </dl>
        ) : (
          <div className="grid md:grid-cols-2 md:divide-x divide-line">
            <div>
              <h4 className="px-5 pt-4 text-sm font-semibold">Ownership and oversight</h4>
              <div className="space-y-4 p-5 text-sm">
                <label className="block">
                  <span className="mb-1 block font-medium">Ownership model</span>
                  <Select value={policy.ownership.model} onChange={(e) => edit({ ownership: { ...policy.ownership, model: e.target.value as 'single' | 'group' } })}>
                    <option value="single">Single owner</option>
                    <option value="group">Group of owners</option>
                  </Select>
                </label>
                <label className="block">
                  <span className="mb-1 block font-medium">Ownership transfer</span>
                  <Select value={policy.ownership.transfer} onChange={(e) => edit({ ownership: { ...policy.ownership, transfer: e.target.value as GovernancePolicy['ownership']['transfer'] } })}>
                    <option value="owner-decides">The owner decides</option>
                    <option value="member-vote">Voting members vote</option>
                    <option value="odi-approval">Oversight must approve</option>
                  </Select>
                </label>
                <label className="block">
                  <span className="mb-1 block font-medium">Oversight powers</span>
                  <Select value={policy.odiPrivilege} onChange={(e) => edit({ odiPrivilege: e.target.value as GovernancePolicy['odiPrivilege'] })}>
                    <option value="none">None — oversight takes part like anyone else</option>
                    <option value="veto">Veto — oversight can block any change</option>
                    <option value="final-say">Final say — oversight decides</option>
                  </Select>
                </label>
              </div>
            </div>
            <div>
              <h4 className="px-5 pt-4 text-sm font-semibold">Automation</h4>
              <div className="space-y-4 p-5">
                <Toggle checked={policy.automation.autoTriage} onChange={(v) => edit({ automation: { ...policy.automation, autoTriage: v } })} label="AI triage: classify and validate every request on arrival" />
                <Toggle checked={policy.automation.autoDraftRelease} onChange={(v) => edit({ automation: { ...policy.automation, autoDraftRelease: v } })} label="Draft a release automatically when approved changes accumulate" />
                <div>
                  <Toggle checked={holdMerges} onChange={(v) => edit({ automation: { ...policy.automation, holdMergesDuringReleaseVote: v } })} label="Hold merges during a release vote" />
                  <p className="mt-1 text-xs text-muted">Turn this off to keep merging, but each new merge means you must redraft the release for a fresh decision.</p>
                </div>
                <div>
                  <Toggle checked={policy.automation.reminders} onChange={(v) => edit({ automation: { ...policy.automation, reminders: v } })} label="Remind people in their private feed before a review or vote closes" />
                  <p className="mt-1 pl-11 text-xs text-muted">
                    A day before it closes, or in the last quarter of a shorter period. It reaches people who turned on the feed in their profile. Concord sends no email, and everyone always
                    sees what is waiting for them on their home page.
                  </p>
                </div>
                <Toggle
                  checked={policy.automation.appAutopilot !== false}
                  onChange={(v) => edit({ automation: { ...policy.automation, appAutopilot: v } })}
                  label="Autopilot: members can have Concord approve or vote yes for them when their apps pass a change"
                />
                <div>
                  <Toggle
                    checked={policy.automation.autoDraftChanges === true}
                    onChange={(v) => edit({ automation: { ...policy.automation, autoDraftChanges: v } })}
                    label="Draft change requests from new public use cases without being asked"
                  />
                  <p className="mt-1 pl-11 text-xs text-muted">
                    When use cases from interviews, calls, agents or forms become public and ready, Concord drafts one change request from them, trying at most three times a day. Nothing
                    is published until an editor, steward or owner approves it.
                  </p>
                </div>
                <Toggle checked={policy.requireValidation} onChange={(v) => edit({ requireValidation: v })} label="Changes that fail validation can never be approved" />
              </div>
              <h4 className="px-5 pt-1 text-sm font-semibold">Imports</h4>
              <div className="space-y-4 p-5">
                <p className="text-xs text-muted">
                  A change is always checked together with the ontologies it imports, and fails if they contradict each other or one of this ontology’s own classes becomes impossible. These
                  make problems in what it imports fail it too. An import that can’t be loaded isn’t checked at all, so only the first switch fails it.
                </p>
                <Toggle
                  checked={policy.importChecks?.failOnUnresolved === true}
                  onChange={(v) => edit({ importChecks: { ...policy.importChecks, failOnUnresolved: v } })}
                  label="An import that can’t be loaded fails validation"
                />
                <Toggle
                  checked={policy.importChecks?.failOnImportedUnsatisfiable === true}
                  onChange={(v) => edit({ importChecks: { ...policy.importChecks, failOnImportedUnsatisfiable: v } })}
                  label="An unsatisfiable class in an imported ontology fails validation"
                />
              </div>
            </div>
          </div>
        )}
      </CollapsibleCard>

      {editing && <div className="flex justify-end">{saveBar}</div>}

      <Members transfer={transfer.data} onTransfer={transfer.reload} inviteKey={inviteKey} />
      <ArchiveOntology />
    </div>
  );
}

/** For owners: set the ontology aside, or take it up again. */
function ArchiveOntology() {
  const { id, ontology, holdsRole, reload } = useOntology();
  const { archivedAt } = ontology;
  const act = useAction(async () => {
    await (archivedAt ? api.restoreOntology(id) : api.archiveOntology(id));
    await reload();
  });
  if (ontology.demo || !holdsRole('owner')) return null;
  return (
    <div id="archive">
    <Card className="p-5">
      <h3 className="text-sm font-semibold">{archivedAt ? 'Restore this ontology' : 'Archive this ontology'}</h3>
      <p className="mt-1 max-w-2xl text-sm text-muted">
        {archivedAt
          ? 'People can propose and decide changes again, with the same members and rules as before.'
          : 'For one your group has finished with. Everything stays readable, and published versions keep their addresses, but nothing new can be added. You can restore it at any time.'}
      </p>
      <Button
        className="mt-3"
        icon={Archive}
        loading={act.pending}
        onClick={() => (archivedAt || confirm(`Archive ${ontology.title}? Nobody can add or change anything in it until an owner restores it.`)) && void act.run()}
      >
        {archivedAt ? 'Restore' : 'Archive'}
      </Button>
      <InlineError error={act.error} />
    </Card>
    </div>
  );
}
