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
