import { describe, expect, it } from 'vitest';
import type { ChangeOp } from '@concord/shared';
import { movedFields, writtenAgainst } from './staleEdit';

const op: ChangeOp = { op: 'updateAnnotations', iri: 'http://example.org/a#Member', set: { definition: 'Mine', altLabels: ['x'] }, expect: { definition: '', altLabels: ['b', 'a'] } };

describe('an edit written against text that has changed since', () => {
  it('names only the texts that differ from what the edit was written against', () => {
    expect(movedFields(op, { altLabels: ['a', 'b '] })).toEqual([]);
    expect(movedFields(op, { definition: 'Theirs', altLabels: ['a', 'b'] })).toEqual(['definition']);
    expect(movedFields({ ...op, expect: undefined }, { definition: 'Theirs' })).toEqual([]);
  });
  it('is made against the text as it is now, keeping what it sets', () => {
    expect(writtenAgainst(op, { definition: 'Theirs' }, ['definition', 'altLabels'])).toEqual({ ...op, expect: { definition: 'Theirs', altLabels: [] } });
    expect(writtenAgainst(op, { definition: 'Theirs' }, [])).toBe(op);
  });
});
