import { useId } from 'react';
import type { ChangeOp, OntologyDiff } from '@concord/shared';
import { Minus, Pencil, Plus, Archive } from 'lucide-react';
import { describeOp, type Labeler } from '../lib/ontology';
import { Button, cx, EmptyState } from './ui';
import { canEditOp } from './ChangeRequestEdit';

const TONE = {
  add: { cls: 'border-l-ok', icon: Plus, iconCls: 'text-ok bg-ok-soft' },
  remove: { cls: 'border-l-danger', icon: Minus, iconCls: 'text-danger bg-danger-soft' },
  modify: { cls: 'border-l-accent', icon: Pencil, iconCls: 'text-accent bg-accent-soft' },
  deprecate: { cls: 'border-l-warn', icon: Archive, iconCls: 'text-warn bg-warn-soft' },
};

export function OpCards({ ops, label, onEdit, onRemove }: { ops: ChangeOp[]; label: Labeler; onEdit?: (index: number) => void; onRemove?: (index: number) => void }) {
  const ids = useId();
  if (!ops.length) return <EmptyState title="No changes proposed yet">The author, or the AI, still needs to draft the actual ontology changes.</EmptyState>;
  return (
    <ul className="space-y-2" aria-label="Proposed changes">
      {ops.map((op, i) => {
        const d = describeOp(op, label);
        const t = TONE[d.tone];
        const Icon = t.icon;
        return (
          <li key={i} className={cx('flex gap-3 rounded-lg border border-l-4 border-line bg-surface p-3', t.cls)}>
            <span className={cx('mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md', t.iconCls)}>
              <Icon className="size-3.5" />
            </span>
            <div className="min-w-0 flex-1 break-words">
              <div className="text-sm" id={`${ids}-${i}`}>
                <span className="text-muted">{d.verb}</span> {d.title && <strong className="font-semibold">{d.title}</strong>}
              </div>
              {d.lines.map((l, j) => (
                <p key={j} className={cx('mt-0.5 text-sm', l.startsWith('“') ? 'text-fg/85' : 'text-muted')}>
                  {l}
                </p>
              ))}
              {(onEdit || onRemove) && <div className="mt-2 flex flex-wrap gap-2">
                {onEdit && canEditOp(op) && <Button size="sm" variant="ghost" icon={Pencil} aria-describedby={`${ids}-${i}`} onClick={() => onEdit(i)}>Edit</Button>}
                {onRemove && <Button size="sm" variant="ghost" aria-describedby={`${ids}-${i}`} onClick={() => onRemove(i)}>Remove this edit</Button>}
              </div>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function TermChanges({ diff }: { diff?: OntologyDiff }) {
  if (!diff?.terms.length) return null;
  return (
    <ul className="space-y-1 text-sm">
      {diff.terms.map((t, i) => (
        <li key={i}>
          <span className={cx('mr-1.5 text-xs font-semibold uppercase', t.change === 'added' ? 'text-ok' : t.change === 'removed' ? 'text-danger' : t.change === 'deprecated' ? 'text-warn' : 'text-accent')}>{t.change}</span>
          {t.label ?? t.iri}
          {t.details.length > 0 && <span className="text-xs text-muted"> — {t.details.join('; ')}</span>}
        </li>
      ))}
    </ul>
  );
}
