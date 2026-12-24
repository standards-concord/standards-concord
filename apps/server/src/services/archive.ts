import type { ChangeRequest, Meeting, OntologyProject, Release, User } from '@concord/shared';
import { clock } from '../clock.js';
import { type Collection, get, HttpError, list, transaction } from '../db.js';
import { botActive } from './meetings.js';
import { findProject, getProject, refuseArchived, requireRole, updateProject } from './ontologies.js';
import { logActivity } from './users.js';

/**
 * Archiving sets an ontology aside: every page, version and record stays readable at its address, and nothing new is
 * accepted until an owner restores it. Nothing is deleted, so published addresses keep working.
 */
const UNDER_WAY = ['triage', 'review', 'needs-work', 'voting', 'approved'];

export async function archiveOntology(id: string, actor: User): Promise<OntologyProject> { return transaction(async () => {
  await requireRole(id, actor, ['owner'], 'archive this ontology');
  const p = await getProject(id);
  if (p.archivedAt) return p;
  if (p.demo) throw new HttpError(409, 'Everyone trying Concord shares the demo ontology, so it can’t be archived.');
  // Left open, a vote or a call for consensus would close while nobody could answer it.
  const changes = (await list<ChangeRequest>('changeRequests', id)).filter((c) => UNDER_WAY.includes(c.status)).length;
  if (changes) throw new HttpError(409, `${changes === 1 ? 'A change request is' : `${changes} change requests are`} still being decided. Finish or withdraw ${changes === 1 ? 'it' : 'them'} first.`);
  if ((await list<Release>('releases', id)).some((r) => r.status === 'voting')) throw new HttpError(409, 'A release is being voted on. Wait for the vote to close, then archive.');
  // Calls still to come lose their bot by themselves (services/meetBot.ts).
  if ((await list<Meeting>('meetings', id)).some((m) => m.status === 'live' && botActive(m))) throw new HttpError(409, 'Concord’s bot is in a meeting for this ontology. End the meeting first.');
  const saved = await updateProject({ ...p, archivedAt: clock.iso() });
  await logActivity({ ontologyId: id, actorId: actor.id, type: 'ontology.updated', message: 'archived this ontology', link: `/o/${id}` });
  return saved;
}); }

export async function restoreOntology(id: string, actor: User): Promise<OntologyProject> { return transaction(async () => {
  await requireRole(id, actor, ['owner'], 'restore this ontology');
  const { archivedAt, ...p } = await getProject(id);
  if (!archivedAt) return p;
  const saved = await updateProject(p);
  await logActivity({ ontologyId: id, actorId: actor.id, type: 'ontology.updated', message: 'restored this ontology from the archive', link: `/o/${id}` });
  return saved;
}); }

/**
 * What an archived ontology still takes: being restored, questions about what is there, someone leaving it or taking
 * it on, and people taking back what they said or switching off access they gave.
 */
const STILL_ALLOWED = [
  /^(POST|DELETE) \/ontologies\/[^/]+\/archive$/,
  /^POST \/ontologies\/[^/]+\/(sparql|query-chat)$/,
  /^DELETE \/ontologies\/[^/]+\/(members|invites)\/[^/]+$/,
  /^(POST|DELETE) \/ontologies\/[^/]+\/ownership-transfer(\/.*)?$/,
  /^POST \/use-cases\/[^/]+\/(withdraw|withdraw-words|visibility)$/,
  /^POST \/use-cases\/[^/]+\/anonymise\/decline$/,
  /^(PATCH|DELETE) \/meetings\/[^/]+$/,
  /^POST \/meetings\/[^/]+\/change-preview$/,
  /^POST \/meetings\/[^/]+\/(end|bot\/dismiss)$/,
  /^POST \/change-requests\/[^/]+\/(withdraw|seen)$/,
];
const HOLDS: Record<string, Collection> = { 'change-requests': 'changeRequests', releases: 'releases', 'use-cases': 'useCases', interviews: 'interviews', meetings: 'meetings' };

/** Refuses a write to an archived ontology, or to anything that belongs to one, by its address in the API. */
export async function refuseWriteToArchived(method: string, path: string) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return;
  // As the router reads it: whatever the case of the address, and with its ids decoded.
  let parts: string[];
  try {
    parts = path.split('/').map(decodeURIComponent);
  } catch {
    throw new HttpError(400, 'That address isn’t valid');
  }
  const what = parts[1]?.toLowerCase();
  const id = parts[2];
  if (!id || STILL_ALLOWED.some((re) => re.test(`${method} ${path.replace(/\/$/, '')}`))) return;
  if (what === 'ontologies') {
    const p = await findProject(id);
    return p && refuseArchived(p.id);
  }
  const owner = HOLDS[what] && (await get<{ id: string; ontologyId: string }>(HOLDS[what], id));
  if (owner) await refuseArchived(owner.ontologyId);
}
