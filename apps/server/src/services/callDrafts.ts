import { compactIRI } from '@concord/core';
import { callDraftRunning, type CallDraft, type FacilitatorPrompt, type Meeting, type User } from '@concord/shared';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { HttpError } from '../db.js';
import { newId, newToken } from '../ids.js';
import { CHANGE_DRAFTER } from '../llm/prompts.js';
import { drafted } from './aiDisclosure.js';
import { triageBudgetAvailable, triageBusy, withTriageBudget } from './budget.js';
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

/** The most drafts one call has waiting at once (drafting or ready); asks past it are refused (typed) or not heard (spoken). */
export const MAX_DRAFTS = 20;
/** The most drafts one call keeps in all, opened and failed ones included. */
export const MAX_KEPT = 60;
/** The most asks to change one draft. */
export const MAX_REVISIONS = 10;
/** How long a run may take to open a draft as a change request before another may try. */
const OPEN_CLAIM_MS = 2 * 60_000;
const held = (c?: { until: number }) => !!c && c.until > Date.now();

/* What was said ------------------------------------------------------------------------------------------------ */

// An ask starts a sentence with Concord's name, after at most a word like “hey” or “OK”, so talk about Concord (“the
// Concord draft looks good”, “does Concord make these public?”) isn't heard as one. Captions often spell the name
// “Concorde”, and may lose the comma after it.
export const CONCORD_NAME = String.raw`(?:^|[.?!]\s+)\s*(?:(?:hey|hi|ok|okay|so|right|alright|and|um|uh|now)[,\s]+){0,2}concorde?\b[,:.!]?\s*(?:(?:please|can you|could you|would you)[,\s]+){0,2}`;
const PROPOSE = new RegExp(`${CONCORD_NAME}(?:(?:propose|draft|suggest)\\s+(?:(?:(?:a change\\s+)?(?:that|to)\\s+(?:we\\s+)?|we\\s+)(?:please\\s+)?(.{6,})|((?:a|an|adding|creating|renaming|removing|deprecating|splitting|merging)\\b.{6,}))|((?:add|create|introduce|define) (?:a|an|the|new)\\b.{6,}))`, 'i');
const REVISE = new RegExp(`${CONCORD_NAME}((?:(?:make|change) (?:it|the|that|this)|revise|rename|shorten|reword|(?:drop|remove) (?:it|the|that|this)|also (?:add|make|change|remove|drop|rename|include|say))\\b.{3,})`, 'i');

/** What a line of the call asks of Concord's drafting, if anything. */
export function callAsk(text: string): { kind: 'propose' | 'revise'; text: string } | undefined {
  const tidy = (s: string) => s.trim().replace(/[\s.?!]+$/, '');
  const p = text.match(PROPOSE);
  if (p) return { kind: 'propose', text: tidy(p[1] ?? p[2] ?? p[3]) };
  const r = text.match(REVISE);
  if (r) return { kind: 'revise', text: tidy(r[1]) };
  return undefined;
}

/** The draft an ask to revise is about: the newest one not yet opened. */
const current = (m: Meeting) => [...(m.callDrafts ?? [])].reverse().find((d) => d.status !== 'opened');
const waiting = (m: Meeting) => (m.callDrafts ?? []).filter((d) => d.status === 'drafting' || d.status === 'ready').length;

/**
 * A line just heard: a spoken ask is acted on (in the background, so the line is never held up). An ask to revise
 * with no draft to revise, or past the call's limits, is not heard as one.
 */
export function onCallLine(m: Meeting, line: { speaker: string; text: string; t?: number }) {
  const ask = callAsk(line.text);
  if (!ask) return;
  const from = `${line.speaker}: ${line.text}`;
  if (ask.kind === 'propose') void background(requestDraft(m.id, ask.text, line.speaker, { t: line.t, from }).catch(() => undefined));
  else if (current(m)) void background(reviseDraft(m.id, undefined, ask.text, line.speaker, { from }).catch(() => undefined));
}

/* Drafting ----------------------------------------------------------------------------------------------------- */

/** Typed asks count against that person's drafting allowance, as a change request would: refused now, not later. */
function allowed(user?: User) {
  if (user && triageBusy(user)) throw new HttpError(429, 'Concord is still working on the last change you asked for. Try again in a moment.');
  if (user && !triageBudgetAvailable(user)) throw new HttpError(429, 'You have asked for a lot of drafts just now. Try again in a few minutes.');
}

/** Starts a draft of what was asked for; it is written in the background, and shows as drafting until then. */
export async function requestDraft(meetingId: string, request: string, askedBy: string, opts: { t?: number; user?: User; from?: string } = {}): Promise<Meeting> {
  const text = request.trim();
  if (text.length < 3) throw new HttpError(400, 'Say what the change should be.');
  allowed(opts.user);
  const d: CallDraft = {
    id: newId('cd'),
    request: text.slice(0, 1000),
    askedBy,
    ...(opts.t !== undefined ? { t: opts.t } : {}),
    ...(opts.from ? { from: opts.from } : {}),
    at: clock.iso(),
    revisions: [],
    applied: 0,
    status: 'drafting',
    startedAt: Date.now(),
    runId: newToken(),
    rev: 1,
  };
  const m = await mutateMeeting(meetingId, (x) => {
    if (waiting(x) >= MAX_DRAFTS) throw new HttpError(409, `A call can have ${MAX_DRAFTS} drafts waiting at once. Open some as change requests before asking for more.`);
    if ((x.callDrafts?.length ?? 0) >= MAX_KEPT) throw new HttpError(409, `A call keeps at most ${MAX_KEPT} drafts.`);
    x.callDrafts = [...(x.callDrafts ?? []), d];
  });
  emit(m, { type: 'meeting', meeting: m });
  void background(write(meetingId, d.id, d.runId!, opts.user));
  return m;
}

/**
 * Asks for a change to a draft (the newest open one, unless one is named). It is redrafted in the background; asks
 * made while Concord is still drafting are taken up by that run when it finishes, so one draft has one run at a time.
 */
export async function reviseDraft(meetingId: string, draftId: string | undefined, instruction: string, by: string, opts: { user?: User; from?: string } = {}): Promise<Meeting> {
  const text = instruction.trim();
  if (text.length < 3) throw new HttpError(400, 'Say what should change in the draft.');
  let start = false;
  let id = '';
  const runId = newToken();
  const m = await mutateMeeting(meetingId, (x) => {
    const d = draftId ? x.callDrafts?.find((c) => c.id === draftId) : current(x);
    if (!d) throw new HttpError(404, 'There is no draft to change.');
    if (d.status === 'opened') throw new HttpError(409, `This draft is already change request #${d.changeRequest!.number}: change it there.`);
    if (held(d.openClaim)) throw new HttpError(409, 'This draft is being opened as a change request.');
    if (d.revisions.length >= MAX_REVISIONS) throw new HttpError(409, `A draft takes at most ${MAX_REVISIONS} changes. Open it as a change request, or ask for a new draft.`);
    // A run that ran out of time opening it can't finish now: its save checks the claim it made.
    delete d.openClaim;
    start = !callDraftRunning(d);
    if (start) allowed(opts.user);
    d.revisions.push({ text: text.slice(0, 1000), by, at: clock.iso(), ...(opts.from ? { from: opts.from } : {}) });
    d.rev += 1;
    if (start) {
      d.status = 'drafting';
      d.startedAt = Date.now();
      d.runId = runId;
    }
    delete d.error;
    id = d.id;
  });
  emit(m, { type: 'meeting', meeting: m });
  if (start) void background(write(meetingId, id, runId, opts.user));
  return m;
}

/** What the drafter is asked: the request, and every change asked for since, in order. */
const askText = (d: CallDraft) => (d.revisions.length ? `${d.request}\n\nChanges asked for since, in order:\n${d.revisions.map((r) => `- ${r.text}`).join('\n')}` : d.request);

/**
 * Drafts the edits with Concord's usual change drafting, then keeps them if nobody asked again meanwhile; if they did,
 * it drafts again with the new asks, so the newest answer is the one kept.
 */
async function write(meetingId: string, draftId: string, runId: string, user?: User) {
  try {
    for (let run = 0; run <= MAX_REVISIONS + 1; run++) if (!(await writeOnce(meetingId, draftId, runId, user))) return;
  } catch (err) {
    console.warn(`[call-draft] ${meetingId}: ${(err as Error).message}`);
  }
}

/** One drafting run; true when asks came in meanwhile, so it should run again. */
async function writeOnce(meetingId: string, draftId: string, runId: string, user?: User): Promise<boolean> {
  const m = await getMeeting(meetingId);
  const d = m.callDrafts?.find((c) => c.id === draftId);
  // Not the current run (this one was given up on as stopped, and another started): it leaves the draft to that one.
  if (!d || d.status !== 'drafting' || d.runId !== runId) return false;
  const rev = d.rev;
  const applied = d.applied ?? 0;
  let done: Partial<CallDraft>;
  try {
    const project = await getProject(m.ontologyId);
    const working = await ontologyStore.working(project);
    const run = async () => {
      let draft = await draftFromNaturalLanguage(project, working, askText(d), 'feature');
      // The offline assistant only reads wording it recognises, so it can't apply an ask to the edits there: what it
      // makes of the newer asks is added to them, as when a change request is revised (changeRequests.ts reviseNow).
      const newer = d.revisions.slice(applied);
      if (draft.simulated && newer.length && d.ops?.length) {
        const extra = [];
        for (const r of newer) extra.push(...(await draftFromNaturalLanguage(project, working, r.text, 'feature')).ops);
        draft = {
          ...draft,
          title: d.title ?? draft.title,
          ops: [...d.ops, ...extra],
          warnings: ['The AI was not available, so the offline assistant added what it understood of the change asked for and left the other edits as they were.'],
          analysis: d.analysis ?? draft.analysis,
        };
      }
      return draft;
    };
    // Typed on the call's page, it counts against that person's drafting allowance, as a change request would.
    const draft = await (user ? withTriageBudget(user, run) : run());
    done = {
      status: 'ready',
      applied: d.revisions.length,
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
  let again = false;
  const fresh = await mutateMeeting(meetingId, (x) => {
    const c = x.callDrafts?.find((y) => y.id === draftId);
    if (!c || c.status !== 'drafting' || c.runId !== runId) return;
    if (c.rev !== rev) {
      again = true;
      c.startedAt = Date.now();
      return;
    }
    delete c.startedAt;
    delete c.runId;
    if (done.status === 'failed' && c.ops) {
      // A draft that was ready stays as it was: the asks it couldn't take are dropped, and the page says which.
      const lost = c.revisions.splice(applied);
      c.status = 'ready';
      c.error = `Concord couldn’t make the change asked for (${lost.map((r) => `“${r.text}”`).join(', ')}): ${done.error!.replace(/^Concord couldn’t draft this: /, '')} Ask again.`;
      return;
    }
    Object.assign(c, done);
    if (done.status !== 'ready' || x.status !== 'live') return;
    // Said in the call too, while it's on: in the chat when the call has chat posting on.
    const entry: FacilitatorPrompt = { at: clock.iso(), text: chatNote(x, c), posted: false, callDraft: c.id };
    prompt = x.facilitatorPrompts.push(entry) - 1;
  });
  emit(fresh, { type: 'meeting', meeting: fresh });
  if (prompt !== undefined && fresh.postPromptsToChat && (fresh.source === 'simulation' || fresh.chatModeAnnounced)) await postPrompt(meetingId, prompt, { quiet: true }).catch(() => undefined);
  return again;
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
    if (d.status === 'drafting')
      throw new HttpError(409, callDraftRunning(d) ? 'Concord is still drafting this. Try again in a moment.' : 'Concord stopped drafting this. Ask for a change to it to try again.');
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
          if (!c || c.status !== 'ready' || c.openClaim?.token !== token) throw new HttpError(409, 'This draft was changed while it was being opened. Check it and open it again.');
          delete c.openClaim;
          delete c.error;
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
  // A spoken ask is credited to the name the call's captions gave, which whoever joins the call chooses.
  const heard = d.from || d.revisions.some((r) => r.from) ? ' Names of people who spoke are as the call’s captions gave them.' : '';
  return `Drafted by Concord in the call “${m.title}”. ${d.askedBy} asked: ${quoted(d.request)}.${since} Opened as a change request by ${user.name}.${heard}`;
}
