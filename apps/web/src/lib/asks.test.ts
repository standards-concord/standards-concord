import { describe, expect, it } from 'vitest';
import type { Membership } from '@concord/shared';
import { odiApproved } from './asks';

// What is waiting for someone is decided, and tested, on the server (apps/server/test/waiting.test.ts).
describe('odiApproved', () => {
  it('reads the ODI’s approval from each person’s latest decision since the edits changed', () => {
    const members = [
      { userId: 'odi1', roles: ['odi'] },
      { userId: 'm1', roles: ['member'] },
    ] as Membership[];
    const at = (n: number) => `2026-11-04T10:0${n}:00.000Z`;
    expect(odiApproved([{ userId: 'odi1', decision: 'approve', at: at(2) }], members, at(1))).toBe(true);
    // An approval from before the edits changed no longer counts.
    expect(odiApproved([{ userId: 'odi1', decision: 'approve', at: at(0) }], members, at(1))).toBe(false);
    // A later request for changes replaces the approval; a comment does not.
    expect(odiApproved([{ userId: 'odi1', decision: 'approve', at: at(2) }, { userId: 'odi1', decision: 'request-changes', at: at(3) }], members, at(1))).toBe(false);
    expect(odiApproved([{ userId: 'odi1', decision: 'approve', at: at(2) }, { userId: 'odi1', decision: 'comment', at: at(3) }], members, at(1))).toBe(true);
    // Someone without the ODI role cannot give it.
    expect(odiApproved([{ userId: 'm1', decision: 'approve', at: at(2) }], members, at(1))).toBe(false);
  });
});
