import { useState } from 'react';
import type { OntologySummary, Release } from '@concord/shared';
import { api, type GithubHome } from '../api';
import { useAction } from '../lib/hooks';
import { Button, Dialog, Field, InlineError, Input } from './ui';

const proseLink = 'text-accent hover:underline';
const doiLink = (doi: string) => `https://doi.org/${doi}`;

/**
 * The DOI row in an ontology's details. Zenodo archives the GitHub releases of a repository someone switched on
 * there, with their own Zenodo account: Concord can't, so an owner is shown how and says when they have. From then on
 * Concord finds each new version's DOI itself.
 */
export function DoiRow({ o, home, isOwner, canCheck, onChanged }: { o: OntologySummary; home: GithubHome; isOwner: boolean; canCheck: boolean; onChanged: () => void }) {
  const [asking, setAsking] = useState(false);
  const z = home.zenodo;
  const look = useAction(async () => {
    setFound(await api.checkDois(o.id));
    onChanged();
  });
  const [found, setFound] = useState<{ found: number; waiting: number }>();
  const off = useAction(async () => {
    await api.setZenodo(o.id, false);
    onChanged();
  });
  if (!home.repo || home.repo.lost || o.demo) return null;
  if (!z?.on && !isOwner) return null;
  return (
    <>
      <dt className="text-muted">DOI</dt>
      <dd>
        <span className="block space-y-1" role="group" aria-label="DOIs">
          {z?.on ? (
            <>
              {z.conceptDoi ? (
                <span className="block">
                  <a className={proseLink} href={doiLink(z.conceptDoi)} target="_blank" rel="noreferrer">{z.conceptDoi}</a> <span className="text-muted">(all versions). Each version has its own too.</span>
                </span>
              ) : (
                <span className="block">On: the next version you publish gets a DOI from Zenodo.</span>
              )}
              {found && (
                <span className="block text-xs" role="status">
                  {found.found ? `Found ${found.found === 1 ? 'a new DOI' : `${found.found} new DOIs`}.` : found.waiting ? 'No new DOIs yet. Zenodo usually takes a few minutes after a version is published.' : 'No version is waiting for a DOI. Only versions published since DOIs were turned on are looked for, for three days. Add an older version’s DOI by hand on its page.'}
                </span>
              )}
              {(canCheck || isOwner) && (
                <span className="flex flex-wrap gap-2">
                  {canCheck && <Button variant="ghost" size="sm" loading={look.pending} onClick={() => void look.run()}>Look for new DOIs</Button>}
                  {isOwner && <Button variant="ghost" size="sm" loading={off.pending} onClick={() => void off.run()}>Turn off</Button>}
                </span>
              )}
            </>
          ) : (
            <>
              <span className="block text-muted">Not set up. A DOI lets people cite a version in papers, and Zenodo keeps a copy of it for good.</span>
              <Button variant="secondary" size="sm" onClick={() => setAsking(true)}>Get a DOI</Button>
            </>
          )}
          {!!look.error && <InlineError error={look.error} />}
          {!!off.error && <InlineError error={off.error} />}
        </span>
        {asking && <ZenodoDialog o={o} repo={home.repo.name} onClose={() => setAsking(false)} onDone={() => { setAsking(false); onChanged(); }} />}
      </dd>
    </>
  );
}

function ZenodoDialog({ o, repo, onClose, onDone }: { o: OntologySummary; repo: string; onClose: () => void; onDone: () => void }) {
  const on = useAction(async () => {
    await api.setZenodo(o.id, true);
    onDone();
  });
  const owner = repo.split('/')[0];
  return (
    <Dialog
      open
      onClose={onClose}
      title="Get a DOI from Zenodo"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Not yet</Button>
          <Button variant="primary" loading={on.pending} onClick={() => void on.run()}>I’ve switched it on</Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p>Zenodo is a free archive run by CERN. It keeps a copy of each version Concord publishes to GitHub and gives it a DOI. It uses your own Zenodo account, so you switch it on there:</p>
        <ol className="list-decimal space-y-2 pl-5">
          <li><a className={proseLink} href="https://zenodo.org/account/settings/github/" target="_blank" rel="noreferrer">Open Zenodo’s GitHub page</a> and sign in with GitHub.</li>
          <li>Find <strong>{repo}</strong> in the list and switch it on. If it isn’t there, press <strong>Sync now</strong>. An owner of {owner} may need to approve Zenodo on GitHub first.</li>
          <li>Come back and press <strong>I’ve switched it on</strong>.</li>
        </ol>
        <p className="text-xs text-muted">The next version you publish gets a DOI. Versions published before you switch it on don’t, but you can add a DOI to a version by hand.</p>
        {!!on.error && <InlineError error={on.error} />}
      </div>
    </Dialog>
  );
}

/** A published version's DOI on its page, and for owners and stewards, adding or changing it by hand. */
export function ReleaseDoi({ ontologyId, release, canEdit, onChanged }: { ontologyId: string; release: Pick<Release, 'id' | 'doi' | 'doiAddedBy'>; canEdit: boolean; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(release.doi ?? '');
  const save = useAction(async (doi: string | null) => {
    await api.setReleaseDoi(ontologyId, release.id, doi);
    setEditing(false);
    onChanged();
  });
  if (!release.doi && !canEdit) return null;
  return (
    <div className="mt-2 text-sm" role="group" aria-label="This version’s DOI">
      {release.doi ? (
        <p>
          DOI: <a className={proseLink} href={doiLink(release.doi)} target="_blank" rel="noreferrer">{release.doi}</a>
          {release.doiAddedBy === 'hand' && <span className="text-muted"> (added by hand)</span>}
          {canEdit && !editing && <Button variant="ghost" size="sm" className="ml-1" onClick={() => { setValue(release.doi ?? ''); setEditing(true); }}>Change</Button>}
        </p>
      ) : (
        canEdit && !editing && <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>Add a DOI by hand</Button>
      )}
      {editing && (
        <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void save.run(value.trim()); }}>
          <Field label="DOI" className="min-w-64 flex-1">
            <Input value={value} onChange={(e) => setValue(e.target.value)} placeholder="10.5281/zenodo.1234567" spellCheck={false} autoCapitalize="off" />
          </Field>
          <Button type="submit" variant="primary" size="sm" loading={save.pending} disabled={!value.trim()}>Save</Button>
          {release.doi && <Button type="button" variant="ghost" size="sm" onClick={() => void save.run(null)}>Remove</Button>}
          <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>Cancel</Button>
        </form>
      )}
      {!!save.error && <InlineError error={save.error} />}
    </div>
  );
}
