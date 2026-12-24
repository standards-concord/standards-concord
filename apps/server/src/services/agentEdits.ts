import { createHash } from 'node:crypto';
import { applyChangeOps, ChangeOpError, compactIRI, withDeclaredLevel } from '@concord/core';
import type { ChangeOp } from '@concord/core/types';
import type { ChangeRequest, OntologyProject, User } from '@concord/shared';
import { onOntologyClock } from '../clock.js';
import { HttpError } from '../db.js';
import { agentDrafted } from './aiDisclosure.js';
import { withTriageBudget } from './budget.js';
import { asOps, nameOp, shapeProblems } from './changeOpSchema.js';
import { checkEditCount, createChangeRequest, getCR, preview, submit, updateOps } from './changeRequests.js';
import { ensureContributor, getProject, mayTakePart, refuseArchived } from './ontologies.js';
import { ontologyStore } from './ontologyStore.js';
import { versionWith } from './releases.js';

/**
 * Exact change operations from a connected agent (the MCP tools propose_exact_change and revise_change). They become a
 * change request like any other, through the same functions, so the same roles, checks, budget and governance apply.
 * What is added here: every operation is checked before anything is saved, a dry run, and revising the agent's own
 * open requests without overwriting anyone's newer edits.
 */

/** An operation and how to name it in an error, by where whoever sent it can find it. */
interface Numbered { op: unknown; where: string }

const MAX_PROBLEMS = 20;

const sent = (ops: readonly unknown[]): Numbered[] => ops.map((op, i) => ({ op, where: `Operation ${i + 1} of the ${ops.length} you sent (${nameOp(op)})` }));

/** Refuses operations whose shape is wrong, naming every one of them (up to a point). */
function checkShapes(ops: Numbered[]): void {
  const problems = ops.flatMap(({ op, where }) => {
    const found = shapeProblems(op);
    return found.length ? [`${where}: ${found.join('; ')}.`] : [];
  });
  if (!problems.length) return;
  const more = problems.length - MAX_PROBLEMS;
  throw new HttpError(422, `Nothing was saved. Call get_change_operations for the exact fields.\n${problems.slice(0, MAX_PROBLEMS).join('\n')}${more > 0 ? `\n…and ${more} more.` : ''}`);
}

/** Refuses operations that can't be applied, in order, to the working draft as it is now. */
async function checkApply(project: OntologyProject, user: User, ops: Numbered[]): Promise<void> {
  try {
    applyChangeOps(await ontologyStore.working(project), asOps(ops.map((o) => o.op)), { author: user.name });
  } catch (err) {
    if (!(err instanceof ChangeOpError)) throw err;
    throw new HttpError(422, `Nothing was saved. ${ops[err.opIndex].where} can't be applied: ${err.message.replace(/^op #\d+: /, '')}.`);
  }
}

/** Identifies what a request says (title, reason and edits), so a revision made from an older copy is refused. */
export const contentVersion = (cr: Pick<ChangeRequest, 'editsVersion' | 'title' | 'description' | 'ops'>) =>
  createHash('sha256').update(JSON.stringify([cr.editsVersion ?? 1, cr.title, cr.description, cr.ops])).digest('base64url').slice(0, 16);

const MOST_TERMS = 200;
const some = <T>(xs: T[], most: number, what: string) => (xs.length > most ? { [what]: xs.slice(0, most), [`${what}NotShown`]: xs.length - most } : { [what]: xs });

/** What the operations would do, worked out as saving them would, and nothing saved. */
async function dryRun(project: OntologyProject, user: User, ops: ChangeOp[], cr?: ChangeRequest) {
  const p = await preview(project, ops, cr?.tests, user);
  const c = (iri: string) => compactIRI(iri, p.after.prefixes);
  const { level, reasons } = withDeclaredLevel(p.classification, cr?.declaredLevel);
  const v = p.validation;
  return {
    dryRun: true,
    saved: false,
    operations: ops.length,
    level,
    reasons: reasons.map((r) => `[${r.level}] ${r.message}`).slice(0, MOST_TERMS),
    currentVersion: project.currentVersion,
    nextVersionAtLeast: await versionWith(project, level),
    diff: {
      addedStatements: p.diff.addedTriples,
      removedStatements: p.diff.removedTriples,
      ...some(p.diff.terms.map((t) => ({ change: t.change, term: c(t.iri), kind: t.kind, label: t.label, ...(t.details.length ? { details: t.details } : {}) })), MOST_TERMS, 'terms'),
    },
    warnings: p.warnings.slice(0, MOST_TERMS),
    checks: {
      passed: v.passed,
      reasoner: v.reasoner.available ? (v.reasoner.consistent ? 'consistent' : 'inconsistent') : 'no verdict',
      unsatisfiable: v.reasoner.unsatisfiable.map(c),
      errors: [...v.lint.filter((i) => i.severity === 'error').map((i) => i.message), ...(v.processFailures ?? [])],
      warnings: [...new Set(v.lint.filter((i) => i.severity === 'warning').map((i) => i.message))].slice(0, 50),
    },
  };
}
export type DryRun = Awaited<ReturnType<typeof dryRun>>;

export interface ExactProposal {
  title: string;
  description: string;
  operations: unknown[];
  submit: boolean;
  dryRun: boolean;
}

/** Opens a change request with exactly these operations, as a draft or straight into review, or says what it would do. */
export async function proposeExactChange(project: OntologyProject, user: User, agentName: string, input: ExactProposal): Promise<{ dryRun: DryRun } | { cr: ChangeRequest }> {
  await refuseArchived(project.id);
  await mayTakePart(project, user);
  if (!input.operations.length) throw new HttpError(422, 'Nothing was saved. Send at least one operation.');
  checkEditCount(input.operations);
  const ops = sent(input.operations);
  checkShapes(ops);
  return withTriageBudget(user, async () => {
    await checkApply(project, user, ops);
    if (input.dryRun) return { dryRun: await dryRun(project, user, asOps(input.operations)) };
    await ensureContributor(project, user);
    return {
      cr: await createChangeRequest(project, user, {
        title: input.title, description: input.description, kind: 'feature', origin: { type: 'agent', agentName },
        ops: asOps(input.operations), aiDrafting: agentDrafted(), submit: input.submit,
      }),
    };
  });
}

export interface ExactRevision {
  /** contentVersion of the copy the revision was made from. */
  version: string;
  title?: string;
  description?: string;
  /** Added after the operations that are kept. */
  operations?: unknown[];
  /** Positions (from 1) of operations to drop first, or all of them. */
  remove?: number[] | 'all';
  submit: boolean;
  dryRun: boolean;
}

/** An agent revises requests an agent made for the same person: not a person's own, nor anyone else's, whatever their role. */
function requireOwn(cr: ChangeRequest, user: User) {
  if (cr.authorId !== user.id || cr.origin.type !== 'agent') throw new HttpError(403, `Change request #${cr.number} wasn’t made by an agent for you, so an agent can’t revise it. Comment on it in Concord, or propose a change of your own.`);
}

function requireVersion(cr: ChangeRequest, version: string) {
  if (contentVersion(cr) !== version)
    throw new HttpError(409, `Nothing was saved: change request #${cr.number} has changed since the version you sent. Call get_change_request with operations: true, look at what it says now, and try again with the version it gives.`);
}

/** Adds to, trims or rewords an agent's own open change request, and can send it for review. */
export async function reviseExactChange(id: string, user: User, agentName: string, input: ExactRevision): Promise<{ dryRun: DryRun } | { cr: ChangeRequest }> {
  const cr = await getCR(id);
  requireOwn(cr, user);
  return onOntologyClock(cr.ontologyId, async () => {
    const project = await getProject(cr.ontologyId);
    await refuseArchived(project.id);
    await mayTakePart(project, user);
    if (['merged', 'released', 'rejected', 'withdrawn'].includes(cr.status)) throw new HttpError(409, `Change request #${cr.number} is ${cr.status}, so it can’t be revised. Propose a new change instead.`);
    requireVersion(cr, input.version);

    const added = input.operations ?? [];
    const outside = Array.isArray(input.remove) ? input.remove.filter((n) => !Number.isInteger(n) || n < 1 || n > cr.ops.length) : [];
    if (outside.length) throw new HttpError(422, `Nothing was saved. This change request has ${cr.ops.length} operations, numbered from 1, so there is no ${outside.slice(0, 5).join(', ')} to remove.`);
    const drop = new Set(input.remove === 'all' ? cr.ops.map((_, i) => i + 1) : input.remove);
    const kept = cr.ops.flatMap((op, i): Numbered[] => (drop.has(i + 1) ? [] : [{ op, where: `Operation ${i + 1} already in the change request (${nameOp(op)})` }]));
    const newOps = sent(added);
    const all = [...kept, ...newOps];
    const ops = asOps(all.map((o) => o.op));
    const editsChange = !!(added.length || drop.size);
    if (!editsChange && !input.dryRun && input.title === undefined && input.description === undefined && !input.submit)
      throw new HttpError(422, 'Nothing to do: send operations to add, remove, title, description or submit.');
    if (!ops.length && (input.submit || cr.status !== 'draft')) throw new HttpError(422, 'Nothing was saved: the change request would have no operations left. Withdraw it in Concord if it isn’t wanted.');
    checkEditCount(ops);
    checkShapes(newOps);

    return withTriageBudget(user, async () => {
      if (editsChange || input.dryRun) await checkApply(project, user, all);
      if (input.dryRun) return { dryRun: await dryRun(project, user, ops, cr) };
      let now = cr;
      let saved = false;
      if (editsChange || input.title !== undefined || input.description !== undefined) {
        now = await updateOps(cr, user, { title: input.title, description: input.description, ...(editsChange ? { ops } : {}) }, {
          ai: agentDrafted(),
          ...(editsChange ? { note: `The agent ${agentName.slice(0, 80)} revised this: ${[added.length && `added ${added.length}`, drop.size && `removed ${drop.size}`].filter(Boolean).join(' and ')} edit${added.length + drop.size === 1 ? '' : 's'}.` } : {}),
          // Again, on the copy it is saved over: someone may have edited it while this was being checked.
          check: async (c) => {
            await refuseArchived(c.ontologyId);
            requireOwn(c, user);
            requireVersion(c, input.version);
          },
        });
        saved = true;
      }
      if (input.submit && ['draft', 'needs-work'].includes(now.status)) {
        try {
          now = await submit(now, user);
        } catch (e) {
          if (!saved) throw e;
          const kept = await getCR(id);
          throw new HttpError(e instanceof HttpError ? e.status : 500, `The changes were saved, and change request #${kept.number} is now at version ${contentVersion(kept)}, but it could not be submitted: ${e instanceof HttpError ? e.message : 'something went wrong'}`);
        }
      }
      return { cr: now };
    });
  });
}
