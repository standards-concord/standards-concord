import { useState } from 'react';
import { useNavigate } from 'react-router';
import type { OntologyView } from '@concord/shared';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { useOntology } from '../pages/ontology/Layout';
import { Reason } from './CodeLists';
import { PROPOSED } from './DefineTerms';
import { Button, Dialog, Field, InlineError, Input, Textarea } from './ui';

const lines = (text: string) => [...new Set(text.split('\n').map((x) => x.trim()).filter(Boolean))];

/** Says who publishes and made the standard. It goes into the ontology itself, so the group agrees it. */
export function WhoseDialog({ metadata, onClose }: { metadata: OntologyView['metadata']; onClose: () => void }) {
  const nav = useNavigate();
  const { id } = useOntology();
  const [f, setF] = useState({ publisher: metadata.publisher ?? '', creators: metadata.creators.join('\n'), contributors: metadata.contributors.join('\n') });
  const [why, setWhy] = useState('');
  const same = (a: string[], b: string[]) => a.join('\n') === b.join('\n');
  const set = {
    ...(f.publisher.trim() !== (metadata.publisher ?? '') && { publisher: f.publisher.trim() }),
    ...(!same(lines(f.creators), metadata.creators) && { creators: lines(f.creators) }),
    ...(!same(lines(f.contributors), metadata.contributors) && { contributors: lines(f.contributors) }),
  };
  const changed = Object.keys(set).length > 0;
  const propose = useAction(async () => {
    const cr = await api.createChangeRequest(id, {
      title: 'Say whose standard this is',
      description: why.trim() || 'So that people who find the standard can see who is behind it.',
      kind: 'editorial',
      ops: [{ op: 'setMetadata', set }],
      submit: true,
    });
    nav(`/o/${id}/changes/${cr.id}`);
  });
  return (
    <Dialog open onClose={onClose} title="Whose standard is this?" footer={
      <>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" loading={propose.pending} disabled={!changed} onClick={() => void propose.run()}>Propose change</Button>
      </>
    }>
      <div className="space-y-4">
        <p className="text-sm text-muted">These are shown on the public page and in every file people download, so only name people who have agreed.</p>
        <Field label="Publisher" hint="The organisation or group that publishes the standard.">
          <Input value={f.publisher} maxLength={300} onChange={(e) => setF({ ...f, publisher: e.target.value })} placeholder="e.g. Allotment Data Group" />
        </Field>
        <Field label="Creators" hint="The organisations or people who made it, one on each line. They are credited when someone cites it.">
          <Textarea rows={3} value={f.creators} onChange={(e) => setF({ ...f, creators: e.target.value })} />
        </Field>
        <Field label="Contributors" hint="Anyone else who helped, one on each line.">
          <Textarea rows={3} value={f.contributors} onChange={(e) => setF({ ...f, contributors: e.target.value })} />
        </Field>
        <Reason value={why} onChange={setWhy} />
        <p className="text-sm text-muted">{PROPOSED}</p>
        <InlineError error={propose.error} />
      </div>
    </Dialog>
  );
}
