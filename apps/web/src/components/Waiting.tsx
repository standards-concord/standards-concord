// AUTHORED-BY Claude Opus 5.6
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import type { WaitingItem } from '@concord/shared';
import { Inbox, Rss } from 'lucide-react';
import { api } from '../api';
import { useAction, useAsync } from '../lib/hooks';
import { useSession } from '../lib/session';
import { useWaiting } from '../lib/waiting';
import { formatDate, plural } from '../lib/format';
import { scrollBehavior } from '../lib/motion';
import { Button, buttonClasses, Card, CardHeader, CopyButton, ErrorCard, InlineError, Loading } from './ui';

const things = (n: number) => `${plural(n, 'thing')} waiting for you`;

/** The count in the masthead, on every page. Nothing shows when nothing is waiting. */
export function WaitingCount() {
  const user = useSession().session?.user;
  const n = useWaiting().data?.length ?? 0;
  if (!user || !n) return null;
  return (
    <Link to="/#waiting" aria-label={things(n)} title={things(n)} className={buttonClasses('subtle', 'sm', 'ui-button-header max-sm:-mx-0.5 max-sm:gap-0.5 max-sm:px-1')} data-testid="waiting-count">
      <Inbox className="size-3.5" aria-hidden />
      {n}
    </Link>
  );
}

/** Why it is waiting and when it closes, after an item's link. */
export function WaitingWhy({ item }: { item: WaitingItem }) {
  // The reply is the reason itself when there is nothing else to do.
  const news = item.news && item.news.id !== item.id ? `${item.news.text}.` : '';
  return (
    <>
      {item.why}. {news} {item.deadline && <>Closes {formatDate(item.deadline)}.</>}
    </>
  );
}

const SHOWN = 6;

/** Everything waiting for this person, at the top of the home page. */
export function WaitingSection() {
  const { data, checking, error, reload } = useWaiting();
  const [all, setAll] = useState(false);
  const loc = useLocation();
  const ref = useRef<HTMLElement>(null);
  // Never ask for something that may just have been done.
  const any = !!data?.length && !checking;
  const key = loc.hash === '#waiting' ? loc.key : undefined;
  useEffect(() => {
    if (!key || !any) return;
    ref.current?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
    ref.current?.focus({ preventScroll: true });
  }, [key, any]);
  // Not the same as nothing waiting.
  if (!data && error)
    return (
      <p role="status" className="mb-8 text-sm text-muted">
        Concord couldn’t check what is waiting for you.{' '}
        <button type="button" className="font-medium text-accent hover:underline" onClick={() => void reload()}>
          Try again
        </button>
      </p>
    );
  if (data?.length && checking) return <p role="status" className="mb-8 text-sm text-muted">Checking what is waiting for you…</p>;
  if (!any) return null;
  return (
    <section id="waiting" ref={ref} tabIndex={-1} aria-labelledby="waiting-title" className="mb-8 scroll-mt-20 outline-none" data-testid="waiting">
      <h2 id="waiting-title" className="mb-3 text-lg font-semibold">
        Waiting for you ({data.length})
      </h2>
      <Card>
        <ul className="divide-y divide-line">
          {data.slice(0, all ? undefined : SHOWN).map((item) => (
            <li key={item.id} className="px-5 py-3">
              <Link to={item.link} className="font-medium break-words hover:text-accent hover:underline">
                {item.action} {item.subject}
              </Link>
              <p className="mt-0.5 text-sm break-words text-muted">
                {item.ontologyTitle}. <WaitingWhy item={item} />
              </p>
            </li>
          ))}
        </ul>
        {data.length > SHOWN && (
          <div className="border-t border-line px-5 py-2">
            <Button variant="ghost" size="sm" aria-expanded={all} onClick={() => setAll((a) => !a)}>
              {all ? 'Show fewer' : `Show all ${data.length}`}
            </Button>
          </div>
        )}
      </Card>
    </section>
  );
}

/** Profile: the private feed of what is waiting, for a feed reader, Slack or Teams. */
export function WaitingFeedCard() {
  const feed = useAsync(() => api.waitingFeed(), []);
  // Kept only on this page: the server stores a hash, so the address can't be shown again.
  const [url, setUrl] = useState<string>();
  const [status, setStatus] = useState('');
  const create = useAction(async () => {
    const made = await api.createWaitingFeed();
    setUrl(made.url);
    setStatus('Feed address created. Copy it now.');
    await feed.reload();
  });
  const remove = useAction(async () => {
    await api.removeWaitingFeed();
    setUrl(undefined);
    setStatus('Feed turned off.');
    await feed.reload();
  });
  const pending = create.pending || remove.pending;
  return (
    <Card>
      <CardHeader level={2} icon={Rss} title="Waiting for you, as a feed" subtitle="Concord doesn’t send email. Add this private address to a feed reader, Slack or Teams to hear when something needs you." />
      <div className="space-y-3 p-5 text-sm" data-testid="waiting-feed">
        <p className="text-muted">
          You get an entry when a review, vote, merge, release, held version, new owner, use case or reported problem is waiting for you. You also hear when someone replies on a change you took part in, and what became of your changes and use cases. Where an ontology has reminders on, you get another shortly before it closes.
        </p>
        <p className="text-muted">Anyone with the address can read those titles, so treat it like a password. In a shared channel, everyone in it sees them.</p>
        {feed.error && !feed.data ? (
          <ErrorCard error={feed.error} onRetry={() => void feed.reload()} />
        ) : !feed.data ? (
          <Loading />
        ) : (
          <>
            {url && (
              <div className="rounded-lg border border-warn/40 bg-warn-soft p-3" data-testid="new-feed">
                <p className="mb-2 font-medium">Copy your feed address now. It won’t be shown again.</p>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="min-w-0 flex-1 truncate rounded bg-surface px-2 py-1.5 font-mono text-xs">{url}</code>
                  <CopyButton text={url} label="Copy" />
                </div>
              </div>
            )}
            {feed.data.on ? (
              <>
                <p>Your feed is on, since {formatDate(feed.data.createdAt!)}.</p>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" loading={create.pending} disabled={pending} onClick={() => confirm('Replace your feed address? The one you use now stops working.') && void create.run()}>
                    Replace address
                  </Button>
                  <Button size="sm" variant="ghost" loading={remove.pending} disabled={pending} onClick={() => confirm('Turn off your feed? Its address stops working.') && void remove.run()}>
                    Turn off feed
                  </Button>
                </div>
              </>
            ) : (
              <Button variant="primary" icon={Rss} loading={create.pending} disabled={pending} onClick={() => void create.run()}>
                Create feed address
              </Button>
            )}
            <InlineError error={create.error ?? remove.error} />
          </>
        )}
        <p role="status" className="sr-only">
          {status}
        </p>
      </div>
    </Card>
  );
}
