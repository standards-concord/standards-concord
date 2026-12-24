import { api } from '../api';
import { useSession } from '../lib/session';
import { GitHubIcon, GoogleIcon } from './badges';
import { buttonClasses } from './ui';

/** Google and GitHub sign-in, where the site has them. Apart from TesterStatus, which brings the whole release history with it: the first page needs only these. */
export function OAuthButtons({ returnTo }: { returnTo: string }) {
  const { session } = useSession();
  if (!session?.providers.google && !session?.providers.github) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {session.providers.google && (
        <a href={api.oauthUrl('google', returnTo)} className={buttonClasses('secondary', 'sm')}>
          <GoogleIcon /> Sign in with Google
        </a>
      )}
      {session.providers.github && (
        <a href={api.oauthUrl('github', returnTo)} className={buttonClasses('secondary', 'sm')}>
          <GitHubIcon /> Sign in with GitHub
        </a>
      )}
    </div>
  );
}
