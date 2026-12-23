// AUTHORED-BY Claude Opus 5.6
import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import type { WaitingItem } from '@concord/shared';
import { api, onWrite } from '../api';
import { useAsync, type AsyncState } from './hooks';
import { useSession } from './session';

const Ctx = createContext<Waiting | null>(null);
interface Waiting extends Pick<AsyncState<unknown>, 'error' | 'reload'> {
  /** Undefined until this person's have loaded: never the last person's. */
  data?: WaitingItem[];
}
/** Moving between pages asks again only when the last answer is older than this. */
const STALE_MS = 30_000;

/** What is waiting for the signed-in person in every ontology, for the home page and the count in the masthead. */
export function WaitingProvider({ children }: { children: ReactNode }) {
  const userId = useSession().session?.user?.id;
  const { pathname } = useLocation();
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
      clearTimeout(timer);
      timer = setTimeout(() => void reload(), 300);
    });
    const onShow = () => document.visibilityState === 'visible' && Date.now() - asked.current > STALE_MS && void reload();
    document.addEventListener('visibilitychange', onShow);
    return () => {
      off();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onShow);
    };
  }, [userId, reload]);
  useEffect(() => {
    if (userId && asked.current && Date.now() - asked.current > STALE_MS) void reload();
  }, [pathname, userId, reload]);
  const { data: loaded, error } = state;
  const value = useMemo(() => ({ data: loaded?.userId === userId ? loaded?.items : undefined, error, reload }), [loaded, userId, error, reload]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useWaiting() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useWaiting outside provider');
  return c;
}
