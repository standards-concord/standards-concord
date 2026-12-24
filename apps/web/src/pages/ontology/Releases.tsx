import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { ChangeLevel, ReleaseListItem } from '@concord/shared';
import { ChevronDown, ChevronRight, ExternalLink, Package, Rocket } from 'lucide-react';
import { api } from '../../api';
import { useAction, useAsync } from '../../lib/hooks';
import { formatDate } from '../../lib/format';
import { releaseBallotPassed } from '../../lib/governanceRules';
import { GitHubIcon, LevelBadge } from '../../components/badges';
import { Badge, Button, Card, Dialog, EmptyState, ErrorCard, Field, InlineError, Loading, Textarea, AnchorButton } from '../../components/ui';
import { Disclosure } from '../../components/Disclosure';
import { Markdown } from '../../components/Markdown';
import { EntailmentReasons } from '../../components/EntailmentReasons';
import { useOntology } from './Layout';

const ORDER: ChangeLevel[] = ['patch', 'minor', 'major'];

export function bumpVersion(v: string, level: ChangeLevel): string {
  const [maj = 0, min = 0, pat = 0] = v.split('.').map((x) => parseInt(x, 10) || 0);
  if (level === 'major') return maj === 0 && min === 0 && pat === 0 ? '1.0.0' : `${maj + 1}.0.0`;
  if (level === 'minor') return `${maj}.${min + 1}.0`;
  return `${maj}.${min}.${pat + 1}`;
}

export function ReleaseStatus({ r }: { r: ReleaseListItem }) {
  if (r.redraftReason) return <Badge tone="warn">Redraft needed</Badge>;
  if (releaseBallotPassed(r)) return <Badge tone="ok">Approved</Badge>;
  // A Call for Consensus nobody has objected to yet: no vote is open, so "Voting" would be wrong.
  if (r.status === 'voting' && r.governance?.outcome === 'review') return <Badge tone="accent">Open for objections</Badge>;
  const tone = r.status === 'published' ? 'ok' : r.status === 'voting' ? 'accent' : r.status === 'rejected' ? 'danger' : 'outline';
  return <Badge tone={tone}>{r.status === 'published' ? 'Published' : r.status === 'voting' ? 'Voting' : r.status === 'rejected' ? 'Rejected' : 'Draft'}</Badge>;
}

function DraftReleaseDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { id, ontology } = useOntology();
  const nav = useNavigate();
  const merged = useAsync(async () => (open ? api.changeRequests(id, 'merged') : []), [id, open]);
  // The server's plan: the changes' highest level, raised when the reasoner finds they alter what existing classes entail.
  const plan = useAsync(async () => (open ? api.releasePlan(id) : undefined), [id, open]);
  const [notes, setNotes] = useState('');
  const crs = (merged.data ?? []).filter((c) => c.status === 'merged' && !c.releaseId);
  const changesLevel = crs.reduce<ChangeLevel>((acc, c) => (ORDER.indexOf(c.classification?.level ?? 'patch') > ORDER.indexOf(acc) ? c.classification!.level : acc), 'patch');
  const firstFromFile = !!ontology.startedFromFile && ontology.currentVersion === '0.0.0';
  const asImported = !crs.length && (plan.data ? !!plan.data.asImported : firstFromFile);
  // Without the plan (the request failed), the changes' own level: drafting still works, and the server reasons then.
  const level = plan.data?.level ?? (firstFromFile && changesLevel === 'patch' ? 'minor' : changesLevel);
  const next = plan.data?.version ?? bumpVersion(ontology.currentVersion !== '0.0.0' ? ontology.currentVersion : ontology.importedVersion ?? '0.0.0', level);
  const raised = !!plan.data && plan.data.level !== plan.data.changesLevel;
  const planned = !!plan.data || !!plan.error;
  const draft = useAction(async () => {
    const r = await api.draftRelease(id, notes.trim() || undefined);
    onClose();
    nav(`/o/${id}/releases/${r.id}`);
  });
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Draft a release"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={draft.pending} disabled={(!crs.length && !asImported) || !planned} onClick={() => void draft.run()}>
            Draft v{next}
          </Button>
        </>
      }
    >
      {merged.error ? (
        <ErrorCard error={merged.error} onRetry={merged.reload} />
      ) : !merged.data || !planned ? (
        <Loading />
      ) : !crs.length && !asImported ? (
        <p className="text-sm text-muted">There are no merged changes waiting for a release. Merge approved change requests first.</p>
      ) : (
        <div className="space-y-4">
          <div className="flex items-center gap-3 rounded-lg bg-surface-2 p-3 text-sm">
            <span className="font-mono text-muted">v{(asImported && ontology.importedVersion) || ontology.currentVersion}</span> → <span className="font-mono font-semibold">v{next}</span>
            <LevelBadge level={level} />
            <span className="text-xs text-muted">{raised ? 'raised by the reasoner, see below' : asImported ? `the ontology as it was in the file${ontology.importedAsProfile ? ', made a profile' : ''}${ontology.importNotes ? ', with changes to keep it valid' : ''}` : level !== changesLevel ? 'a first release is at least minor' : 'level = the highest of the included changes'}</span>
          </div>
          {plan.error ? (
            level !== 'major' && <p className="text-xs text-muted" role="note">The reasoner could not be asked what these changes entail just now. Drafting compares them, and may make the release major.</p>
          ) : (
            <EntailmentReasons reasons={plan.data?.entailments} prior={ontology.currentVersion} />
          )}
          {asImported ? (
            <p className="text-sm text-muted">No changes have been merged yet. This releases the ontology as it was in the file you started from{ontology.importedAsProfile && ', made a profile. That is a breaking change: its rules about other vocabularies’ classes no longer hold for everyone’s data'}.{ontology.importNotes?.map((n) => <span key={n} className="mt-1 block break-words">{n}</span>)}</p>
          ) : <div>
            <div className="mb-1 text-sm font-medium">Includes {crs.length} merged change{crs.length === 1 ? '' : 's'}</div>
            <ul className="divide-y divide-line rounded-lg border border-line">
              {crs.map((c) => (
                <li key={c.id} className="flex items-center gap-2 px-3 py-2 text-sm">
                  <span className="text-muted">#{c.number}</span>
                  <span className="flex-1">{c.title}</span>
                  <LevelBadge level={c.classification?.level} />
                </li>
              ))}
            </ul>
          </div>}
          <Field label="Release notes" hint={asImported ? 'Leave blank and Concord will write them.' : 'Leave blank and Concord will write them from the change requests.'}>
            <Textarea rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
          <InlineError error={draft.error} />
        </div>
      )}
    </Dialog>
  );
}

export function ReleasesTab() {
  const { id, ontology } = useOntology();
  const list = useAsync(() => api.releases(id), [id], { keep: `releases|${id}` });
  const [open, setOpen] = useState(false);
  return (
    <div>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Releases</h2>
          <p className="max-w-2xl text-sm text-muted">
            Versions follow semantic versioning. Current version: <strong className="font-mono">v{ontology.currentVersion}</strong>
            {ontology.github && (
              <>
                {' '}· published to <a className="text-accent hover:underline" href={`https://github.com/${ontology.github.repo}`} target="_blank" rel="noreferrer">{ontology.github.repo}</a>
              </>
            )}
          </p>
        </div>
        <Button variant="primary" icon={Package} onClick={() => setOpen(true)}>
          Draft release
        </Button>
      </div>
      {list.error && !list.data ? (
        <ErrorCard error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading />
      ) : !list.data.length ? (
        <EmptyState icon={Rocket} title="No releases yet" action={<Button icon={Package} onClick={() => setOpen(true)}>Draft the first release</Button>}>
          {ontology.startedFromFile ? 'Release the ontology as it was in the file, or merge some changes first.' : 'Once change requests are merged into the working draft, bundle them into a versioned release.'}
        </EmptyState>
      ) : (
        <ReleaseGroups releases={list.data} ontologyId={id} />
      )}
      <DraftReleaseDialog open={open} onClose={() => setOpen(false)} />
    </div>
  );
}

function ReleaseCard({ r, ontologyId, notes = 'preview' }: { r: ReleaseListItem; ontologyId: string; notes?: 'preview' | 'none' }) {
  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link to={`/o/${ontologyId}/releases/${r.id}`} className="flex items-center gap-2 hover:text-accent">
            <span className="font-mono text-lg font-semibold">v{r.version}</span>
            <LevelBadge level={r.level} />
            <ReleaseStatus r={r} />
          </Link>
          <p className="mt-0.5 text-xs text-muted">
            {r.publishedAt ? `Published ${formatDate(r.publishedAt)}` : `Drafted ${formatDate(r.createdAt)}`} · {r.changeRequestIds.length} change{r.changeRequestIds.length === 1 ? '' : 's'}
          </p>
        </div>
        {r.githubUrl && (
          <AnchorButton href={r.githubUrl} target="_blank" rel="noreferrer" size="sm">
              <GitHubIcon className="size-3.5" /> GitHub <ExternalLink className="size-3" />
            </AnchorButton>
        )}
      </div>
      {notes === 'preview' && r.notes && <Markdown text={r.notes} className="mt-3 line-clamp-4 text-muted" />}
    </Card>
  );
}

/** A compact release row: the version link and the notes toggle are separate controls, side by side. */
function ReleaseRow({ r, ontologyId }: { r: ReleaseListItem; ontologyId: string }) {
  const [open, setOpen] = useState(false);
  const notesId = `release-notes-${r.id}`;
  return (
    <li className="py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <Link to={`/o/${ontologyId}/releases/${r.id}`} className="font-mono font-medium hover:text-accent">
          v{r.version}
        </Link>
        <LevelBadge level={r.level} />
        <ReleaseStatus r={r} />
        <span className="text-xs text-muted">{r.publishedAt ? formatDate(r.publishedAt) : formatDate(r.createdAt)}</span>
        <button
          type="button"
          className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-muted hover:text-fg"
          aria-expanded={open}
          aria-controls={notesId}
          aria-label={`${open ? 'Hide' : 'Show'} notes for v${r.version}`}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />} Notes
        </button>
      </div>
      {open && (
        <div id={notesId} className="mt-2">
          {r.notes ? <Markdown text={r.notes} className="text-sm text-muted" /> : <p className="text-sm text-muted">No notes.</p>}
        </div>
      )}
    </li>
  );
}

/**
 * In progress first, then the latest published release, then recent rejected attempts (so a
 * rejection is not lost among old releases), then older published releases as compact rows.
 * Each group is newest first.
 */
function ReleaseGroups({ releases, ontologyId }: { releases: ReleaseListItem[]; ontologyId: string }) {
  const sorted = [...releases].sort((a, b) => Date.parse(b.publishedAt ?? b.createdAt) - Date.parse(a.publishedAt ?? a.createdAt));
  const inProgress = sorted.filter((r) => r.status === 'draft' || r.status === 'voting');
  const published = sorted.filter((r) => r.status === 'published');
  const rejected = sorted.filter((r) => r.status === 'rejected');
  const [latest, ...older] = published;
  return (
    <div className="space-y-6">
      {inProgress.length > 0 && (
        <section aria-label="In progress">
          <h3 className="mb-2 text-sm font-semibold">In progress</h3>
          <div className="space-y-3">
            {inProgress.map((r) => (
              <ReleaseCard key={r.id} r={r} ontologyId={ontologyId} />
            ))}
          </div>
        </section>
      )}
      {latest && (
        <section aria-label="Latest published">
          <h3 className="mb-2 text-sm font-semibold">Latest published</h3>
          <ReleaseCard r={latest} ontologyId={ontologyId} />
        </section>
      )}
      {rejected.length > 0 && (
        <section aria-label="Rejected attempts">
          <h3 className="mb-2 text-sm font-semibold">Rejected attempts</h3>
          <Card className="px-5 py-1">
            <ul className="divide-y divide-line">
              {rejected.slice(0, 3).map((r) => (
                <ReleaseRow key={r.id} r={r} ontologyId={ontologyId} />
              ))}
            </ul>
            {rejected.length > 3 && (
              <Disclosure className="border-t border-line py-3" tone="muted" title={`Older rejected attempts (${rejected.length - 3})`}>
                <ul className="divide-y divide-line">
                  {rejected.slice(3).map((r) => (
                    <ReleaseRow key={r.id} r={r} ontologyId={ontologyId} />
                  ))}
                </ul>
              </Disclosure>
            )}
          </Card>
        </section>
      )}
      {older.length > 0 && (
        <Card className="px-5 py-4">
          <Disclosure title="Previous releases" summary={`${older.length}`} heading={3}>
            <ul className="divide-y divide-line">
              {older.map((r) => (
                <ReleaseRow key={r.id} r={r} ontologyId={ontologyId} />
              ))}
            </ul>
          </Disclosure>
        </Card>
      )}
    </div>
  );
}
