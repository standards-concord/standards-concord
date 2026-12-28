import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { ArrowLeft, Lightbulb, MessageSquare, Volume2 } from 'lucide-react';
import { callDraftRunning, type Meeting, type OntologyView, type TranscriptLine } from '@concord/shared';
import { api, ApiError } from '../../api';
import { useAsync } from '../../lib/hooks';
import { usePageTitle } from '../../lib/pageTitle';
import { useSession } from '../../lib/session';
import { boardTerms, nowDiscussing, type BoardTerm } from '../../lib/callBoard';
import { callVoteState } from '../../components/CallVote';
import { useCallVoice, type VoiceState } from '../../lib/callVoice';
import { ErrorCard, Loading } from '../../components/ui';
import { MeetingStatus } from './Meetings';

/** How often the board asks for new lines and points while the call is on (as the meeting page does). */
const LIVE_POLL_MS = 2000;
/** Failed asks in a row before the board says it is reconnecting. */
const RECONNECT_AFTER = 3;
const KIND_LABEL: Record<BoardTerm['kind'], string> = { class: 'Class', property: 'Property', code: 'Code' };
/** Answers that mean the board can't follow this call any more: show why (sign in again, or not here) instead. */
const GONE = [401, 403, 404];
const isGone = (err: unknown) => err instanceof ApiError && GONE.includes(err.status);
type Updates = (from: number) => Promise<{ meeting: Meeting; from: number; lines: TranscriptLine[] }>;

function footerText(m: Meeting) {
  if (m.status === 'error') return 'Concord couldn’t follow this call.';
  if (m.status === 'scheduled') return m.bot?.status === 'error' ? 'Concord couldn’t book its place in this call.' : 'Concord joins when the call starts.';
  if (m.status !== 'live') return 'Concord has left the call.';
  if (m.bot?.status === 'joining') return 'Concord is joining the call.';
  if (m.bot?.status === 'error') return 'Concord couldn’t join the call. Points still show here.';
  if (m.voice) return 'Concord answers when you say its name. Say “Concord, be quiet” to stop it speaking.';
  return m.postPromptsToChat ? 'Concord shows its points here and posts them in the call’s chat.' : 'Concord shows its points here only, not in the call’s chat.';
}

/**
 * Keeps a board's copy of the call up to date: every couple of seconds while it is on, now and then before it starts
 * and while it is written up. Says when asks keep failing, and when the call can no longer be followed.
 */
function useFollow(
  meetingId: string,
  meeting: Meeting | undefined,
  setMeeting: (fn: (p: Meeting | undefined) => Meeting) => void,
  reload: () => Promise<void>,
  updates: Updates,
  opts: { /** How often to look for a booked call starting. */ scheduledMs?: number; /** Stop asking: the call can't be followed any more. */ halted?: boolean } = {},
) {
  const status = meeting?.status;
  const live = status === 'live';
  const processing = status === 'processing';
  const scheduled = status === 'scheduled';
  const [failures, setFailures] = useState(0);
  // Why the board can no longer follow the call, when an ask said so.
  const [lost, setLost] = useState<unknown>();
  const stop = !!lost || !!opts.halted;
  const scheduledMs = opts.scheduledMs ?? 15_000;
  const ask = useRef({ updates, setMeeting, reload });
  ask.current = { updates, setMeeting, reload };

  // While the call is on, ask for what's new every couple of seconds. The lines the board has are the cursor, so
  // asking twice never shows a line twice; a reply that comes back after the board has moved on is dropped.
  const transcriptLength = useRef(0);
  transcriptLength.current = meeting?.transcript.length ?? 0;
  useEffect(() => {
    if (!live || stop) return;
    let asking = false;
    let gone = false;
    const t = setInterval(async () => {
      if (asking) return;
      asking = true;
      try {
        const u = await ask.current.updates(transcriptLength.current);
        if (gone || u.meeting.id !== meetingId) return;
        setFailures(0);
        ask.current.setMeeting((p) => ({ ...u.meeting, transcript: [...(p?.transcript ?? []).slice(0, u.from), ...u.lines] }));
        if (u.meeting.status !== 'live') void ask.current.reload();
      } catch (err) {
        if (gone) return;
        // Signed out, taken out of the group, or the call deleted: say so, rather than go on showing the last lines.
        if (isGone(err)) setLost(err);
        else setFailures((n) => n + 1);
      } finally {
        asking = false;
      }
    }, LIVE_POLL_MS);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [live, stop, meetingId]);

  // Before the call, check now and then for it starting; after it, for its summary.
  useEffect(() => {
    if ((!processing && !scheduled) || stop) return;
    const t = setInterval(() => void ask.current.reload(), scheduled ? scheduledMs : 4000);
    return () => clearInterval(t);
  }, [processing, scheduled, stop, scheduledMs]);

  return { failures, lost };
}

/** The term just mentioned, looked for again only when the last few lines change (the transcript is a new array after every ask). */
function useDiscussing(meeting: Meeting | undefined, view: OntologyView | undefined) {
  const terms = useMemo(() => boardTerms(view), [view]);
  const tail = (meeting?.transcript ?? []).slice(-6);
  const tailKey = tail.map((l) => `${l.speaker}\u0000${l.text}`).join('\u0001');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => nowDiscussing(tail, terms), [tailKey, terms]);
}

/** The board has no app header, so each early page (loading, an error) is its own main landmark. */
const Alone = ({ children }: { children: ReactNode }) => (
  <main id="main" tabIndex={-1} className="p-6 outline-none">
    {children}
  </main>
);

/**
 * The call board: one page, sized for a video tile, that follows a call as it happens. Concord shares it as its
 * screen in the call (SharedCallBoardPage), and anyone in the group can open it here too (docs/call-board.md). It
 * shows the term being talked about, the last few lines heard and the points the co-lead bot raised, then what the
 * call agreed.
 */
export function CallBoardPage() {
  const { id = '', meetingId = '' } = useParams();
  const m = useAsync(() => api.meeting(meetingId), [meetingId]);
  // The ontology the call belongs to, once the call is known: its terms are what the board looks for.
  const ontologyId = m.data?.ontologyId;
  const ontology = useAsync(() => (ontologyId ? api.ontology(ontologyId) : new Promise<never>(() => {})), [ontologyId]);
  const view = useAsync(() => (ontologyId ? api.view(ontologyId, 'working') : new Promise<never>(() => {})), [ontologyId]);
  usePageTitle('item', m.data ? `Call board: ${m.data.title}` : undefined);
  const { failures, lost } = useFollow(meetingId, m.data, m.setData, m.reload, (from) => api.meetingUpdates(meetingId, from, m.data?.irc?.merged !== undefined));
  const { refresh } = useSession();
  // A reload of the call (before or after it) can find it gone too, not just the live ask.
  const goneError = lost ?? (isGone(m.error) ? m.error : undefined);
  // Signed out elsewhere: check the session, so the sign-in guard sends this tab to sign in again.
  useEffect(() => {
    if (goneError instanceof ApiError && goneError.status === 401) void refresh();
  }, [goneError, refresh]);
  const discussing = useDiscussing(m.data, view.data);

  if (goneError || (m.error && !m.data))
    return (
      <Alone>
        <ErrorCard error={goneError ?? m.error} onRetry={goneError ? undefined : m.reload} back={`/o/${id}/meetings`} />
      </Alone>
    );
  // Wait for the ontology too, so a call under another ontology's address never flashes up under this one.
  if (!m.data || (!ontology.data && !ontology.error))
    return (
      <Alone>
        <Loading className="py-24" />
      </Alone>
    );
  if (ontology.error && !ontology.data)
    return (
      <Alone>
        <ErrorCard error={ontology.error} onRetry={ontology.reload} back={`/o/${id}/meetings`} />
      </Alone>
    );
  // A call opened under another ontology's address isn't shown under that ontology's name and terms.
  if (ontology.data && ontology.data.id !== id && ontology.data.slug !== id)
    return (
      <Alone>
        <ErrorCard error={new ApiError(404, 'Not here')} back={`/o/${id}/meetings`} />
      </Alone>
    );
  return (
    <BoardScreen
      mt={m.data}
      ontologyTitle={ontology.data?.title}
      discussing={discussing}
      termsFailed={!!view.error}
      reconnecting={failures >= RECONNECT_AFTER}
      back={{ to: `/o/${id}/meetings/${meetingId}`, label: 'Back to the meeting' }}
      note="Concord shares this board in the call when its sharing is switched on. You can also share this tab yourself."
    />
  );
}

/**
 * The board's address as Concord shares it: /call-board#meeting=…&key=… (the key never reaches a server log). The
 * bot's own copy also carries the call's voice key (`voice=…`): only it speaks in the call, not a facilitator looking at
 * what Concord shares, who has only the board key.
 */
function sharedAddress() {
  const p = new URLSearchParams(window.location.hash.slice(1));
  const voiceKey = p.get('voice') ?? '';
  return { meetingId: p.get('meeting') ?? '', key: p.get('key') ?? '', voiceKey, speaks: !!voiceKey };
}

/**
 * The call board as Concord shares it as its screen in the call. Concord's browser isn't signed in: the address
 * carries a key that opens this one call's board while the call is on (apps/server/src/services/boardShare.ts).
 */
export function SharedCallBoardPage() {
  const [{ meetingId, key, voiceKey, speaks }] = useState(sharedAddress);
  const board = useAsync(() => (meetingId && key ? api.sharedBoard(meetingId, key) : Promise.reject(new ApiError(404, 'Not here'))), [meetingId, key]);
  const meeting = board.data?.meeting;
  const setMeeting = (fn: (p: Meeting | undefined) => Meeting) => board.setData((b) => ({ ...b!, meeting: fn(b?.meeting) }));
  const finished = isGone(board.error);
  // Whether, and how, Concord speaks: as the board last heard (each ask for updates says).
  const [voiceKind, setVoiceKind] = useState(board.data?.voice);
  useEffect(() => setVoiceKind(board.data?.voice), [board.data?.voice]);
  // The bot opens this as it joins, before the call goes live: it looks for the start every few seconds.
  const { failures, lost } = useFollow(
    meetingId,
    meeting,
    setMeeting,
    board.reload,
    async (from) => {
      const u = await api.sharedBoardUpdates(meetingId, key, from);
      setVoiceKind(u.voice ?? null);
      return u;
    },
    { scheduledMs: 3000, halted: finished },
  );
  const voice = useCallVoice({ meetingId, boardKey: key, voiceKey, kind: speaks && !finished ? voiceKind : null, botName: board.data?.botName, live: meeting?.status === 'live', transcript: meeting?.transcript ?? [] });
  usePageTitle('item', meeting ? `Call board: ${meeting.title}` : undefined);
  const discussing = useDiscussing(meeting, board.data?.view);
  const goneError = lost ?? (finished ? board.error : undefined);
  // Nobody can press Retry on the bot's screen: a first load that failed (not one refused) is tried again by itself.
  const failedFirst = !!board.error && !board.data && !finished;
  useEffect(() => {
    if (!failedFirst) return;
    const t = setTimeout(() => void board.reload(), 5000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [failedFirst, board.error]);

  // Once the call is over the key opens nothing: the board says it has finished rather than "not here".
  if (goneError)
    return (
      <Alone>
        <p className="py-24 text-center text-2xl text-muted">This call board has finished.</p>
      </Alone>
    );
  if (failedFirst)
    return (
      <Alone>
        <p className="py-24 text-center text-2xl text-muted">Connecting to the call…</p>
      </Alone>
    );
  if (!board.data || !meeting)
    return (
      <Alone>
        <Loading className="py-24" />
      </Alone>
    );
  return <BoardScreen mt={meeting} ontologyTitle={board.data.ontology.title} discussing={discussing} reconnecting={failures >= RECONNECT_AFTER} voice={voice} note="Shared by Concord, the call’s co-lead." />;
}

function BoardScreen({
  mt,
  ontologyTitle,
  discussing,
  termsFailed,
  reconnecting,
  back,
  note,
  voice,
}: {
  mt: Meeting;
  ontologyTitle?: string;
  discussing?: BoardTerm;
  termsFailed?: boolean;
  reconnecting: boolean;
  back?: { to: string; label: string };
  note: string;
  /** Concord's voice, on the board the bot shares while it speaks in the call (docs/call-voice.md). */
  voice?: VoiceState;
}) {
  const live = mt.status === 'live';
  const scheduled = mt.status === 'scheduled';
  const processing = mt.status === 'processing';
  const recent = mt.transcript.slice(-3);
  const ended = !live && !scheduled;
  // The newest change drafted in the call, while it is on (docs/call-drafts.md).
  // A change request put to the call for a vote (docs/call-votes.md) takes the draft's place.
  const vote = live ? mt.callVote : undefined;
  const draft = live && !vote ? mt.callDrafts?.at(-1) : undefined;
  // A draft's own note in the chat would only repeat the panel; with the panel there is room for one point.
  // The voice's panel takes another point's room.
  const room = (draft || vote ? 1 : 3) - (voice ? 1 : 0);
  const points = [...mt.facilitatorPrompts].filter((p) => !p.callDraft && !p.callVote).reverse().slice(0, Math.max(room, 0));

  return (
    // Sized to the window and never scrolling: a shared screen shows only what fits.
    <div className="flex h-screen flex-col overflow-hidden bg-bg text-fg">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line bg-surface px-8 py-4">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-muted">{ontologyTitle ?? 'Concord'} · Call board</p>
          <h1 className="truncate text-2xl font-semibold tracking-tight">{mt.title}</h1>
        </div>
        <MeetingStatus m={mt} />
        {back && (
          <Link to={back.to} className="inline-flex items-center gap-1 text-sm text-muted hover:text-fg">
            <ArrowLeft className="size-4" aria-hidden /> {back.label}
          </Link>
        )}
      </header>

      <main id="main" tabIndex={-1} className="grid min-h-0 flex-1 grid-cols-3 gap-5 px-8 py-5 outline-none">
        <div className="col-span-2 flex min-h-0 flex-col gap-5">
          {ended ? (
            <section aria-labelledby="board-summary" className="min-h-0 overflow-hidden rounded-2xl border border-line bg-surface p-5">
              <h2 id="board-summary" className="text-sm font-semibold tracking-wide text-muted uppercase">
                What the call agreed
              </h2>
              {mt.analysis ? (
                <>
                  <p className="mt-3 line-clamp-4 text-lg leading-snug">{mt.analysis.summary}</p>
                  {!!mt.analysis.decisions.length && (
                    <ul className="mt-3 list-disc space-y-1 pl-6 text-lg" aria-label="Decisions">
                      {mt.analysis.decisions.slice(0, 4).map((d, i) => (
                        <li key={i} className="line-clamp-2">
                          {d}
                        </li>
                      ))}
                    </ul>
                  )}
                  {mt.analysis.decisions.length > 4 && <p className="mt-2 text-sm text-muted">And {mt.analysis.decisions.length - 4} more on the meeting’s page.</p>}
                </>
              ) : (
                <p className="mt-3 text-lg text-muted">{processing ? 'Reading the call…' : 'Nothing was recorded from this call.'}</p>
              )}
            </section>
          ) : (
            <>
              <section aria-labelledby="board-discussing" className="shrink-0 rounded-2xl border border-line bg-surface p-5">
                <h2 id="board-discussing" className="text-sm font-semibold tracking-wide text-muted uppercase">
                  Now discussing
                </h2>
                {discussing ? (
                  <div className="mt-3" data-testid="board-term">
                    <p className="text-4xl font-semibold first-letter:uppercase" data-testid="board-term-name">
                      {discussing.label}
                    </p>
                    <p className="mt-1 text-sm font-medium text-accent">{KIND_LABEL[discussing.kind]} in the ontology</p>
                    <p className="mt-2 line-clamp-3 text-xl leading-snug">{discussing.definition ?? 'No definition yet.'}</p>
                  </div>
                ) : (
                  <p className="mt-3 text-xl text-muted">{termsFailed ? 'The ontology’s terms couldn’t be loaded.' : 'Nothing from the ontology mentioned yet.'}</p>
                )}
              </section>
              <section aria-labelledby="board-heard" className="min-h-0 overflow-hidden rounded-2xl border border-line bg-surface p-5">
                <h2 id="board-heard" className="text-sm font-semibold tracking-wide text-muted uppercase">
                  Just said
                </h2>
                {recent.length ? (
                  <ol className="mt-3 space-y-3" aria-label="Last lines heard">
                    {recent.map((l, i) => (
                      <li key={mt.transcript.length - recent.length + i} className="line-clamp-2 text-lg leading-snug">
                        <span className="font-semibold">{l.speaker}: </span>
                        {l.text}
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="mt-3 text-lg text-muted">{scheduled ? 'The call hasn’t started.' : 'Waiting for people to speak.'}</p>
                )}
              </section>
            </>
          )}
        </div>

        <div className="flex min-h-0 flex-col gap-5">
          {voice && <VoicePanel voice={voice} />}
          {vote && (
            <section aria-labelledby="board-vote" className="shrink-0 rounded-2xl border border-line bg-surface p-5" data-testid="board-vote">
              <h2 id="board-vote" className="text-sm font-semibold tracking-wide text-muted uppercase">
                Vote
              </h2>
              <p className="mt-3 line-clamp-2 text-xl leading-snug font-semibold">
                Change request #{vote.number}: {vote.title}
              </p>
              <p className="mt-2 text-lg font-medium text-accent" data-testid="board-vote-state">
                {callVoteState(vote)}
              </p>
              <p className="mt-2 text-sm text-muted">
                Vote signed in, at <span className="break-all font-medium">{`${window.location.origin}/o/${mt.ontologyId}/changes/${vote.changeRequestId}`}</span>
                {mt.postPromptsToChat ? ' (the link is in the chat too)' : ''}. Votes said in the call don’t count.
              </p>
            </section>
          )}
          {draft && (
            <section aria-labelledby="board-draft" className="shrink-0 rounded-2xl border border-line bg-surface p-5" data-testid="board-draft">
              <h2 id="board-draft" className="text-sm font-semibold tracking-wide text-muted uppercase">
                Draft change
              </h2>
              <p className="mt-3 line-clamp-2 text-xl leading-snug font-semibold">{draft.title || draft.request}</p>
              {!!draft.edits?.length && (
                <ul className="mt-2 list-disc space-y-1 pl-6 text-base" aria-label="Drafted edits">
                  {draft.edits.slice(0, 3).map((e, i) => (
                    <li key={i} className="line-clamp-2">
                      {e}
                    </li>
                  ))}
                  {draft.edits.length > 3 && <li className="list-none text-muted">And {draft.edits.length - 3} more</li>}
                </ul>
              )}
              <p className="mt-2 text-sm font-medium text-accent" data-testid="board-draft-state">
                {draft.status === 'drafting'
                  ? callDraftRunning(draft)
                    ? 'Drafting…'
                    : 'Concord stopped drafting this.'
                  : draft.status === 'failed'
                    ? 'Concord couldn’t draft this.'
                    : draft.status === 'opened'
                      ? `Opened as change request #${draft.changeRequest?.number}`
                      : 'Waiting for a facilitator to confirm'}
              </p>
            </section>
          )}
          {room > 0 && (
            <section aria-labelledby="board-points" className="min-h-0 overflow-hidden rounded-2xl border border-line bg-surface p-5">
              <h2 id="board-points" className="text-sm font-semibold tracking-wide text-muted uppercase">
                Points raised
              </h2>
              {points.length ? (
                <ul className="mt-3 space-y-4" aria-label="Points the co-lead bot raised">
                  {points.map((p, i) => (
                    <li key={mt.facilitatorPrompts.length - i} className="flex gap-3 text-lg leading-snug">
                      {p.posted ? <MessageSquare className="mt-1 size-5 shrink-0 text-accent" aria-hidden /> : <Lightbulb className="mt-1 size-5 shrink-0 text-warn" aria-hidden />}
                      <span className="line-clamp-4">
                        <span className="sr-only">{p.posted ? 'Posted in the chat: ' : 'Not posted in the chat: '}</span>
                        {p.text}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-3 text-lg text-muted">{live ? 'Listening for gaps…' : 'No points were raised.'}</p>
              )}
            </section>
          )}
        </div>
      </main>

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface px-8 py-3 text-sm text-muted">
        <span data-testid="board-mode">{footerText(mt)}</span>
        {reconnecting ? (
          <span role="status" className="text-warn">
            Reconnecting…
          </span>
        ) : (
          <span>{note}</span>
        )}
      </footer>
    </div>
  );
}

/** What Concord's voice is doing, on the board the bot shares: shown in the call, so everyone sees it is listening. */
function VoicePanel({ voice }: { voice: VoiceState }) {
  const text =
    voice.phase === 'connecting'
      ? 'Starting Concord’s voice…'
      : voice.phase === 'failed'
        ? `Concord’s voice couldn’t start: ${voice.error ?? 'no reason given'}. It keeps to the chat for now.`
        : voice.phase === 'stopped'
          ? `Stopped: ${voice.cutBy} was speaking.`
          : voice.phase === 'speaking'
            ? voice.caption || 'Speaking…'
            : 'Listening. Start with “Concord,” to ask me something.';
  return (
    <section aria-labelledby="board-voice" className="shrink-0 rounded-2xl border border-line bg-surface p-5" data-testid="board-voice">
      <h2 id="board-voice" className="flex items-center gap-2 text-sm font-semibold tracking-wide text-muted uppercase">
        <Volume2 className="size-4" aria-hidden /> {voice.phase === 'speaking' ? 'Concord is speaking' : 'Concord’s voice'}
      </h2>
      <p className={`mt-2 line-clamp-3 text-lg leading-snug ${voice.phase === 'speaking' ? 'font-medium' : 'text-muted'}`} data-testid="board-voice-state" data-phase={voice.phase}>
        {text}
      </p>
    </section>
  );
}
