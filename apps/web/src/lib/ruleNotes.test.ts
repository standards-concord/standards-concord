import { describe, expect, it } from 'vitest';
import type { Restriction } from '@concord/core/types';
import { describeOp, ruleNotes } from './ontology';

const label = (iri: string) => iri.replace(/^.*[#/]/, '');
const rule: Restriction = { property: 'https://e.org/#place', kind: 'some', filler: 'https://e.org/#Place' };

describe('a rule’s message and web address in words', () => {
  it('names the language of every message but an English one', () => {
    expect(ruleNotes({ nodeKind: 'iri', messages: [{ text: 'Say where.', language: 'en' }, { text: 'Dywedwch ble.', language: 'cy' }, { text: 'Where?' }] })).toEqual([
      'Each value must have a web address', 'Message: “Say where.”', 'Message in Welsh: “Dywedwch ble.”', 'Message: “Where?”',
    ]);
    expect(ruleNotes(rule)).toEqual([]);
  });

  it('shows them on the card of a change', () => {
    const added = describeOp({ op: 'addRestriction', classIri: 'https://e.org/#Visit', restriction: { ...rule, nodeKind: 'iri', messages: [{ text: 'Say where.', language: 'en' }] } }, label);
    expect(added.lines).toEqual(expect.arrayContaining(['Each value must have a web address', 'Message: “Say where.”']));
    const op = (set: Parameters<typeof ruleNotes>[0]) => describeOp({ op: 'updateRestriction', classIri: 'https://e.org/#Visit', restriction: rule, set }, label).lines.join(' | ');
    expect(op({ messages: [{ text: 'Say where.' }] })).toContain('Message: “Say where.”');
    // Taking either away has to be said too, or the card would show no change.
    expect(op({ messages: [] })).toMatch(/message/i);
    expect(op({ nodeKind: null })).toMatch(/web address/i);
  });
});
