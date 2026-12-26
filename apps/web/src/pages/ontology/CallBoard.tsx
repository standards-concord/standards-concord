import { useEffect, useMemo, useRef } from 'react';
import { Link, useParams } from 'react-router';
import { ArrowLeft, Lightbulb, MessageSquare } from 'lucide-react';
import { api } from '../../api';
import { useAsync } from '../../lib/hooks';
import { usePageTitle } from '../../lib/pageTitle';
import { boardTerms, nowDiscussing, type BoardTerm } from '../../lib/callBoard';
import { ErrorCard, Loading } from '../../components/ui';
import { MeetingStatus } from './Meetings';

/** How often the board asks for new lines and points while the call is on (as the meeting page does). */
const LIVE_POLL_MS = 2000;
const KIND_LABEL: Record<BoardTerm['kind'], string> = { class: 'Class', property: 'Property', code: 'Code' };

/**
 * The call board: one page, sized for a video tile, that follows a call as it happens. It is what Concord will
 * share as its screen in calls (docs/call-board.md); for now a facilitator can open it and share it themselves.
 * It shows the term being talked about, the last few lines heard, and the points the co-lead bot raised.
 */
export function CallBoardPage() {
  const { id = '', meetingId = '' } = useParams();
  const m = useAsync(() => api.meeting(meetingId), [meetingId]);
  const ontology = useAsync(() => api.ontology(id), [id]);
  const view = useAsync(() => api.view(id, 'working'), [id]);
  usePageTitle('item', m.data ? `Call board: ${m.data.title}` : undefined);
  const live = m.data?.status === 'live';
  const processing = m.data?.status === 'processing';

  // While the call is on, ask for what's new every couple of seconds. The lines the board has are the cursor, so
  // asking twice never shows a line twice; a reply that comes back after the board has moved on is dropped.
  const transcriptLength = useRef(0);
  transcriptLength.current = m.data?.transcript.length ?? 0;
  useEffect(() => {
    if (!live) return;
    let asking = false;
    let gone = false;
    const t = setInterval(async () => {
      if (asking) return;
      asking = true;
      try {
        const u = await api.meetingUpdates(meetingId, transcriptLength.current);
        if (gone || u.meeting.id !== meetingId) return;
        m.setData((p) => ({ ...u.meeting, transcript: [...(p?.transcript ?? []).slice(0, u.from), ...u.lines] }));
        if (u.meeting.status !== 'live') void m.reload();
      } catch {
        // Tried again on the next tick.
      } finally {
        asking = false;
      }
    }, LIVE_POLL_MS);
    return () => {
      gone = true;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, meetingId]);

  // Once the call ends, check now and then for its summary.
  useEffect(() => {
    if (!processing) return;
    const t = setInterval(() => void m.reload(), 4000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processing]);

  const terms = useMemo(() => boardTerms(view.data), [view.data]);
  const transcript = m.data?.transcript;
  const discussing = useMemo(() => (transcript ? nowDiscussing(transcript, terms) : undefined), [transcript, terms]);

  if (m.error && !m.data)
    return (
      <div className="p-6">
        <ErrorCard error={m.error} onRetry={m.reload} back={`/o/${id}/meetings`} />
      </div>
    );
  if (!m.data) return <Loading className="py-24" />;
  const mt = m.data;
  const recent = mt.transcript.slice(-3);
  const points = [...mt.facilitatorPrompts].reverse().slice(0, 3);
  const ended = !live && mt.status !== 'scheduled';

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

      <main className="grid min-h-0 flex-1 gap-5 px-8 py-5 lg:grid-cols-3">
        <div className="flex min-h-0 flex-col gap-5 lg:col-span-2">
          <section aria-labelledby="board-discussing" className="shrink-0 rounded-2xl border border-line bg-surface p-5">
            <h2 id="board-discussing" className="text-sm font-semibold tracking-wide text-muted uppercase">
              Now discussing
            </h2>
            {discussing ? (
              <div className="mt-3" data-testid="board-term">
                <p className="text-4xl font-semibold first-letter:uppercase">{discussing.label}</p>
                <p className="mt-1 text-sm font-medium text-accent">{KIND_LABEL[discussing.kind]} in the ontology</p>
                <p className="mt-2 line-clamp-3 text-xl leading-snug">{discussing.definition ?? 'No definition yet.'}</p>
              </div>
            ) : (
              <p className="mt-3 text-xl text-muted">{ended ? 'The call has ended.' : 'Nothing from the ontology mentioned yet.'}</p>
            )}
          </section>

          {ended && mt.analysis ? (
            <section aria-labelledby="board-summary" className="min-h-0 overflow-hidden rounded-2xl border border-line bg-surface p-5">
              <h2 id="board-summary" className="text-sm font-semibold tracking-wide text-muted uppercase">
                What the call agreed
              </h2>
              <p className="mt-3 line-clamp-4 text-lg leading-snug">{mt.analysis.summary}</p>
              {!!mt.analysis.decisions.length && (
                <ul className="mt-3 list-disc space-y-1 pl-6 text-lg">
                  {mt.analysis.decisions.map((d, i) => (
                    <li key={i}>{d}</li>
                  ))}
                </ul>
              )}
            </section>
          ) : (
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
                <p className="mt-3 text-lg text-muted">{processing ? 'Reading the call…' : 'Waiting for people to speak.'}</p>
              )}
            </section>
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
                  <span>{p.text}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-lg text-muted">{live ? 'Listening for gaps…' : 'No points were raised.'}</p>
          )}
        </section>
      </main>

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface px-8 py-3 text-sm text-muted">
        <span data-testid="board-mode">
          {ended ? 'Concord has left the call.' : mt.postPromptsToChat ? 'Chat: Concord posts its points in the call’s chat.' : 'Listening: Concord’s points go to the facilitator.'}
        </span>
        <span>Preview: share this tab in your call. Concord will share it itself in a later release.</span>
      </footer>
    </div>
  );
}
