// AUTHORED-BY Claude Opus 5.6
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import type { WaitingItem } from '@concord/shared';
import { api, onWrite } from '../api';
import { useAsync, type AsyncState } from './hooks';
import { useSession } from './session';

const Ctx = createContext<Waiting | null>(null);
interface Waiting extends Pick<AsyncState<unknown>, 'error' | 'reload'> {
  /** Undefined until this person's have loaded: never the last person's. */
  data?: WaitingItem[];
  /** What is in `data` may already be done: it was kept from before, or something was saved here since. */
  checking: boolean;
}
/** Moving between pages asks again only when the last answer is older than this. */
const STALE_MS = 30_000;

/** What is waiting for the signed-in person in every ontology, for the home page and the count in the masthead. */
export function WaitingProvider({ children }: { children: ReactNode }) {
  const userId = useSession().session?.user?.id;
  const { pathname, key } = useLocation();
  // How many things were saved here, and how many of those the list has been asked for since.
  const made = useRef(0);
  const [writes, setWrites] = useState({ made: 0, checked: 0 });
  const asked = useRef(0);
  const state = useAsync(
    async () => {
      asked.current = Date.now();
      return { userId, items: userId ? await api.waiting() : [] };
    },
    [userId],
    { keep: 'waiting|' },
  );
  const { reload } = state;
  useEffect(() => {
    if (!userId) return;
    // Anything saved here (a vote, a review, a merge) can change what is waiting. Several saves at once ask once.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onWrite(() => {
      made.current++;
      setWrites((w) => ({ ...w, made: made.current }));
      clearTimeout(timer);
      timer = setTimeout(() => {
        const upTo = made.current;
        void reload().then(() => setWrites((w) => ({ ...w, checked: upTo })));
      }, 300);
    });
    const onShow = () => document.visibilityState === 'visible' && Date.now() - asked.current > STALE_MS && void reload();
    document.addEventListener('visibilitychange', onShow);
    return () => {
      off();
      clearTimeout(timer);
      // Whoever signs in next gets a list of their own, loaded after everything saved so far.
      setWrites({ made: made.current, checked: made.current });
      document.removeEventListener('visibilitychange', onShow);
    };
  }, [userId, reload]);
  useEffect(() => {
    if (userId && asked.current && Date.now() - asked.current > STALE_MS) void reload();
  }, [pathname, userId, reload]);
  const { data: loaded, error, loading, saved } = state;
  const items = loaded?.userId === userId ? loaded?.items : undefined;
  // Opening the page some news is about is reading it, so it goes. Only what was listed on arrival or after
  // something saved here: news that comes while the page sits open hasn't been read.
  const told = useRef(new Set<string>());
  const arrived = useRef('');
  useEffect(() => {
    const arrival = `${key} ${writes.checked}`;
    if (!items || loading || saved || arrived.current === arrival || Date.now() - asked.current > STALE_MS) return;
    arrived.current = arrival;
    for (const { ontologyId, link, news } of items) {
      if (!news || link.split(/[?#]/)[0] !== pathname || told.current.has(news.id)) continue;
      told.current.add(news.id);
      api.seenNews(ontologyId, news.id).catch(() => told.current.delete(news.id));
    }
  }, [items, loading, saved, key, pathname, writes.checked]);
  const checking = saved || writes.made !== writes.checked;
  const value = useMemo(() => ({ data: items, checking, error, reload }), [items, checking, error, reload]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useWaiting() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useWaiting outside provider');
  return c;
}
