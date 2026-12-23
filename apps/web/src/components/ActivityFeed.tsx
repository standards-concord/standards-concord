import { Link } from 'react-router';
import type { ActivityItem } from '@concord/shared';
import { Activity, Bot } from 'lucide-react';
import { api } from '../api';
import { useAsync } from '../lib/hooks';
import { relativeTime } from '../lib/format';
import { useSession } from '../lib/session';
import { Avatar, EmptyState, ErrorCard, Loading, cx } from './ui';

/** `now`: the time on the clock the items are dated by, when that isn't the page's. */
export function ActivityList({ items, compact, now: at }: { items: ActivityItem[]; compact?: boolean; now?: () => number }) {
  const session = useSession();
  const now = at ?? session.now;
  if (!items.length) return <p className="py-6 text-center text-sm text-muted">No activity yet.</p>;
  return (
    <ol className="space-y-0.5">
      {[...items].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map((a) => {
        const body = (
          <div className={cx('flex gap-3 rounded-lg px-2 py-2', a.link && 'hover:bg-surface-2')}>
            {a.actorName ? <Avatar name={a.actorName} src={a.actorAvatarUrl} size={compact ? 22 : 26} simulated={a.simulated} /> : (
              // The same size and place as an avatar, so system events line up with people's (it used to stretch into a tall pill).
              <span className={cx('inline-flex shrink-0 items-center justify-center self-start rounded-full bg-surface-2', compact ? 'size-[22px]' : 'size-[26px]')}>
                <Bot className="size-3.5 text-muted" aria-hidden />
              </span>
            )}
            <div className="min-w-0 flex-1 text-sm">
              <p className="leading-snug">
                {a.actorName && <span className="font-medium">{a.actorName} </span>}
                <span className="text-fg/85">{a.message}</span>
                {a.simulated && <span className="ml-1.5 rounded bg-surface-2 px-1 py-px text-[0.65rem] text-muted">simulated</span>}
              </p>
              <p className="mt-0.5 text-xs text-subtle">{relativeTime(a.at, now(), true)}</p>
            </div>
          </div>
        );
        return <li key={a.id}>{a.link ? <Link to={a.link}>{body}</Link> : body}</li>;
      })}
    </ol>
  );
}

export function ActivityFeed({ ontologyId, limit = 12, compact, refreshKey }: { ontologyId?: string; limit?: number; compact?: boolean; refreshKey?: unknown }) {
  const state = useAsync(() => api.activity(ontologyId), [ontologyId, refreshKey], { keep: `activity|${ontologyId}` });
  if (state.error && !state.data) return <ErrorCard error={state.error} onRetry={state.reload} />;
  if (!state.data) return <Loading />;
  if (!state.data.length)
    return (
      <EmptyState icon={Activity} title="Nothing has happened yet">
        Activity from people, agents and the governance process will show up here.
      </EmptyState>
    );
  return <ActivityList items={[...state.data].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit)} compact={compact} />;
}
