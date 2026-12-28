import { useRef, useState } from 'react';
import type { Meeting, ScribeLine, ScribeSuggestion } from '@concord/shared';
import { Hash, Pause, Play, Send, X } from 'lucide-react';
import { useAction } from '../lib/hooks';
import { scribeApi, type ScribeKind } from '../lib/ircScribeApi';
import { Badge, Button, Card, CardHeader, Dialog, Field, InlineError, Input, Select, Textarea } from './ui';

/**
 * Concord writing the minutes in the group's IRC channel during a call (docs/w3c-minutes.md, "Concord as scribe"):
 * the dialog that switches it on, and the card the people who run the call steer it from. Everyone else sees what
 * Concord wrote.
 */

/** "Write the minutes in #dpvcg": what it means, and a tick box, before anything is written in a public channel. */
export function ScribeDialog({ meetingId, channel, server, onClose, onStarted }: { meetingId: string; channel: string; server: string; onClose: () => void; onStarted: (m: Meeting) => void }) {
  const [ok, setOk] = useState(false);
  const start = useAction(async () => {
    onStarted(await scribeApi.start(meetingId));
    onClose();
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Write the minutes in ${channel}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={start.pending} disabled={!ok} onClick={() => void start.run()}>
            Start writing
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p>
          W3C channels are public, and RRSAgent keeps a public log. Concord will write a short AI summary of what each person says in this call, with the name they use in the call, in {channel} on {server}. What it writes can be read by anyone and can’t be taken back.
        </p>
        <p>Is someone already scribing? Concord can’t see what was said before it joins. If someone starts scribing, Concord stops writing and only listens.</p>
        <p>Decisions and actions go in only when you put them in. Anyone can stop it: in the channel by saying “concord, stop”, and in the call by saying “off the record”.</p>
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={ok} onChange={(e) => setOk(e.target.checked)} />
          <span>I know the channel is public, and the people in this call know Concord is taking notes.</span>
        </label>
        <InlineError error={start.error} />
      </div>
    </Dialog>
  );
}

const STATUS: Record<ScribeLine['status'], { label: string; tone: 'neutral' | 'ok' | 'warn' }> = {
  waiting: { label: 'waiting', tone: 'neutral' },
  said: { label: 'said', tone: 'ok' },
  unconfirmed: { label: 'may not have reached the channel', tone: 'warn' },
};

const newId = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

/** The scribe's card on a live call: pause and resume, the agenda and topic, suggestions, a line of your own, and what Concord wrote. */
export function IrcScribeCard({ m, written, suggestions, mayRun, onChange }: { m: Meeting; written: ScribeLine[]; suggestions?: ScribeSuggestion[]; mayRun: boolean; onChange: (m: Meeting) => void }) {
  const irc = m.irc!;
  const sc = irc.scribe!;
  const writing = sc.state === 'writing' || sc.state === 'starting';
  const act = useAction(async (f: () => Promise<Meeting>) => {
    onChange(await f());
    return true;
  });
  const [agenda, setAgenda] = useState((sc.agenda ?? []).join('\n'));
  const [topic, setTopic] = useState('');
  const [kind, setKind] = useState<Exclude<ScribeKind, 'topic'>>('decision');
  const [text, setText] = useState('');
  const [owner, setOwner] = useState('');
  // One id per line written, so a second click on the same line writes it once.
  const lineId = useRef(newId());
  const write = (k: ScribeKind, t: string, extra: { owner?: string; suggestion?: string; clientId?: string } = {}) =>
    act.run(() => scribeApi.line(m.id, { kind: k, text: t, ...extra, clientId: extra.clientId ?? newId() }));
  return (
    <Card className="mb-4">
      <CardHeader icon={Hash} title={`Minutes in ${irc.channel}`} subtitle={sc.topic ? `Topic: ${sc.topic}` : 'Short AI summaries of what each person says'} />
      <div className="space-y-5 p-5">
        {mayRun && (
          <div className="flex flex-wrap gap-2">
            {writing && (
              <Button icon={Pause} loading={act.pending} onClick={() => void act.run(() => scribeApi.pause(m.id))}>
                Pause
              </Button>
            )}
            {sc.state === 'paused' && (
              <Button icon={Play} loading={act.pending} onClick={() => void act.run(() => scribeApi.resume(m.id))}>
                Resume
              </Button>
            )}
            {sc.state === 'stood-down' && (
              <Button icon={Play} loading={act.pending} onClick={() => void act.run(() => scribeApi.resume(m.id))}>
                Write again
              </Button>
            )}
          </div>
        )}
        {mayRun && writing && (
          <>
            {!!suggestions?.length && (
              <section aria-label="Sounds like a decision">
                <h4 className="mb-2 text-sm font-medium">Sounds like a decision or an action</h4>
                <ul className="space-y-3">
                  {suggestions.map((g) => (
                    <Suggestion key={g.id} g={g} busy={act.pending} onWrite={(t) => void write(g.kind, t, { owner: g.owner, suggestion: g.id, clientId: `g:${g.id}` })} onDismiss={() => void act.run(() => scribeApi.dismiss(m.id, g.id))} />
                  ))}
                </ul>
              </section>
            )}
            <section aria-label="Agenda" className="space-y-2">
              <Field label="Agenda, one item a line">
                <Textarea rows={3} value={agenda} onChange={(e) => setAgenda(e.target.value)} />
              </Field>
              <Button size="sm" loading={act.pending} onClick={() => void act.run(() => scribeApi.agenda(m.id, agenda.split('\n').map((x) => x.trim()).filter(Boolean)))}>
                Save the agenda
              </Button>
              {!!sc.agenda?.length && (
                <ul className="space-y-1 text-sm">
                  {sc.agenda.map((item) => (
                    <li key={item} className="flex items-center justify-between gap-2">
                      <span>{item}</span>
                      <Button size="sm" variant="ghost" aria-label={`Take up ${item}`} disabled={act.pending || sc.topic === item} onClick={() => void write('topic', item)}>
                        {sc.topic === item ? 'On it' : 'Take up'}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex items-end gap-2">
                <Field label="Topic" className="flex-1">
                  <Input value={topic} onChange={(e) => setTopic(e.target.value)} />
                </Field>
                <Button
                  size="sm"
                  disabled={!topic.trim() || act.pending}
                  onClick={() => void write('topic', topic.trim()).then((ok) => ok && setTopic(''))}
                >
                  Write the topic
                </Button>
              </div>
            </section>
            <section aria-label="Write a line" className="space-y-2">
              <div className="grid gap-2 sm:grid-cols-[10rem_1fr]">
                <Field label="Kind of line">
                  <Select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
                    <option value="proposal">Proposed</option>
                    <option value="decision">Resolved</option>
                    <option value="action">Action</option>
                  </Select>
                </Field>
                <Field label="The line">
                  <Input value={text} onChange={(e) => setText(e.target.value)} maxLength={300} />
                </Field>
              </div>
              {kind === 'action' && (
                <Field label="Who takes it">
                  <Input value={owner} onChange={(e) => setOwner(e.target.value)} />
                </Field>
              )}
              <Button
                size="sm"
                icon={Send}
                disabled={!text.trim() || act.pending}
                onClick={() =>
                  void write(kind, text.trim(), { owner: kind === 'action' ? owner.trim() || undefined : undefined, clientId: lineId.current }).then((ok) => {
                    if (!ok) return;
                    setText('');
                    setOwner('');
                    lineId.current = newId();
                  })
                }
              >
                Write in {irc.channel}
              </Button>
            </section>
          </>
        )}
        <InlineError error={act.error} />
        <section aria-label="What Concord wrote">
          <h4 className="mb-2 text-sm font-medium">What Concord wrote</h4>
          {written.length ? (
            <ol className="space-y-1 font-mono text-xs" data-testid="scribe-written">
              {written.map((l) => (
                <li key={l.id} className="flex flex-wrap items-start gap-2">
                  <span className="min-w-0 flex-1 break-words">{l.text}</span>
                  <Badge tone={STATUS[l.status].tone}>{STATUS[l.status].label}</Badge>
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-sm text-muted">Nothing yet.</p>
          )}
        </section>
      </div>
    </Card>
  );
}

function Suggestion({ g, busy, onWrite, onDismiss }: { g: ScribeSuggestion; busy: boolean; onWrite: (text: string) => void; onDismiss: () => void }) {
  const [t, setT] = useState(g.text);
  const label = g.kind === 'decision' ? 'Decision' : g.kind === 'action' ? `Action${g.owner ? ` for ${g.owner}` : ''}` : 'Proposal';
  return (
    <li className="space-y-1">
      <Field label={label}>
        <Input value={t} onChange={(e) => setT(e.target.value)} maxLength={300} />
      </Field>
      <div className="flex gap-2">
        <Button size="sm" variant="primary" disabled={busy || !t.trim()} onClick={() => onWrite(t.trim())}>
          Put in the minutes
        </Button>
        <Button size="sm" variant="ghost" icon={X} disabled={busy} onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    </li>
  );
}

/** After the call: every line Concord wrote in the channel. */
export function ScribeWrote({ m }: { m: Meeting }) {
  const lines = m.irc?.wrote ?? [];
  if (!lines.length) return null;
  return (
    <details className="mb-4 rounded-lg border border-line p-4 text-sm">
      <summary className="cursor-pointer font-medium">
        What Concord wrote in {m.irc!.channel} ({lines.length} {lines.length === 1 ? 'line' : 'lines'})
      </summary>
      <ol className="mt-2 space-y-1 font-mono text-xs">
        {lines.map((l, i) => (
          <li key={i}>
            {l.text}
            {l.unsaid && <span className="font-sans text-muted"> (not confirmed in the channel: the call ended or the connection was lost first)</span>}
          </li>
        ))}
      </ol>
    </details>
  );
}
