import type { OntologyProject, UseCase } from '@concord/shared';
import { clock } from '../clock.js';
import { get, list, put, transaction } from '../db.js';
import { concordDrafter } from './users.js';
import { ModelUnavailableError, readyToDraft, synthesise } from './useCases.js';

/**
 * Drafting change requests from new use cases without being asked: an ontology's governance policy turns it on
 * (automation.autoDraftChanges, off unless set). A use case that becomes public and ready (triage or accepted) while
 * it is on is marked as waiting (saveUseCase in useCases.ts); this sweep, part of the governance clock's tick, drafts
 * one change request from the ones waiting, the same way "Draft changes from use cases" does. The request stays
 * unpublished until an editor, steward or owner approves what it publishes, as every request drafted from use cases does.
 *
 * Guards against floods and cost:
 * - batching: nothing is drafted until no new use case has arrived for `quietMs`, so a call or an agent report that
 *   adds several gives one request, not one each (unless the oldest has waited `maxWaitMs`);
 * - at most `batch` use cases per request, and at most `perDay` attempts per ontology in any 24 hours, failed ones
 *   included, counted before the model runs, so a model that keeps failing costs no more than one that works;
 * - a use case is tried at most `maxAttempts` times (a model that is down or out of budget doesn't count: nothing is
 *   stored then, and they wait for it), and never once something has been drafted from it, by hand or by this;
 * - one ontology per tick, so a model call never holds up the rest of the scheduled work for long;
 * - only use cases that became ready since the setting was last turned on (automation.autoDraftChangesSince).
 * All times are on the governance clock, so the demo's fast-forward moves them too.
 */
export const AUTO_DRAFT = { quietMs: 10 * 60_000, maxWaitMs: 60 * 60_000, perDay: 3, batch: 5, maxAttempts: 2, claimMs: 30 * 60_000 };

const DAY_MS = 24 * 60 * 60_000;

/** When each automatic draft for one ontology started, so the daily cap holds across instances. */
interface AutoDraftLog {
  id: string;
  at: string[];
}
const logId = (ontologyId: string) => `auto-draft:${ontologyId}`;

const recentAttempts = (log: AutoDraftLog | undefined, now: number) => (log?.at ?? []).filter((t) => now - Date.parse(t) < DAY_MS);

/** Waiting, still ready, not given up on, queued while the setting was on, and not being drafted from by another run right now. */
const waiting = (u: UseCase | undefined, now: number, since?: string): u is UseCase & { autoDraft: NonNullable<UseCase['autoDraft']> } =>
  !!u?.autoDraft &&
  readyToDraft(u) &&
  (u.autoDraft.attempts ?? 0) < AUTO_DRAFT.maxAttempts &&
  !(since && u.autoDraft.queuedAt < since) &&
  !(u.autoDraft.claimedAt && now - Date.parse(u.autoDraft.claimedAt) < AUTO_DRAFT.claimMs);

/** What drafting calls, replaceable in tests. */
export const autoDraftDeps = { synthesise };

/**
 * Periodic: drafts for at most one ontology that asks for it (the one whose use cases have waited longest), once its
 * waiting use cases have settled. Returns how many requests were drafted (0 or 1).
 */
export async function autoDraftTick(): Promise<number> {
  const now = clock.now().getTime();
  const due: { p: OntologyProject; queue: Queued[] }[] = [];
  for (const p of await list<OntologyProject>('ontologies')) {
    if (!p.governance?.automation?.autoDraftChanges) continue;
    const queue = (await list<UseCase>('useCases', p.id)).filter((u) => waiting(u, now, p.governance.automation.autoDraftChangesSince));
    if (!queue.length) continue;
    const times = queue.map((u) => Date.parse(u.autoDraft.queuedAt));
    // Still arriving: wait, so they are drafted together.
    if (now - Math.max(...times) < AUTO_DRAFT.quietMs && now - Math.min(...times) < AUTO_DRAFT.maxWaitMs) continue;
    if (recentAttempts(await get<AutoDraftLog>('kv', logId(p.id)), now).length >= AUTO_DRAFT.perDay) continue;
    due.push({ p, queue: queue.sort((a, b) => a.autoDraft.queuedAt.localeCompare(b.autoDraft.queuedAt)) });
  }
  const next = due.sort((a, b) => a.queue[0].autoDraft.queuedAt.localeCompare(b.queue[0].autoDraft.queuedAt))[0];
  if (!next) return 0;
  try {
    return (await draftFor(next.p.id, next.queue.slice(0, AUTO_DRAFT.batch), now)) ? 1 : 0;
  } catch (err) {
    // Logged and left: the attempt already counts against the daily cap (and, unless the model was unavailable, the use cases).
    console.warn(`[auto-draft] ${next.p.slug}: ${(err as Error).message}`);
    return 0;
  }
}

type Queued = UseCase & { autoDraft: NonNullable<UseCase['autoDraft']> };

async function draftFor(ontologyId: string, batch: Queued[], now: number): Promise<boolean> {
  // Claimed in one transaction with the daily count and the policy, on the use cases and project as stored now: two runs at
  // once (a lease that lapsed, a demo fast-forward) can't both draft from them, a policy turned off meanwhile spends
  // nothing, and the attempt counts whether or not the model then succeeds.
  const at = clock.iso();
  const claim = await transaction(async () => {
    const project = await get<OntologyProject>('ontologies', ontologyId);
    if (!project?.governance?.automation?.autoDraftChanges) return undefined;
    const recent = recentAttempts(await get<AutoDraftLog>('kv', logId(ontologyId)), now);
    if (recent.length >= AUTO_DRAFT.perDay) return undefined;
    const fresh = (await Promise.all(batch.map((u) => get<UseCase>('useCases', u.id)))).filter((u) => waiting(u, now, project.governance.automation.autoDraftChangesSince));
    if (!fresh.length) return undefined;
    for (const u of fresh) await put('useCases', { ...u, autoDraft: { ...u.autoDraft, claimedAt: at, attempts: (u.autoDraft.attempts ?? 0) + 1 } }, u.ontologyId);
    await put<AutoDraftLog>('kv', { id: logId(ontologyId), at: [...recent, at] });
    return { project, ids: fresh.map((u) => u.id) };
  });
  if (!claim) return false;
  try {
    await autoDraftDeps.synthesise(claim.project, await concordDrafter(), claim.ids, { automatic: true });
    return true;
  } catch (err) {
    await afterFailure(claim.ids, at, err instanceof ModelUnavailableError);
    throw err;
  }
}

/**
 * A failed attempt. When the model was unavailable nothing was tried on the use cases themselves, so the attempt is
 * given back to them (the daily cap still bounds how often that happens). A use case that has now used its last attempt
 * is logged, so the loss can be seen.
 */
async function afterFailure(ids: string[], claimedAt: string, modelUnavailable: boolean) {
  await transaction(async () => {
    for (const id of ids) {
      const u = await get<UseCase>('useCases', id);
      if (!u?.autoDraft || u.autoDraft.claimedAt !== claimedAt) continue;
      if (modelUnavailable) await put('useCases', { ...u, autoDraft: { ...u.autoDraft, attempts: Math.max(0, (u.autoDraft.attempts ?? 1) - 1) } }, u.ontologyId);
      else if ((u.autoDraft.attempts ?? 0) >= AUTO_DRAFT.maxAttempts) console.warn(`[auto-draft] gave up on use case ${u.id} after ${AUTO_DRAFT.maxAttempts} failed attempts`);
    }
  });
}
