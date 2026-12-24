import { useState } from 'react';
import { useNavigate } from 'react-router';
import type { OntologyView } from '@concord/shared';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { useOntology } from '../pages/ontology/Layout';
import { Reason } from './CodeLists';
import { PROPOSED } from './DefineTerms';
import { Button, Dialog, Field, InlineError, Input, Select, Textarea } from './ui';

const LICENCES: [iri: string, name: string][] = [
  ['https://creativecommons.org/licenses/by/4.0/', 'Creative Commons Attribution 4.0: anyone may use it if they credit you'],
  ['https://creativecommons.org/publicdomain/zero/1.0/', 'Creative Commons Zero: anyone may use it, no credit needed'],
  ['https://opensource.org/license/mit', 'MIT: anyone may use it if they keep the licence text'],
];
const known = (iri: string) => LICENCES.find(([l]) => l.replace(/\/$/, '') === iri.trim().replace(/\/$/, ''))?.[0];
/** A licence by name where Concord knows it, otherwise as it is written. */
export const licenceName = (iri: string) => LICENCES.find(([l]) => l === known(iri))?.[1].split(':')[0] ?? iri;

const lines = (text: string) => [...new Set(text.split('\n').map((x) => x.trim()).filter(Boolean))];

/** Says who publishes and made the standard, and its licence. It goes into the ontology itself, so the group agrees it. */
export function WhoseDialog({ metadata, onClose }: { metadata: OntologyView['metadata']; onClose: () => void }) {
  const nav = useNavigate();
  const { id } = useOntology();
  const [f, setF] = useState({ publisher: metadata.publisher ?? '', creators: metadata.creators.join('\n'), contributors: metadata.contributors.join('\n') });
  const [licence, setLicence] = useState(known(metadata.license ?? '') ?? (metadata.license ? 'other' : ''));
  const [other, setOther] = useState(known(metadata.license ?? '') ? '' : (metadata.license ?? ''));
  const [why, setWhy] = useState('');
  const chosen = licence === 'other' ? other.trim() : licence;
  const same = (a: string[], b: string[]) => a.join('\n') === b.join('\n');
  const set = {
    ...(f.publisher.trim() !== (metadata.publisher ?? '') && { publisher: f.publisher.trim() }),
    ...(!same(lines(f.creators), metadata.creators) && { creators: lines(f.creators) }),
    ...(!same(lines(f.contributors), metadata.contributors) && { contributors: lines(f.contributors) }),
    ...(chosen && chosen !== (metadata.license ?? '') && known(chosen) !== metadata.license && { license: chosen }),
  };
  const changed = Object.keys(set).length > 0;
  const badLicence = licence === 'other' && !!chosen && !/^https?:\/\/[^\s/]+\.\S+$/i.test(chosen);
  const propose = useAction(async () => {
    const cr = await api.createChangeRequest(id, {
      title: 'license' in set && Object.keys(set).length === 1 ? 'Change the licence' : 'Say whose standard this is',
      description: why.trim() || 'So that people who find the standard can see who is behind it and how they may use it.',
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
        <Button variant="primary" loading={propose.pending} disabled={!changed || badLicence} onClick={() => void propose.run()}>Propose change</Button>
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
        <Field label="Licence" hint="What other people may do with the standard.">
          <Select value={licence} onChange={(e) => setLicence(e.target.value)}>
            {!metadata.license && <option value="">None chosen</option>}
            {LICENCES.map(([iri, name]) => <option key={iri} value={iri}>{name}</option>)}
            <option value="other">Another licence</option>
          </Select>
        </Field>
        {licence === 'other' && (
          <Field label="Web address of the licence" hint={badLicence ? 'Give the full address, starting with https://.' : undefined}>
            <Input type="url" value={other} onChange={(e) => setOther(e.target.value)} placeholder="https://" spellCheck={false} />
          </Field>
        )}
        <Reason value={why} onChange={setWhy} />
        <p className="text-sm text-muted">{PROPOSED}</p>
        <InlineError error={propose.error} />
      </div>
    </Dialog>
  );
}
