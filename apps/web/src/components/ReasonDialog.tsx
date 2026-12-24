import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useAction } from '../lib/hooks';
import { restoreFocus } from '../lib/focus';
import { Button, Dialog, Field, InlineError, Textarea } from './ui';

/** Asks why before something that stops others' work (a veto, an objection, a request for changes). The reason is required. */
export function ReasonDialog({ open, onClose, title, children, label = 'Why?', hint, confirm, danger, initial = '', max = 2000, onConfirm, error, sent = 0 }: {
  open: boolean;
  onClose: () => void;
  title: string;
  /** What it does, in a sentence or two. */
  children: ReactNode;
  label?: string;
  hint: string;
  confirm: string;
  danger?: boolean;
  /** Text to start from, e.g. a comment already typed on the page. */
  initial?: string;
  max?: number;
  onConfirm: (reason: string) => Promise<unknown>;
  error?: unknown;
  /** Goes up each time a reason has been sent, so the next question starts empty. One cancelled or refused keeps what was typed. */
  sent?: number;
}) {
  const [reason, setReason] = useState('');
  const act = useAction(async () => {
    const pressed = document.activeElement;
    try {
      await onConfirm(reason.trim());
    } finally {
      restoreFocus(pressed); // Still there only if it was refused.
    }
  });
  const opener = useRef<Element>(null);
  const start = useRef(initial);
  start.current = initial;
  useEffect(() => {
    if (open) setReason((typed) => typed || start.current);
  }, [open]);
  useEffect(() => setReason(''), [sent]);
  // The dialog moves focus into itself as it opens, so what had it is noted while rendering.
  if (open && !opener.current) opener.current = document.activeElement;
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) {
      restoreFocus(opener.current);
      opener.current = null;
    }
    wasOpen.current = open;
  }, [open]);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant={danger ? 'danger' : 'primary'} loading={act.pending} disabled={!reason.trim()} onClick={() => void act.run()}>
            {confirm}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="text-sm">{children}</div>
        <Field label={label} hint={hint}>
          <Textarea value={reason} maxLength={max} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <InlineError error={error} />
      </div>
    </Dialog>
  );
}
