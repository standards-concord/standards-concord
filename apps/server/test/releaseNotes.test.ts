import { describe, expect, it } from 'vitest';
import type { ChangeOp } from '@concord/core/types';
import { addedNames, plainEdits } from '../src/services/releaseNotes.js';

const cls = (localName: string, label = localName): ChangeOp => ({ op: 'addClass', localName, label, definition: `A ${label}.` });

describe('what a change does, in the release notes', () => {
  it('tells edits of one kind together, naming every term', () => {
    expect(plainEdits([
      cls('Shed', 'shed'), cls('Tool', 'tool'), cls('Loan', 'loan'),
      { op: 'addDatatypeProperty', localName: 'dueDate', label: 'due date', definition: 'd', domain: ['g:Loan'], range: ['xsd:date'] },
      { op: 'addRestriction', classIri: 'http://e.org/g#Loan', restriction: { property: 'http://e.org/g#dueDate', kind: 'min', cardinality: 1 } },
      { op: 'addRestriction', classIri: 'http://e.org/g#Loan', restriction: { property: 'g:loanOf', kind: 'min', cardinality: 1 } },
    ])).toEqual(['Adds the classes shed, tool and loan.', 'Adds the property due date.', 'Adds the rules of loan for due date and loanOf.']);
  });
  it('says how many it leaves out of a long list, instead of stopping without a word', () => {
    const [line] = plainEdits(Array.from({ length: 40 }, (_, i) => cls(`C${i}`)));
    expect(line).toBe(`Adds the classes ${Array.from({ length: 12 }, (_, i) => `C${i}`).join(', ')} and 28 more.`);
  });
  it('uses the names that other changes in the release give their terms', () => {
    expect(plainEdits([{ op: 'updateAnnotations', iri: '<http://e.org/g#Shed>', set: { label: 'x', definition: 'y' } }], addedNames([cls('Shed', 'garden shed')]))).toEqual(['Edits the name and definition of garden shed.']);
  });
  it('keeps names that look like formatting as they are', () => {
    expect(plainEdits([cls('A', 'a [link](x) *b* <i>')])).toEqual(['Adds the class a \\[link\\](x) \\*b\\* \\<i\\>.']);
  });
  it('tells deprecations, renames and removals plainly', () => {
    expect(plainEdits([
      { op: 'deprecateTerm', iri: 'g:Old', reason: 'r', replacedBy: 'g:New' },
      { op: 'renameTerm', iri: 'g:has_copy', newLocalName: 'hasCopy' },
      { op: 'removeTerm', iri: 'g:Gone' },
      { op: 'setSuperClasses', iri: 'g:Shed', superClasses: ['g:Building'] },
    ])).toEqual(['Deprecates Old: use New instead.', 'Renames has_copy to hasCopy. The old name still works, but is deprecated.', 'Removes Gone.', 'Makes Shed a kind of Building.']);
  });
});
