import type { ReactNode } from 'react';
import type { DemoAccountInfo, SessionInfo } from '@concord/shared';
import { useSession } from '../lib/session';
import { SolidSignIn } from './SolidSignIn';
import { OAuthButtons } from './OAuthButtons';
import { Button, Dialog, cx } from './ui';

/** A demo account of this browser's own (a simulated member is shared by everyone, so there is nothing to lose). */
const isDemoOnly = (session?: SessionInfo) => !!session?.user && !session.user.simulated && session.user.providers.every((p) => p.provider === 'demo');
const realSignIn = (session?: SessionInfo) => !!session && (session.providers.google || session.providers.github || session.providers.solid);

function SignInFirst({ returnTo }: { returnTo: string }) {
  const { session } = useSession();
  return (
    <div className="flex max-w-xs flex-col gap-2">
      <OAuthButtons returnTo={returnTo} />
      {session?.providers.solid && <SolidSignIn next={returnTo} />}
    </div>
  );
}

/**
 * Says that a demo account lives only in this browser, wherever someone is about to attach something to it that
 * others rely on (joining a group, starting an ontology), and offers to sign in properly first. Nothing for others.
 */
export function DemoAccountNotice({ returnTo, children, shared, className }: { returnTo: string; /** What it means for a simulated member, whom anyone can act as; nothing is said to them without it. */ shared?: ReactNode; /** What would be lost, as a sentence. */ children: ReactNode; className?: string }) {
  const { session } = useSession();
  if (shared && session?.user?.simulated)
    return (
      <p role="note" aria-label="Demo account" className={cx('rounded-lg border border-warn/30 bg-warn-soft px-4 py-3 text-sm', className)}>
        <strong>You’re acting as {session.user.name}, a simulated member.</strong> {shared}
      </p>
    );
  if (!isDemoOnly(session)) return null;
  const real = realSignIn(session);
  return (
    <div role="note" aria-label="Demo account" className={cx('space-y-3 rounded-lg border border-warn/30 bg-warn-soft px-4 py-3 text-sm', className)}>
      <p>
        <strong>You’re using a demo account, which lives only in this browser.</strong> {children}
        {real ? ' Sign in first and you can come back from any device.' : ' This site has no other way to sign in yet.'}
      </p>
      {real && <SignInFirst returnTo={returnTo} />}
    </div>
  );
}

/** Whether signing out needs `SignOutDialog`: only an account that could be the browser's demo one is worth asking about. */
export const mayLoseDemoAccount = (session?: SessionInfo) => !!session?.user && session.user.providers.every((p) => p.provider === 'demo');

/** Before signing out of a demo account that a group would miss. */
export function SignOutDialog({ info, onClose, onSignOut, returnTo }: { info?: DemoAccountInfo; onClose: () => void; onSignOut: () => void; returnTo: string }) {
  const { session } = useSession();
  const owned = info?.ontologies.filter((o) => o.owner) ?? [];
  const joined = info?.ontologies.filter((o) => !o.owner) ?? [];
  const names = (list: DemoAccountInfo['ontologies']) => new Intl.ListFormat('en-GB', { type: 'conjunction' }).format(list.length > 4 ? [...list.slice(0, 3).map((o) => o.title), `${list.length - 3} more`] : list.map((o) => o.title));
  const real = realSignIn(session);
  return (
    <Dialog
      open={!!info}
      onClose={onClose}
      title="Sign out of your demo account?"
      footer={
        <>
          <Button variant="ghost" onClick={onSignOut}>Sign out and lose it</Button>
          <Button variant="primary" onClick={onClose}>Stay signed in</Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p>The demo account <strong>{info?.name}</strong> lives only in this browser. Once you sign out, nobody can sign in to it again.</p>
        {owned.length > 0 && <p>It owns {names(owned)}. Without it, nobody may be able to change that group’s policy or hand it on.</p>}
        {joined.length > 0 && <p>It is a member of {names(joined)}.</p>}
        {real && (
          <>
            <p>To keep it, sign in now instead. If you haven’t used Concord with that sign-in before, this account and its groups become yours. If you have, invite your other account to each group first.</p>
            <SignInFirst returnTo={returnTo} />
          </>
        )}
      </div>
    </Dialog>
  );
}
