import { describe, expect, it } from 'vitest';
import { acceptedOnSilence, releaseBallotPassed, voteOnlyIfOpposed } from './governanceRules';

it('shows Approved only while a passed release ballot awaits publication', () => {
  const governance = { outcome: 'approved' as const };
  expect(releaseBallotPassed({ status: 'voting', governance })).toBe(true);
  expect(releaseBallotPassed({ status: 'voting', governance: { outcome: 'voting' } })).toBe(false);
  expect(releaseBallotPassed({ status: 'voting' })).toBe(false);
  expect(releaseBallotPassed({ status: 'published', governance })).toBe(false);
});

describe('acceptedOnSilence', () => {
  it('lets silence decide patch and minor levels under lazy consensus', () => {
    expect(acceptedOnSilence({ lazyConsensus: true }, 'patch')).toBe(true);
    expect(acceptedOnSilence({ lazyConsensus: true }, 'minor')).toBe(true);
  });
  it('never lets silence decide a major level, which still needs its sign-offs', () => {
    expect(acceptedOnSilence({ lazyConsensus: true }, 'major')).toBe(false);
  });
  it('needs lazy consensus to be on', () => {
    expect(acceptedOnSilence({ lazyConsensus: false }, 'patch')).toBe(false);
  });
});

describe('voteOnlyIfOpposed', () => {
  const vote = { voterRoles: [], threshold: 0.51, quorum: 0, durationDays: 7 };
  const rule = { lazyConsensus: true, vote };
  it('makes a lazy vote conditional by default for patch and minor levels', () => {
    expect(voteOnlyIfOpposed(rule, 'patch')).toBe(true);
    expect(voteOnlyIfOpposed(rule, 'minor')).toBe(true);
  });
  it('needs an explicit setting for major levels', () => {
    expect(voteOnlyIfOpposed(rule, 'major')).toBe(false);
    expect(voteOnlyIfOpposed({ ...rule, vote: { ...vote, onlyIfOpposed: true } }, 'major')).toBe(true);
  });
  it('needs both lazy consensus and a vote', () => {
    expect(voteOnlyIfOpposed({ lazyConsensus: false, vote: { ...vote, onlyIfOpposed: true } }, 'minor')).toBe(false);
    expect(voteOnlyIfOpposed({ lazyConsensus: true }, 'patch')).toBe(false);
  });
});
