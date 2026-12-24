import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import { finishLoad, keptKey, keptOwner, keptValue, startLoad } from './kept';

export interface AsyncState<T> {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  /** What is shown is the copy kept from an earlier visit, and the current one hasn't arrived: it may be out of date. */
  saved: boolean;
  reload: () => Promise<void>;
  setData: (d: T | ((prev: T | undefined) => T)) => void;
}

/**
 * Run an async loader whenever deps change; keeps previous data while reloading. With `keep`, a key
 * naming what is loaded (with every dep in it), the last answer for that key is shown at once when the
 * page is opened again, and replaced when the new one arrives. A kept empty list isn't shown until then: it would
 * say there is nothing when something may have been added since.
 */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[], opts?: { keep?: string }): AsyncState<T> {
  const [data, setDataState] = useState<T | undefined>(() => keptValue<T>(keptKey(opts?.keep))?.value);
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(true);
  const [saved, setSaved] = useState(data !== undefined);
  // The key (account included) of the data on show, so with no connection only data loaded for the
  // current request is shown, never the previous request's under the new one's name.
  const dataKey = useRef(data === undefined ? undefined : keptKey(opts?.keep));
  const seq = useRef(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const keepRef = useRef(opts?.keep);
  keepRef.current = opts?.keep;
  // Every key this page has loaded, all forgotten when it changes its data itself.
  const [owner] = useState(keptOwner);

  const run = useCallback(async () => {
    const id = ++seq.current;
    setLoading(true);
    const key = keptKey(keepRef.current);
    owner.loading(key);
    const started = startLoad(key);
    const shown = keptValue<T>(key);
    if (shown) {
      if (dataKey.current !== key) setSaved(true);
      dataKey.current = key;
      setDataState(shown.value);
      setError(undefined);
    }
    let answer: { value: T } | undefined;
    try {
      const d = await fnRef.current();
      answer = { value: d };
      if (id === seq.current) {
        dataKey.current = key;
        setDataState(d);
        setError(undefined);
      }
    } catch (e) {
      // With no connection, a page showing what was kept (or loaded earlier) for this same request
      // carries on showing it; the offline notice says why it may be out of date.
      if (id === seq.current && !(e instanceof ApiError && e.offline && key && dataKey.current === key)) setError(e);
    } finally {
      finishLoad(started, answer);
      if (id === seq.current) {
        setLoading(false);
        // Answered, or there is no answer to wait for (no connection): the kept copy is all there is.
        setSaved(false);
      }
    }
  }, [owner]);

  // The deps the loader last started with. When they change, the effect that starts the next load runs only after
  // the render, so that one render used to report the old load as finished (loading false, with the old deps' data).
  // Feedback's choice buttons enabled for that render and disabled again a moment later, and a click in between
  // did nothing. Until the new load has started, report it as loading.
  const startedWith = useRef<unknown[]>(undefined);
  const prev = startedWith.current;
  const stale = !prev || prev.length !== deps.length || deps.some((d, i) => !Object.is(d, prev[i]));

  useEffect(() => {
    startedWith.current = deps;
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  // A page's own change (after an edit) isn't kept: what was kept for anything the page loaded is
  // forgotten instead (see keptOwner), and the next load keeps afresh. As before, a load already on its
  // way still replaces the page's data when it answers; pages that edit call reload() afterwards, which
  // supersedes it.
  const setData = useCallback((d: T | ((prev: T | undefined) => T)) => {
    owner.changed(keepRef.current);
    dataKey.current = keptKey(keepRef.current);
    setSaved(false);
    setDataState((prev) => (typeof d === 'function' ? (d as (p: T | undefined) => T)(prev) : d));
  }, [owner]);

  return { data: saved && Array.isArray(data) && !data.length ? undefined : data, error, loading: loading || stale, saved, reload: run, setData };
}

/** Wrap an async action with pending/error state. */
export function useAction<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const run = useCallback(async (...args: A): Promise<R | undefined> => {
    setPending(true);
    setError(undefined);
    try {
      return await fnRef.current(...args);
    } catch (e) {
      setError(e);
      return undefined;
    } finally {
      setPending(false);
    }
  }, []);
  return { run, pending, error, clearError: () => setError(undefined) };
}

/** The stored value; `readable` is false when storage couldn't be read (so it must not be written over). */
function readStored<T>(key: string, initial: T): { value: T; readable: boolean } {
  let raw: string | null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return { value: initial, readable: false };
  }
  try {
    return { value: raw ? (JSON.parse(raw) as T) : initial, readable: true };
  } catch {
    return { value: initial, readable: true };
  }
}

/**
 * State mirrored to localStorage under `key`. When the key changes (say, a
 * different ontology in the same mounted page) the value is re-read for the
 * new key, so one key's state never leaks into another's.
 */
export function useLocalStorage<T>(key: string, initial: T): [T, (v: T | ((p: T) => T)) => void] {
  const [state, setState] = useState(() => ({ key, ...readStored(key, initial) }));
  let current = state;
  if (state.key !== key) {
    // Derived-state reset during render: React re-renders straight away with the new key's value.
    current = { key, ...readStored(key, initial) };
    setState(current);
  }
  const set = useCallback(
    (v: T | ((p: T) => T)) => {
      setState((prev) => {
        const base = prev.key === key ? prev : { key, ...readStored(key, initial) };
        const next = typeof v === 'function' ? (v as (p: T) => T)(base.value) : v;
        // If what was stored couldn't be read, keep the change in memory only, so it isn't lost by being written over.
        if (base.readable) {
          try {
            localStorage.setItem(key, JSON.stringify(next));
          } catch {
            /* storage unavailable */
          }
        }
        return { key, value: next, readable: base.readable };
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial is only a fallback
    [key],
  );
  return [current.value, set];
}

/** Re-render every `ms` (for countdowns and relative times). */
export function useTick(ms = 30_000) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}
