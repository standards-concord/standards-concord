import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import type { AnonymisedDraft, UseCaseDetail, UseCaseRef, UseCaseStatus, UseCaseVisibility } from '@concord/shared';
import { USE_CASE_STATUS_INFO, VISIBILITY_INFO, useCaseLabel } from '@concord/shared';
import { EyeOff, Globe, Lock, RefreshCw, ShieldCheck, Users, VenetianMask, type LucideIcon } from 'lucide-react';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { formatDate } from '../lib/format';
import { Badge, Button, Dialog, InlineError, cx } from './ui';
import { UseCaseFields, fromForm, toForm, type DraftForm } from './UseCaseFields';

/* ---------------------------------------------------------------- badges */

const STATUS_TONE: Record<UseCaseStatus, 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'outline'> = {
  draft: 'outline',
  triage: 'warn',
  accepted: 'accent',
  'in-progress': 'accent',
  addressed: 'ok',
  closed: 'ok',
  deferred: 'neutral',
  'out-of-scope': 'neutral',
  archived: 'neutral',
};

export function UseCaseStatusBadge({ status, version }: { status: UseCaseStatus; version?: string }) {
  const info = USE_CASE_STATUS_INFO[status] ?? { label: status, description: '' };
  return (
    <Badge tone={STATUS_TONE[status] ?? 'neutral'} title={info.description}>
      {status === 'closed' && version ? `Closed in ${version}` : info.label}
    </Badge>
  );
}

export const VISIBILITY_ICON: Record<UseCaseVisibility, LucideIcon> = { private: Lock, group: Users, public: Globe };

export function VisibilityBadge({ visibility, anonymous }: { visibility: UseCaseVisibility; anonymous?: boolean }) {
  if (anonymous)
    return (
      <Badge tone="outline" icon={VenetianMask} title="An anonymised, synthetic version of a use case described privately. Published with no name attached.">
        Anonymised
      </Badge>
    );
  const info = VISIBILITY_INFO[visibility];
  return (
    <Badge tone={visibility === 'private' ? 'warn' : 'outline'} icon={VISIBILITY_ICON[visibility]} title={info.description}>
      {info.label}
    </Badge>
  );
}

/** "UC-3 Title" link with its status. */
export function UseCaseRefLink({ ontologyId, r, showStatus = true }: { ontologyId: string; r: UseCaseRef; showStatus?: boolean }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Link to={`/o/${ontologyId}/use-cases/${r.id}`} className="text-sm hover:text-accent">
        <span className="font-mono text-xs text-muted">{useCaseLabel(r)}</span> {r.title}
      </Link>
      {showStatus && <UseCaseStatusBadge status={r.status} />}
      {r.visibility !== 'public' && <VisibilityBadge visibility={r.visibility} />}
    </span>
  );
}

/* ---------------------------------------------------------------- sharing */

const REACH: Record<UseCaseVisibility, number> = { private: 0, group: 1, public: 2 };
const nameList = (names: string[]) => new Intl.ListFormat('en-GB').format(names);

/** Whether its author is offered an anonymised version, or has one: always while it is private, and for a shared one once they ask. */
export const offersAnonymised = (uc: UseCaseDetail) => uc.can.changeVisibility && !uc.withdrawnAt && (uc.visibility === 'private' || (uc.visibility === 'group' && ['proposed', 'published'].includes(uc.anonymisation?.status ?? '')));

/** Showing it to more people takes a second, deliberate step, and is where the version without names is offered. */
function ShareDialog({ uc, to, onClose, onChange, onShare, pending, error }: { uc: UseCaseDetail; to: UseCaseVisibility; onClose: () => void; onChange: (u: UseCaseDetail) => void; onShare: () => void; pending: boolean; error: unknown }) {
  const isPublic = to === 'public';
  const quoting = uc.quoting ?? [];
  // A draft already waiting is what they are taken back to; otherwise one is written.
  const anonymise = useAction(async () => {
    if (uc.anonymisation?.status !== 'proposed') onChange(await api.proposeAnonymised(uc.id));
    onClose();
    setTimeout(() => document.getElementById('anonymised-version')?.scrollIntoView({ block: 'start' }), 50);
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={isPublic ? 'Make this use case public?' : 'Share this use case with the working group?'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {uc.anonymisation?.status !== 'published' && (
            <Button icon={VenetianMask} loading={anonymise.pending} disabled={pending} onClick={() => void anonymise.run()}>
              Use an anonymised version
            </Button>
          )}
          <Button variant="primary" loading={pending} disabled={anonymise.pending} onClick={onShare}>
            {isPublic ? 'Make it public' : 'Share it'}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p>
          {isPublic ? 'Anyone on the internet will be able to read it, with your name, straight away.' : 'Everyone in the working group will be able to read it, with your name.'} Check that it names nobody, and gives nothing away, that it shouldn’t.
        </p>
        {quoting.length > 0 && (
          <p>
            <strong>It quotes {nameList(quoting)}</strong>, from a meeting. Ask {quoting.length === 1 ? 'them' : 'each of them'} first. {quoting.length === 1 ? 'They' : 'Any of them'} can withdraw their words if they are a member.
          </p>
        )}
        {uc.recheck && <RecheckNote uc={uc} />}
        <p className="text-muted">
          {isPublic ? 'You can take it back later, except from a version of the ontology published in the meantime. ' : ''}An anonymised version has no names in it. It is public, and you read and edit it before it is published.
        </p>
        <InlineError error={error || anonymise.error} />
      </div>
    </Dialog>
  );
}

export function RecheckNote({ uc }: { uc: UseCaseDetail }) {
  const crs = uc.trace.changeRequests;
  return (
    <p className="rounded-lg bg-warn-soft p-3 text-sm">
      Words this use case drew on were removed from its meeting on {formatDate(uc.recheck?.at)}, so only you can see it now. Take out anything that came from them before you share it again.
      {crs.length > 0 && ` ${crs.map((c) => `#${c.number}`).join(', ')}, drafted from it, will be shown again with it: check ${crs.length === 1 ? 'that' : 'those'} too.`}
    </p>
  );
}

/** The author's choice of who sees the use case. */
export function VisibilityPicker({ uc, onChange }: { uc: UseCaseDetail; onChange: (u: UseCaseDetail) => void }) {
  const [asking, setAsking] = useState<UseCaseVisibility>();
  const set = useAction(async (v: UseCaseVisibility) => {
    onChange(await api.setUseCaseVisibility(uc.id, v));
    setAsking(undefined);
  });
  return (
    <fieldset>
      <legend className="mb-2 text-sm font-medium">Who can see this use case?</legend>
      <div className="space-y-1.5" role="radiogroup" aria-label="Who can see this use case?">
        {(['private', 'group', 'public'] as UseCaseVisibility[]).map((v) => {
          const Icon = VISIBILITY_ICON[v];
          const on = uc.visibility === v;
          return (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={set.pending || !uc.can.changeVisibility}
              onClick={() => !on && (REACH[v] > REACH[uc.visibility] ? setAsking(v) : void set.run(v))}
              className={cx(
                'flex w-full items-start gap-2.5 rounded-lg border p-2.5 text-left transition-colors disabled:cursor-not-allowed',
                on ? 'border-accent bg-accent-soft/40' : 'border-line hover:bg-surface-2',
              )}
            >
              <Icon className={cx('mt-0.5 size-4 shrink-0', on ? 'text-accent' : 'text-muted')} />
              <span>
                <span className="block text-sm font-medium">{VISIBILITY_INFO[v].label}</span>
                <span className="block text-xs text-muted">{VISIBILITY_INFO[v].description}</span>
              </span>
            </button>
          );
        })}
      </div>
      {asking ? <ShareDialog uc={uc} to={asking} onClose={() => setAsking(undefined)} onChange={onChange} onShare={() => void set.run(asking)} pending={set.pending} error={set.error} /> : <InlineError error={set.error} />}
    </fieldset>
  );
}

/**
 * The anonymised, synthetic version of a private use case, offered to its author.
 * It shows every field that would be published, all editable, plus what may still
 * identify someone. Nothing is published until the author has checked it and
 * presses "Publish anonymously".
 */
export function AnonymisedVersion({ uc, onChange, ontologyId }: { uc: UseCaseDetail; onChange: (u: UseCaseDetail) => void; ontologyId: string }) {
  const a = uc.anonymisation;
  const draft = a?.draft;
  const [form, setForm] = useState<DraftForm>();
  const [checked, setChecked] = useState(false);
  // A new draft (or redraft) resets the form and the author's check.
  useEffect(() => {
    if (draft) setForm(toForm(draft));
    setChecked(false);
  }, [draft]);
  const propose = useAction(async () => onChange(await api.proposeAnonymised(uc.id)));
  const decline = useAction(async () => onChange(await api.declineAnonymised(uc.id)));
  const [publishedId, setPublishedId] = useState<string>();
  const publish = useAction(async () => {
    if (!form) return;
    const r = await api.publishAnonymised(uc.id, fromForm(form));
    setPublishedId(r.published.id);
    onChange(r.original);
  });
  const pending = propose.pending || decline.pending || publish.pending;
  const set = (patch: Partial<DraftForm>) => setForm((f) => (f ? { ...f, ...patch } : f));

  if (!a || !draft || !form || a.status === 'withdrawn') {
    return (
      <div className="rounded-lg border border-dashed border-line-strong p-4 text-sm">
        {a?.status === 'withdrawn' && <p className="mb-2 font-medium">You withdrew the anonymised version. Only you can see it now.</p>}
        <p className="mb-3 text-muted">
          Want this to count without sharing it? Concord can draft an anonymised, synthetic version that keeps your requirements, to publish with no name attached. You read and edit every field before anything is published.
        </p>
        <Button icon={VenetianMask} loading={propose.pending} onClick={() => void propose.run()}>
          Draft an anonymised version
        </Button>
        <InlineError error={propose.error} />
      </div>
    );
  }

  if (a.status === 'published') {
    const id = publishedId ?? a.publishedId;
    return (
      <div className="rounded-lg border border-ok/40 bg-ok-soft/40 p-4 text-sm" data-testid="anonymised-published">
        <p className="flex items-center gap-1.5 font-medium">
          <ShieldCheck className="size-4 text-ok" /> Anonymised version published
        </p>
        <p className="mt-1 text-muted">
          “{draft.sections.name}” is public with no name attached, and goes through triage like any other use case. {uc.visibility === 'private' ? 'Your original stays private.' : 'The working group still has your original, so its members can tell it is yours.'} You can withdraw the published version from its page.{' '}
          {id && (
            <Link className="text-accent hover:underline" to={`/o/${ontologyId}/use-cases/${id}`}>
              View the published version
            </Link>
          )}
        </p>
      </div>
    );
  }

  const warnings = draft.warnings ?? [];
  return (
    <section id="anonymised-version" aria-label="Anonymised version" className="scroll-mt-20 rounded-lg border border-accent/40 bg-accent-soft/20 p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <VenetianMask className="size-4 text-accent" /> Anonymised version for publication
        </h3>
        {a.status === 'declined' ? <Badge tone="neutral">{uc.visibility === 'private' ? 'You kept it private' : 'Not published'}</Badge> : <Badge tone="warn">Waiting for your OK</Badge>}
      </div>
      <p className="mb-3 text-xs text-muted">
        This is everything that would be published, with <strong>no name attached</strong>, so the working group has a use case to justify adding these terms. The assistant tries to swap out names, places and anything identifying, but it can miss things, so read every field and edit what you need. Nothing is published unless you agree. Once a release includes it, the copy in that release on GitHub can’t be recalled; you can withdraw it from Concord at any time.
      </p>
      {!!warnings.length && (
        <div className="mb-3 rounded-md border border-warn/40 bg-warn-soft/40 p-3 text-xs" role="note" aria-label="Check before publishing">
          <p className="mb-1 font-medium">Check these before publishing: they may still identify someone.</p>
          <ul className="list-disc space-y-0.5 pl-5">
            {warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      <UseCaseFields form={form} set={set} />
      {!!draft.changes.length && (
        <details className="mt-3 text-xs">
          <summary className="cursor-pointer text-accent">What the assistant changed ({draft.changes.length})</summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted">
            {draft.changes.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </details>
      )}
      <label className="mt-4 flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1 size-4 accent-[var(--accent)]" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
        <span>I have read every field above, and it doesn’t identify me or anyone else.</span>
      </label>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="primary" icon={Globe} loading={publish.pending} disabled={pending || !checked} onClick={() => void publish.run()}>
          Publish anonymously
        </Button>
        <Button variant="ghost" icon={RefreshCw} loading={propose.pending} disabled={pending} onClick={() => void propose.run()}>
          Redraft
        </Button>
        {a.status !== 'declined' && (
          <Button variant="ghost" icon={EyeOff} loading={decline.pending} disabled={pending} onClick={() => void decline.run()}>
            {uc.visibility === 'private' ? 'Keep it private' : 'Don’t publish it'}
          </Button>
        )}
      </div>
      <InlineError error={publish.error || decline.error || propose.error} />
    </section>
  );
}
