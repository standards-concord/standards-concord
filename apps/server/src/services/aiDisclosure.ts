import { createHash } from 'node:crypto';
import type { AiDisclosure, AiDrafting, ChangeRequest, ReleaseAiUse } from '@concord/shared';
import { clock } from '../clock.js';
import { llm } from '../llm/provider.js';

/**
 * Recording where a model drafted a change request's edits, and saying so when the change merges and when it is
 * released. People reading a standard should be able to tell which parts were drafted with AI and whether
 * someone other than the author checked them.
 */

/** A short, stable identifier for a system prompt: no prompt text is stored. */
export const promptHash = (system: string) => createHash('sha256').update(system).digest('hex').slice(0, 12);

/** What to record when a model (or the offline stand-in) drafted edits for `task`. */
export function drafted(task: string, simulated: boolean, system: string): AiDrafting {
  const model = simulated ? 'simulated' : llm.model;
  return { model, models: [model], ...(simulated ? { simulated: true as const } : {}), tasks: [task], promptHashes: [promptHash(system)], at: clock.iso() };
}

/**
 * What to record when a connected agent sent the exact edits itself. Concord can't know which model it runs, and the
 * name an agent gives itself is only a claim, so releases (which are public) say "connected agent"; the change
 * request's origin and history name it.
 */
export function agentDrafted(): AiDrafting {
  return { model: 'connected agent', models: ['connected agent'], tasks: ['agent-edits'], promptHashes: ['none'], at: clock.iso() };
}

/** Adds another AI pass (a revision) to what was recorded. A real model after the stand-in is no longer simulated. */
export function addPass(previous: AiDrafting | undefined, next: AiDrafting): AiDrafting {
  if (!previous) return next;
  const simulated = previous.simulated && next.simulated;
  return {
    ...previous,
    model: next.simulated ? previous.model : next.model,
    // Every drafter is kept, so a release lists each model (and the stand-in) that drafted any pass.
    models: [...new Set([...(previous.models ?? [previous.model]), ...(next.models ?? [next.model])])],
    ...(simulated ? { simulated: true as const } : { simulated: undefined }),
    tasks: [...previous.tasks, ...next.tasks],
    promptHashes: [...(previous.promptHashes ?? []), ...(next.promptHashes ?? [])],
  };
}

/** A person replaced AI-drafted edits with their own: recorded, never hidden. */
export function editedByPerson(previous: AiDrafting | undefined, userId: string): AiDrafting | undefined {
  if (!previous || previous.editedBy?.includes(userId)) return previous;
  return { ...previous, editedBy: [...(previous.editedBy ?? []), userId] };
}

/**
 * How AI was used for a change merged now. `ownSay` is how many people other than its writers approved it or
 * voted for it themselves (not through autopilot).
 */
export function disclosureAtMerge(cr: Pick<ChangeRequest, 'aiDrafting'>, ownSay: number): AiDisclosure {
  if (!cr.aiDrafting) return 'none';
  return ownSay > 0 ? 'ai-reviewed' : 'ai-unreviewed';
}

/** How AI was used across a release's changes. */
export function releaseAiUse(crs: Pick<ChangeRequest, 'aiDrafting' | 'aiDisclosure'>[]): ReleaseAiUse {
  const use: ReleaseAiUse = { none: 0, reviewed: 0, unreviewed: 0, unknown: 0, models: [] };
  for (const cr of crs) {
    if (cr.aiDisclosure === 'none') use.none++;
    else if (cr.aiDisclosure === 'ai-reviewed') use.reviewed++;
    else if (cr.aiDisclosure === 'ai-unreviewed') use.unreviewed++;
    else use.unknown++;
    for (const m of cr.aiDrafting ? cr.aiDrafting.models ?? [cr.aiDrafting.model] : []) if (!use.models.includes(m)) use.models.push(m);
  }
  use.models.sort();
  return use;
}
