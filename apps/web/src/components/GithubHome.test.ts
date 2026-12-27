import { describe, expect, it } from 'vitest';
import type { GithubHome } from '../api';
import { publishingState } from './GithubHome';

const home = (job?: GithubHome['job'], repo: Partial<NonNullable<GithubHome['repo']>> = {}): GithubHome => ({ enabled: true, url: 'https://github.com/apps/concord-publishing', newOrganisation: 'https://github.com/account/organizations/new?plan=free', repo: { name: 'plots/plots', url: 'https://github.com/plots/plots', throughApp: true, ...repo }, job });
const owner = { isOwner: true, canRetry: true, mayOffer: true };
const steward = { isOwner: false, canRetry: true, mayOffer: false };
const editor = { isOwner: false, canRetry: false, mayOffer: false };

// The browser tests can't reach a stopped publish (only the database store publishes, through GitHub's Git Data API,
// which the stand-in doesn't play), so the rule for its buttons is checked here; the routes are in githubRepo.test.ts.
describe('the On GitHub row', () => {
  it('offers Try again to owners and stewards only for a publish that stopped', () => {
    const stopped = home({ status: 'quarantined', reason: 'GitHub didn’t let Concord publishing into plots/plots (404)' });
    expect(publishingState(stopped, owner)).toMatchObject({ retry: true, stop: true, message: 'The last version couldn’t be published there: GitHub didn’t let Concord publishing into plots/plots (404)' });
    expect(publishingState(stopped, steward)).toMatchObject({ retry: true, stop: false });
    expect(publishingState(stopped, editor)).toMatchObject({ retry: false, stop: false });
    expect(publishingState(home({ status: 'cancelled' }), steward).retry).toBe(true);
    for (const job of [undefined, { status: 'pending' as const }, { status: 'done' as const }]) expect(publishingState(home(job), owner).retry).toBe(false);
    // A home set up by hand is published with the site's token: nothing an owner can fix from here.
    expect(publishingState(home({ status: 'quarantined' }, { throughApp: false }), owner).retry).toBe(false);
  });

  it('says a lost home is lost, and offers owners to set it up again instead of trying again', () => {
    const lost = home({ status: 'cancelled', reason: 'the repository was deleted on GitHub' }, { lost: 'deleted' });
    expect(publishingState(lost, owner)).toMatchObject({ message: 'The repository was deleted on GitHub.', retry: false, setUpAgain: true });
    expect(publishingState(lost, steward)).toMatchObject({ retry: false, setUpAgain: false });
  });
});
