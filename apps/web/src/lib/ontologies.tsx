import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { OntologySummary } from '@concord/shared';
import { api } from '../api';
import { useAsync, type AsyncState } from './hooks';
import { useSession } from './session';

type Listed = OntologySummary & { listedFor?: string };
const Ctx = createContext<AsyncState<OntologySummary[]> | null>(null);

/** App-wide list of ontologies (used by the switcher, hub and walkthrough). */
export function OntologiesProvider({ children }: { children: ReactNode }) {
  const { session } = useSession();
  const userId = session?.user?.id;
  const loaded = useAsync<Listed[]>(async () => (userId ? (await api.ontologies()).map((o) => ({ ...o, listedFor: userId })) : []), [userId], { keep: 'ontologies|' });
  // After switching role the list stays up while it loads again, but not as the new person's: whose they are and
  // who may run them was the last person's.
  const state = useMemo(
    () => ({ ...loaded, data: loaded.data?.map((o) => (o.listedFor && o.listedFor !== userId ? { ...o, myRoles: undefined, canFastForward: undefined } : o)) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the parts of the state, which is a new object each render
    [loaded.data, loaded.error, loaded.loading, loaded.reload, loaded.setData, userId],
  );
  return <Ctx.Provider value={state}>{children}</Ctx.Provider>;
}

export function useOntologies() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useOntologies outside provider');
  return c;
}

export function useDemoOntology(): OntologySummary | undefined {
  const { data } = useOntologies();
  return data?.find((o) => o.demo) ?? data?.[0];
}
