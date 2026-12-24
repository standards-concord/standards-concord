import { useId, useState } from 'react';
import { useNavigate } from 'react-router';
import { LICENSE_STATUS_TEXT, type LicenseStatus } from '@concord/core/licence';
import type { OntologyMetadata } from '@concord/core/types';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { useOntology } from '../pages/ontology/Layout';
import { Reason } from './CodeLists';
import { PROPOSED } from './DefineTerms';
import { Button, Dialog, Field, InlineError, Input, Select } from './ui';

export type LicenceAnswer = 'address' | LicenseStatus;

const LICENCES = [
  ['https://creativecommons.org/licenses/by/4.0/', 'Creative Commons Attribution 4.0'],
  ['https://creativecommons.org/publicdomain/zero/1.0/', 'Creative Commons Zero'],
  ['https://opensource.org/license/mit', 'MIT'],
] as const;
const CONSEQUENCE: Record<LicenseStatus, string> = {
  none: 'Without a licence, nobody else has clear permission to copy, change or build on the ontology. Its public page and its files will say that none is stated. You can add a licence later, and the ontology’s checks will remind you.',
  unknown: 'Its public page and its files will say that the licence isn’t known, so people should ask before they copy, change or build on it. If someone else wrote the ontology, ask them before you publish it here. You can add the licence later, and the ontology’s checks will remind you.',
};

/** Asks for a licence's address, or for the person to say that there is none or that they don't know. */
export function LicenceFields({ answer, address, onAnswer, onAddress, question, addressLabel, addressHint, noneLabel }: {
  answer: LicenceAnswer; address: string; onAnswer: (answer: LicenceAnswer) => void; onAddress: (address: string) => void; question: string; addressLabel: string; addressHint: string; noneLabel: string;
}) {
  const listId = useId();
  return (
    <>
      <Field label={question} hint={answer === 'address' ? undefined : CONSEQUENCE[answer]}>
        <Select value={answer} onChange={(e) => onAnswer(e.target.value as LicenceAnswer)}>
          <option value="address">Yes, I’ll give its address</option>
          <option value="none">{noneLabel}</option>
          <option value="unknown">I don’t know</option>
        </Select>
      </Field>
      {answer === 'address' && (
        <Field label={addressLabel} hint={addressHint}>
          <Input value={address} onChange={(e) => onAddress(e.target.value)} list={listId} placeholder={LICENCES[0][0]} spellCheck={false} />
        </Field>
      )}
      <datalist id={listId}>{LICENCES.map(([url, name]) => <option key={url} value={url}>{name}</option>)}</datalist>
    </>
  );
}

/** What an ontology's header says about its licence, for people. */
export function LicenceText({ metadata: m }: { metadata: Pick<OntologyMetadata, 'license' | 'licenseStatus'> }) {
  if (m.license) return /^https?:/i.test(m.license) ? <a className="break-all text-accent underline decoration-1 underline-offset-[0.18em] hover:decoration-2" href={m.license} target="_blank" rel="noreferrer">{LICENCES.find(([url]) => url === m.license)?.[1] ?? m.license}</a> : <>{m.license}</>;
  return <>{LICENSE_STATUS_TEXT[m.licenseStatus ?? 'none']}</>;
}

/** Proposes the licence the ontology says it is under. */
export function LicenceDialog({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const { id, view } = useOntology();
  const now = view.data?.metadata;
  const [answer, setAnswer] = useState<LicenceAnswer>('address');
  const [address, setAddress] = useState(now?.license ?? '');
  const [why, setWhy] = useState('');
  const title = now?.license ? 'Change the licence' : 'Add a licence';
  const given = address.trim();
  const isAddress = /^https?:\/\/\S+$/i.test(given);
  const same = answer === 'address' ? given === now?.license : answer === now?.licenseStatus;
  const create = useAction(async () => {
    const cr = await api.createChangeRequest(id, {
      title: answer === 'address' ? title : answer === 'none' ? 'Say that no licence is stated' : 'Say that the licence isn’t known',
      description: why.trim() || (answer === 'address' ? 'So that people know what they may do with the ontology.' : 'So that the ontology doesn’t claim a licence that nobody has given it.'),
      kind: 'editorial',
      ops: [{ op: 'setMetadata', set: answer === 'address' ? { license: given } : { licenseStatus: answer } }],
      submit: true,
    });
    nav(`/o/${id}/changes/${cr.id}`);
  });
  return (
    <Dialog open onClose={onClose} title={title} footer={
      <>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" loading={create.pending} disabled={same || (answer === 'address' && !isAddress)} onClick={() => void create.run()}>Propose change</Button>
      </>
    }>
      <div className="space-y-4 text-sm">
        <p>A licence says what other people may do with the ontology. Only the people who own the ontology can choose one, so make sure they agree.</p>
        <LicenceFields answer={answer} address={address} onAnswer={setAnswer} onAddress={setAddress} question="Do you know its licence?" addressLabel="Licence address" addressHint="The web address of the licence, starting with https://" noneLabel="It has no licence" />
        <p className="text-muted">{PROPOSED}</p>
        <Reason value={why} onChange={setWhy} />
        <InlineError error={create.error} />
      </div>
    </Dialog>
  );
}
