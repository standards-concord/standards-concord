import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { IssueCommentDraft, Meeting } from '@concord/shared';
import { issueKey, issuesDiscussed } from '@concord/shared';
import { ExternalLink, GitPullRequest, Send } from 'lucide-react';
import { api } from '../api';
import { minutesApi } from '../lib/issueCommentsApi';
import { useAction, useAsync } from '../lib/hooks';
import { useSession } from '../lib/session';
import { useOntology } from '../pages/ontology/Layout';
import { Badge, Button, Card, CardHeader, Dialog, InlineError, Input, Textarea } from './ui';

/**
 * Posting a meeting's comments on the GitHub issues it discussed, for those who run calls. Each comment is what the
 * minutes marked, with an AI summary of the discussion that can be edited or taken out. Nothing goes to GitHub until
 * someone presses Post for that text. Owners and stewards choose which repositories Concord may post on.
 */

const STATUS: Record<IssueCommentDraft['status'], { label: string; tone: 'neutral' | 'ok' | 'warn' | 'danger' | 'accent' }> = {
  draft: { label: 'Not posted', tone: 'neutral' },
  posting: { label: 'Posting…', tone: 'accent' },
  posted: { label: 'Posted', tone: 'ok' },
  failed: { label: 'Not posted', tone: 'danger' },
  uncertain: { label: 'May be posted', tone: 'warn' },
};

/** Why connecting didn't work, by the code the server sends back (apps/server/src/services/issueComments.ts). */
const CONNECT_ERRORS: Record<string, (repo: string) => string> = {
  signin: () => 'Sign in to Concord in this browser first, then connect the repository again.',
  'someone-else': () => 'You were signed in as someone else when you started. Start again.',
  approval: () => 'An owner of that organisation has to approve Concord minutes on GitHub. Press Connect again once they have.',
  'no-code': () => 'GitHub didn’t confirm who you are. Try connecting again.',
  'not-installed': (r) => `Concord minutes isn’t installed on ${r}. Install it there, then connect again.`,
  'no-issues': (r) => `Concord minutes on ${r} may not write to issues. Accept its permissions on GitHub, then connect again.`,
  'cant-see': (r) => `Your GitHub account can’t see ${r} through Concord minutes.`,
  'cant-triage': (r) => `You can see ${r} but can’t triage its issues, so you can’t connect it.`,
  'too-many': () => 'An ontology can connect 10 repositories at most.',
  refused: () => 'You can’t connect repositories for this ontology.',
  github: () => 'GitHub didn’t answer. Try connecting again in a moment.',
};
const REPO_NAME = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

type Repo = { repo: string; repoId: string; lost?: string };

/** The text the server will post now: for an update after the minutes changed, the minutes' new text. */
const toPost = (d: IssueCommentDraft) => (d.status === 'posted' && d.minutesChanged && !d.edited && d.current ? d.current : d.body);

/** The heading the AI summary goes under (services/issueCommentView.ts, SUMMARY_HEADING). */
const SUMMARY_HEADING = '**Summary of the discussion** (drafted by AI)';

/** What Concord adds to the text when it posts (services/issueComments.ts, finalBody). */
function Additions({ d, text, approver, title }: { d: Pick<IssueCommentDraft, 'ai'>; text: string; approver: string; title: string }) {
  return (
    <div className="mt-2 rounded-lg border border-line p-2 text-xs text-muted">
      <p className="font-medium">Concord adds:</p>
      <ul className="ml-4 list-disc">
        {d.ai && <li>{text.includes(SUMMARY_HEADING) ? `“checked by ${approver}” after “drafted by AI”` : `“Part of this comment was drafted by AI and checked by ${approver}.”`}</li>}
        <li>“Posted from Concord for {title}; approved by {approver}.”, with a link back to this meeting</li>
      </ul>
    </div>
  );
}

function ConnectedRepos({ ontologyId, meetingId, repos, reload }: { ontologyId: string; meetingId: string; repos: Repo[]; reload: () => unknown }) {
  const { hasRole } = useOntology();
  const mayConnect = hasRole('owner', 'steward');
  const [name, setName] = useState('');
  const connect = useAction(async () => {
    const { url } = await minutesApi.connectIssueRepo(ontologyId, name.trim(), meetingId);
    window.location.assign(url);
  });
  const disconnect = useAction(async (repoId: string) => {
    await minutesApi.disconnectIssueRepo(ontologyId, repoId);
    await reload();
  });
  return (
    <div className="space-y-2 border-b border-line px-5 py-3 text-sm">
      {repos.length ? (
        <ul aria-label="Repositories Concord may post on" className="flex flex-wrap gap-2">
          {repos.map((r) => (
            <li key={r.repoId} className="flex items-center gap-1.5 rounded-pill bg-surface-2 px-2.5 py-1">
              <span className="font-mono text-xs">{r.repo}</span>
              {r.lost && (
                <Badge tone="danger" title={r.lost}>
                  Connect again
                </Badge>
              )}
              {mayConnect && (
                <Button size="sm" variant="ghost" aria-label={`Disconnect ${r.repo}`} loading={disconnect.pending} onClick={() => void disconnect.run(r.repoId)}>
                  Disconnect
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted">No repository is connected yet{mayConnect ? '.' : ': an owner or steward can connect one.'}</p>
      )}
      {mayConnect && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void connect.run();
          }}
        >
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted">Repository (owner/name)</span>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="w3c/dpv" className="w-56" />
          </label>
          <Button type="submit" size="sm" icon={GitPullRequest} loading={connect.pending} disabled={!name.trim()}>
            Connect on GitHub
          </Button>
        </form>
      )}
      <InlineError error={connect.error ?? disconnect.error} />
    </div>
  );
}

/** Runs `call`; when it fails, shows what Concord recorded (GitHub refused, or its answer was lost) as well as why. */
async function andShowWhatHappened(m: Meeting, onSaved: (m: Meeting) => void, call: () => Promise<Meeting>): Promise<Meeting> {
  try {
    const x = await call();
    onSaved(x);
    return x;
  } catch (err) {
    await api.meeting(m.id).then(onSaved, () => undefined);
    throw err;
  }
}

function Uncertain({ m, d, onSaved }: { m: Meeting; d: IssueCommentDraft; onSaved: (m: Meeting) => void }) {
  const [found, setFound] = useState<{ found: { id: string; url: string; at?: string; excerpt: string }[]; complete: boolean }>();
  const look = useAction(async () => setFound(await minutesApi.issueCommentCandidates(m.id, d.repo, d.number)));
  const pick = useAction(async (id: string) => onSaved(await minutesApi.foundIssueComment(m.id, d.repo, d.number, id, d.rev)));
  const again = useAction(() => andShowWhatHappened(m, onSaved, () => minutesApi.postIssueComment(m.id, d.repo, d.number, d.rev, d.body, true)));
  return (
    <div className="mt-2 space-y-2 rounded-lg border border-line p-3">
      <p>{d.error ?? 'Concord didn’t hear back from GitHub, so this comment may already be there.'} Concord won’t post it again by itself.</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" loading={look.pending} onClick={() => void look.run()}>
          Look for it on GitHub
        </Button>
        <Button size="sm" variant="ghost" loading={again.pending} onClick={() => void again.run()}>
          It isn’t there: post it again
        </Button>
      </div>
      {found && !found.found.length && (
        <p className="text-muted">{found.complete ? 'Concord found no comment of its own for this meeting on that issue.' : 'Concord found none in the comments it read, but the issue has more: look on GitHub before posting again.'}</p>
      )}
      {found && found.found.length > 0 && (
        <ul aria-label="Comments Concord found" className="space-y-2">
          {found.found.map((c) => (
            <li key={c.id} className="rounded-lg bg-surface-2 p-2">
              <p className="line-clamp-3 whitespace-pre-wrap font-mono text-xs">{c.excerpt}</p>
              <div className="mt-1 flex gap-2">
                <a href={c.url} target="_blank" rel="noreferrer noopener" className="text-xs text-accent hover:underline">
                  Open on GitHub
                </a>
                <Button size="sm" loading={pick.pending} onClick={() => void pick.run(c.id)}>
                  This is it
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <InlineError error={look.error ?? pick.error ?? again.error} />
    </div>
  );
}

function CommentRow({ m, d, connected, onSaved }: { m: Meeting; d: IssueCommentDraft; connected?: Repo; onSaved: (m: Meeting) => void }) {
  const { session } = useSession();
  const { ontology } = useOntology();
  const approver = session?.user?.name ?? 'you';
  const name = `${d.repo}#${d.number}`;
  const [text, setText] = useState(d.body);
  const [confirm, setConfirm] = useState(false);
  const [confirmUpdate, setConfirmUpdate] = useState(false);
  const [confirmNew, setConfirmNew] = useState(false);
  // Someone else's change (or the minutes') replaces the text, unless this person is mid-edit.
  const [seen, setSeen] = useState(d.body);
  useEffect(() => {
    if (d.body !== seen) {
      if (text === seen) setText(d.body);
      setSeen(d.body);
    }
  }, [d.body, seen, text]);
  const dirty = text !== d.body;
  const save = useAction(async () => onSaved(await minutesApi.saveIssueComment(m.id, d.repo, d.number, { body: text, rev: d.rev })));
  const removeSummary = useAction(async () => onSaved(await minutesApi.saveIssueComment(m.id, d.repo, d.number, { rev: d.rev, removeSummary: true })));
  const post = useAction(async () => {
    await andShowWhatHappened(m, onSaved, () => minutesApi.postIssueComment(m.id, d.repo, d.number, d.rev, d.body));
    setConfirm(false);
  });
  const update = useAction(async () => {
    await andShowWhatHappened(m, onSaved, () => minutesApi.updateIssueComment(m.id, d.repo, d.number, d.rev, toPost(d)));
    setConfirmUpdate(false);
  });
  // A comment edited by hand and posted: take the minutes' new text instead (the edit is dropped), then update it.
  const useNew = useAction(async () => {
    await andShowWhatHappened(m, onSaved, async () => {
      const x = await minutesApi.saveIssueComment(m.id, d.repo, d.number, { body: '', rev: d.rev });
      const now = x.issueComments!.find((y) => issueKey(y.repo, y.number) === issueKey(d.repo, d.number))!;
      // What the dialog showed: if the minutes moved again since, the server refuses rather than post other text.
      return await minutesApi.updateIssueComment(m.id, d.repo, d.number, now.rev, d.current ?? d.body);
    });
    setConfirmNew(false);
  });
  const st = STATUS[d.status];
  const canPost = !!connected && !connected.lost && (d.status === 'draft' || d.status === 'failed');
  return (
    <li className="space-y-2 px-5 py-3 text-sm" data-testid="issue-comment">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs font-medium">{name}</span>
        <Badge tone={st.tone}>{st.label}</Badge>
        {d.ai && <Badge tone="outline">Includes a summary drafted by AI</Badge>}
        {d.status === 'posted' && d.posted?.url && (
          <a href={d.posted.url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-xs text-accent hover:underline">
            See it on GitHub <ExternalLink className="size-3" />
          </a>
        )}
      </div>
      {d.summaryFailed && !d.ai && <p className="text-xs text-muted">Concord couldn’t draft a summary of the discussion, so this has only what the minutes marked.</p>}
      {d.transcriptChanged && <p className="text-xs text-warn">Lines were taken out of the transcript after this was edited. Check it doesn’t quote them.</p>}
      {d.status !== 'posted' && d.status !== 'posting' && (
        <>
          <Textarea aria-label={`Comment for ${name}`} value={text} onChange={(e) => setText(e.target.value)} rows={8} maxLength={4000} className="font-mono text-xs" disabled={d.status === 'uncertain'} />
          {d.status !== 'uncertain' && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={!dirty} loading={save.pending} onClick={() => void save.run()}>
                Save
              </Button>
              {d.summary && (
                <Button size="sm" variant="ghost" loading={removeSummary.pending} onClick={() => void removeSummary.run()}>
                  Take out the AI summary
                </Button>
              )}
              <Button size="sm" variant="primary" icon={Send} disabled={!canPost || dirty} onClick={() => setConfirm(true)}>
                Post on GitHub
              </Button>
            </div>
          )}
          {!connected && <p className="text-xs text-muted">Concord isn’t connected to {d.repo}, so this can only be copied.</p>}
          {dirty && canPost && <p className="text-xs text-muted">Save your changes before posting.</p>}
        </>
      )}
      {(d.status === 'failed' || d.status === 'draft') && d.error && <p className="text-danger">{d.error}</p>}
      {d.status === 'uncertain' && <Uncertain m={m} d={d} onSaved={onSaved} />}
      {d.status === 'posted' && d.minutesChanged && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line p-2">
          <span>The minutes changed since this was posted.</span>
          {d.edited ? (
            <Button size="sm" onClick={() => setConfirmNew(true)}>
              Use the new text and update it
            </Button>
          ) : (
            <Button size="sm" onClick={() => setConfirmUpdate(true)}>
              Update the comment
            </Button>
          )}
        </div>
      )}
      {d.status === 'posted' && d.error && <p className="text-danger">{d.error}</p>}
      <InlineError error={save.error ?? removeSummary.error} />
      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Post this comment on ${name}?`}
        wide
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(false)}>
              Cancel
            </Button>
            <Button variant="primary" icon={Send} loading={post.pending} onClick={() => void post.run()}>
              Post it
            </Button>
          </>
        }
      >
        <p className="mb-2 text-sm text-muted">Everyone who can see {d.repo} will see it, with your name as the person who approved it.</p>
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-3 font-mono text-xs">{d.body}</pre>
        <Additions d={d} text={d.body} approver={approver} title={ontology.title} />
        <InlineError error={post.error} />
      </Dialog>
      <Dialog
        open={confirmUpdate}
        onClose={() => setConfirmUpdate(false)}
        title={`Update the comment on ${name}?`}
        wide
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmUpdate(false)}>
              Cancel
            </Button>
            <Button variant="primary" loading={update.pending} onClick={() => void update.run()}>
              Update it
            </Button>
          </>
        }
      >
        <p className="mb-2 text-sm text-muted">The comment on GitHub becomes this, from the minutes as they are now, with your name as the person who approved it.</p>
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-3 font-mono text-xs">{toPost(d)}</pre>
        <Additions d={d} text={toPost(d)} approver={approver} title={ontology.title} />
        <InlineError error={update.error} />
      </Dialog>
      <Dialog
        open={confirmNew}
        onClose={() => setConfirmNew(false)}
        title={`Replace your edited comment on ${name}?`}
        wide
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmNew(false)}>
              Cancel
            </Button>
            <Button variant="primary" loading={useNew.pending} onClick={() => void useNew.run()}>
              Replace it
            </Button>
          </>
        }
      >
        <p className="mb-2 text-sm text-muted">Your edit is dropped, and the comment on GitHub becomes this, from the minutes as they are now, with your name as the person who approved it.</p>
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-3 font-mono text-xs">{d.current ?? d.body}</pre>
        <Additions d={d} text={d.current ?? d.body} approver={approver} title={ontology.title} />
        <InlineError error={useNew.error} />
      </Dialog>
    </li>
  );
}

/** "Post all": every comment that is ready, one after another, after one confirmation. Stops at the first that fails. */
function PostAll({ m, ready, onSaved }: { m: Meeting; ready: IssueCommentDraft[]; onSaved: (m: Meeting) => void }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(0);
  // The comments as they were when the dialog opened: what the person confirmed.
  const [shown, setShown] = useState<IssueCommentDraft[]>([]);
  // Cancel while posting stops before the next one.
  const stop = useRef(false);
  const latest = useRef(m);
  latest.current = m;
  const run = useAction(async () => {
    stop.current = false;
    setDone(0);
    let now = latest.current;
    for (const d of shown) {
      if (stop.current) return;
      // As it is now: one posted already (a run that stopped part-way) is skipped, and the text must be what was shown.
      const cur = now.issueComments?.find((x) => issueKey(x.repo, x.number) === issueKey(d.repo, d.number));
      if (!cur || (cur.status !== 'draft' && cur.status !== 'failed')) continue;
      now = await andShowWhatHappened(now, onSaved, () => minutesApi.postIssueComment(now.id, d.repo, d.number, cur.rev, d.body));
      setDone((n) => n + 1);
    }
    setOpen(false);
  });
  const close = () => {
    stop.current = true;
    setOpen(false);
  };
  if (ready.length < 2 && !open) return null;
  return (
    <>
      <Button
        size="sm"
        variant="primary"
        icon={Send}
        onClick={() => {
          setShown(ready);
          setOpen(true);
        }}
      >
        Post all ({ready.length})
      </Button>
      <Dialog
        open={open}
        onClose={close}
        title={`Post ${shown.length} comments on GitHub?`}
        wide
        footer={
          <>
            <Button variant="ghost" onClick={close}>
              {run.pending ? 'Stop after this one' : 'Cancel'}
            </Button>
            <Button variant="primary" icon={Send} loading={run.pending} onClick={() => void run.run()}>
              Post all {shown.length}
            </Button>
          </>
        }
      >
        <p className="mb-2 text-sm text-muted">
          Each goes on its issue as you saved it, with your name as the person who approved it and a link back to this meeting. Where an AI summary went into it, Concord adds that it was drafted by AI and checked by you. Concord stops at the first that doesn’t go.
        </p>
        <ul className="space-y-3" aria-label="Comments to post now">
          {shown.map((d) => (
            <li key={issueKey(d.repo, d.number)}>
              <p className="font-mono text-xs font-medium">
                {d.repo}#{d.number}
              </p>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-2 font-mono text-xs">{d.body}</pre>
            </li>
          ))}
        </ul>
        {run.pending && (
          <p role="status" className="mt-2 text-sm">
            Posted {done} of {shown.length}…
          </p>
        )}
        <InlineError error={run.error} />
      </Dialog>
    </>
  );
}

/** The comments for the issues a meeting discussed, to check and post. Only for those who run calls, once it's over. */
export function IssueCommentsCard({ m, onSaved }: { m: Meeting; onSaved: (m: Meeting) => void }) {
  const status = useAsync(() => minutesApi.githubMinutes(), []);
  const enabled = !!status.data?.enabled;
  const repos = useAsync(() => (enabled ? minutesApi.issueRepos(m.ontologyId) : Promise.resolve([] as Repo[])), [enabled, m.ontologyId]);
  const [params, setParams] = useSearchParams();
  const linked = params.get('github_minutes');
  const errorCode = params.get('github_minutes_error');
  const errorRepo = params.get('repo') ?? '';
  const linkError = errorCode ? (CONNECT_ERRORS[errorCode] ?? CONNECT_ERRORS.github)(REPO_NAME.test(errorRepo) ? errorRepo : 'that repository') : undefined;
  const prepare = useAction(async () => onSaved(await minutesApi.prepareIssueComments(m.id)));
  if (!enabled || !m.minutes) return null;
  const issues = issuesDiscussed(m.minutes);
  if (!issues.length) return null;
  const drafts = m.issueComments ?? [];
  const have = new Set(drafts.map((d) => issueKey(d.repo, d.number)));
  const missing = issues.filter((x) => !have.has(issueKey(x.ref.repo, x.ref.number))).length;
  const connected = (repo: string) => repos.data?.find((r) => r.repo.toLowerCase() === repo.toLowerCase());
  const ready = drafts.filter((d) => (d.status === 'draft' || d.status === 'failed') && connected(d.repo) && !connected(d.repo)!.lost);
  const clearNotice = () => {
    const p = new URLSearchParams(params);
    for (const k of ['github_minutes', 'github_minutes_error', 'repo']) p.delete(k);
    setParams(p, { replace: true });
  };
  const shownLinked = linked && REPO_NAME.test(linked) ? linked : undefined;
  return (
    <Card className="mt-4">
      <CardHeader icon={GitPullRequest} title="Post comments on GitHub" subtitle="Check each comment, then post it on its issue. Nothing is posted until you press Post." />
      {(shownLinked || linkError) && (
        <div role="status" className="flex items-start justify-between gap-2 border-b border-line px-5 py-2 text-sm">
          <span className={linkError ? 'text-danger' : ''}>{linkError ?? `Connected ${shownLinked}. Concord can post this meeting’s comments there.`}</span>
          <Button size="sm" variant="ghost" onClick={clearNotice}>
            Dismiss
          </Button>
        </div>
      )}
      <ConnectedRepos ontologyId={m.ontologyId} meetingId={m.id} repos={repos.data ?? []} reload={repos.reload} />
      {m.status === 'live' ? (
        <p className="px-5 py-3 text-sm text-muted">The call is still on. Prepare its comments once it is over.</p>
      ) : (
        <>
          {(missing > 0 || drafts.length > 0) && (
            <div className="flex flex-wrap items-center gap-2 px-5 py-3 text-sm">
              {missing > 0 && (
                <>
                  <Button size="sm" loading={prepare.pending} onClick={() => void prepare.run()}>
                    Prepare comments
                  </Button>
                  <span className="text-muted">
                    For {missing} {missing === 1 ? 'issue' : 'issues'}, with an AI summary of what was said that you can edit or take out.
                  </span>
                </>
              )}
              <PostAll m={m} ready={ready} onSaved={onSaved} />
              <InlineError error={prepare.error} />
            </div>
          )}
          {drafts.length > 0 && (
            <ul className="divide-y divide-line" aria-label="Comments to post">
              {drafts.map((d) => (
                <CommentRow key={issueKey(d.repo, d.number)} m={m} d={d} connected={connected(d.repo)} onSaved={onSaved} />
              ))}
            </ul>
          )}
        </>
      )}
    </Card>
  );
}
