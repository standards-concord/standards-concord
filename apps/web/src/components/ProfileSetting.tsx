import { useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { useOntology } from '../pages/ontology/Layout';
import { Reason } from './CodeLists';
import { PROPOSED } from './DefineTerms';
import { Button, Dialog, InlineError } from './ui';

/** What a profile is, in a line: used where one is started, and beside the setting. */
export const PROFILE_HINT = 'For an ontology that says how to use other vocabularies. Its rules about their classes hold only for data that follows it, not for everyone’s data.';

/** Proposes making the ontology a profile, or stopping it being one (docs/profiles.md). */
export function ProfileDialog({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const { id, ontology, view, label } = useOntology();
  const [why, setWhy] = useState('');
  const profile = !view.data?.metadata.profile;
  const borrowed = (view.data?.classes ?? []).filter((c) => !c.iri.startsWith(ontology.namespace) && c.restrictions.some((r) => !r.strength)).map((c) => label(c.iri)).sort((a, b) => a.localeCompare(b));
  const title = profile ? 'Make this ontology a profile' : 'Stop this ontology being a profile';
  const create = useAction(async () => {
    const cr = await api.createChangeRequest(id, {
      title,
      description: why.trim() || (profile ? 'Rules about classes of other vocabularies should hold only for data that follows this ontology.' : 'Rules about classes of other vocabularies should be claimed of everything in those classes.'),
      kind: 'feature',
      ops: [{ op: 'setProfile', profile }],
      submit: true,
    });
    nav(`/o/${id}/changes/${cr.id}`);
  });
  return (
    <Dialog open onClose={onClose} title={title} footer={
      <>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" loading={create.pending} onClick={() => void create.run()}>Propose change</Button>
      </>
    }>
      <div className="space-y-4 text-sm">
        {profile ? (
          <p>At the moment, a rule about another vocabulary’s class is published as a claim about everything in that class, anywhere. In a profile it holds only for data that follows this ontology.</p>
        ) : (
          <p>At the moment, a rule about another vocabulary’s class holds only for data that follows this ontology. Without the profile, it is published as a claim about everything in that class, anywhere.</p>
        )}
        <p>{borrowed.length ? <>This affects the rules about <strong>{borrowed.join(', ')}</strong>.</> : 'There are no such rules yet, so nothing else changes.'} Data is checked in the same way either way.</p>
        <p className="text-muted">{PROPOSED}</p>
        <Reason value={why} onChange={setWhy} />
        <InlineError error={create.error} />
      </div>
    </Dialog>
  );
}
