import { policyRoleWord } from '@concord/shared';
import { Link } from 'react-router';
import { useOntology } from './Layout';

export function MergePolicyNotice({ message }: { message: string }) {
  const { id, hasRole, ontology } = useOntology();
  return (
    <p className="rounded-lg bg-surface-2 p-3 text-sm">
      {message}{' '}
      {hasRole('owner') ? (
        <>You can change this on the <Link className="text-accent hover:underline" to={`/o/${id}/governance`}>Governance</Link> page.</>
      ) : `The ${policyRoleWord(ontology.governance, 'owner')} can change this on the Governance page.`}
    </p>
  );
}
