import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { Meeting, MeetingAnalysis, ScribeLine, ScribeSuggestion, UseCase } from '@concord/shared';
import { callDraftRunning, useCaseLabel } from '@concord/shared';
import { ArrowLeft, Bot, Hash, CircleHelp, ClipboardList, Gavel, Lightbulb, ListChecks, MessageSquare, MessageSquareWarning, Pencil, PhoneOff, Presentation, Repeat, Send, ScanSearch, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { useAction, useAsync } from '../../lib/hooks';
import { formatDate, plural, relativeTime, titleCase } from '../../lib/format';
import { Badge, Button, Card, CardHeader, EmptyState, ErrorCard, InlineError, LinkButton, Loading, Segmented, Spinner, Toggle } from '../../components/ui';
import { Disclosure } from '../../components/Disclosure';
import { Markdown } from '../../components/Markdown';
import { UseCaseRefLink } from '../../components/UseCaseSharing';
import { useOntology } from './Layout';
import { channelAllowed } from './Meetings';
import { useSession } from '../../lib/session';
import { usePageTitle } from '../../lib/pageTitle';
import { DeleteMeetingDialog, EditMeetingDialog, TranscriptEditor } from '../../components/MeetingEdit';
import { ChatToggle, MeetingStatus, ShareToggle, useCanFacilitate, VoiceToggle, whenHeld } from './Meetings';
import { IssuesCard, LineMarkBadge, MarkedItems, MinutesCard, lineText } from './MinutesRecord';
import { CallDraftsCard } from '../../components/CallDrafts';
import { IssueCommentsCard } from '../../components/IssueComments';
import { CallVoteCard } from '../../components/CallVote';
import { IrcScribeCard, ScribeDialog, ScribeWrote } from '../../components/IrcScribe';

const SPEAKER_COLORS = ['#2563eb', '#c2410c', '#15803d', '#9333ea', '#be185d', '#0e7490', '#a16207', '#4f46e5'];

type View = 'summary' | 'transcript' | 'prompts' | 'extracted';
const VIEWS: [View, string][] = [
  ['summary', 'Summary'],
  ['transcript', 'Transcript'],
  ['prompts', 'Bot prompts'],
  ['extracted', 'Extracted items'],
];

function fmtT(t?: number) {
  if (t === undefined) return '';
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** How often a live call's page asks for new lines and prompts. */
const LIVE_POLL_MS = 2000;

export function MeetingDetailPage() {
  const { meetingId = '' } = useParams();
  const { id, userById, ontology } = useOntology();
  const nav = useNavigate();
  const [dialog, setDialog] = useState<'edit' | 'delete' | 'scribe'>();
  // What Concord wrote in the channel, and what sounds like a decision: from the live updates.
  const [scribed, setScribed] = useState<{ written: ScribeLine[]; suggestions?: ScribeSuggestion[] }>();
  const [editing, setEditing] = useState(false);
  const m = useAsync(() => api.meeting(meetingId), [meetingId], { keep: `meeting|${meetingId}` });
  usePageTitle('item', m.data?.title);
  const [view, setView] = useState<View>('summary');
  const [proposed, setProposed] = useState<{ useCases: UseCase[] }>();
  const scrollRef = useRef<HTMLDivElement>(null);
  const live = m.data?.status === 'live';
  const scheduled = m.data?.status === 'scheduled';
  const waitingBot = !!m.data?.bot && ['scheduled', 'joining', 'in-call'].includes(m.data.bot.status) && !live && !scheduled;
  const processing = m.data?.status === 'processing';

  // Live updates while the call is on: the page asks for what's new every couple of seconds. The transcript
  // only grows, so the lines the page has are the cursor; asking again (or twice at once) never duplicates a line.
  const transcriptLength = useRef(0);
  transcriptLength.current = m.data?.transcript.length ?? 0;
  // Whether the lines the page has are in the order the channel's merge gave them (ircListen.mergeIntoCall).
  const hasMerged = useRef(false);
  hasMerged.current = m.data?.irc?.merged !== undefined;
  useEffect(() => {
    if (!live) return;
    let asking = false;
    // A reply that arrives after the page moved on (another meeting, or the call ended) is dropped: clearing the
    // timer doesn't stop a request already sent, and its meeting would replace the one now shown.
    let gone = false;
    const t = setInterval(async () => {
      if (asking) return;
      asking = true;
      try {
        const u = await api.meetingUpdates(meetingId, transcriptLength.current, hasMerged.current);
        if (gone || u.meeting.id !== meetingId) return;
        m.setData((p) => ({ ...u.meeting, transcript: [...(p?.transcript ?? []).slice(0, u.from), ...u.lines] }));
        setScribed(u.irc);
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

  // Poll while the bot is joining or analysis is running.
  useEffect(() => {
    if (!waitingBot && !processing) return;
    const t = setInterval(() => void m.reload(), 4000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingBot, processing]);

  // A change being drafted after the call (during it, the live updates bring it). A run that stopped isn't waited for.
  const drafting = !live && !!m.data?.callDrafts?.some((d) => callDraftRunning(d));
  useEffect(() => {
    if (!drafting) return;
    const t = setInterval(() => void m.reload(), 2000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drafting]);

  // A call from a calendar invite: check now and then for the bot being booked or joining.
  useEffect(() => {
    if (!scheduled) return;
    const t = setInterval(() => void m.reload(), 30_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scheduled]);

  useEffect(() => {
    if (!live) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [m.data?.transcript.length, live]);

  const colorFor = useMemo(() => {
    const speakers = [...new Set((m.data?.transcript ?? []).map((l) => l.speaker))];
    return (s: string) => SPEAKER_COLORS[Math.max(0, speakers.indexOf(s)) % SPEAKER_COLORS.length];
  }, [m.data?.transcript]);

  const analyse = useAction(async () => m.setData(await api.analyseMeeting(meetingId)));
  const canFacilitate = useCanFacilitate();
  const update = useAction(async (changes: { postPromptsToChat?: boolean; shareBoard?: boolean; voice?: boolean; skip?: boolean; approve?: boolean }) => m.setData(await api.updateMeeting(meetingId, changes)));
  // What Concord shares in the call, for the people who run it to check: only while it is sharing.
  const sharing = live && !!m.data?.boardShared && !!m.data && canFacilitate(m.data);
  // Whether Concord can speak in real calls here (the server needs VOICE_ENABLED and an OpenAI key).
  const botInfo = useAsync(() => api.meetBot(), []);
  const sharedLink = useAsync(() => (sharing ? api.sharedBoardLink(meetingId) : Promise.resolve(undefined)), [sharing, meetingId]);
  const end = useAction(async () => {
    try {
      m.setData(await api.endMeeting(meetingId));
    } finally {
      // If the bot couldn't be removed, the meeting now says so; show it.
      void m.reload();
    }
  });
  const stopIrc = useAction(async () => m.setData(await api.stopIrc(meetingId)));
  const readIrc = useAction(async () => m.setData(await api.readIrc(meetingId)));
  const dismiss = useAction(async () => {
    try {
      m.setData(await api.dismissBooking(meetingId));
    } finally {
      void m.reload();
    }
  });
  const { session } = useSession();
  const [posting, setPosting] = useState<number>();
  const postPrompt = useAction(async (i: number) => {
    setPosting(i);
    try {
      m.setData(await api.postPrompt(meetingId, i));
    } finally {
      setPosting(undefined);
      // The prompt records why posting failed; show it even when the request failed.
      void m.reload();
    }
  });
  const propose = useAction(async () => {
    const r = await api.proposeFromMeeting(meetingId);
    setProposed({ useCases: r.useCases });
    void m.reload();
  });
  // Which use cases each transcript line fed into.
  const lineUseCases = useMemo(() => {
    const map = new Map<number, { id: string; number: number; groupNumber?: number }[]>();
    for (const u of m.data?.useCases ?? []) for (const i of u.sourceLines ?? []) map.set(i, [...(map.get(i) ?? []), { id: u.id, number: u.number, groupNumber: u.groupNumber }]);
    return map;
  }, [m.data?.useCases]);

  if (m.error && !m.data) return <ErrorCard error={m.error} onRetry={m.reload} />;
  if (!m.data) return <Loading />;
  const mt = m.data;
  const a = mt.analysis;
  // Posting into the meeting chat needs a bot in the call (or a simulated one).
  const mayRun = canFacilitate(mt);
  // Uploaders and whoever ran a simulation can analyse their own calls too.
  const mayAnalyse = mayRun || (mt.createdBy === session?.user?.id && (mt.source === 'upload' || mt.source === 'simulation'));
  // The same people can put it right or delete it, once it is over.
  const mayEdit = mayAnalyse && !live && !scheduled && !waitingBot;
  const removedBy = mt.linesRemoved && userById(mt.linesRemoved.by)?.name;
  const botInCall = mt.bot?.status === 'joining' || mt.bot?.status === 'in-call';
  // Reading the group's IRC channel beside a call Concord's bot is in (services/ircListen.ts attachChannel).
  const reading = !!mt.irc && ['starting', 'listening', 'stopping'].includes(mt.irc.state);
  const canRead = !!botInfo.data?.irc?.enabled && (mt.source === 'simulation' ? !!mt.simulation && !mt.simulation.stopped && !mt.simulation.finished : botInCall);
  const readAllowed = channelAllowed(botInfo.data?.irc?.approval, ontology.ircAllowed, ontology.ircChannel ?? '');
  // Writing the minutes there too (services/ircScribe.ts): switched on for this server, and not already.
  const scribing = reading && mt.irc?.mode === 'scribe';
  const canScribe = !!botInfo.data?.irc?.write && !scribing && (reading ? mt.irc?.state === 'listening' : canRead) && !!ontology.ircChannel;
  const hasChat = mt.source === 'simulation' || mt.source === 'google-meet-bot' || mt.source === 'calendar-invite';
  const canPostNow = live && (mt.source === 'simulation' || (mt.bot?.provider === 'recall' && ['joining', 'in-call'].includes(mt.bot.status)));

  const transcriptCard = (
    <Card>
      <CardHeader
        title="Transcript"
        subtitle={
          live
            ? 'Streaming live…'
            : `${plural(mt.transcript.length, 'line')}${mt.linesRemoved ? `. ${plural(mt.linesRemoved.count, 'line')} removed${removedBy ? ` by ${removedBy}` : ''}, ${formatDate(mt.linesRemoved.at)}` : ''}`
        }
        actions={
          live ? (
            <Spinner />
          ) : mayEdit && !editing && mt.transcript.length ? (
            <Button size="sm" variant="ghost" icon={Pencil} onClick={() => setEditing(true)}>
              Edit transcript
            </Button>
          ) : undefined
        }
      />
      {editing ? (
        <TranscriptEditor
          m={mt}
          onDone={(saved) => {
            setEditing(false);
            if (saved) m.setData(saved);
          }}
        />
      ) : (
      <div ref={scrollRef} className="max-h-[70vh] space-y-3 overflow-y-auto p-5">
        {waitingBot && !mt.transcript.length && (
          <div className="flex items-center gap-2 text-sm text-muted">
            <Spinner /> The bot is {mt.bot?.status === 'in-call' ? 'in the call — transcript will appear shortly' : `${mt.bot?.status}…`}
          </div>
        )}
        {scheduled && mt.calendar && (
          <p className="text-sm text-muted">
            {mt.calendar.approval === 'pending'
              ? `The bot was invited${mt.calendar.organizer ? ` (organiser: ${mt.calendar.organizer})` : ''}. It won’t join until one of the ontology’s owners, stewards or editors approves${mt.calendar.recurring ? ' the series' : ''}.`
              : mt.calendar.skip
                ? 'The bot is skipping this call.'
                : `The bot joins when the call starts, ${relativeTime(mt.calendar.start)}. The host may need to admit it. The transcript streams in here live.`}
          </p>
        )}
        {!mt.transcript.length && !waitingBot && !scheduled && <p className="text-sm text-muted">No transcript yet.</p>}
        {mt.transcript.map((l, i) => (
          <div key={i} id={`line-${i}`} className={`flex gap-3 ${lineUseCases.has(i) ? 'rounded-md bg-accent-soft/30 -mx-2 px-2 py-1' : ''}`}>
            <span className="w-10 shrink-0 pt-0.5 text-right font-mono text-[0.7rem] text-subtle">{fmtT(l.t)}</span>
            <div className="min-w-0">
              <span className="text-xs font-semibold" style={{ color: colorFor(l.speaker) }}>
                {l.speaker}
              </span>
              <LineMarkBadge l={l} />
              {l.from === 'irc' && (
                <span className="ml-1.5 rounded bg-surface-2 px-1 font-mono text-[0.65rem] text-muted" title="Typed in the group’s IRC channel, not said in the call">
                  in {mt.irc?.channel ?? 'IRC'}
                </span>
              )}
              <p className={`text-sm leading-relaxed ${l.mark === 'topic' || l.mark === 'subtopic' ? 'font-semibold' : ''}`}>{lineText(l, mt.minutes)}</p>
              {lineUseCases.get(i)?.map((u) => (
                <Link key={u.id} to={`/o/${id}/use-cases/${u.id}`} className="mt-1 mr-1 inline-block rounded-full bg-accent-soft px-1.5 py-0.5 font-mono text-[0.65rem] text-accent hover:underline" title="This line fed into a use case">
                  {useCaseLabel(u)}
                </Link>
              ))}
            </div>
          </div>
        ))}
      </div>
      )}
    </Card>
  );
  const promptsCard = (
    <Card>
      <CardHeader icon={Bot} title="Co-lead bot prompts" subtitle="Gaps and follow-up questions the bot raised" />
      {hasChat && mayRun && (live || scheduled) && (
        <div className="border-b border-line px-5 py-3">
          <ChatToggle checked={!!mt.postPromptsToChat} onChange={(v) => void update.run({ postPromptsToChat: v })} disabled={update.pending} />
          {mt.chatNoticeError && (
            <p className="mt-2 text-xs text-danger" data-testid="chat-notice-error">
              {mt.chatNoticeError}
            </p>
          )}
          <div className="mt-3">
            <ShareToggle m={mt} onChange={(v) => void update.run({ shareBoard: v })} disabled={update.pending} />
          </div>
          <div className="mt-3">
            <VoiceToggle m={mt} available={mt.source === 'simulation' || !!botInfo.data?.voice} onChange={(v) => void update.run({ voice: v })} disabled={update.pending} />
          </div>
        </div>
      )}
      <ul className="divide-y divide-line">
        {mt.facilitatorPrompts.map((p, i) => (
          <li key={i} className="flex gap-2 px-5 py-3 text-sm" data-testid="facilitator-prompt">
            {p.posted ? <MessageSquare className="mt-0.5 size-4 shrink-0 text-accent" /> : <Lightbulb className="mt-0.5 size-4 shrink-0 text-warn" />}
            <div className="min-w-0 flex-1">
              <p>{p.text}</p>
              <p className="mt-0.5 text-xs text-subtle">
                {fmtT(p.t)} {p.posted ? `· posted in the Meet chat${mt.source === 'simulation' ? ' (simulated)' : ''}` : '· suggested to the facilitator'}
              </p>
              {p.postError && !p.posted && <p className="mt-0.5 text-xs text-danger">Couldn’t post: {p.postError}</p>}
              {p.postUncertain && !p.posted && <p className="mt-0.5 text-xs text-warn">This may already be in the call’s chat: posting it was interrupted. Check the chat before posting it again.</p>}
              {!p.posted && canPostNow && mayRun && (
                <Button size="sm" variant="ghost" icon={Send} className="-ml-2 mt-1" loading={posting === i} disabled={posting !== undefined} onClick={() => void postPrompt.run(i)}>
                  Post in the Meet chat
                </Button>
              )}
            </div>
          </li>
        ))}
        {!mt.facilitatorPrompts.length && <li className="px-5 py-4 text-sm text-muted">{live ? 'Listening for gaps…' : 'No prompts were raised.'}</li>}
      </ul>
    </Card>
  );
  // After the call, show a summary first; transcript, prompts and extracted items are a click away.
  const showViews = !live && !scheduled && !processing;
  // Changes drafted in the call: asked for during it, and kept after it until a facilitator opens them.
  const draftsCard = !scheduled && <CallDraftsCard m={mt} ontologyId={id} mayOpen={mayRun} onChange={(x) => m.setData(x)} />;
  // While the call is on: facilitators put a change request to it; everyone sees the one put.
  const voteCard = live && (mayRun || !!mt.callVote) && <CallVoteCard m={mt} ontologyId={id} mayPut={mayRun} onChange={(x) => m.setData(x)} />;
  // Concord writing the minutes in the channel: its controls for the people who run the call, what it wrote for all.
  const scribeCard = live && scribing && <IrcScribeCard m={mt} written={scribed?.written ?? []} suggestions={scribed?.suggestions} mayRun={mayRun} onChange={(x) => m.setData(x)} />;

  return (
    <div>
      <Link to={`/o/${id}/meetings`} className="mb-4 inline-flex items-center gap-1 text-sm text-muted hover:text-fg">
        <ArrowLeft className="size-4" /> Meetings
      </Link>
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold">{mt.title}</h2>
            <MeetingStatus m={mt} />
          </div>
          <p className="text-xs text-muted">
            {whenHeld(mt, true)}
            {mt.meetingUrl && (
              <>
                {' '}
                ·{' '}
                <a href={mt.meetingUrl} className="text-accent hover:underline" target="_blank" rel="noreferrer">
                  {mt.meetingUrl}
                </a>
              </>
            )}
            {mt.bot && <> · bot via {mt.bot.provider}</>}
          </p>
          {mt.calendar && (
            <p className="mt-0.5 flex flex-wrap items-center gap-1 text-xs text-muted" data-testid="meeting-calendar">
              From a calendar invite: {formatDate(mt.calendar.start, true)}
              {mt.calendar.recurring && (
                <>
                  {' '}
                  · <Repeat className="size-3" /> part of a series
                </>
              )}
              {mt.calendar.organizer && <> · organised by {mt.calendar.organizer}</>}
            </p>
          )}
          {mt.calendar?.approvalNote && (
            <p className="mt-1 text-sm text-warn" data-testid="approval-note">
              {mt.calendar.approvalNote}
              {scheduled && mt.calendar.approval === 'pending' && ' A facilitator needs to approve it again.'}
            </p>
          )}
          {mt.irc && <IrcStatus m={mt} />}
          {mt.bot?.leaving && <p className="mt-1 text-sm text-warn">You ended the call, but the bot couldn’t be removed yet. Concord keeps trying and analyses the call once it has left.</p>}
          {mt.bot?.error && <p className="mt-1 text-sm text-danger">Bot error: {mt.bot.error}</p>}
          {mt.bot?.cancelError && (
            <p className="mt-1 text-sm text-warn" data-testid="cancel-error">
              The bot booked earlier hasn’t been cancelled yet ({mt.bot.cancelError}). Concord keeps trying, and ignores anything it sends meanwhile.
            </p>
          )}
          {mt.withdrawn && (
            <p className="mt-1 text-sm text-warn" data-testid="withdrawn-note">
              This call was cancelled. Only facilitators see it, until Recall.ai confirms its bot has gone.
            </p>
          )}
          {mt.bot?.unconfirmed && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-warn" data-testid="unconfirmed-booking">
              <span>Recall.ai never confirmed this call’s bot booking, and it can no longer be checked by sending it again. Concord keeps looking for the bot, and won’t book another until it knows.</span>
              {mayRun && (
                <Button variant="secondary" loading={dismiss.pending} onClick={() => void dismiss.run()}>
                  It has gone: let the booking go
                </Button>
              )}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {scheduled && mt.calendar && mayRun && mt.calendar.approval === 'pending' && (
            <Button variant="primary" loading={update.pending} onClick={() => void update.run({ approve: true })}>
              {mt.calendar.recurring ? 'Approve the bot for this series' : 'Approve the bot joining'}
            </Button>
          )}
          {scheduled && mt.calendar && mayRun && mt.calendar.approval !== 'pending' && (
            <span className="inline-flex items-center gap-2 text-sm">
              <Toggle checked={!mt.calendar.skip} onChange={(v) => void update.run({ skip: !v })} disabled={update.pending} ariaLabel="Bot joins this call" />
              <span aria-hidden>{mt.calendar.skip ? 'Skipping this call' : 'Bot joins this call'}</span>
            </span>
          )}
          {live && (
            <LinkButton to={`/o/${id}/meetings/${mt.id}/board`} target="_blank" rel="noopener" icon={Presentation}>
              Open the call board<span className="sr-only"> (opens in a new tab)</span>
            </LinkButton>
          )}
          {sharing && sharedLink.data && (
            <a href={sharedLink.data.url} target="_blank" rel="noopener noreferrer" className="text-sm text-accent underline underline-offset-2">
              See what Concord shares<span className="sr-only"> (opens in a new tab)</span>
            </a>
          )}
          {live && mayRun && mt.source === 'irc' && (
            <Button icon={PhoneOff} loading={stopIrc.pending} disabled={mt.irc?.state === 'stopping'} onClick={() => void stopIrc.run()}>
              {mt.irc?.state === 'stopping' ? 'Leaving the channel…' : 'Stop listening'}
            </Button>
          )}
          {live && mayRun && mt.source !== 'irc' && reading && (
            <Button icon={Hash} loading={stopIrc.pending} disabled={mt.irc?.state === 'stopping'} onClick={() => void stopIrc.run()}>
              {mt.irc?.state === 'stopping' ? 'Leaving the channel…' : `Stop reading ${mt.irc!.channel}`}
            </Button>
          )}
          {live && mayRun && mt.source !== 'irc' && !reading && canRead && ontology.ircChannel && (
            <Button icon={Hash} loading={readIrc.pending} disabled={!readAllowed} title={readAllowed ? undefined : 'A Concord administrator has to allow the channel first, on the Meetings page.'} onClick={() => void readIrc.run()}>
              Read {ontology.ircChannel}
            </Button>
          )}
          {live && mayRun && mt.source !== 'irc' && canScribe && (
            <Button icon={Hash} disabled={!readAllowed} title={readAllowed ? undefined : 'A Concord administrator has to allow the channel first, on the Meetings page.'} onClick={() => setDialog('scribe')}>
              Write the minutes in {mt.irc?.channel ?? ontology.ircChannel}
            </Button>
          )}
          {live && mayRun && mt.source !== 'irc' && (
            <Button icon={PhoneOff} loading={end.pending} onClick={() => void end.run()}>
              End call and analyse
            </Button>
          )}
          {!a && mt.status !== 'live' && !botInCall && mayAnalyse && (
            <Button icon={ScanSearch} loading={analyse.pending || processing} onClick={() => void analyse.run()} disabled={!mt.transcript.length}>
              Analyse transcript
            </Button>
          )}
          {a && !mt.useCases?.length && (
            <Button variant="primary" icon={ClipboardList} loading={propose.pending} onClick={() => void propose.run()}>
              Turn into use cases
            </Button>
          )}
          {mayEdit && (
            <>
              <Button variant="ghost" icon={Pencil} onClick={() => setDialog('edit')}>
                Edit
              </Button>
              <Button variant="ghost" icon={Trash2} onClick={() => setDialog('delete')}>
                Delete
              </Button>
            </>
          )}
        </div>
      </div>
      <InlineError error={analyse.error || propose.error || update.error || end.error || stopIrc.error || readIrc.error} />
      {dialog === 'edit' && <EditMeetingDialog m={mt} onClose={() => setDialog(undefined)} onSaved={(x) => m.setData(x)} />}
      {dialog === 'delete' && <DeleteMeetingDialog m={mt} onClose={() => setDialog(undefined)} onDeleted={() => nav(`/o/${id}/meetings`)} />}
      {dialog === 'scribe' && (
        <ScribeDialog meetingId={mt.id} channel={mt.irc?.channel ?? ontology.ircChannel ?? ''} server={botInfo.data?.irc?.server ?? ''} onClose={() => setDialog(undefined)} onStarted={(x) => m.setData(x)} />
      )}
      {proposed && !proposed.useCases.length && <Card className="mb-4 p-4 text-sm">Its use cases were made before, and their authors have since taken them back.</Card>}
      {!!proposed?.useCases.length && (
        <Card className="mb-4 p-4 text-sm">
          Created {proposed.useCases.length} use case{proposed.useCases.length === 1 ? '' : 's'}, shared with the working group. They quote what people said, so anyone quoted can withdraw their words. Change requests are public, so to draft changes from one, its author makes it public first.{' '}
          <Link to={`/o/${id}/use-cases`} className="text-accent hover:underline">
            Review them
          </Link>
        </Card>
      )}

      {!!mt.useCases?.length && (
        <Card className="mb-4">
          <CardHeader icon={ClipboardList} title={`Use cases from this call (${mt.useCases.length})`} subtitle="Highlighted lines in the transcript fed into them" />
          <ul className="divide-y divide-line" data-testid="meeting-use-cases">
            {mt.useCases.map((u) => (
              <li key={u.id} className="px-5 py-3">
                <UseCaseRefLink ontologyId={id} r={u} />
              </li>
            ))}
          </ul>
        </Card>
      )}

      {showViews && a ? (
        <>
          {!!mt.callDrafts?.length && <div className="mb-4">{draftsCard}</div>}
          <Segmented
            className="mb-4"
            label="Meeting views"
            value={view}
            onChange={setView}
            options={VIEWS.map(([key, label]) => ({
              value: key,
              label: (
                <>
                  {label}
                  {key === 'prompts' && <span className="text-subtle">{mt.facilitatorPrompts.length}</span>}
                  {key === 'extracted' && <span className="text-subtle">{a.useCases.length + a.terms.length + a.competencyQuestions.length + a.openQuestions.length}</span>}
                </>
              ),
            }))}
          />
          {view === 'summary' && (
            <>
              <MinutesCard m={mt} mayEdit={mayEdit} onSaved={(x) => m.setData(x)} />
              <ScribeWrote m={mt} />
              <SummaryView a={a} onOpen={setView} />
              <IssuesCard m={mt} />
              {mayRun && <IssueCommentsCard m={mt} onSaved={(x) => m.setData(x)} />}
            </>
          )}
          {view === 'transcript' && transcriptCard}
          {view === 'prompts' && promptsCard}
          {view === 'extracted' && <ExtractedView a={a} />}
        </>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_400px]">
          {transcriptCard}
          <div className="space-y-4">
            {scribeCard}
            {voteCard}
            {(live || !!mt.callDrafts?.length) && draftsCard}
            {promptsCard}
            <MinutesCard m={mt} mayEdit={mayEdit} onSaved={(x) => m.setData(x)} />
            {a ? (
              <SummaryView a={a} />
            ) : (
              <EmptyState icon={ScanSearch} title={live ? 'Analysis runs when the call ends' : processing ? 'Analysing…' : 'Not analysed yet'}>
                {live ? 'Keep watching — the transcript and bot prompts update live.' : 'Run the analysis to extract use cases, terms and questions.'}
              </EmptyState>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Section({ title, icon: Icon, children }: { title: string; icon?: typeof Bot; children: ReactNode }) {
  return (
    <div>
      <h4 className="mb-2 flex items-center gap-1.5 text-sm font-semibold">
        {Icon && <Icon className="size-3.5" />}
        {title}
      </h4>
      {children}
    </div>
  );
}

/** What a finished call came to: the summary, decisions and open disagreements, with counts of what was extracted. */
function SummaryView({ a, onOpen }: { a: MeetingAnalysis; onOpen?: (v: View) => void }) {
  // What the call produced. Counts of the machinery (bot prompts, transcript lines) are left out.
  const counts: [string, number, View][] = (
    [
      ['use case', a.useCases.length],
      ['term', a.terms.length],
      ['competency question', a.competencyQuestions.length],
      ['open question', a.openQuestions.length],
    ] as const
  ).map(([word, n]) => [n === 1 ? word : `${word}s`, n, 'extracted']);
  return (
    <Card>
      <CardHeader icon={ScanSearch} title="Summary" />
      <div className="space-y-5 p-5 text-sm">
        <Markdown text={a.summary} />
        <ul className="flex flex-wrap gap-2" aria-label="What the call produced">
          {counts.map(([label, n, v]) => (
            <li key={label}>
              {onOpen ? (
                <button type="button" onClick={() => onOpen(v)} className="rounded-lg border border-line px-2.5 py-1.5 text-left hover:border-accent hover:text-accent">
                  <span className="font-semibold tabular-nums">{n}</span> <span className="text-xs text-muted">{label}</span>
                </button>
              ) : (
                <span className="inline-block rounded-lg border border-line px-2.5 py-1.5">
                  <span className="font-semibold tabular-nums">{n}</span> <span className="text-xs text-muted">{label}</span>
                </span>
              )}
            </li>
          ))}
        </ul>
        {a.decisions.length > 0 && (
          <Section title="Decisions" icon={Gavel}>
            <MarkedItems kind="decision" a={a} />
          </Section>
        )}
        {!!a.actions?.length && (
          <Section title="Actions" icon={ListChecks}>
            <MarkedItems kind="action" a={a} />
          </Section>
        )}
        {a.disagreements.length > 0 && (
          <Section title="Unresolved disagreements" icon={MessageSquareWarning}>
            <ul className="space-y-2">
              {a.disagreements.map((d, i) => (
                <li key={i} className="rounded-lg bg-warn-soft p-2.5">
                  <div className="font-medium">{d.topic}</div>
                  <ul className="mt-1 space-y-0.5 text-xs">
                    {d.positions.map((p, j) => (
                      <li key={j}>
                        <strong>{p.speaker}:</strong> {p.position}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          </Section>
        )}
      </div>
    </Card>
  );
}

/** Use cases, terms (with the speakers' words one click away), competency and open questions. */
function ExtractedView({ a }: { a: MeetingAnalysis }) {
  const none = !a.useCases.length && !a.terms.length && !a.competencyQuestions.length && !a.openQuestions.length;
  return (
    <Card>
      <CardHeader icon={ScanSearch} title="Extracted items" subtitle="What Concord found in the call, to turn into use cases and a change request" />
      <div className="space-y-5 p-5 text-sm">
        {none && <p className="text-muted">Nothing was extracted from this call.</p>}
        {a.useCases.length > 0 && (
          <Section title={`Use cases (${a.useCases.length})`}>
            <ul className="space-y-2">
              {a.useCases.map((u, i) => (
                <li key={i} className="rounded-lg border border-line p-2.5">
                  <div className="font-medium">{u.title}</div>
                  {u.speaker && <div className="text-xs text-muted">raised by {u.speaker}</div>}
                  {u.sections.goal && <p className="mt-1 text-xs">{u.sections.goal}</p>}
                </li>
              ))}
            </ul>
          </Section>
        )}
        {a.terms.length > 0 && (
          <Section title={`Terms (${a.terms.length})`}>
            <ul className="space-y-3">
              {a.terms.map((t, i) => (
                <li key={i}>
                  <div className="flex items-center gap-1.5">
                    <span className="font-medium">{t.label}</span>
                    <Badge tone="outline">{titleCase(t.kind.replace(/([A-Z])/g, ' $1'))}</Badge>
                    {t.existingIri && <Badge tone="ok">exists</Badge>}
                  </div>
                  {t.definition && <p className="text-xs text-muted">{t.definition}</p>}
                  {!!t.evidence?.length && (
                    <Disclosure className="mt-1" tone="muted" title={<span className="text-xs">What was said ({t.evidence.length})</span>}>
                      {t.evidence.map((e, j) => (
                        <blockquote key={j} className="mt-1 border-l-2 border-line-strong pl-2 text-xs text-subtle italic">
                          “{e}”
                        </blockquote>
                      ))}
                    </Disclosure>
                  )}
                </li>
              ))}
            </ul>
          </Section>
        )}
        {a.competencyQuestions.length > 0 && (
          <Section title={`Competency questions (${a.competencyQuestions.length})`} icon={CircleHelp}>
            <ul className="list-disc space-y-1 pl-5">
              {a.competencyQuestions.map((q, i) => (
                <li key={i}>
                  {q.question} {q.askedBy && <span className="text-xs text-muted">— {q.askedBy}</span>}
                </li>
              ))}
            </ul>
          </Section>
        )}
        {a.openQuestions.length > 0 && (
          <Section title={`Open questions (${a.openQuestions.length})`}>
            <ul className="list-disc space-y-1 pl-5">
              {a.openQuestions.map((q, i) => (
                <li key={i}>{q}</li>
              ))}
            </ul>
          </Section>
        )}
      </div>
    </Card>
  );
}

/** Where Concord is listening, or why it left. */
function IrcStatus({ m }: { m: Meeting }) {
  const irc = m.irc!;
  const where = `${irc.channel} on ${irc.server}`;
  const sc = irc.mode === 'scribe' ? irc.scribe : undefined;
  const text = sc && (irc.state === 'starting' || irc.state === 'listening')
    ? irc.state === 'starting'
      ? `Joining ${where} to write the minutes…`
      : sc.state === 'paused'
        ? `Paused: ${sc.why ?? 'Concord isn’t writing for now'}. Concord is still in ${where}.`
        : sc.state === 'stood-down'
          ? `${sc.why ?? 'Someone else is scribing'}, so Concord is only listening in ${where}.`
          : `Writing the minutes in ${where}${irc.nick ? ` as ${irc.nick}` : ''}: short AI summaries of what each person says. Anyone in the channel can say “concord, stop”; in the call, “off the record”.${sc.chatNoticeError ? ` Concord couldn’t tell the call’s chat: ${sc.chatNoticeError}` : ''}`
    : irc.attached
    ? irc.state === 'starting'
      ? `Joining ${where}…`
      : irc.state === 'listening'
        ? `Reading ${where}${irc.nick ? ` as ${irc.nick}` : ''} beside the call. What is typed there goes into the minutes with what is said. Concord only listens; anyone in the channel can say “concord, bye” to make it leave.`
        : irc.state === 'stopping'
          ? `Leaving ${where}. ${irc.stopReason ?? ''}`
          : irc.state === 'error' && !irc.joinedAt
            ? `Concord couldn’t join ${where}. ${irc.error ?? irc.stopReason ?? ''}`
            : `Concord read ${where} and has left.${irc.merged !== undefined ? ` ${irc.merged} ${irc.merged === 1 ? 'line' : 'lines'} from the channel went into the transcript.` : ''} ${irc.stopReason ?? ''}`
    : irc.state === 'starting'
      ? `Joining ${where}…`
      : irc.state === 'listening'
        ? `Listening in ${where}${irc.nick ? ` as ${irc.nick}` : ''}. Concord only listens; anyone in the channel can say “concord, bye” to make it leave.`
        : irc.state === 'stopping'
          ? `Leaving ${where}. ${irc.stopReason ?? ''}`
          : irc.state === 'error' && !irc.joinedAt
            ? `Concord couldn’t join ${where}. ${irc.error ?? irc.stopReason ?? ''}`
            : `Concord listened in ${where} and has left. ${irc.stopReason ?? ''}`;
  return (
    <p role="status" data-testid="irc-status" className={`mt-1 text-sm ${irc.state === 'error' ? 'text-danger' : 'text-muted'}`}>
      {text.trim()}
    </p>
  );
}
