import type { CallVote, ChangeRequest, ChangeRequestStatus, FacilitatorPrompt, Meeting, User } from '@concord/shared';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { HttpError } from '../db.js';
import { getCR, governanceFor } from './changeRequests.js';
import { emit, getMeeting, mutateMeeting, postPrompt, requireFacilitator } from './meetings.js';
import { crWithheld } from './useCases.js';

/**
 * Voting in a call (docs/call-votes.md). A facilitator puts one of the ontology's change requests to the call: the
 * call board shows it with how many have voted, and the call's chat gets its link. People vote on the change
 * request's page, signed in as themselves, so a vote in a call is the ontology's ordinary vote and counts exactly as
 * one cast later; nothing said or typed in the call is a vote. The vote opens and closes as the governance policy says.
 */

/** Change requests that can be put to a call: still being decided. */
const PUTTABLE: ChangeRequestStatus[] = ['review', 'voting'];

/** Puts a change request to the call; it replaces any put before. */
export async function putToCall(meetingId: string, changeRequestId: string, user: User): Promise<Meeting> {
  const m0 = await getMeeting(meetingId);
  await requireFacilitator(m0, user, 'put a change request to the call');
  if (m0.status !== 'live') throw new HttpError(409, 'The call isn’t on.');
  const cr = await getCR(changeRequestId).catch(() => undefined);
  if (!cr || cr.ontologyId !== m0.ontologyId) throw new HttpError(404, 'No such change request in this ontology');
  if (!PUTTABLE.includes(cr.status)) throw new HttpError(409, `Change request #${cr.number} isn’t being decided (it is ${cr.status}), so there is nothing to vote on.`);
  // The board is shared with everyone in the call, signed in or not: only a request anyone may see is shown on it.
  if (await crWithheld(cr, undefined)) throw new HttpError(409, `Change request #${cr.number} draws on something not everyone may see, so it can’t be shown in the call.`);
  const vote: CallVote = { changeRequestId: cr.id, number: cr.number, title: cr.title, by: user.name, at: clock.iso() };
  let prompt: number | undefined;
  const m = await mutateMeeting(meetingId, (x) => {
    if (x.status !== 'live') throw new HttpError(409, 'The call isn’t on.');
    const again = x.callVote?.changeRequestId === cr.id;
    x.callVote = vote;
    // Put again, it isn't announced again.
    if (again) return;
    // A point for the facilitator to raise, and in the chat when the call has chat posting on.
    const entry: FacilitatorPrompt = { at: clock.iso(), text: chatNote(x, vote), posted: false, callVote: cr.id };
    prompt = x.facilitatorPrompts.push(entry) - 1;
  });
  emit(m, { type: 'meeting', meeting: m });
  if (prompt !== undefined && m.postPromptsToChat && (m.source === 'simulation' || m.chatModeAnnounced)) await postPrompt(meetingId, prompt, { quiet: true }).catch(() => undefined);
  return getMeeting(meetingId);
}

/** Takes it off the call board (the vote itself goes on as the policy says). */
export async function takeFromCall(meetingId: string, user: User): Promise<Meeting> {
  await requireFacilitator(await getMeeting(meetingId), user, 'take the vote off the call board in');
  const m = await mutateMeeting(meetingId, (x) => void delete x.callVote);
  emit(m, { type: 'meeting', meeting: m });
  return m;
}

/** The link the call gets. Meet's chat takes 500 characters. */
function chatNote(m: Meeting, v: CallVote) {
  const tail = `: sign in and vote at ${config.webUrl}/o/${m.ontologyId}/changes/${v.changeRequestId}. Votes said in the call or typed here don’t count.`;
  const head = `Vote on change request #${v.number} “${v.title}”`;
  return `${head.length + tail.length > 500 ? `${Array.from(head).slice(0, 500 - tail.length - 2).join('')}…”` : head}${tail}`;
}

/** The change request, if it may still be shown in a call of this ontology: there, and withheld from nobody. */
export async function showable(id: string, ontologyId: string): Promise<ChangeRequest | undefined> {
  try {
    const cr = await getCR(id);
    return cr.ontologyId === ontologyId && !(await crWithheld(cr, undefined)) ? cr : undefined;
  } catch (err) {
    if (!(err instanceof HttpError && err.status === 404)) console.warn(`[call-vote] ${id}: ${(err as Error).message}`);
    return undefined;
  }
}

/**
 * The call with its vote as it stands: the request's status, and while its vote is open how many of those who may
 * vote have. Counts only. Shown only while the call is on; a request since withheld, moved or gone isn't shown, and
 * the call's note of it is blanked (the note is kept, so the points keep their places).
 */
export async function withVote<T extends Pick<Meeting, 'callVote' | 'facilitatorPrompts' | 'ontologyId' | 'status'>>(m: T): Promise<T> {
  const put = [...new Set(m.facilitatorPrompts.flatMap((p) => (p.callVote ? [p.callVote] : [])))];
  if (!m.callVote && !put.length) return m;
  const shown = new Map<string, ChangeRequest>();
  for (const id of new Set([...put, ...(m.callVote ? [m.callVote.changeRequestId] : [])])) {
    const cr = await showable(id, m.ontologyId);
    if (cr) shown.set(id, cr);
  }
  const prompts = put.every((id) => shown.has(id))
    ? m.facilitatorPrompts
    : m.facilitatorPrompts.map((p) => (p.callVote && !shown.has(p.callVote) ? { ...p, text: 'A change request was put to the call for a vote. It is no longer shown here.' } : p));
  const { callVote: _v, ...rest } = m;
  const cr = m.callVote && m.status === 'live' ? shown.get(m.callVote.changeRequestId) : undefined;
  if (!m.callVote || !cr) return { ...rest, facilitatorPrompts: prompts } as T;
  const base: CallVote = { changeRequestId: cr.id, number: cr.number, title: cr.title, by: m.callVote.by, at: m.callVote.at, status: cr.status };
  if (cr.status !== 'voting') return { ...m, facilitatorPrompts: prompts, callVote: base };
  const g = (await governanceFor(cr)).vote;
  return { ...m, facilitatorPrompts: prompts, callVote: { ...base, open: !!g?.open, cast: g?.cast ?? 0, eligible: g?.eligible ?? 0, ...(g?.closesAt ? { closesAt: g.closesAt } : {}) } };
}
