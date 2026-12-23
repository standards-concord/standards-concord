import { AsyncLocalStorage } from 'node:async_hooks';
import type { OntologyProject } from '@concord/shared';
import { config } from './config.js';

/**
 * The governance clock. Review periods and vote windows are measured against this, so alpha testers can
 * fast-forward an ontology in demo mode instead of waiting days.
 *
 * Every ontology has a clock of its own. There used to be one for the whole server, so a visitor fast-forwarding
 * the demo ended other groups' reviews and votes early, and dated their releases in the future. Work on an ontology
 * runs inside `onOntologyClock`; anything outside it is on real time, so a group nobody has fast-forwarded (every
 * group outside demo mode) can't be moved by a missing one.
 *
 * How far each ontology is ahead is kept in the database (`kv governance-clock`), so every server or function
 * instance agrees: `advanceOntologyClock` saves it, and `syncClock` loads it before each request and each scheduled
 * run. Seeding the demo runs on a shift of its own (`withShift`), which nothing else sees.
 */
interface Scope {
  /** `withShift`: shared by everything inside it, so advancing it is seen by all of it. */
  shift?: { ms: number };
  /** `onOntologyClock`: how far ahead this ontology is. */
  ontologyMs: number;
}
const scopes = new AsyncLocalStorage<Scope>();
const shift = () => scopes.getStore()?.shift?.ms ?? 0;
/** The whole server's offset, which only tests move. */
let offsetMs = 0;
let offsets: ReadonlyMap<string, number> = new Map();

export const clock = {
  now(): Date {
    return new Date(Date.now() + offsetMs + shift() + (scopes.getStore()?.ontologyMs ?? 0));
  },
  iso(): string {
    return clock.now().toISOString();
  },
  /** Moves the clock forward: inside `withShift` only that shift, otherwise the whole server's (for tests). */
  advance(ms: number) {
    const s = scopes.getStore()?.shift;
    if (s) s.ms += ms;
    else offsetMs += ms;
  },
  reset() {
    offsetMs = 0;
  },
  /** Runs `fn` on this clock moved by `ms` (and by whatever `fn` advances it), without moving it for anyone else. */
  withShift<T>(ms: number, fn: () => Promise<T>): Promise<T> {
    return scopes.run({ ontologyMs: scopes.getStore()?.ontologyMs ?? 0, shift: { ms: shift() + ms } }, fn);
  },
  get offsetMs() {
    return offsetMs;
  },
  set offsetMs(v: number) {
    offsetMs = v;
  },
};

/** Runs `fn` on this ontology's clock. Inside another ontology's, it replaces it. */
export function onOntologyClock<T>(ontologyId: string, fn: () => T): T {
  return scopes.run({ ...scopes.getStore(), ontologyMs: ontologyOffset(ontologyId) }, fn);
}
/** Runs `fn` on real time, whatever clock the caller is on. */
export const onRealTime = <T>(fn: () => T): T => scopes.exit(fn);
/** How far ahead of real time an ontology is. */
export const ontologyOffset = (ontologyId: string): number => offsets.get(ontologyId) ?? 0;
/** This ontology's present, whatever clock the caller is on. */
export const nowFor = (ontologyId: string): Date => onOntologyClock(ontologyId, () => clock.now());
/** Whether any ontology has been fast-forwarded: if none has, there is no clock to look up. */
export const anyFastForwarded = () => offsets.size > 0;

const CLOCK_ROW = 'governance-clock';
interface ClockRow {
  id: string;
  /** Milliseconds ahead of real time, by ontology. */
  offsets?: Record<string, number>;
  /** Rows written when the whole server shared one clock. */
  offsetMs?: number;
}
const remember = (row: ClockRow | undefined) => {
  offsets = new Map(Object.entries(row?.offsets ?? {}).filter(([, ms]) => Number.isFinite(ms) && ms !== 0));
};

/** Moves one ontology's clock forward, for every instance. */
export async function advanceOntologyClock(ontologyId: string, ms: number): Promise<void> {
  await syncClock();
  await changeOffsets((all) => ({ ...all, [ontologyId]: (all[ontologyId] ?? 0) + ms }));
}
/** Forgets the clock of an ontology that is gone. */
export async function forgetOntologyClock(ontologyId: string): Promise<void> {
  if (ontologyOffset(ontologyId)) await changeOffsets(({ [ontologyId]: _gone, ...rest }) => rest);
}
async function changeOffsets(change: (all: Record<string, number>) => Record<string, number>) {
  const { get, put, transaction } = await import('./db.js');
  remember(
    await transaction(async () => {
      const row: ClockRow = { id: CLOCK_ROW, offsets: change((await get<ClockRow>('kv', CLOCK_ROW))?.offsets ?? {}) };
      return await put('kv', row);
    }),
  );
}

/** Loads the clocks another instance may have moved. */
export async function syncClock(): Promise<void> {
  const { get } = await import('./db.js');
  const row = await get<ClockRow>('kv', CLOCK_ROW);
  remember(row && !row.offsets && row.offsetMs ? await splitSharedClock(row.offsetMs) : row);
}

/**
 * The one clock everyone shared becomes the demo's, and that of groups run only by demo accounts, which would
 * otherwise go back in time. A group run by a real person goes back to real time: it never asked to be moved.
 */
async function splitSharedClock(sharedMs: number): Promise<ClockRow> {
  const [{ get, list, put, transaction }, { hasRealOwner }] = await Promise.all([import('./db.js'), import('./services/ontologies.js')]);
  return await transaction(async () => {
    const row = await get<ClockRow>('kv', CLOCK_ROW);
    if (row?.offsets) return row;
    const split: Record<string, number> = {};
    for (const p of await list<OntologyProject>('ontologies')) if (!(await hasRealOwner(p))) split[p.id] = sharedMs;
    const next = { id: CLOCK_ROW, offsets: split };
    // Read-only (the cutover): used, but left for the server that may write to save.
    return config.readOnly ? next : await put('kv', next);
  });
}

export const DAY_MS = 24 * 60 * 60 * 1000;
export const addDays = (iso: string, days: number) => new Date(new Date(iso).getTime() + days * DAY_MS).toISOString();
