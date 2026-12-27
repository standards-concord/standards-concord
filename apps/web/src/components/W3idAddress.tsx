import { useState } from 'react';
import { ownW3idName, type OntologySummary } from '@concord/shared';
import { api, type W3idRequest } from '../api';
import { useAction } from '../lib/hooks';
import { formatDate } from '../lib/format';
import { useSession } from '../lib/session';
import { Button, CopyButton, Dialog, Field, InlineError, Input } from './ui';

const SHARED = 'https://w3id.org/concord/';

/**
 * Whether the ontology's address works, beside its IRI, and for an address that is a w3id.org name of its own, how
 * to ask w3id.org for it. The person makes the request themselves on GitHub: Concord prepares it.
 */
export function W3idAddressStatus({ o, canAsk, canCheck, onChanged }: { o: OntologySummary; canAsk: boolean; canCheck: boolean; onChanged: () => void }) {
  const [asking, setAsking] = useState(false);
  const name = ownW3idName(o.ontologyIRI);
  const check = useAction(async () => {
    await api.checkW3idAddress(o.id);
    onChanged();
  });
  if (o.ontologyIRI.startsWith(SHARED)) return <span className="block text-xs text-muted">Works: it leads to this ontology’s public page.</span>;
  // An ontology that came here with a w3id.org address of its own (DPV's, say) was set up by its makers: nothing to show.
  if (!name || o.demo || !o.w3id) return null;
  const w = o.w3id;
  const search = `is:pr ${w.githubUser ? `author:${w.githubUser} ` : ''}${name}`;
  return (
    <span className="mt-1 block space-y-1 text-xs" role="group" aria-label="Whether the address works">
      {w.state === 'live' ? (
        <span className="block text-muted">Works: it leads to this ontology’s public page.</span>
      ) : w.state === 'asked' ? (
        <span className="block">
          Asked w3id.org{w.askedAt ? ` on ${formatDate(w.askedAt)}` : ''}. Waiting for its volunteers, which usually takes a few days.{' '}
          <a className="text-accent hover:underline" href={`https://github.com/perma-id/w3id.org/pulls?q=${encodeURIComponent(search)}`} target="_blank" rel="noreferrer">
            Look for the request on GitHub
          </a>
        </span>
      ) : (
        <span className="block">Doesn’t work yet: w3id.org has to add it.</span>
      )}
      {w.state !== 'live' && (canAsk || canCheck) && (
        <span className="flex flex-wrap items-center gap-2">
          {canAsk && <Button variant={w.state === 'asked' ? 'ghost' : 'primary'} size="sm" onClick={() => setAsking(true)}>{w.state === 'asked' ? 'Ask again' : 'Ask w3id.org'}</Button>}
          {canCheck && <Button variant="ghost" size="sm" loading={check.pending} onClick={() => void check.run()}>Check again</Button>}
          {w.checkedAt && <span className="text-muted">Last checked {formatDate(w.checkedAt)}.</span>}
        </span>
      )}
      {!!check.error && <InlineError error={check.error} />}
      {asking && <AskW3idDialog o={o} name={name} onClose={() => { setAsking(false); onChanged(); }} />}
    </span>
  );
}

function AskW3idDialog({ o, name, onClose }: { o: OntologySummary; name: string; onClose: () => void }) {
  const user = useSession().session?.user;
  const [who, setWho] = useState(user?.name ?? '');
  const [github, setGithub] = useState(o.w3id?.githubUser ?? '');
  const [ready, setReady] = useState<W3idRequest>();
  const prepare = useAction(async () => setReady(await api.askW3id(o.id, { name: who.trim(), github: github.trim() })));
  // Recorded only once they say they have sent it, so the Overview doesn't say "Asked" for a request still in a tab.
  const sent = useAction(async () => {
    await api.askW3id(o.id, { name: who.trim(), github: github.trim(), sent: true });
    onClose();
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Ask w3id.org for w3id.org/${name}`}
      footer={ready ? (
        <>
          <Button variant="ghost" onClick={onClose}>Not yet</Button>
          <Button variant="primary" loading={sent.pending} onClick={() => void sent.run()}>I’ve sent it</Button>
        </>
      ) : (
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={prepare.pending} disabled={!github.trim()} onClick={() => void prepare.run()}>Prepare the request</Button>
        </>
      )}
    >
      {!ready ? (
        <div className="space-y-3 text-sm">
          <p>w3id.org is run by volunteers who check each request by hand. You send it from your own GitHub account, and Concord fills it in. The request names you as the person who looks after the address.</p>
          <Field label="Your name">
            <Input value={who} onChange={(e) => setWho(e.target.value)} />
          </Field>
          <Field label="Your GitHub username" hint="w3id.org needs it to know who to ask about the address.">
            <Input value={github} onChange={(e) => setGithub(e.target.value)} placeholder="octocat" spellCheck={false} autoCapitalize="off" />
          </Field>
          {!!prepare.error && <InlineError error={prepare.error} />}
        </div>
      ) : (
        <div className="space-y-3 text-sm">
          <ol className="list-decimal space-y-2 pl-5">
            <li>
              <a className="font-semibold text-accent hover:underline" href={ready.url} target="_blank" rel="noreferrer">Open the request on GitHub</a>. GitHub copies w3id.org’s files to your account, with this ontology’s file already filled in.
            </li>
            <li>Press <strong>Commit changes</strong>, then <strong>Create pull request</strong>.</li>
            <li>Come back and press <strong>I’ve sent it</strong>. Concord then tries the address every half hour and says here once it works.</li>
          </ol>
          {!!sent.error && <InlineError error={sent.error} />}
          <details>
            <summary className="cursor-pointer">The file ({ready.file})</summary>
            <pre className="mt-2 overflow-x-auto rounded bg-surface-2 p-2 font-mono text-xs" aria-label="The w3id.org file">{ready.rules}</pre>
            <CopyButton text={ready.rules} label="Copy the file" />
          </details>
          <p className="text-xs text-muted">
            No GitHub account? Email the file to <a className="text-accent hover:underline" href={`mailto:public-perma-id@w3.org?subject=${encodeURIComponent(`Request for w3id.org/${name}`)}`}>public-perma-id@w3.org</a> and a volunteer adds it.
          </p>
        </div>
      )}
    </Dialog>
  );
}
