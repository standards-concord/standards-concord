import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { ArrowLeft, Lightbulb, MessageSquare } from 'lucide-react';
import type { Meeting } from '@concord/shared';
import { api, ApiError } from '../../api';
import { useAsync } from '../../lib/hooks';
import { usePageTitle } from '../../lib/pageTitle';
import { useSession } from '../../lib/session';
import { boardTerms, nowDiscussing, type BoardTerm } from '../../lib/callBoard';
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

function footerText(m: Meeting) {
  if (m.status === 'error') return 'Concord couldn’t follow this call.';
  if (m.status === 'scheduled') return m.bot?.status === 'error' ? 'Concord couldn’t book its place in this call.' : 'Concord joins when the call starts.';
  if (m.status !== 'live') return 'Concord has left the call.';
  if (m.bot?.status === 'joining') return 'Concord is joining the call.';
  if (m.bot?.status === 'error') return 'Concord couldn’t join the call. Points still show here.';
  return m.postPromptsToChat ? 'Concord shows its points here and posts them in the call’s chat.' : 'Concord shows its points here only, not in the call’s chat.';
}

/**
 * The call board: one page, sized for a video tile, that follows a call as it happens. It is what Concord will
 * share as its screen in calls (docs/call-board.md); for now someone in the call shares its tab. It shows the term
 * being talked about, the last few lines heard and the points the co-lead bot raised, then what the call agreed.
 */
export function CallBoardPage() {
  const { id = '', meetingId = '' } = useParams();
  const m = useAsync(() => api.meeting(meetingId), [meetingId]);
  // The ontology the call belongs to, once the call is known: its terms are what the board looks for.
  const ontologyId = m.data?.ontologyId;
  const ontology = useAsync(() => (ontologyId ? api.ontology(ontologyId) : new Promise<never>(() => {})), [ontologyId]);
  const view = useAsync(() => (ontologyId ? api.view(ontologyId, 'working') : new Promise<never>(() => {})), [ontologyId]);
  usePageTitle('item', m.data ? `Call board: ${m.data.title}` : undefined);
  const status = m.data?.status;
  const live = status === 'live';
  const processing = status === 'processing';
  const scheduled = status === 'scheduled';
  const [failures, setFailures] = useState(0);
  // Why the board can no longer follow the call, when an ask said so.
  const [lost, setLost] = useState<unknown>();
  const { refresh } = useSession();
  // A reload of the call (before or after it) can find it gone too, not just the live ask.
  const goneError = lost ?? (isGone(m.error) ? m.error : undefined);
  // Signed out elsewhere: check the session, so the sign-in guard sends this tab to sign in again.
  useEffect(() => {
    if (goneError instanceof ApiError && goneError.status === 401) void refresh();
  }, [goneError, refresh]);

  // While the call is on, ask for what's new every couple of seconds. The lines the board has are the cursor, so
  // asking twice never shows a line twice; a reply that comes back after the board has moved on is dropped.
  const transcriptLength = useRef(0);
  transcriptLength.current = m.data?.transcript.length ?? 0;
  useEffect(() => {
    if (!live || lost) return;
    let asking = false;
    let gone = false;
    const t = setInterval(async () => {
      if (asking) return;
      asking = true;
      try {
        const u = await api.meetingUpdates(meetingId, transcriptLength.current);
        if (gone || u.meeting.id !== meetingId) return;
        setFailures(0);
        m.setData((p) => ({ ...u.meeting, transcript: [...(p?.transcript ?? []).slice(0, u.from), ...u.lines] }));
        if (u.meeting.status !== 'live') void m.reload();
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, lost, meetingId]);

  // Before the call, check now and then for it starting; after it, for its summary.
  useEffect(() => {
    if (!processing && !scheduled) return;
    const t = setInterval(() => void m.reload(), scheduled ? 15_000 : 4000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processing, scheduled]);

  const terms = useMemo(() => boardTerms(view.data), [view.data]);
  // Only the last few lines matter, and the transcript is a new array after every ask: look again only when they change.
  const tail = (m.data?.transcript ?? []).slice(-6);
  const tailKey = tail.map((l) => `${l.speaker}\u0000${l.text}`).join('\u0001');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const discussing = useMemo(() => nowDiscussing(tail, terms), [tailKey, terms]);

  // The board has no app header, so each of these early pages is its own main landmark.
  const alone = (body: ReactNode) => (
    <main id="main" tabIndex={-1} className="p-6 outline-none">
      {body}
    </main>
  );
  if (goneError || (m.error && !m.data)) return alone(<ErrorCard error={goneError ?? m.error} onRetry={goneError ? undefined : m.reload} back={`/o/${id}/meetings`} />);
  // Wait for the ontology too, so a call under another ontology's address never flashes up under this one.
  if (!m.data || (!ontology.data && !ontology.error)) return alone(<Loading className="py-24" />);
  if (ontology.error && !ontology.data) return alone(<ErrorCard error={ontology.error} onRetry={ontology.reload} back={`/o/${id}/meetings`} />);
  const mt = m.data;
  // A call opened under another ontology's address isn't shown under that ontology's name and terms.
  if (ontology.data && ontology.data.id !== id && ontology.data.slug !== id) return alone(<ErrorCard error={new ApiError(404, 'Not here')} back={`/o/${id}/meetings`} />);
  const recent = mt.transcript.slice(-3);
  const points = [...mt.facilitatorPrompts].reverse().slice(0, 3);
  const ended = !live && !scheduled;

  return (
    // Sized to the window and never scrolling: a shared screen shows only what fits.
    <div className="flex h-screen flex-col overflow-hidden bg-bg text-fg">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line bg-surface px-8 py-4">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-muted">{ontology.data?.title ?? 'Concord'} · Call board</p>
          <h1 className="truncate text-2xl font-semibold tracking-tight">{mt.title}</h1>
        </div>
        <MeetingStatus m={mt} />
        <Link to={`/o/${id}/meetings/${meetingId}`} className="inline-flex items-center gap-1 text-sm text-muted hover:text-fg">
          <ArrowLeft className="size-4" aria-hidden /> Back to the meeting
        </Link>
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
                  <p className="mt-3 text-xl text-muted">{view.error ? 'The ontology’s terms couldn’t be loaded.' : 'Nothing from the ontology mentioned yet.'}</p>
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
      </main>

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface px-8 py-3 text-sm text-muted">
        <span data-testid="board-mode">{footerText(mt)}</span>
        {failures >= RECONNECT_AFTER ? (
          <span role="status" className="text-warn">
            Reconnecting…
          </span>
        ) : (
          <span>Preview: share this tab in your call. Concord will share it itself in a later release.</span>
        )}
      </footer>
    </div>
  );
}
