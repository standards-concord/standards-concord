import type { ApprovalRule, GovernancePolicy, Membership, OntologyProject, OwnershipTransferView, Role, User, Vote } from '@concord/shared';
import { canCastVote, policyRoleLabel } from '@concord/shared';
import { addDays, clock, onOntologyClock } from '../clock.js';
import { get, HttpError, list, mustGet, put, transaction } from '../db.js';
import { newId } from '../ids.js';
import { reconcile as reconcileAutopilot } from './appChecks.js';
import { settledBallot } from './governance.js';
import { members, refuseSimulatedMember, removeMember, requireRole, rolesFor, setRoles } from './ontologies.js';
import { getUser, logActivity } from './users.js';

/**
 * Who owns an ontology: changing members' roles, leaving, and handing ownership over. Every check and its writes run
 * in one transaction, so two requests at once can't both pass a check that only one of them should: two owners
 * leaving together can't leave an ontology with nobody able to change its policy.
 *
 * A transfer the policy puts to the members or to oversight is kept as one record per ontology (so only one can be
 * open), decided on each vote, when members change, and by the governance tick (docs/features.md has the rules).
 */

const nameOf = async (userId: string) => (await getUser(userId))?.name ?? 'a former member';
const governanceLink = (ontologyId: string) => `/o/${ontologyId}/governance`;
const roleNames = (policy: GovernancePolicy, roles: Role[]) => new Intl.ListFormat('en-GB').format(roles.map((r) => policyRoleLabel(policy, r))) || 'no role';
const isOwner = (m: Pick<Membership, 'roles'>) => m.roles.includes('owner');

/* ------------------------------------------------------------------------ */
/* Members                                                                   */
/* ------------------------------------------------------------------------ */

/** Refuses to take ownership from the only owner: nobody could change the policy, or appoint an owner, after that. */
async function keepAnOwner(ontologyId: string, userId: string, actor: User) {
  for (const m of await members(ontologyId)) if (m.userId !== userId && isOwner(m) && (await getUser(m.userId))) return;
  throw new HttpError(
    409,
    actor.id === userId
      ? 'You are the only owner, so you can’t leave or give up ownership yet. Use Transfer ownership to hand it to someone else first.'
      : `${await nameOf(userId)} is the only owner. Use Transfer ownership to hand it to someone else first.`,
  );
}

/**
 * Oversight is meant to be independent of whoever runs the group, so, as with invitations, only someone who has it (or a
 * platform admin) gives it to others. The first one, in a group where nobody has it, is named by an owner, who can't name
 * themselves. An owner can take it away, or a group whose overseer has gone would be stuck; a steward can't.
 */
async function mayGrantOversight(ontologyId: string, actor: User, to: string): Promise<boolean> {
  if (actor.isPlatformAdmin) return true;
  const holders = (await members(ontologyId)).filter((m) => m.roles.includes('odi'));
  return holders.length ? holders.some((m) => m.userId === actor.id) : actor.id !== to && (await rolesFor(ontologyId, actor.id)).includes('owner');
}

const mayNotEnd = 'Only an owner, or whoever holds it, can take the oversight role away';

/** Sets a member's roles (or adds them). Only owners change an owner's roles, and a new owner needs what the policy asks for. */
export async function changeMemberRoles(ontologyId: string, actor: User, userId: string, roles: Role[]): Promise<Membership> { return transaction(async () => {
  await requireRole(ontologyId, actor, ['owner', 'steward'], 'manage members');
  const person = await getUser(userId);
  if (!person) throw new HttpError(404, 'No such user');
  await refuseSimulatedMember(await mustGet<OntologyProject>('ontologies', ontologyId), person, roles);
  const actorOwns = !!actor.isPlatformAdmin || (await rolesFor(ontologyId, actor.id)).includes('owner');
  const owned = (await rolesFor(ontologyId, userId)).includes('owner');
  const owns = roles.includes('owner');
  if (owned && !actorOwns) throw new HttpError(403, 'Only an owner can change an owner’s roles');
  if (owns && !owned) {
    if (!actorOwns) throw new HttpError(403, 'Only an owner can make someone an owner; use ownership transfer');
    const { ownership } = (await mustGet<OntologyProject>('ontologies', ontologyId)).governance;
    if (ownership.model === 'single') throw new HttpError(409, 'This ontology has a single owner. Use Transfer ownership to hand it over.');
    if (ownership.transfer !== 'owner-decides' && !actor.isPlatformAdmin)
      throw new HttpError(409, `${ownership.transfer === 'member-vote' ? 'Members vote on a new owner' : 'Oversight approves a new owner'} under this policy. Use Transfer ownership to propose them.`);
  }
  if (owned && !owns) await keepAnOwner(ontologyId, userId, actor);
  const held = await rolesFor(ontologyId, userId);
  if (roles.includes('odi') && !held.includes('odi') && !(await mayGrantOversight(ontologyId, actor, userId)))
    throw new HttpError(403, 'Only someone with oversight can give someone that role. While nobody has it, an owner can give it to someone else.');
  if (held.includes('odi') && !roles.includes('odi') && !actorOwns && actor.id !== userId) throw new HttpError(403, mayNotEnd);
  const m = await setRoles(ontologyId, userId, roles);
  if (owned !== owns) {
    const message = owns ? `made ${await nameOf(userId)} an owner` : actor.id === userId ? 'stepped down as an owner' : `removed ${await nameOf(userId)} as an owner`;
    await logActivity({ ontologyId, actorId: actor.id, type: 'ownership.changed', message, link: `${governanceLink(ontologyId)}#roles` });
  }
  const others = (rs: Role[]) => rs.filter((r) => r !== 'owner');
  if ([...others(held)].sort().join() !== [...others(m.roles)].sort().join()) {
    const { governance } = await mustGet<OntologyProject>('ontologies', ontologyId);
    const words = (rs: Role[]) => roleNames(governance, rs);
    const whose = actor.id === userId ? 'their own' : `${person.name}’s`;
    const message = held.length ? `changed ${whose} roles from ${words(held)} to ${words(m.roles)}` : `added ${person.name} as ${words(m.roles)}`;
    await logActivity({ ontologyId, actorId: actor.id, type: 'member.roles', message, link: `${governanceLink(ontologyId)}#roles` });
  }
  return m;
}); }

/** Removes a member, or lets someone leave: anyone may take themselves out, except the only owner. */
export async function leaveOrRemove(ontologyId: string, actor: User, userId: string): Promise<void> { return transaction(async () => {
  const leaving = actor.id === userId;
  if (!leaving) await requireRole(ontologyId, actor, ['owner', 'steward'], 'manage members');
  const member = (await members(ontologyId)).find((m) => m.userId === userId);
  // Already gone (a second click): nothing to do.
  if (!member) return;
  if (isOwner(member)) {
    if (!leaving && !actor.isPlatformAdmin && !(await rolesFor(ontologyId, actor.id)).includes('owner')) throw new HttpError(403, 'Only an owner can remove an owner');
    await keepAnOwner(ontologyId, userId, actor);
  }
  if (!leaving && member.roles.includes('odi') && !actor.isPlatformAdmin && !(await rolesFor(ontologyId, actor.id)).includes('owner')) throw new HttpError(403, mayNotEnd);
  await removeMember(ontologyId, userId);
  if (leaving) await logActivity({ ontologyId, actorId: actor.id, type: 'member.left', message: 'left the group', link: `${governanceLink(ontologyId)}#roles` });
  else if (isOwner(member)) await logActivity({ ontologyId, actorId: actor.id, type: 'ownership.changed', message: `removed ${await nameOf(userId)}, who was an owner`, link: `${governanceLink(ontologyId)}#roles` });
  else {
    const { governance } = await mustGet<OntologyProject>('ontologies', ontologyId);
    await logActivity({ ontologyId, actorId: actor.id, type: 'member.removed', message: `removed ${await nameOf(userId)} from the group (roles: ${roleNames(governance, member.roles)})`, link: `${governanceLink(ontologyId)}#roles` });
  }
}); }

/* ------------------------------------------------------------------------ */
/* Transfers                                                                 */
/* ------------------------------------------------------------------------ */

/** Kept in `kv`, one row an ontology (its latest transfer), all under one parent so the tick lists them in one read. */
const TRANSFERS = 'ownership-transfers';
type VoteRule = Pick<NonNullable<ApprovalRule['vote']>, 'voterRoles' | 'threshold' | 'quorum' | 'durationDays'>;
export interface OwnershipTransfer extends Pick<OwnershipTransferView, 'needs' | 'at' | 'closesAt' | 'status' | 'reason' | 'decidedAt'> {
  /** The row's own id, the same for every transfer of an ontology; `transferId` tells one from the next. */
  id: string;
  transferId: string;
  ontologyId: string;
  /** The owner who proposed it, and the member it would make an owner. */
  from: string;
  to: string;
  /** For a vote: the rule it opened with. A policy changed meanwhile doesn't move the goalposts. */
  rule?: VoteRule;
  /** Each person's latest vote. */
  votes: { userId: string; choice: Vote['choice']; at: string }[];
  decidedBy?: string;
}
const rowId = (ontologyId: string) => `ownership-transfer:${ontologyId}`;
const latest = async (ontologyId: string) => await get<OwnershipTransfer>('kv', rowId(ontologyId));
const save = async (t: OwnershipTransfer) => await put('kv', t, TRANSFERS);

/** How long oversight has to decide a transfer. */
export const OVERSIGHT_DAYS = 14;

/** Used when neither major releases nor major changes go to a vote: everyone with a working group role votes. */
export const DEFAULT_TRANSFER_VOTE: VoteRule = { voterRoles: ['owner', 'steward', 'editor', 'reviewer', 'member'], threshold: 0.5, quorum: 0.5, durationDays: 7 };

/** How members vote on a new owner: as they vote on major releases, or else major changes, or else the default. */
export function transferVoteRule(policy: GovernancePolicy): VoteRule {
  const v = policy.releases.major.vote ?? policy.changes.major.vote ?? DEFAULT_TRANSFER_VOTE;
  return { voterRoles: [...v.voterRoles], threshold: v.threshold, quorum: v.quorum, durationDays: Math.max(1, v.durationDays || 0) };
}

/** Members holding oversight who may decide a transfer: not the owner who proposed it, nor the person it is about. */
const overseers = (t: Pick<OwnershipTransfer, 'from' | 'to'>, ms: Membership[]) => ms.filter((m) => m.roles.includes('odi') && m.userId !== t.from && m.userId !== t.to);

/** The votes that count: one each, from people who hold a voting role now. */
export function tallyTransfer(t: Pick<OwnershipTransfer, 'rule' | 'votes'>, ms: Membership[]) {
  const rule = t.rule ?? DEFAULT_TRANSFER_VOTE;
  const eligible = new Set(ms.filter((m) => canCastVote(m.roles, rule.voterRoles)).map((m) => m.userId));
  const votes = t.votes.filter((v) => eligible.has(v.userId));
  const count = (c: Vote['choice']) => votes.filter((v) => v.choice === c).length;
  const [yes, no, abstain] = [count('yes'), count('no'), count('abstain')];
  return {
    eligible: eligible.size,
    cast: votes.length,
    yes,
    no,
    abstain,
    quorumMet: eligible.size > 0 && votes.length / eligible.size >= rule.quorum - 1e-9,
    thresholdMet: yes + no > 0 && yes / (yes + no) >= rule.threshold - 1e-9,
  };
}

/** What an open vote comes to now: closed at its deadline, once everyone has voted, or once its result is certain. */
export function transferVoteResult(t: Pick<OwnershipTransfer, 'rule' | 'votes' | 'closesAt'>, ms: Membership[], now: string): 'pass' | 'fail' | undefined {
  const v = tallyTransfer(t, ms);
  if (now >= t.closesAt || (v.eligible > 0 && v.cast >= v.eligible)) return v.quorumMet && v.thresholdMet ? 'pass' : 'fail';
  return settledBallot({ ...v, threshold: (t.rule ?? DEFAULT_TRANSFER_VOTE).threshold, oversightApproved: true });
}

/** Hands ownership over: in a group the new owner joins the others; a single owner gives way to them. */
async function handOver(ontologyId: string, to: string) {
  const { ownership } = (await mustGet<OntologyProject>('ontologies', ontologyId)).governance;
  await setRoles(ontologyId, to, [...(await rolesFor(ontologyId, to)), 'owner']);
  // Whoever holds ownership now, not just the caller: a platform admin can transfer without being an owner.
  if (ownership.model === 'single')
    for (const m of await members(ontologyId))
      if (m.userId !== to && isOwner(m)) {
        const kept = m.roles.filter((r) => r !== 'owner');
        await setRoles(ontologyId, m.userId, kept.length ? kept : ['member']);
      }
}

const ownerNow = async (ontologyId: string, to: string) =>
  `${await nameOf(to)} is now ${(await mustGet<OntologyProject>('ontologies', ontologyId)).governance.ownership.model === 'single' ? 'the owner' : 'an owner'}`;

/** Ends an open transfer, in the caller's transaction. */
async function close(t: OwnershipTransfer, status: Exclude<OwnershipTransfer['status'], 'open'>, reason: string, actorId?: string) {
  if (status === 'completed') await handOver(t.ontologyId, t.to);
  Object.assign(t, { status, reason, decidedAt: clock.iso(), decidedBy: actorId });
  await save(t);
  const message = status === 'completed' ? `${await ownerNow(t.ontologyId, t.to)}: ${reason}` : `the proposal to make ${await nameOf(t.to)} an owner ended: ${reason}`;
  await logActivity({ ontologyId: t.ontologyId, type: status === 'completed' ? 'ownership.transferred' : 'ownership.ended', message, link: governanceLink(t.ontologyId) });
}

/** Closes an open transfer if anything about it is decided now. In the caller's transaction. */
async function settle(t: OwnershipTransfer) {
  const ms = await members(t.ontologyId);
  const to = ms.find((m) => m.userId === t.to);
  const from = ms.find((m) => m.userId === t.from);
  if (!to) return close(t, 'cancelled', `${await nameOf(t.to)} is no longer in the group`);
  if (isOwner(to)) return close(t, 'cancelled', `${await nameOf(t.to)} is an owner already`);
  if (!from || !isOwner(from)) return close(t, 'cancelled', `${await nameOf(t.from)}, who proposed it, is no longer an owner`);
  const now = clock.iso();
  if (t.needs === 'odi-approval') {
    if (now >= t.closesAt) await close(t, 'expired', 'oversight did not decide in time');
    return;
  }
  const result = transferVoteResult(t, ms, now);
  if (!result) return;
  const v = tallyTransfer(t, ms);
  const count = `${v.yes} yes, ${v.no} no, ${v.cast} of ${v.eligible} voted`;
  if (result === 'pass') await close(t, 'completed', `members voted for it (${count})`);
  else await close(t, 'declined', v.thresholdMet && !v.quorumMet ? `too few members voted (${count}, ${Math.round((t.rule?.quorum ?? 0) * 100)}% needed)` : `the vote did not pass (${count})`);
}

/** Runs `fn` on the open transfer (settled first), then settles it again. Roles autopilot relies on are checked after. */
async function onOpen(ontologyId: string, transferId: string | undefined, fn?: (t: OwnershipTransfer) => Promise<void>): Promise<boolean> {
  const closed = await transaction(async () => {
    const t = await latest(ontologyId);
    if (fn && t?.transferId !== transferId) throw new HttpError(404, 'This ownership proposal is no longer open.');
    if (!t || t.status !== 'open') {
      if (fn) throw new HttpError(409, 'This ownership proposal has already been decided.');
      return undefined;
    }
    if (!(await get('ontologies', ontologyId))) return undefined;
    await settle(t);
    // Someone acting on a proposal that has just run out: it stays closed, and the page shows how it ended.
    if ((t as OwnershipTransfer).status === 'open' && fn) {
      await fn(t);
      if ((t as OwnershipTransfer).status === 'open') await settle(t);
    }
    return (t as OwnershipTransfer).status === 'open' ? undefined : t;
  });
  if (closed?.status === 'completed') await reconcileAutopilot(ontologyId);
  return !!closed;
}

/** After members change, and from the governance tick: ends a transfer whose vote, deadline or people have moved on. */
export const advanceOwnershipTransfer = (ontologyId: string): Promise<boolean> => onOntologyClock(ontologyId, () => onOpen(ontologyId, undefined));

/** The governance tick: every open transfer. One that fails is logged and tried again next time. */
export async function ownershipTick(): Promise<number> {
  let changed = 0;
  for (const t of (await list<OwnershipTransfer>('kv', TRANSFERS)).filter((x) => x.status === 'open')) {
    try {
      if (await advanceOwnershipTransfer(t.ontologyId)) changed++;
    } catch (err) {
      console.warn(`[ownership] ${t.ontologyId}: ${(err as Error).message}`);
    }
  }
  return changed;
}

/**
 * Hand ownership to another member, or open the vote or oversight approval the policy asks for. It is refused
 * where nobody could decide it, rather than left waiting for ever.
 */
export async function transferOwnership(ontologyId: string, user: User, toUserId: string) {
  // One that has already run its course mustn't stand in the way of a new one.
  await advanceOwnershipTransfer(ontologyId);
  const out = await transaction(async () => {
    const p = await mustGet<OntologyProject>('ontologies', ontologyId);
    await requireRole(p.id, user, ['owner'], 'transfer ownership');
    const person = await getUser(toUserId);
    if (!person) throw new HttpError(404, 'No such user');
    await refuseSimulatedMember(p, person, ['owner']);
    const ms = await members(p.id);
    const to = ms.find((m) => m.userId === toUserId);
    if (!to) throw new HttpError(409, `${await nameOf(toUserId)} is not in this group. Add them before you transfer ownership.`);
    if (isOwner(to)) throw new HttpError(409, `${await nameOf(toUserId)} is an owner already.`);
    const open = await latest(p.id);
    if (open?.status === 'open' && !user.isPlatformAdmin) throw new HttpError(409, `A proposal to make ${await nameOf(open.to)} an owner is already open. Decide or cancel it first.`);
    const needs = p.governance.ownership.transfer;
    if (needs === 'owner-decides' || user.isPlatformAdmin) {
      await handOver(p.id, toUserId);
      await logActivity({ ontologyId: p.id, actorId: user.id, type: 'ownership.transferred', message: `transferred ownership: ${await ownerNow(p.id, toUserId)}`, link: `${governanceLink(p.id)}#roles` });
      return { status: 'transferred' as const };
    }
    const at = clock.iso();
    const transferId = newId('xfer');
    const base = { id: rowId(p.id), transferId, ontologyId: p.id, from: user.id, to: toUserId, at, votes: [], status: 'open' as const };
    if (needs === 'odi-approval') {
      if (!overseers(base, ms).length)
        throw new HttpError(409, 'Oversight must approve a new owner, but nobody else in this group holds the oversight role. Give someone that role first, or change how ownership transfers in the policy.');
      await save({ ...base, needs, closesAt: addDays(at, OVERSIGHT_DAYS) });
      await logActivity({ ontologyId: p.id, actorId: user.id, type: 'ownership.proposed', message: `proposed ${await nameOf(toUserId)} as an owner; oversight has ${OVERSIGHT_DAYS} days to decide`, link: governanceLink(p.id) });
      return { status: 'awaiting-odi-approval' as const, voteId: transferId };
    }
    const rule = transferVoteRule(p.governance);
    if (!ms.some((m) => canCastVote(m.roles, rule.voterRoles)))
      throw new HttpError(409, `Members vote on a new owner, but nobody here holds a voting role (${rule.voterRoles.map((r) => policyRoleLabel(p.governance, r)).join(', ') || 'the policy names none'}). Give someone one first, or change how ownership transfers in the policy.`);
    await save({ ...base, needs, rule, closesAt: addDays(at, rule.durationDays) });
    await logActivity({ ontologyId: p.id, actorId: user.id, type: 'ownership.proposed', message: `proposed ${await nameOf(toUserId)} as an owner; members have ${rule.durationDays} day${rule.durationDays === 1 ? '' : 's'} to vote`, link: governanceLink(p.id) });
    return { status: 'vote-opened' as const, voteId: transferId };
  });
  if (out.status === 'transferred') {
    await advanceOwnershipTransfer(ontologyId);
    await reconcileAutopilot(ontologyId);
  }
  return out;
}

export async function voteOnTransfer(ontologyId: string, transferId: string, actor: User, choice: Vote['choice']) {
  await onOpen(ontologyId, transferId, async (t) => {
    if (t.needs !== 'member-vote') throw new HttpError(409, 'Oversight decides this proposal, not a vote.');
    const rule = t.rule ?? DEFAULT_TRANSFER_VOTE;
    if (!canCastVote(await rolesFor(ontologyId, actor.id), rule.voterRoles)) {
      const { governance } = await mustGet<OntologyProject>('ontologies', ontologyId);
      throw new HttpError(403, `Only ${rule.voterRoles.map((r) => policyRoleLabel(governance, r)).join(' / ')} can vote on this`);
    }
    t.votes = [...t.votes.filter((v) => v.userId !== actor.id), { userId: actor.id, choice, at: clock.iso() }];
    await save(t);
  });
}

export async function decideTransfer(ontologyId: string, transferId: string, actor: User, approve: boolean) {
  await onOpen(ontologyId, transferId, async (t) => {
    if (t.needs !== 'odi-approval') throw new HttpError(409, 'Members decide this proposal by vote.');
    if (!overseers(t, await members(ontologyId)).some((m) => m.userId === actor.id))
      throw new HttpError(403, 'Only someone with oversight, other than the two people it is about, can decide this');
    if (approve) await close(t, 'completed', `approved by ${actor.name} for oversight`, actor.id);
    else await close(t, 'declined', `declined by ${actor.name} for oversight`, actor.id);
  });
}

export async function cancelTransfer(ontologyId: string, transferId: string, actor: User) {
  await onOpen(ontologyId, transferId, async (t) => {
    if (t.from !== actor.id && !actor.isPlatformAdmin) throw new HttpError(403, 'Only the owner who proposed it can cancel it');
    await close(t, 'cancelled', `cancelled by ${actor.name}`, actor.id);
  });
}

/** The latest transfer the policy put to others, open or decided, as this viewer sees it. Counts only, not who voted how. */
export async function transferForViewer(ontologyId: string, viewer: User): Promise<OwnershipTransferView | null> {
  const t = await latest(ontologyId);
  if (!t) return null;
  const ms = await members(ontologyId);
  const roles = ms.find((m) => m.userId === viewer.id)?.roles ?? [];
  const open = t.status === 'open' && clock.iso() < t.closesAt;
  return {
    id: t.transferId,
    from: { id: t.from, name: await nameOf(t.from) },
    to: { id: t.to, name: await nameOf(t.to) },
    needs: t.needs,
    at: t.at,
    closesAt: t.closesAt,
    status: t.status,
    reason: t.reason,
    decidedAt: t.decidedAt,
    rule: t.rule,
    ...(t.needs === 'member-vote' && { tally: tallyTransfer(t, ms), myVote: t.votes.find((v) => v.userId === viewer.id)?.choice }),
    canVote: open && t.needs === 'member-vote' && canCastVote(roles, (t.rule ?? DEFAULT_TRANSFER_VOTE).voterRoles),
    canDecide: open && t.needs === 'odi-approval' && overseers(t, ms).some((m) => m.userId === viewer.id),
    canCancel: t.status === 'open' && (t.from === viewer.id || !!viewer.isPlatformAdmin),
  };
}
