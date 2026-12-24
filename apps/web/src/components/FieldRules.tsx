import { PenLine, X } from 'lucide-react';
import type { ClassView, FieldRule } from '@concord/core/types';
import { fieldRuleText, heldRuleKey } from '@concord/core/field-rules';
import { useOntology } from '../pages/ontology/Layout';
import { ruleNotes, ruleWords } from '../lib/ontology';

export type FieldRuling = { between: 'add' | { rule: FieldRule; to: 'change' | 'remove' } };

/** A class's rules between properties as sentences, then those it has from broader classes. `onEdit` is missing for people who can't propose changes. */
export function FieldRuleList({ cls, above, onEdit }: { cls: ClassView; above: ClassView[]; onEdit?: (r: FieldRuling) => void }) {
  const { label } = useOntology();
  const button = 'inline-flex size-6 items-center justify-center align-middle text-muted';
  const item = (rule: FieldRule, from?: ClassView) => {
    const text = fieldRuleText(rule, ruleWords(label));
    return (
      <li key={`${from?.iri ?? ''} ${heldRuleKey(rule)}`}>
        {text}{from && <span className="text-muted"> (from {label(from.iri)})</span>}
        {onEdit && !from && (
          <span className="ml-1 whitespace-nowrap">
            <button type="button" className={`${button} hover:text-accent`} aria-label={`Change the rule ${text}`} title="Change" onClick={() => onEdit({ between: { rule, to: 'change' } })}><PenLine className="size-3.5" aria-hidden /></button>
            <button type="button" className={`${button} hover:text-danger`} aria-label={`Remove the rule ${text}`} title="Remove" onClick={() => onEdit({ between: { rule, to: 'remove' } })}><X className="size-3.5" aria-hidden /></button>
          </span>
        )}
        {ruleNotes(rule).map((line) => <p key={line} dir="auto" className="text-xs break-words whitespace-pre-line text-muted">{line}</p>)}
      </li>
    );
  };
  return <ul className="space-y-1">{(cls.fieldRules ?? []).map((r) => item(r))}{above.flatMap((k) => (k.fieldRules ?? []).map((r) => item(r, k)))}</ul>;
}
