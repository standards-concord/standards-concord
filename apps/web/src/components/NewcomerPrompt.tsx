import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { Clapperboard } from 'lucide-react';
import { useSession } from '../lib/session';
import { returnPath } from '../lib/returnPath';
import { Button, Dialog, LinkButton } from './ui';

/**
 * "New to Concord?": the first time someone opens the home page in a browser (signed out, that is sign-in reached
 * from the home page), point them at the walkthrough videos on /welcome. Anyone who has used Concord before closes
 * it, and it doesn't come back in that browser; nor does it once they've opened /welcome some other way.
 */
export const NEWCOMER_KEY = 'concord.newcomer.v1';

function seenBefore(): boolean {
  try {
    return localStorage.getItem(NEWCOMER_KEY) !== null;
  } catch {
    // Storage that can't be read can't remember a "no thanks" either. Asking on every visit would nag, so don't ask.
    return true;
  }
}

function remember(how: 'dismissed' | 'watched') {
  try {
    localStorage.setItem(NEWCOMER_KEY, JSON.stringify({ how, at: new Date().toISOString() }));
  } catch {
    /* storage unavailable or full: it stays closed for this visit */
  }
}

/** Where a first-time visitor lands: the home page, or sign-in when they were on their way to the home page. */
function onLanding(pathname: string, search: string, signedIn: boolean) {
  if (pathname === '/') return signedIn;
  if (pathname === '/login') return !signedIn && returnPath(new URLSearchParams(search).get('next')) === '/';
  return false;
}

export function NewcomerPrompt() {
  const { session } = useSession();
  const { pathname, search } = useLocation();
  const [seen, setSeen] = useState(seenBefore);
  const onWelcome = pathname === '/welcome';
  useEffect(() => {
    if (!onWelcome || seen) return;
    remember('watched');
    setSeen(true);
  }, [onWelcome, seen]);
  // Wait for the session, so the home page doesn't flash the pop-up on its way to sign-in.
  const open = !seen && !!session && onLanding(pathname, search, !!session.user);
  // Start on the main action, so Enter takes a newcomer to the videos (autoFocus only works on form controls).
  const watch = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (open) watch.current?.focus();
  }, [open]);
  const dismiss = () => {
    remember('dismissed');
    setSeen(true);
  };
  return (
    <Dialog
      open={open}
      onClose={dismiss}
      title="New to Concord?"
      footer={
        <>
          <Button onClick={dismiss}>No thanks</Button>
          <LinkButton
            to="/welcome"
            variant="primary"
            icon={Clapperboard}
            ref={watch}
            onClick={() => {
              remember('watched');
              setSeen(true);
            }}
          >
            Watch the walkthrough
          </LinkButton>
        </>
      }
    >
      <p className="text-sm">
        Start with the walkthrough videos: a short tour of what Concord is for and how a standard grows into a published release, how to take part, and a
        clip for each feature. You don’t need an account to watch them.
      </p>
      <p className="mt-3 text-sm text-muted">Used Concord before? Close this and carry on. It won’t ask again in this browser.</p>
    </Dialog>
  );
}
