import { useState } from 'react';
import type { ChangeRequestDetail } from '@concord/shared';
import type { PropertyView } from '@concord/core/types';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { useOntology } from '../pages/ontology/Layout';
import { Reason, SaveButtons, useFormLifetime } from './CodeLists';
import { PROPOSED } from './DefineTerms';
import { OrderTick } from './OrderTick';
import { InlineError } from './ui';

/** Proposes that the order of a property's values matters, or that it doesn't. */
export function OrderForm({ term, onCancel, onProposed }: { term: PropertyView; onCancel: () => void; onProposed: (c: ChangeRequestDetail) => void }) {
  const { id, label } = useOntology();
  const was = !!term.ordered;
  const [ordered, setOrdered] = useState(was);
  const [reason, setReason] = useState('');
  const { ref, alive } = useFormLifetime();
  const name = `“${label(term.iri)}”`;
  const valid = ordered !== was;
  const save = useAction(async (submit: boolean) => {
    const title = ordered ? `Keep the values of ${name} in order` : `Stop keeping the values of ${name} in order`;
    const cr = await api.createChangeRequest(id, { title, description: reason.trim() || `${title}.`, kind: 'feature', ops: [{ op: 'setOrdered', iri: term.iri, ordered }], submit });
    if (alive.current) onProposed(cr);
  });
  return (
    <form ref={ref} aria-label={`Change whether the order of the values of ${label(term.iri)} matters`} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (valid) void save.run(true); }}>
      <h2 className="text-lg font-semibold">The order of the values of {name}</h2>
      <p className="text-sm text-muted">{PROPOSED}</p>
      <OrderTick checked={ordered} onChange={setOrdered} />
      {valid && (
        <p role="status" className="text-sm text-muted">
          {ordered
            ? 'Data that gives each value by itself will no longer be valid. It has to give them in one list. Rules about how many values there are will count the places in the list.'
            : 'Data that gives the values in a list will no longer be valid. It has to give each value by itself.'}
          {' '}The next release will have a new major version.
        </p>
      )}
      <Reason value={reason} onChange={setReason} />
      <InlineError error={save.error} />
      <SaveButtons cancel={onCancel} save={() => void save.run(false)} pending={save.pending} disabled={!valid} />
    </form>
  );
}
