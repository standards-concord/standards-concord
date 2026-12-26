import { expect, it } from 'vitest';
import { heuristicAnalysis, parseTranscript } from '../src/services/meetings.js';

// What used to go wrong: the analysis of a call found its decisions and open questions but not its actions, so whoever
// took the minutes still had to remember who had said they would do what.
it('picks out who agreed to do what, and by when, from uploaded minutes', () => {
  const minutes = `Vocabulary call, 2 December
Present: Ana, Ben, Chloé

Ana: Should each law's extension define its own term, or reuse the core one?
Agreed: reuse core terms, with a table of which law uses which.
Action: Ben drafts the table before the next call.

Actions:
- Chloé to open an issue for "data access request".
- Ana will email the list by 20 January.
- Check the licence.

Next steps: publish a draft release.`;
  const a = heuristicAnalysis(parseTranscript(minutes), []);
  expect(a.actions).toEqual([
    { action: 'Ben drafts the table before the next call.', owner: 'Ben', due: 'before the next call' },
    { action: 'Chloé to open an issue for "data access request".', owner: 'Chloé' },
    { action: 'Ana will email the list by 20 January.', owner: 'Ana', due: 'by 20 January' },
    { action: 'Check the licence.' },
    { action: 'publish a draft release.' },
  ]);
  // Actions aren't counted as decisions as well.
  expect(a.decisions).toEqual(['reuse core terms, with a table of which law uses which.']);
});

// Review of the first version: an "Action items:" heading followed by bullets gave no actions, a spoken "Follow-up
// question: …?" became an action (and lost its competency question), imperative verbs were taken for owners
// ("Review comments by Friday" gave owner "Review") and "by hand" for a due date.
it('reads the usual action headings, leaves what people say alone, and finds owners only among people', () => {
  const minutes = `Vocabulary call, 9 December
Attendees: Ana Lopez, Ben, Chloé

Ana Lopez: Follow-up question: which of the datasets include a licence field today?
Ana Lopez: Action items from last time: did Ben finish the table?

Action items:
- Review comments by Friday.
- Check status of the PR.
- Update tests before the release.
- Do thing by hand.
- Ben drafts the glossary.
- Remember to send the agenda.
- Ana Lopez to share the list.
- Ben and Chloé to review the draft by 15 January.

- Publish to staging.
- Glossary: Ben to draft.
- Update will follow next week.
- Ask Mei to check it by Mark.
- Hand over by marketing.

Action Ben: send the minutes.
Action item 2: book the room.
Actions for next time: agree the scope.

## Next steps
- Publish the draft.`;
  const a = heuristicAnalysis(parseTranscript(minutes), []);
  expect(a.actions).toEqual([
    { action: 'Review comments by Friday.', due: 'by Friday' },
    { action: 'Check status of the PR.' },
    { action: 'Update tests before the release.', due: 'before the release' },
    { action: 'Do thing by hand.' },
    { action: 'Ben drafts the glossary.', owner: 'Ben' },
    { action: 'Remember to send the agenda.' },
    { action: 'Ana Lopez to share the list.', owner: 'Ana Lopez' },
    { action: 'Ben and Chloé to review the draft by 15 January.', owner: 'Ben and Chloé', due: 'by 15 January' },
    // Review round 2: none of these names a person who was there, or a date.
    { action: 'Publish to staging.' },
    { action: 'Glossary: Ben to draft.' },
    { action: 'Update will follow next week.' },
    { action: 'Ask Mei to check it by Mark.' },
    { action: 'Hand over by marketing.' },
    // And these labels are read again, as the first version read them.
    { action: 'send the minutes.', owner: 'Ben' },
    { action: 'book the room.' },
    { action: 'agree the scope.' },
    { action: 'Publish the draft.' },
  ]);
  expect(a.competencyQuestions.map((q) => q.question)).toContain('which of the datasets include a licence field today?');
});

// Review round 3: an item starting "Action" was read as a heading and ended the list, a labelled action ended it too,
// and any text before a colon made a label ("Follow up at 10:30 with Ben." became "with Ben.").
it('keeps reading a list past items that start with "Action", and only reads short labels', () => {
  const minutes = `Attendees: Ana, Ben, Gareth

Action items:
- Action the comments from Gareth.
- Action Ben: send the minutes.
- Ana to email the list by Friday.
- Follow up at 10:30 with Ben.
- Gareth will check the licence.

Notes
Follow-up question: who owns the glossary today?`;
  const a = heuristicAnalysis(parseTranscript(minutes), []);
  expect(a.actions).toEqual([
    { action: 'Action the comments from Gareth.' },
    { action: 'send the minutes.', owner: 'Ben' },
    { action: 'Ana to email the list by Friday.', owner: 'Ana', due: 'by Friday' },
    { action: 'Follow up at 10:30 with Ben.' },
    { action: 'Gareth will check the licence.', owner: 'Gareth' },
  ]);
  expect(a.competencyQuestions.map((q) => q.question)).toContain('who owns the glossary today?');
});
