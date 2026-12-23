import type { ReactNode } from 'react';
import { policyGapFix, policyGapText, type GovernancePolicy, type PolicyGap } from '@concord/shared';
import { TriangleAlert } from 'lucide-react';

/**
 * Rules this group's members can't meet, so what waits on them would wait for ever. Those who run the group see
 * what to do about each; everyone else sees why nothing moves.
 */
export function PolicyGaps({ title, intro, gaps, policy, canFix, children }: { title: string; intro?: string; gaps: PolicyGap[]; policy: GovernancePolicy; canFix: boolean; children?: ReactNode }) {
  if (!gaps.length) return null;
  return (
    <section aria-label={title} className="rounded-lg border border-warn/40 bg-warn-soft p-4 text-sm">
      <h3 className="flex items-start gap-2 font-semibold">
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
        {title}
      </h3>
      {intro && <p className="mt-1 text-muted">{intro}</p>}
      <ul className="mt-2 space-y-2">
        {gaps.map((g) => (
          <li key={`${g.kind} ${g.level} ${g.need}`}>
            {policyGapText(policy, g)}
            {canFix && <span className="block text-xs text-muted">{policyGapFix(policy, g)}</span>}
          </li>
        ))}
      </ul>
      {children && <div className="mt-3 flex flex-wrap items-center gap-2">{children}</div>}
    </section>
  );
}
