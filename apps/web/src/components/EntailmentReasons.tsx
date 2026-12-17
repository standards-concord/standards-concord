import type { ClassificationReason } from '@concord/core/types';
import { LevelBadge } from './badges';

/**
 * What the reasoner found comparing the last release with this one (Release.entailments): the differences in
 * what existing classes entail that made the release major, or a note that it could not compare them.
 */
export function EntailmentReasons({ reasons, prior }: { reasons?: ClassificationReason[]; prior?: string }) {
  if (!reasons?.length) return null;
  const before = prior ? `v${prior}` : 'the previous release';
  const raised = reasons.filter((r) => r.level === 'major');
  if (!raised.length) {
    return (
      <section aria-label="What the reasoner found" className="rounded-lg bg-surface-2 p-3 text-xs text-muted">
        {reasons.map((r, i) => <p key={i}>{r.message}</p>)}
      </section>
    );
  }
  return (
    <section aria-label="What the reasoner found" className="rounded-lg border border-warn/40 bg-warn-soft p-3 text-sm">
      <p className="flex flex-wrap items-center gap-2 font-medium">
        <LevelBadge level="major" /> Together, the changes alter what existing classes entail
      </p>
      <p className="mt-1 text-xs text-muted">
        No change was major on its own. The reasoner compared {before} with this release over the classes {before} already had, so data that uses them may be classified differently.
      </p>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        {raised.map((r, i) => (
          <li key={i}>
            {r.message}
            <span className="ml-1 font-mono text-[0.7rem] text-subtle">{r.rule}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
