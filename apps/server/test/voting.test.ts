import { beforeAll, describe, expect, it } from 'vitest';
import { canCastVote, type ApprovalRule, type ChangeRequest, type GovernancePolicy, type OntologyProject, type Release, type Role } from '@concord/shared';
import { clock } from '../src/clock.js';
import { HttpError, openDb, put } from '../src/db.js';
import { addVote, getCR, governanceFor } from '../src/services/changeRequests.js';
import { canVote, template } from '../src/services/governance.js';
import { setRoles } from '../src/services/ontologies.js';
import { releaseGovernance, voteOnRelease } from '../src/services/releases.js';
import { createUser } from '../src/services/users.js';

const ROLES: Role[] = ['owner', 'steward', 'editor', 'reviewer', 'member', 'contributor', 'agent', 'odi'];
const subsets = <T>(xs: T[]): T[][] => xs.reduce<T[][]>((acc, x) => acc.concat(acc.map((s) => [...s, x])), [[]]);
/** Every non-empty membership a person can hold. */
const MEMBERSHIPS = subsets(ROLES).filter((r) => r.length);
/** Each role alone, no role, every role, and the custom policies that list agents as voters. */
const VOTER_ROLES: Role[][] = [[], ...ROLES.map((r) => [r]), ['member', 'agent'], ['agent', 'odi'], ROLES];

const voting = (voterRoles: Role[]): ApprovalRule => ({
  approverRoles: ['steward'],
  minApprovals: 1,
  reviewPeriodDays: 0,
  lazyConsensus: false,
  vetoRoles: [],
  autoMerge: false,
  vote: { voterRoles, quorum: 1, threshold: 1, durationDays: 30 },
});

/** An ontology whose members hold every possible membership, with a change and a release open for a vote. */
async function stage(voterRoles: Role[]) {
  const base = template('working-group') as GovernancePolicy;
  const governance: GovernancePolicy = { ...base, odiPrivilege: 'none', changes: { ...base.changes, major: voting(voterRoles) }, releases: { ...base.releases, major: voting(voterRoles) } };
  const id = `ont-votes-${voterRoles.join('-') || 'none'}`;
  const now = clock.iso();
  await put('ontologies', { id, slug: id, title: id, governance, ownerIds: [], createdAt: now, updatedAt: now } as unknown as OntologyProject);
  const author = await createUser({ name: 'Author', provider: 'demo', subject: `${id}-author` });
  await setRoles(id, author.id, ['steward']);
  // An eligible member who never votes, so neither vote closes early because everyone has voted.
  const silent = await createUser({ name: 'Silent', provider: 'demo', subject: `${id}-silent` });
  await setRoles(id, silent.id, ROLES);
  const voters = [];
  for (const roles of MEMBERSHIPS) {
    const u = await createUser({ name: roles.join('+'), provider: 'demo', subject: `${id}-${roles.join('+')}` });
    await setRoles(id, u.id, roles);
    voters.push({ u, roles });
  }
  const cr = await put(
    'changeRequests',
    { id: `${id}-cr`, number: 1, ontologyId: id, title: 'A major change', description: '', kind: 'change', origin: 'manual', authorId: author.id, ops: [{ op: 'addClass', localName: 'Shift', label: 'Shift', definition: 'A shift.' }], status: 'voting', classification: { level: 'major' }, validation: { passed: true, lint: [] }, timeline: [], createdAt: now, updatedAt: now, statusSince: now, reviewStartedAt: now } as unknown as ChangeRequest,
    id,
  );
  const release = await put('releases', { id: `${id}-rel`, ontologyId: id, version: '2.0.0', level: 'major', status: 'voting', changeRequestIds: [], notes: '', versionIRI: '', createdBy: author.id, createdAt: now, statusSince: now } as Release, id);
  return { voters, cr, release };
}

const accepts = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
    return true;
  } catch (err) {
    if (err instanceof HttpError && err.status === 403) return false;
    throw err;
  }
};

beforeAll(async () => {
  await openDb();
});

describe('vote eligibility', () => {
  it('never accepts a vote from someone who only acts as an agent, even when agents are listed as voters', () => {
    expect(canCastVote(['agent'], ['member', 'agent'])).toBe(false);
    expect(canCastVote(['agent', 'member'], ['member', 'agent'])).toBe(true);
    expect(canCastVote([], ['member'])).toBe(false);
  });

  it('accepts a change or release vote exactly when the tally counts it, for every membership', { timeout: 300_000 }, async () => {
    const mismatches: string[] = [];
    for (const voterRoles of VOTER_ROLES) {
      const { voters, cr, release } = await stage(voterRoles);
      for (const { u, roles } of voters) {
        const who = `${roles.join('+')} under [${voterRoles.join(', ')}]`;
        // A change request vote: accepted by addVote, counted by the evaluator.
        const crBefore = (await governanceFor(await getCR(cr.id))).vote!.cast;
        const crAccepted = await accepts(async () => addVote(await getCR(cr.id), u, 'yes'));
        const crCounted = (await governanceFor(await getCR(cr.id))).vote!.cast === crBefore + 1;
        if (crAccepted !== crCounted) mismatches.push(`change: ${who} accepted=${crAccepted} counted=${crCounted}`);
        // A release vote: accepted by voteOnRelease, counted by the evaluator.
        const relBefore = (await releaseGovernance(release)).vote!.cast;
        const relAccepted = await accepts(() => voteOnRelease(release, u, 'yes'));
        const relCounted = (await releaseGovernance(release)).vote!.cast === relBefore + 1;
        if (relAccepted !== relCounted) mismatches.push(`release: ${who} accepted=${relAccepted} counted=${relCounted}`);
        // The simulation and the app ask exactly the people whose votes are accepted.
        if (canVote(voting(voterRoles), roles) !== crAccepted) mismatches.push(`ask: ${who}`);
      }
      // Both stayed open for the whole run, so every vote above was a real attempt.
      expect((await getCR(cr.id)).status, `change under [${voterRoles.join(', ')}]`).toBe('voting');
      expect(release.status, `release under [${voterRoles.join(', ')}]`).toBe('voting');
    }
    expect(mismatches).toEqual([]);
  });
});

/**
 * A release ballot closes as soon as its result is certain. A passed ballot waits in 'voting' until someone publishes
 * it, and votes used to be accepted then, so a voter could change a vote that had already decided it.
 */
describe('a release ballot closes once its result is certain', () => {
  async function ballot(name: string) {
    const base = template('working-group') as GovernancePolicy;
    const rule: ApprovalRule = { ...voting(['member']), vote: { voterRoles: ['member'], quorum: 0.5, threshold: 0.5, durationDays: 30 } };
    const governance: GovernancePolicy = { ...base, odiPrivilege: 'none', releases: { ...base.releases, major: rule } };
    const id = `ont-early-${name}`;
    const now = clock.iso();
    await put('ontologies', { id, slug: id, title: id, governance, ownerIds: [], createdAt: now, updatedAt: now } as unknown as OntologyProject);
    const voters = [];
    for (let n = 0; n < 5; n++) {
      const u = await createUser({ name: `Voter ${n}`, provider: 'demo', subject: `${id}-${n}` });
      await setRoles(id, u.id, ['member']);
      voters.push(u);
    }
    const release = await put('releases', { id: `${id}-rel`, ontologyId: id, version: '2.0.0', level: 'major', status: 'voting', changeRequestIds: [], notes: '', versionIRI: '', createdBy: voters[0].id, createdAt: now, statusSince: now } as Release, id);
    return { voters, release };
  }

  it('passes with three yes of five, and then takes no more votes', async () => {
    const { voters, release } = await ballot('pass');
    await voteOnRelease(release, voters[0], 'yes');
    await voteOnRelease(release, voters[1], 'yes');
    expect((await releaseGovernance(release)).outcome).toBe('voting');
    await voteOnRelease(release, voters[2], 'yes');
    const g = await releaseGovernance(release);
    expect(g.outcome).toBe('approved');
    expect(g.next).toBe('The vote passed. It closed early: the 2 votes still to come could not change the result.');
    // Nobody can change a vote that decided it, nor add one: the ballot has closed.
    await expect(voteOnRelease(release, voters[0], 'no')).rejects.toMatchObject({ status: 409 });
    await expect(voteOnRelease(release, voters[3], 'no')).rejects.toMatchObject({ status: 409 });
    expect((await releaseGovernance(release)).vote).toMatchObject({ yes: 3, no: 0 });
  });

  // The latest vote used to be told by its time alone, so one given while the group's clock was ahead went on winning
  // after the clock was put back (as when groups got clocks of their own).
  it('counts someone’s last vote, even if the clock was ahead when they gave an earlier one', async () => {
    const { voters, release } = await ballot('clock-back');
    const ahead = clock.offsetMs;
    try {
      clock.advance(3 * 86_400_000);
      await voteOnRelease(release, voters[0], 'yes');
    } finally {
      clock.offsetMs = ahead;
    }
    await voteOnRelease(release, voters[0], 'no');
    expect((await releaseGovernance(release)).vote).toMatchObject({ yes: 0, no: 1, cast: 1 });
  });

  it('is rejected with three no of five, without waiting for the others', async () => {
    const { voters, release } = await ballot('fail');
    await voteOnRelease(release, voters[0], 'no');
    await voteOnRelease(release, voters[1], 'no');
    expect(release.status).toBe('voting');
    await voteOnRelease(release, voters[2], 'no');
    expect(release.status).toBe('rejected');
    await expect(voteOnRelease(release, voters[3], 'yes')).rejects.toMatchObject({ status: 409 });
  });
});
