import { expect, it } from 'vitest';
import type { Membership, Review, Role, Vote } from '@concord/shared';
import { evaluate, listTemplates, template, type EvalInput } from '../src/services/governance.js';

const start = '2026-03-01T00:00:00Z';
const day = (days: number) => new Date(Date.parse(start) + days * 86_400_000);
const roles = {
  chair: 'steward', chair2: 'steward', editor: 'editor', editor2: 'editor',
  participant: 'member', acRep: 'reviewer', commenter: 'contributor', team: 'owner',
} satisfies Record<string, Role>;
type Person = keyof typeof roles;
const members: Membership[] = Object.entries(roles).map(([userId, role]) => ({ userId, roles: [role], ontologyId: 'wg', addedAt: start }));
const review = (userId: Person, decision: Review['decision']): Review => ({
  id: userId, changeRequestId: 'cr', userId, roles: [roles[userId]], decision, at: start,
});
const vote = (userId: Person, choice: Vote['choice'], subjectType: Vote['subjectType'] = 'change-request'): Vote => ({
  id: userId, subjectType, subjectId: subjectType === 'release' ? 'release' : 'cr', userId, roles: [roles[userId]], choice, at: start,
});
const approval = review('chair', 'approve');
const objection = review('commenter', 'object');
const input = (overrides: Partial<EvalInput> = {}): EvalInput => ({
  policy: template('w3c-process'), kind: 'change', level: 'minor', status: 'review', statusSince: start,
  reviewStartedAt: start, authorId: 'editor', reviews: [], votes: [], members, validationOk: true, now: day(8),
  ...overrides,
});

it('offers W3C Working Group without vetoes alongside the existing formal vote rules', () => {
  const policy = template('w3c-process');
  expect(policy.name).toBe('W3C Working Group');
  expect(listTemplates()).toContainEqual(policy);
  for (const rule of [...Object.values(policy.changes), ...Object.values(policy.releases)]) expect(rule.vetoRoles).toEqual([]);
  expect(policy.odiPrivilege).toBe('none');
  expect(policy.roleLabels?.steward).toBe('Chair');
  expect(policy.basedOn).toHaveLength(2);
  // Releases are drafted and published automatically (0.61.0): nobody has to press Publish.
  expect(policy.automation.autoDraftRelease).toBe(true);
  for (const rule of Object.values(policy.releases)) expect(rule.autoMerge).toBe(true);
  // No Advisory Committee role: releases are decided within the Working Group.
  expect(policy.roleLabels?.reviewer).toBeUndefined();
  const formal = template('working-group');
  expect(formal.name).toBe('Working group (formal vote)');
  const ballot = { voterRoles: ['member', 'editor', 'reviewer', 'steward'], threshold: 2 / 3, quorum: 0.5, durationDays: 7 };
  expect(formal.changes.major).toMatchObject({ lazyConsensus: false, reviewPeriodDays: 14, vote: ballot });
  expect(formal.releases.major).toMatchObject({ lazyConsensus: false, reviewPeriodDays: 7, vote: ballot });
  expect(formal.changes.minor.minApprovals).toBe(2);
  expect(formal.changes.minor.vote).toBeUndefined();
});

it('lets a second Editor approve an editorial fix despite an objection, excluding the author', () => {
  const patch = input({ level: 'patch', now: day(0) });
  expect(evaluate({ ...patch, reviews: [review('editor', 'approve')] }).outcome).toBe('review');
  expect(evaluate({ ...patch, reviews: [review('editor2', 'approve'), objection] }).outcome).toBe('approved');
});

it('accepts an unopposed minor change after seven days without sign-off', () => {
  expect(evaluate(input({ now: day(6) })).outcome).toBe('review');
  expect(evaluate(input())).toMatchObject({
    outcome: 'approved', approvals: 0, requiredApprovals: 0,
    next: 'No objections were raised during the comment period (lazy consensus).',
  });
});

it('waits for a Chair to call a vote on an objection, including one from the Team Contact', () => {
  const waiting = evaluate(input({ reviews: [objection] }));
  expect(waiting.outcome).toBe('review');
  expect(waiting.unmet).toContainEqual(expect.stringContaining('from Chair'));
  expect(evaluate(input({ reviews: [objection, approval] }))).toMatchObject({
    outcome: 'voting', next: 'An objection was raised, so this goes to a vote.',
  });
  expect(evaluate(input({ reviews: [review('team', 'object'), approval] }))).toMatchObject({ vetoedBy: [], outcome: 'voting' });
});

it('counts Participants, Editors and Chairs, requiring a majority with no turnout minimum', () => {
  const result = (...votes: Vote[]) => evaluate(input({ status: 'voting', voteClosed: true, reviews: [approval, objection], votes }));
  const yes = vote('participant', 'yes');
  const no = vote('chair2', 'no');
  expect(result(yes, vote('editor2', 'yes'), no).outcome).toBe('approved');
  expect(result(yes, no).outcome).toBe('rejected');
  expect(result(yes)).toMatchObject({ outcome: 'approved', vote: { eligible: 5, cast: 1, quorumMet: true } });
  expect(result().outcome).toBe('rejected');
  expect(result(vote('commenter', 'yes'), vote('acRep', 'yes'))).toMatchObject({ outcome: 'rejected', vote: { cast: 0 } });
});

it('accepts a major change after 14 days and Chair approval without a vote unless opposed', () => {
  const major = input({ level: 'major', now: day(15) });
  expect(evaluate(major).outcome).toBe('review');
  expect(evaluate({ ...major, now: day(13), reviews: [approval] }).outcome).toBe('review');
  const confirmed = evaluate({ ...major, reviews: [approval] });
  expect(confirmed.outcome).toBe('approved');
  expect(confirmed.vote).toBeUndefined();
  expect(evaluate({ ...major, reviews: [approval, objection] }).outcome).toBe('voting');
  expect(evaluate({ ...major, reviews: [approval], votes: [vote('participant', 'no')] }).outcome).toBe('voting');
});

it('lazy consensus still always votes on major changes unless the rule says only if opposed', () => {
  const major = input({ policy: template('lazy-consensus'), level: 'major', reviews: [approval], now: day(15) });
  expect(evaluate(major).outcome).toBe('voting');
});

// Releases used to wait for a 28-day Advisory Committee ballot and then for a Chair or Team Contact to press Publish.
// Now the Working Group decides, and the release is published as soon as that decision passes (releases.ts advanceRelease).
const release = (overrides: Partial<EvalInput> = {}) => input({ kind: 'release', status: 'voting', reviews: [], ...overrides });

it('accepts a patch or minor release after a one-week Call for Consensus nobody objects to', () => {
  for (const level of ['patch', 'minor'] as const) {
    expect(evaluate(release({ level, now: day(6) }))).toMatchObject({ outcome: 'review', next: `Accepted if nobody objects by ${day(7).toISOString()}.` });
    expect(evaluate(release({ level, now: day(7) }))).toMatchObject({ outcome: 'approved', vote: undefined, rule: { autoMerge: true } });
    // A "yes" is not an objection.
    expect(evaluate(release({ level, now: day(7), votes: [vote('editor', 'yes', 'release')] })).outcome).toBe('approved');
  }
});

it('turns a release Call for Consensus into a Working Group vote when someone votes no', () => {
  const opposed = release({ now: day(8), votes: [vote('participant', 'no', 'release')] });
  expect(evaluate(opposed)).toMatchObject({ outcome: 'voting', vote: { eligible: 5, cast: 1, no: 1, closesAt: day(14).toISOString() } });
  expect(evaluate({ ...opposed, voteClosed: true }).outcome).toBe('rejected');
  const outvoted = [vote('participant', 'no', 'release'), vote('editor', 'yes', 'release'), vote('chair', 'yes', 'release')];
  expect(evaluate({ ...opposed, votes: outvoted, voteClosed: true }).outcome).toBe('approved');
});

it('puts a major release to a 14-day Working Group vote, with no Advisory Committee', () => {
  const major = release({ level: 'major', now: day(1) });
  expect(evaluate(major)).toMatchObject({ outcome: 'voting', vote: { eligible: 5, closesAt: day(14).toISOString() } });
  expect(evaluate({ ...major, votes: [vote('acRep', 'yes', 'release')], voteClosed: true })).toMatchObject({ outcome: 'rejected', vote: { cast: 0 } });
  expect(evaluate({ ...major, votes: [vote('participant', 'yes', 'release'), vote('editor', 'yes', 'release'), vote('chair2', 'no', 'release')], voteClosed: true }).outcome).toBe('approved');
  expect(evaluate({ ...major, votes: [vote('participant', 'yes', 'release'), vote('chair2', 'no', 'release')], voteClosed: true }).outcome).toBe('rejected');
});
