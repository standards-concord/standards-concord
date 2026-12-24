// AUTHORED-BY Claude Opus 5.6
import { useState } from 'react';
import type { Meeting, TranscriptEdit, UseCaseRef } from '@concord/shared';
import { Undo2, X } from 'lucide-react';
import { api } from '../api';
import { useAction, useAsync } from '../lib/hooks';
import { plural } from '../lib/format';
import { UseCaseRefLink } from './UseCaseSharing';
import { Button, Dialog, Field, InlineError, Input, Loading, Textarea, cx } from './ui';

/** Its title and the day it was held. */
export function EditMeetingDialog({ m, onClose, onSaved }: { m: Meeting; onClose: () => void; onSaved: (m: Meeting) => void }) {
  const [title, setTitle] = useState(m.title);
  const [heldOn, setHeldOn] = useState(m.heldOn ?? '');
  const save = useAction(async () => {
    onSaved(await api.editMeeting(m.id, { title: title.trim(), heldOn }));
    onClose();
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title="Edit this meeting"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.pending} disabled={!title.trim()} onClick={() => void save.run()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Title" hint="A new title also replaces the old one in the activity feed.">
          <Input value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Date held">
          <Input type="date" value={heldOn} onChange={(e) => setHeldOn(e.target.value)} />
        </Field>
        <p className="text-xs text-muted">To correct or remove something that was said, open the transcript and choose Edit transcript.</p>
        <InlineError error={save.error} />
      </div>
    </Dialog>
  );
}

/** What happens to the use cases made from what is going, and the choice to leave them. */
function MadeFromIt({ m: { id: meetingId, ontologyId }, lines, hide, setHide }: { m: Meeting; lines?: TranscriptEdit[]; hide: boolean; setHide: (v: boolean) => void }) {
  const preview = useAsync(() => api.previewMeetingChange(meetingId, lines), [meetingId]);
  if (preview.error) return <InlineError error={preview.error} />;
  if (!preview.data) return <Loading />;
  const ucs: UseCaseRef[] = preview.data.useCases;
  if (!ucs.length) return null;
  return (
    <div className="space-y-2 rounded-lg border border-line p-3">
      <p>{ucs.length === 1 ? (lines ? 'This use case seems to draw on those lines:' : 'This use case was made from it:') : lines ? 'These use cases seem to draw on those lines:' : 'These use cases were made from it:'}</p>
      <ul className="space-y-1">
        {ucs.map((u) => (
          <li key={u.id}>
            <UseCaseRefLink ontologyId={ontologyId} r={u} showStatus={false} />
          </li>
        ))}
      </ul>
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-1 size-4 accent-[var(--accent)]" checked={hide} onChange={(e) => setHide(e.target.checked)} />
        <span>Hide {ucs.length === 1 ? 'it' : 'them'}, and any change drafted from {ucs.length === 1 ? 'it' : 'them'}, until the author has checked and shared {ucs.length === 1 ? 'it' : 'them'} again.</span>
      </label>
      {ucs.some((u) => u.visibility === 'public') && <p className="text-xs text-muted">A version of the ontology that is already published keeps what it says.</p>}
    </div>
  );
}

export function DeleteMeetingDialog({ m, onClose, onDeleted }: { m: Meeting; onClose: () => void; onDeleted: () => void }) {
  const [hide, setHide] = useState(true);
  const remove = useAction(async () => {
    await api.deleteMeeting(m.id, !hide);
    onDeleted();
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title="Delete this meeting?"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" loading={remove.pending} onClick={() => void remove.run()}>
            Delete meeting
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p>Its transcript, summary and title go for everyone, and can’t be brought back. The activity feed will say that you deleted a meeting, not which.</p>
        <MadeFromIt m={m} hide={hide} setHide={setHide} />
        <p className="text-xs text-muted">Copies people have already downloaded can’t be recalled.</p>
        <InlineError error={remove.error} />
      </div>
    </Dialog>
  );
}

/** The transcript as a form: put a line right, or take it out. Saved in one go, since the summary is written again each time. */
export function TranscriptEditor({ m, onDone }: { m: Meeting; onDone: (saved?: Meeting) => void }) {
  const [edits, setEdits] = useState<Record<number, { speaker: string; text: string; remove?: boolean }>>({});
  // The lines as they were when editing began: the page may load the meeting again meanwhile.
  const [lines] = useState(m.transcript);
  const [confirming, setConfirming] = useState(false);
  const changed: TranscriptEdit[] = Object.entries(edits).flatMap<TranscriptEdit>(([k, e]) => {
    const index = Number(k);
    const was = lines[index];
    if (e.remove || !e.text.trim()) return [{ index, was: was.text, remove: true }];
    return e.text.trim() === was.text && (e.speaker.trim() || was.speaker) === was.speaker ? [] : [{ index, was: was.text, speaker: e.speaker, text: e.text }];
  });
  const set = (i: number, patch: Partial<{ speaker: string; text: string; remove: boolean }>) => setEdits((all) => ({ ...all, [i]: { ...lines[i], ...all[i], ...patch } }));
  return (
    <div>
      <ul className="max-h-[70vh] space-y-3 overflow-y-auto p-5" aria-label="Lines of the transcript">
        {lines.map((l, i) => {
          const e = edits[i] ?? l;
          const gone = !!edits[i]?.remove;
          return (
            <li key={i} className="flex flex-wrap items-start gap-2 sm:flex-nowrap">
              <Input aria-label={`Speaker of line ${i + 1}`} className={cx('sm:w-40 sm:shrink-0', gone && 'line-through opacity-50')} value={e.speaker} disabled={gone} onChange={(x) => set(i, { speaker: x.target.value })} />
              <Textarea aria-label={`Line ${i + 1}`} rows={Math.min(6, Math.ceil(l.text.length / 70))} className={cx('min-w-0 flex-1', gone && 'line-through opacity-50')} value={e.text} disabled={gone} onChange={(x) => set(i, { text: x.target.value })} />
              <Button size="sm" variant="ghost" icon={gone ? Undo2 : X} aria-label={gone ? `Keep line ${i + 1}` : `Remove line ${i + 1}`} onClick={() => set(i, { remove: !gone })}>
                {gone ? 'Keep' : 'Remove'}
              </Button>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3">
        <Button variant="primary" disabled={!changed.length} onClick={() => setConfirming(true)}>
          {changed.length ? `Save ${plural(changed.length, 'change')}` : 'Save'}
        </Button>
        <Button variant="ghost" onClick={() => onDone()}>
          Cancel
        </Button>
      </div>
      {confirming && <ConfirmLines m={m} lines={changed} onClose={() => setConfirming(false)} onSaved={onDone} />}
    </div>
  );
}

function ConfirmLines({ m, lines, onClose, onSaved }: { m: Meeting; lines: TranscriptEdit[]; onClose: () => void; onSaved: (m: Meeting) => void }) {
  const [hide, setHide] = useState(true);
  const save = useAction(async () => onSaved(await api.editMeeting(m.id, { lines, keepUseCases: !hide })));
  const removed = lines.filter((l) => l.remove).length;
  const corrected = lines.length - removed;
  const what = [removed && `remove ${plural(removed, 'line')}`, corrected && `correct ${plural(corrected, 'line')}`].filter(Boolean).join(' and ');
  return (
    <Dialog
      open
      onClose={onClose}
      title={`${what[0].toUpperCase()}${what.slice(1)}?`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant={removed ? 'danger' : 'primary'} loading={save.pending} onClick={() => void save.run()}>
            {removed ? 'Remove and save' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p>
          The {removed ? 'removed' : 'old'} words go from the transcript for everyone, and can’t be brought back. The summary is written again without them. The activity feed says that you changed the transcript, not what it said.
        </p>
        <MadeFromIt m={m} lines={lines} hide={hide} setHide={setHide} />
        <p className="text-xs text-muted">Copies people have already downloaded can’t be recalled.</p>
        <InlineError error={save.error} />
      </div>
    </Dialog>
  );
}
