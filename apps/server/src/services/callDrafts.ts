import { compactIRI } from '@concord/core';
import type { CallDraft, FacilitatorPrompt, Meeting, User } from '@concord/shared';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { HttpError } from '../db.js';
import { newId, newToken } from '../ids.js';
import { CHANGE_DRAFTER } from '../llm/prompts.js';
import { drafted } from './aiDisclosure.js';
import { withTriageBudget } from './budget.js';
import { background } from './botLifecycle.js';
import { createChangeRequest, draftFromNaturalLanguage } from './changeRequests.js';
import { emit, getMeeting, mutateMeeting, postPrompt, requireFacilitator } from './meetings.js';
import { getProject } from './ontologies.js';
import { ontologyStore } from './ontologyStore.js';
import { describeOp } from './proposals.js';

/**
 * Proposing changes from inside a call (docs/call-drafts.md). Anyone in the call can ask Concord to draft a change,
 * by saying “Concord, propose that…” or typing it on the call's page, and to revise it (“Concord, make the definition
 * shorter”). The draft shows on the call board and the call's page. Only a signed-in facilitator turns it into a
 * change request, with one click: Concord can't tell from a voice who is speaking, so nothing said opens one.
 */

/** The most drafts one call keeps; asks past it are refused (typed) or not heard (spoken). */
export const MAX_DRAFTS = 20;
/** How long a run may take to open a draft as a change request before another may try. */
const OPEN_CLAIM_MS = 2 * 60_000;
const held = (c?: { until: number }) => !!c && c.until > Date.now();

/* What was said ------------------------------------------------------------------------------------------------ */

// Captions often spell the name “Concorde”, and may lose the comma after it.
const NAME = String.raw`\bconcorde?\b[,:.!]?\s*(?:please\s+|can you\s+|could you\s+|would you\s+)?`;
const PROPOSE = new RegExp(`${NAME}(?:propose|draft|suggest)\\s+(?:a change\\s+)?(?:that\\s+|to\\s+)?(?:we\\s+)?(?:please\\s+)?(.{6,})`, 'i');
const REVISE = new RegExp(`${NAME}((?:make|change|revise|rename|shorten|reword|edit|update|drop|remove|also)\\b.{3,})`, 'i');

/** What a line of the call asks of Concord's drafting, if anything. */
export function callAsk(text: string): { kind: 'propose' | 'revise'; text: string } | undefined {
  const tidy = (s: string) => s.trim().replace(/[\s.?!]+$/, '');
  const p = text.match(PROPOSE);
  if (p) return { kind: 'propose', text: tidy(p[1]) };
  const r = text.match(REVISE);
  if (r) return { kind: 'revise', text: tidy(r[1]) };
  return undefined;
}

/** The draft an ask to revise is about: the newest one not yet opened. */
const current = (m: Meeting) => [...(m.callDrafts ?? [])].reverse().find((d) => d.status !== 'opened');

/**
 * A line just heard: a spoken ask is acted on (in the background, so the line is never held up). An ask to revise
 * with no draft to revise, or past the call's limit, is not heard as one.
 */
export function onCallLine(m: Meeting, line: { speaker: string; text: string; t?: number }) {
  const ask = callAsk(line.text);
  if (!ask) return;
  if (ask.kind === 'propose') void background(requestDraft(m.id, ask.text, line.speaker, { t: line.t }).catch(() => undefined));
  else if (current(m)) void background(reviseDraft(m.id, undefined, ask.text, line.speaker).catch(() => undefined));
}

/* Drafting ----------------------------------------------------------------------------------------------------- */

/** Starts a draft of what was asked for; it is written in the background, and shows as drafting until then. */
export async function requestDraft(meetingId: string, request: string, askedBy: string, opts: { t?: number; user?: User } = {}): Promise<Meeting> {
  const text = request.trim();
  if (text.length < 3) throw new HttpError(400, 'Say what the change should be.');
  const d: CallDraft = { id: newId('cd'), request: text.slice(0, 1000), askedBy, ...(opts.t !== undefined ? { t: opts.t } : {}), at: clock.iso(), revisions: [], status: 'drafting', rev: 1 };
  const m = await mutateMeeting(meetingId, (x) => {
    if ((x.callDrafts?.length ?? 0) >= MAX_DRAFTS) throw new HttpError(409, `A call keeps at most ${MAX_DRAFTS} drafts. Open or leave the ones there before asking for more.`);
    x.callDrafts = [...(x.callDrafts ?? []), d];
  });
  emit(m, { type: 'meeting', meeting: m });
  void background(write(meetingId, d.id, 1, opts.user).catch((err) => console.warn(`[call-draft] ${meetingId}: ${(err as Error).message}`)));
  return m;
}

/** Asks for a change to a draft (the newest open one, unless one is named); it is redrafted in the background. */
export async function reviseDraft(meetingId: string, draftId: string | undefined, instruction: string, by: string, user?: User): Promise<Meeting> {
  const text = instruction.trim();
  if (text.length < 3) throw new HttpError(400, 'Say what should change in the draft.');
  let rev = 0;
  let id = '';
  const m = await mutateMeeting(meetingId, (x) => {
    const d = draftId ? x.callDrafts?.find((c) => c.id === draftId) : current(x);
    if (!d) throw new HttpError(404, 'There is no draft to change.');
    if (d.status === 'opened') throw new HttpError(409, `This draft is already change request #${d.changeRequest!.number}: change it there.`);
    if (held(d.openClaim)) throw new HttpError(409, 'This draft is being opened as a change request.');
    d.revisions.push({ text: text.slice(0, 1000), by, at: clock.iso() });
    d.rev += 1;
    d.status = 'drafting';
    delete d.error;
    rev = d.rev;
    id = d.id;
  });
  emit(m, { type: 'meeting', meeting: m });
  void background(write(meetingId, id, rev, user).catch((err) => console.warn(`[call-draft] ${meetingId}: ${(err as Error).message}`)));
  return m;
}

/** What the drafter is asked: the request, and every change asked for since, in order. */
const askText = (d: CallDraft) => (d.revisions.length ? `${d.request}\n\nChanges asked for since, in order:\n${d.revisions.map((r) => `- ${r.text}`).join('\n')}` : d.request);

/** Drafts the edits with Concord's usual change drafting, and keeps them only if nobody asked again meanwhile. */
async function write(meetingId: string, draftId: string, rev: number, user?: User) {
  const m = await getMeeting(meetingId);
  const d = m.callDrafts?.find((c) => c.id === draftId);
  if (!d || d.rev !== rev) return;
  let done: Partial<CallDraft>;
  try {
    const project = await getProject(m.ontologyId);
    const working = await ontologyStore.working(project);
    // Typed on the call's page, it counts against that person's drafting allowance, as a change request would.
    const draftOf = (text: string) => (user ? withTriageBudget(user, () => draftFromNaturalLanguage(project, working, text, 'feature')) : draftFromNaturalLanguage(project, working, text, 'feature'));
    let draft = await draftOf(askText(d));
    // The offline assistant only reads wording it recognises, so it can't apply an ask to the edits there: what it
    // makes of the newest ask is added to them, as when a change request is revised (changeRequests.ts reviseNow).
    const last = d.revisions.at(-1);
    if (draft.simulated && last && d.ops?.length) {
      const extra = await draftOf(last.text);
      draft = {
        ...draft,
        title: d.title ?? draft.title,
        ops: [...d.ops, ...extra.ops],
        warnings: [...extra.warnings, 'The AI was not available, so the offline assistant added what it understood of the change asked for and left the other edits as they were.'],
        analysis: d.analysis ?? draft.analysis,
      };
    }
    done = {
      status: 'ready',
      title: draft.title,
      summary: draft.analysis.summary,
      ops: draft.ops,
      edits: draft.ops.map((o) => describeOp(o, (iri) => compactIRI(iri, working.prefixes))),
      warnings: draft.warnings,
      tests: draft.tests,
      analysis: draft.analysis,
      aiDrafting: draft.ops.length ? drafted('draft-change', draft.simulated, CHANGE_DRAFTER) : undefined,
    };
  } catch (err) {
    done = { status: 'failed', error: `Concord couldn’t draft this: ${(err as Error).message}` };
  }
  let prompt: number | undefined;
  const fresh = await mutateMeeting(meetingId, (x) => {
    const c = x.callDrafts?.find((y) => y.id === draftId);
    if (!c || c.rev !== rev) return;
    Object.assign(c, done);
    if (done.status !== 'ready') return;
    // Said in the call too: a point on the board, and in the chat when the call has chat posting on.
    const entry: FacilitatorPrompt = { at: clock.iso(), text: chatNote(x, c), posted: false };
    prompt = x.facilitatorPrompts.push(entry) - 1;
  });
  emit(fresh, { type: 'meeting', meeting: fresh });
  if (prompt !== undefined && fresh.postPromptsToChat && (fresh.source === 'simulation' || fresh.chatModeAnnounced)) await postPrompt(meetingId, prompt, { quiet: true }).catch(() => undefined);
}

/** The short note the call gets: what was drafted, and where a facilitator opens it. Meet's chat takes 500 characters. */
function chatNote(m: Meeting, d: CallDraft) {
  const edits = d.edits?.length ?? 0;
  const what = edits ? `${edits} ${edits === 1 ? 'edit' : 'edits'}` : 'no edits yet';
  const head = `${d.revisions.length ? 'Draft revised' : 'Draft change'}: ${d.title ?? d.request} (${what}).`;
  const tail = ` A facilitator can open it as a change request from the call’s page: ${config.webUrl}/o/${m.ontologyId}/meetings/${m.id}`;
  return `${head.length + tail.length > 500 ? `${head.slice(0, 500 - tail.length - 1)}…` : head}${tail}`;
}

/* Opening it ----------------------------------------------------------------------------------------------------- */

/**
 * A facilitator opens a draft as a change request. Once only: two clicks, or two servers, make one request, and the
 * draft is marked opened in the same transaction that saves it. From then on it follows the ontology's usual review.
 */
export async function openDraft(meetingId: string, draftId: string, user: User): Promise<{ meeting: Meeting; changeRequest: { id: string; number: number } }> {
  const m0 = await getMeeting(meetingId);
  await requireFacilitator(m0, user, 'open a change request from the call');
  const token = newToken();
  const claimed = await mutateMeeting(meetingId, (x) => {
    const d = x.callDrafts?.find((c) => c.id === draftId);
    if (!d) throw new HttpError(404, 'No such draft');
    if (d.status === 'opened') return;
    if (d.status === 'drafting') throw new HttpError(409, 'Concord is still drafting this. Try again in a moment.');
    if (d.status === 'failed') throw new HttpError(409, d.error ?? 'This draft failed. Ask for it again.');
    if (held(d.openClaim)) throw new HttpError(409, 'This draft is being opened as a change request already.');
    d.openClaim = { token, until: Date.now() + OPEN_CLAIM_MS };
  });
  const d = claimed.callDrafts!.find((c) => c.id === draftId)!;
  if (d.status === 'opened') return { meeting: claimed, changeRequest: { id: d.changeRequest!.id, number: d.changeRequest!.number } };
  try {
    const project = await getProject(claimed.ontologyId);
    const cr = await createChangeRequest(project, user, {
      title: d.title || d.request,
      description: description(claimed, d, user),
      kind: 'feature',
      origin: { type: 'direct' },
      ops: d.ops ?? [],
      tests: d.tests,
      warnings: d.warnings,
      analysis: d.analysis,
      aiDrafting: d.aiDrafting,
      // Marked opened with the save, so a request is never made twice from one draft.
      atSave: async (saved) => {
        await mutateMeeting(meetingId, (x) => {
          const c = x.callDrafts?.find((y) => y.id === draftId);
          if (!c || c.openClaim?.token !== token) throw new HttpError(409, 'This draft was changed while it was being opened. Check it and open it again.');
          delete c.openClaim;
          c.status = 'opened';
          c.changeRequest = { id: saved.id, number: saved.number, openedBy: user.name, openedAt: clock.iso() };
        });
      },
    });
    const meeting = await getMeeting(meetingId);
    emit(meeting, { type: 'meeting', meeting });
    return { meeting, changeRequest: { id: cr.id, number: cr.number } };
  } catch (err) {
    const meeting = await mutateMeeting(meetingId, (x) => {
      const c = x.callDrafts?.find((y) => y.id === draftId);
      if (c?.openClaim?.token === token) delete c.openClaim;
    });
    emit(meeting, { type: 'meeting', meeting });
    throw err;
  }
}

/** Where the change came from, in the request itself: the call, who asked, and in what words. */
function description(m: Meeting, d: CallDraft, user: User) {
  const quoted = (s: string) => `“${s}”`;
  const since = d.revisions.length ? ` Then asked: ${d.revisions.map((r) => `${quoted(r.text)} (${r.by})`).join('; ')}.` : '';
  return `Drafted by Concord in the call “${m.title}”. ${d.askedBy} asked: ${quoted(d.request)}.${since} Opened as a change request by ${user.name}.`;
}
