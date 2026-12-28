import { useState, type ReactNode } from 'react';
import type { LineMark, Meeting, MeetingAnalysis, MeetingMinutes, TranscriptLine } from '@concord/shared';
import { asMinutesLine, issueComment, issuesDiscussed } from '@concord/shared';
import { ExternalLink, FileText, GitPullRequest, Pencil } from 'lucide-react';
import { api } from '../../api';
import { useAction } from '../../lib/hooks';
import { Badge, Button, Card, CardHeader, CopyButton, InlineError, Input } from '../../components/ui';
import { Disclosure } from '../../components/Disclosure';

/**
 * What W3C-style minutes said for themselves, on the meeting page: who chaired and who was there, the topics and the
 * issues they point to, and the decisions and actions the scribe marked kept apart from those Concord found.
 */

function Names({ label, names }: { label: string; names: string[] }) {
  const [open, setOpen] = useState(false);
  if (!names.length) return null;
  return (
    <span>
      <button type="button" className="text-accent hover:underline" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {label}
      </button>
      {open && <span className="text-muted">: {names.join(', ')}</span>}
    </span>
  );
}

/** Only web addresses become links, whatever was stored. */
const webLink = (url?: string) => (url && /^https?:\/\//i.test(url) ? url : undefined);

function Sep() {
  return <span className="text-subtle"> · </span>;
}

/** The "From the minutes" card, above the summary. Only for meetings whose transcript was W3C-style minutes. */
export function MinutesCard({ m, mayEdit, onSaved }: { m: Meeting; mayEdit: boolean; onSaved: (m: Meeting) => void }) {
  const minutes = m.minutes;
  const [editing, setEditing] = useState(false);
  const [link, setLink] = useState(minutes?.minutesUrl ?? '');
  const save = useAction(async () => {
    const saved = await api.setMinutesLink(m.id, link.trim());
    onSaved(saved);
    setEditing(false);
  });
  if (!minutes) return null;
  const people: ReactNode[] = [];
  if (minutes.chairs.length) people.push(<span key="c">Chair: {minutes.chairs.join(', ')}</span>);
  if (minutes.scribes.length) people.push(<span key="s">Scribe: {minutes.scribes.join(', ')}</span>);
  // Nobody typed present+: these are who spoke on the call or typed in the channel, and the label says so.
  if (minutes.present.length) people.push(<Names key="p" label={minutes.presentFrom === 'took-part' ? `${minutes.present.length} took part` : `${minutes.present.length} present`} names={minutes.present} />);
  if (minutes.regrets.length) people.push(<Names key="r" label={`${minutes.regrets.length} sent regrets`} names={minutes.regrets} />);
  const links: [string, string | undefined][] = [
    ['Published minutes', webLink(minutes.minutesUrl)],
    ['Agenda', webLink(minutes.agendaUrl)],
    ['Previous meeting', webLink(minutes.previousUrl)],
  ];
  return (
    <Card className="mb-4">
      <CardHeader icon={FileText} title="From the minutes" subtitle="What the minutes marked, read as written" />
      <div className="space-y-3 p-5 text-sm">
        {people.length > 0 && (
          <p>
            {people.map((p, i) => (
              <span key={i}>
                {i > 0 && <Sep />}
                {p}
              </span>
            ))}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {links.map(([label, url]) =>
            url ? (
              <a key={label} href={url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-accent hover:underline">
                {label} <ExternalLink className="size-3" />
              </a>
            ) : null,
          )}
          {mayEdit && !editing && (
            <Button size="sm" variant="ghost" icon={Pencil} onClick={() => setEditing(true)}>
              {minutes.minutesUrl ? 'Change link' : 'Add link'}
            </Button>
          )}
        </div>
        {mayEdit && !minutes.minutesUrl && !editing && <p className="text-xs text-muted">Add the link to the published minutes, so comments can point to it.</p>}
        {editing && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void save.run();
            }}
          >
            <label className="min-w-[16rem] flex-1">
              <span className="mb-1 block text-xs font-medium">Link to the published minutes</span>
              <Input type="url" value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://www.w3.org/…" />
            </label>
            <Button type="submit" size="sm" variant="primary" loading={save.pending} disabled={link.trim() === (minutes.minutesUrl ?? '')}>
              {link.trim() || !minutes.minutesUrl ? 'Save link' : 'Remove link'}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </form>
        )}
        <InlineError error={save.error} />
        {minutes.cut && <p className="text-xs text-warn">These minutes are very long, so only their first 20,000 lines were read.</p>}
        {minutes.topics.length > 0 && (
          <Disclosure title={`Topics (${minutes.topics.length})`}>
            <ol className="space-y-1">
              {minutes.topics.map((t, i) => (
                <li key={i} className={t.sub ? 'pl-5 text-muted' : ''}>
                  {t.title}
                  {t.refs.map((r) => (
                    <a key={`${r.repo}#${r.number}`} href={webLink(r.url)} target="_blank" rel="noreferrer noopener" className="ml-2 font-mono text-xs text-accent hover:underline">
                      {r.repo}#{r.number}
                    </a>
                  ))}
                </li>
              ))}
            </ol>
          </Disclosure>
        )}
      </div>
    </Card>
  );
}

/** Decisions or actions: those the minutes marked first, then what Concord found that nobody marked. */
export function MarkedItems({ kind, a }: { kind: 'decision' | 'action'; a: MeetingAnalysis }) {
  const all: { text: string; owner?: string; due?: string }[] = kind === 'decision' ? a.decisions.map((text) => ({ text })) : (a.actions ?? []).map((x) => ({ text: x.action, owner: x.owner, due: x.due }));
  const marked = a.fromMinutes ? Math.min(all.length, kind === 'decision' ? a.fromMinutes.decisions : a.fromMinutes.actions) : 0;
  const detail = (x: { owner?: string; due?: string }) => (x.owner || x.due ? <span className="text-muted"> ({[x.owner, x.due].filter(Boolean).join(', ')})</span> : null);
  if (!a.fromMinutes)
    return (
      <ul className="list-disc space-y-1 pl-5">
        {all.map((x, i) => (
          <li key={i}>
            {x.text}
            {detail(x)}
          </li>
        ))}
      </ul>
    );
  const found = all.slice(marked);
  return (
    <div className="space-y-2">
      {marked > 0 && (
        <ul className="list-disc space-y-1 pl-5" aria-label={kind === 'decision' ? 'Decisions in the minutes' : 'Actions in the minutes'}>
          {all.slice(0, marked).map((x, i) => (
            <li key={i}>
              {x.text}
              {detail(x)} <Badge tone="ok">In the minutes</Badge>
            </li>
          ))}
        </ul>
      )}
      {found.length ? (
        <>
          <p className="text-xs text-muted">Concord also found these. They were said but not marked:</p>
          <ul className="space-y-1.5" aria-label={kind === 'decision' ? 'Decisions Concord found' : 'Actions Concord found'}>
            {found.map((x, i) => (
              <li key={i} className="flex flex-wrap items-start gap-2 rounded-lg bg-warn-soft px-2.5 py-1.5">
                <span className="min-w-0 flex-1">
                  {x.text}
                  {detail(x)}
                </span>
                <CopyButton size="sm" variant="ghost" label="Copy as minutes line" text={asMinutesLine(kind, x.text, x.owner)} />
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="text-xs text-muted">Concord found no others.</p>
      )}
    </div>
  );
}

function IssueRow({ m, item }: { m: Meeting; item: ReturnType<typeof issuesDiscussed>[number] }) {
  const [open, setOpen] = useState(false);
  const { ref, topic } = item;
  const comment = issueComment(m, ref);
  const name = `${ref.repo}#${ref.number}`;
  const posted = m.issueComments?.find((d) => d.status === 'posted' && d.repo.toLowerCase() === ref.repo.toLowerCase() && d.number === ref.number)?.posted;
  return (
    <li className="px-5 py-3 text-sm" data-testid="issue-discussed">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <a href={webLink(ref.url)} target="_blank" rel="noreferrer noopener" className="font-medium text-accent hover:underline">
          <span className="font-mono text-xs">{name}</span> {ref.title}
        </a>
        {topic && <span className="text-xs text-muted">under “{topic}”</span>}
        {posted?.url && (
          <a href={webLink(posted.url)} target="_blank" rel="noreferrer noopener" className="text-xs text-accent hover:underline">
            Comment posted{posted.byName ? `, approved by ${posted.byName}` : ''}
          </a>
        )}
      </div>
      <div className="mt-1.5 flex flex-wrap gap-2">
        <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? 'Hide comment' : 'Show comment'}
        </Button>
        <CopyButton size="sm" label="Copy comment" text={comment.markdown} />
        <CopyButton size="sm" variant="ghost" label="Copy for IRC" text={comment.irc} />
      </div>
      {open && (
        <pre className="mt-2 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-3 font-mono text-xs" aria-label={`Comment for ${name}`}>
          {comment.markdown}
        </pre>
      )}
    </li>
  );
}

/** The GitHub issues the minutes pointed to, each with a comment to copy into it. Nothing is posted from here. */
export function IssuesCard({ m }: { m: Meeting }) {
  if (!m.minutes) return null;
  const issues = issuesDiscussed(m.minutes);
  if (!issues.length) return null;
  return (
    <Card className="mt-4">
      <CardHeader icon={GitPullRequest} title={`Issues discussed (${issues.length})`} subtitle="Paste a comment into the issue, or paste the IRC line in the group's IRC channel and W3C's gb bot adds it to the issue." />
      <ul className="divide-y divide-line">
        {issues.map((x) => (
          <IssueRow key={`${x.ref.repo}#${x.ref.number}`} m={m} item={x} />
        ))}
      </ul>
    </Card>
  );
}

const MARK_LABEL: Record<LineMark, string> = {
  topic: 'Topic',
  subtopic: 'Subtopic',
  decision: 'Decision',
  action: 'Action',
  issue: 'Issue',
  proposal: 'Proposal',
  ref: 'Issue link',
};

/** A transcript line's mark from the minutes, as a small badge. */
export function LineMarkBadge({ l }: { l: TranscriptLine }) {
  if (!l.mark) return null;
  return (
    <Badge tone={l.mark === 'decision' || l.mark === 'action' ? 'ok' : 'outline'} className="ml-2 align-middle">
      {MARK_LABEL[l.mark]}
    </Badge>
  );
}

/** "w3c/dpv#399 Title" lines become a link to the issue. */
export function lineText(l: TranscriptLine, minutes?: MeetingMinutes) {
  if (l.mark !== 'ref') return l.text;
  const hit = /^([\w.-]+\/[\w.-]+)#(\d+)\b\s*(.*)$/.exec(l.text);
  if (!hit) return l.text;
  const url = `https://github.com/${hit[1]}/issues/${hit[2]}`;
  const known = minutes && issuesDiscussed(minutes).find((x) => x.ref.repo.toLowerCase() === hit[1].toLowerCase() && x.ref.number === Number(hit[2]));
  return (
    <>
      <a href={webLink(known?.ref.url) ?? url} target="_blank" rel="noreferrer noopener" className="font-mono text-xs text-accent hover:underline">
        {hit[1]}#{hit[2]}
      </a>{' '}
      {hit[3]}
    </>
  );
}
