import type { OntologyProject, UseCase } from '@concord/shared';
import { clock } from '../clock.js';
import { get, list, put, transaction } from '../db.js';
import { concordDrafter } from './users.js';
import { readyToDraft, synthesise } from './useCases.js';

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
 *   included, so a model that keeps failing costs no more than one that works;
 * - a use case is tried at most `maxAttempts` times, and never once something has been drafted from it.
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

/** Waiting, still ready, not given up on, and not being drafted from by another run right now. */
const waiting = (u: UseCase | undefined, now: number): u is UseCase & { autoDraft: NonNullable<UseCase['autoDraft']> } =>
  !!u?.autoDraft &&
  readyToDraft(u) &&
  (u.autoDraft.attempts ?? 0) < AUTO_DRAFT.maxAttempts &&
  !(u.autoDraft.claimedAt && now - Date.parse(u.autoDraft.claimedAt) < AUTO_DRAFT.claimMs);

/** Periodic: one draft per ontology that asks for it, when its waiting use cases have settled. Returns how many were drafted. */
export async function autoDraftTick(): Promise<number> {
  let drafted = 0;
  for (const p of await list<OntologyProject>('ontologies')) {
    if (!p.governance?.automation?.autoDraftChanges) continue;
    try {
      if (await draftFor(p)) drafted++;
    } catch (err) {
      // Logged and left: the attempt already counts against the use cases and the daily cap.
      console.warn(`[auto-draft] ${p.slug}: ${(err as Error).message}`);
    }
  }
  return drafted;
}

async function draftFor(p: OntologyProject): Promise<boolean> {
  const now = clock.now().getTime();
  const queue = (await list<UseCase>('useCases', p.id)).filter((u) => waiting(u, now));
  if (!queue.length) return false;
  const times = queue.map((u) => Date.parse(u.autoDraft.queuedAt));
  // Still arriving: wait, so they are drafted together.
  if (now - Math.max(...times) < AUTO_DRAFT.quietMs && now - Math.min(...times) < AUTO_DRAFT.maxWaitMs) return false;
  if (recentAttempts(await get<AutoDraftLog>('kv', logId(p.id)), now).length >= AUTO_DRAFT.perDay) return false;
  const batch = queue.sort((a, b) => a.autoDraft.queuedAt.localeCompare(b.autoDraft.queuedAt)).slice(0, AUTO_DRAFT.batch);
  // Claimed in one transaction with the daily count, on the use cases as stored now: two runs at once (a lease that
  // lapsed) can't both draft from them, and the attempt counts whether or not the model then succeeds.
  const at = clock.iso();
  const claimed = await transaction(async () => {
    const log = await get<AutoDraftLog>('kv', logId(p.id));
    const recent = recentAttempts(log, now);
    if (recent.length >= AUTO_DRAFT.perDay) return [];
    const fresh = (await Promise.all(batch.map((u) => get<UseCase>('useCases', u.id)))).filter((u) => waiting(u, now));
    if (!fresh.length) return [];
    for (const u of fresh) await put('useCases', { ...u, autoDraft: { ...u.autoDraft, claimedAt: at, attempts: (u.autoDraft.attempts ?? 0) + 1 } }, u.ontologyId);
    await put<AutoDraftLog>('kv', { id: logId(p.id), at: [...recent, at] });
    return fresh.map((u) => u.id);
  });
  if (!claimed.length) return false;
  // The policy may have been turned off meanwhile: read it again before spending anything.
  const project = await get<OntologyProject>('ontologies', p.id);
  if (!project?.governance?.automation?.autoDraftChanges) return false;
  await synthesise(project, await concordDrafter(), claimed, { automatic: true });
  return true;
}
