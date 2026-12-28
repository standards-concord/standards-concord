import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { X } from 'lucide-react';
import type { OntologySummary } from '@concord/shared';
import { api, type GithubHome } from '../api';
import { useAction, useAsync } from '../lib/hooks';
import { DoiRow } from './Doi';
import { Button, Dialog, Field, InlineError, Input } from './ui';

const proseLink = 'text-accent hover:underline';

const LOST: Record<string, string> = {
  uninstalled: 'Concord can’t publish there any more: the Concord publishing app was removed from that GitHub account.',
  removed: 'Concord can’t publish there any more: that repository was taken off the Concord publishing app’s list.',
  deleted: 'The repository was deleted on GitHub.',
};

/**
 * Where an ontology is published on GitHub, in its details: the repository and how the last publish went, and for an
 * owner, a way to give it a home there (a new repository, or one they already have) through the Concord publishing app.
 */
export function GithubHomeRow({ o, isOwner, canRetry }: { o: OntologySummary; isOwner: boolean; canRetry: boolean }) {
  const home = useAsync(() => api.githubHome(o.id), [o.id, o.github?.repo]);
  const [setting, setSetting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const retry = useAction(async () => {
    await api.retryGithubPublish(o.id);
    await home.reload();
  });
  const h = home.data;
  // Until it loads, the repository the summary already names.
  if (!h) {
    return o.github ? <RowShell><a className={proseLink} href={`https://github.com/${o.github.repo}`} target="_blank" rel="noreferrer">github.com/{o.github.repo}</a></RowShell> : null;
  }
  const mayOffer = h.enabled && isOwner && !o.demo && !o.archivedAt;
  if (!h.repo && !mayOffer) return null;
  const state = publishingState(h, { isOwner, canRetry, mayOffer });
  return (
    <>
      <RowShell>
        {h.repo ? (
          <span className="block space-y-1">
            <a className={proseLink} href={h.repo.url} target="_blank" rel="noreferrer">github.com/{h.repo.name}</a>
            <span className={`block text-xs${state.quiet ? ' text-muted' : ''}`} role="status" aria-label="How publishing to GitHub is going">{state.message}</span>
            {(state.retry || state.setUpAgain || state.stop) && (
              <span className="flex flex-wrap gap-2">
                {state.retry && <Button variant="ghost" size="sm" loading={retry.pending} onClick={() => void retry.run()}>Try again</Button>}
                {state.setUpAgain && <Button variant="ghost" size="sm" onClick={() => setSetting(true)}>Set it up again</Button>}
                {state.stop && <Button variant="ghost" size="sm" onClick={() => setStopping(true)}>Stop publishing there</Button>}
              </span>
            )}
            {!!retry.error && <InlineError error={retry.error} />}
          </span>
        ) : (
          <span className="block space-y-1">
            <span className="block text-muted">Not on GitHub yet. A repository there lets others find it, report problems and cite it.</span>
            <Button variant="secondary" size="sm" onClick={() => setSetting(true)}>Give it a home on GitHub</Button>
          </span>
        )}
        {setting && h.enabled && <SetUpDialog o={o} home={h} onClose={() => setSetting(false)} />}
        {stopping && h.repo && <StopDialog o={o} repo={h.repo.name} onClose={() => setStopping(false)} onStopped={() => { setStopping(false); void home.reload(); }} />}
      </RowShell>
      <DoiRow o={o} home={h} isOwner={isOwner} canCheck={canRetry} onChanged={() => void home.reload()} />
    </>
  );
}

/**
 * What the row says about publishing there, and which buttons it offers: Try again (owners and stewards) only for a
 * publish that stopped, through the app, while the home isn't lost; Set it up again (owners) once it is lost.
 */
export function publishingState(h: GithubHome, who: { isOwner: boolean; canRetry: boolean; mayOffer: boolean }) {
  const r = h.repo;
  const j = h.job;
  const stopped = !!j && (j.status === 'quarantined' || j.status === 'cancelled');
  const message = !r ? '' : r.lost ? LOST[r.lost] : !j ? 'Each version is published there once it’s released.' : j.status === 'done' ? `Up to date with the latest version.${j.reason ? ` ${j.reason}` : ''}` : j.status === 'pending' ? 'Publishing the latest version there.' : `The last version couldn’t be published there${j.reason ? `: ${j.reason}` : '.'}`;
  return {
    message,
    quiet: !!r && !r.lost && (!j || j.status === 'done'),
    retry: !!r && who.canRetry && r.throughApp && !r.lost && stopped,
    setUpAgain: !!r?.lost && who.isOwner && who.mayOffer,
    stop: !!r && who.isOwner,
  };
}

function RowShell({ children }: { children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted">On GitHub</dt>
      <dd>{children}</dd>
    </>
  );
}

function SetUpDialog({ o, home, onClose }: { o: OntologySummary; home: Extract<GithubHome, { enabled: true }>; onClose: () => void }) {
  const [mode, setMode] = useState<'new' | 'existing'>('new');
  const [name, setName] = useState(o.slug);
  const start = useAction(async () => {
    const { url } = await api.connectGithub(o.id, { mode, name: name.trim() });
    window.location.assign(url);
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title="Give it a home on GitHub"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={start.pending} disabled={!name.trim()} onClick={() => void start.run()}>Continue on GitHub</Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p>Concord publishes each version there: the ontology’s files, a README, its licence and how to cite it. People can report problems and suggest terms there too. You choose the GitHub account on the next page.</p>
        <fieldset className="space-y-1">
          <legend className="mb-1 font-medium">Which repository?</legend>
          <label className="flex items-center gap-2">
            <input type="radio" name="github-mode" checked={mode === 'new'} onChange={() => setMode('new')} />A new repository, made for it
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name="github-mode" checked={mode === 'existing'} onChange={() => setMode('existing')} />An empty one I already have
          </label>
        </fieldset>
        <Field label="Repository name" hint={mode === 'new' ? 'Letters, digits, ., - and _.' : 'Its name on GitHub, without the account.'}>
          <Input value={name} onChange={(e) => setName(e.target.value)} spellCheck={false} autoCapitalize="off" />
        </Field>
        <p className="text-xs text-muted">
          To keep it under a group’s name rather than your own, <a className={proseLink} href={home.newOrganisation} target="_blank" rel="noreferrer">make a free organisation on GitHub</a> first, then pick it on the next page.
        </p>
        {!!start.error && <InlineError error={start.error} />}
      </div>
    </Dialog>
  );
}

function StopDialog({ o, repo, onClose, onStopped }: { o: OntologySummary; repo: string; onClose: () => void; onStopped: () => void }) {
  const stop = useAction(async () => {
    await api.disconnectGithub(o.id);
    onStopped();
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title="Stop publishing to GitHub?"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Keep publishing</Button>
          <Button variant="danger" loading={stop.pending} onClick={() => void stop.run()}>Stop publishing</Button>
        </>
      }
    >
      <p className="text-sm">New versions won’t be published to github.com/{repo}. The repository and everything in it stay on GitHub.</p>
      {!!stop.error && <InlineError error={stop.error} />}
    </Dialog>
  );
}

/** Back from GitHub after setting up a home there: say how it went. */
export function GithubSetUpNotice() {
  const [params, setParams] = useSearchParams();
  const connected = params.get('github') === 'connected';
  const error = params.get('github_error');
  if (!connected && !error) return null;
  const dismiss = () => setParams((p) => {
    p.delete('github');
    p.delete('github_error');
    return p;
  }, { replace: true });
  return (
    <div role="status" className={`flex items-start gap-3 rounded-lg border p-3 text-sm ${error ? 'border-warn/40 bg-warn-soft' : 'border-ok/40 bg-ok-soft'}`}>
      <p className="flex-1">{error ? `Couldn’t set up the home on GitHub: ${error}` : 'It has a home on GitHub now. Each released version is published there.'}</p>
      <Button size="sm" variant="ghost" icon={X} aria-label="Dismiss" onClick={dismiss} />
    </div>
  );
}
