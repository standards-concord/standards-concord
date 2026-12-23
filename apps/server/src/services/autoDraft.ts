import type { OntologyProject, UseCase } from '@concord/shared';
import { clock, nowFor, onOntologyClock } from '../clock.js';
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
 * - a use case is tried at most `maxAttempts` times, and never once something has been drafted from it, by hand or by
 *   this. When the model gave nothing usable (down, out of budget, or it refused or returned bad output: llm.json doesn't
 *   say which) nothing is stored and the attempt is given back, but only `maxGiveBacks` times per use case, so one the
 *   model always refuses is given up on. A batch of several that fails costs its use cases nothing, and each is then
 *   drafted on its own, so one the model can't draft from never holds back the others;
 * - one ontology per tick, so a model call never holds up the rest of the scheduled work for long;
 * - only use cases that became ready since the setting was last turned on (automation.autoDraftChangesSince).
 * All times are on the governance clock, so the demo's fast-forward moves them too.
 */
export const AUTO_DRAFT = { quietMs: 10 * 60_000, maxWaitMs: 60 * 60_000, perDay: 3, batch: 5, maxAttempts: 2, claimMs: 30 * 60_000, maxGiveBacks: 3 };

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
  const due: { p: OntologyProject; queue: Queued[]; now: number; waited: number }[] = [];
  for (const p of await list<OntologyProject>('ontologies')) {
    if (p.archivedAt || !p.governance?.automation?.autoDraftChanges) continue;
    const now = nowFor(p.id).getTime();
    const queue = (await list<UseCase>('useCases', p.id)).filter((u) => waiting(u, now, p.governance.automation.autoDraftChangesSince));
    if (!queue.length) continue;
    const times = queue.map((u) => Date.parse(u.autoDraft.queuedAt));
    // Still arriving: wait, so they are drafted together.
    if (now - Math.max(...times) < AUTO_DRAFT.quietMs && now - Math.min(...times) < AUTO_DRAFT.maxWaitMs) continue;
    if (recentAttempts(await get<AutoDraftLog>('kv', logId(p.id)), now).length >= AUTO_DRAFT.perDay) continue;
    due.push({ p, queue: queue.sort((a, b) => a.autoDraft.queuedAt.localeCompare(b.autoDraft.queuedAt)), now, waited: now - Math.min(...times) });
  }
  const next = due.sort((a, b) => b.waited - a.waited)[0];
  if (!next) return 0;
  // After a batch failed, its use cases go one at a time (see afterFailure).
  const [oldest] = next.queue;
  const batch = oldest.autoDraft.alone ? [oldest] : next.queue.filter((u) => !u.autoDraft.alone).slice(0, AUTO_DRAFT.batch);
  try {
    return (await onOntologyClock(next.p.id, () => draftFor(next.p.id, batch, next.now))) ? 1 : 0;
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
    try {
      await afterFailure(claim.ids, at, err instanceof ModelUnavailableError);
    } catch (bookkeeping) {
      console.warn(`[auto-draft] couldn't record a failed attempt: ${(bookkeeping as Error).message}`);
    }
    throw err;
  }
}

/**
 * A failed attempt. A batch of several is not charged to its use cases; they are drafted one at a time from then on.
 * For one on its own: when the model gave nothing usable, the attempt is given back to the use cases, at most
 * `maxGiveBacks` times each (the daily cap still bounds how often that happens): an outage passes, but a refusal or bad
 * output for these use cases would come back every time. A use case that has now used its last attempt is logged.
 */
async function afterFailure(ids: string[], claimedAt: string, modelUnavailable: boolean) {
  await transaction(async () => {
    for (const id of ids) {
      const u = await get<UseCase>('useCases', id);
      if (!u?.autoDraft || u.autoDraft.claimedAt !== claimedAt) continue;
      // Which of several failed isn't known: none is charged, and each is tried on its own next.
      if (ids.length > 1) {
        await put('useCases', { ...u, autoDraft: { ...u.autoDraft, attempts: Math.max(0, (u.autoDraft.attempts ?? 1) - 1), alone: true } }, u.ontologyId);
        continue;
      }
      const givenBack = u.autoDraft.givenBack ?? 0;
      if (modelUnavailable && givenBack < AUTO_DRAFT.maxGiveBacks)
        await put('useCases', { ...u, autoDraft: { ...u.autoDraft, attempts: Math.max(0, (u.autoDraft.attempts ?? 1) - 1), givenBack: givenBack + 1 } }, u.ontologyId);
      else if ((u.autoDraft.attempts ?? 0) >= AUTO_DRAFT.maxAttempts) console.warn(`[auto-draft] gave up on use case ${u.id} after ${AUTO_DRAFT.maxAttempts} failed attempts`);
    }
  });
}
