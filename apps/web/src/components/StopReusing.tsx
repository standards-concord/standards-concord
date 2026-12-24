import { useState } from 'react';
import type { ChangeRequestDetail, TermView } from '@concord/shared';
import { api } from '../api';
import { useAction, useAsync } from '../lib/hooks';
import { compactIri, plural } from '../lib/format';
import { useOntology } from '../pages/ontology/Layout';
import { InlineError, Loading } from './ui';
import { Reason, SaveButtons, useFormLifetime } from './CodeLists';
import { PROPOSED } from './DefineTerms';

/** Proposes taking back the reuse of another vocabulary's term, or says what here still uses it. */
export function StopReusingForm({ term, onSelect, onCancel, onProposed }: { term: TermView; onSelect: (iri: string) => void; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void }) {
  const { id, label, view } = useOntology();
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  // Asked of the server, which looks at every statement: the page's own copy doesn't have them all.
  const detail = useAsync(() => api.term(id, term.iri), [id, term.iri]);
  const uses = detail.data?.reuseUses;
  const name = term.label ?? label(term.iri);
  const save = useAction(async (submit: boolean) => {
    const cr = await api.createChangeRequest(id, {
      title: `Stop reusing “${name}”`, description: reason.trim() || `Nothing here uses ${compactIri(term.iri, view.data?.prefixes)}.`, kind: 'feature', submit, ops: [{ op: 'stopReusingTerm', iri: term.iri }],
    });
    if (alive.current) onProposed(cr);
  });
  const free = uses?.length === 0;
  return (
    <form ref={ref} aria-label={`Stop reusing ${name}`} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (free) void save.run(true); }}>
      <h2 className="text-lg font-semibold">Stop reusing “{name}”</h2>
      <p className="text-sm text-muted">Another vocabulary defines this term, and it stays as it is there. This ontology would no longer list it, and its label and notes here would go. {PROPOSED}</p>
      {detail.error ? <InlineError error={detail.error} /> : !uses ? <Loading /> : uses.length > 0 && (
        <div role="status" className="space-y-1 text-sm">
          <p>It can’t be taken out yet. {uses.length === 1 ? 'One thing here still depends' : `${plural(uses.length, 'thing')} here still depend`} on it. Change {uses.length === 1 ? 'that' : 'those'} first:</p>
          <ul aria-label="What uses it" className="list-disc space-y-1 pl-5">
            {uses.map((u) => (
              <li key={`${u.iri} ${u.via}`}>
                {!u.iri ? 'The ontology' : u.iri === term.iri ? 'What is said about it here' : <button type="button" className="text-left text-accent hover:underline" onClick={() => onSelect(u.iri!)}>{u.label ?? label(u.iri)}</button>}
                <span className="text-muted"> ({u.via})</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {free && <Reason value={reason} onChange={setReason} />}
      <InlineError error={save.error} />
      <SaveButtons cancel={onCancel} save={() => void save.run(false)} pending={save.pending} disabled={!free} />
    </form>
  );
}
