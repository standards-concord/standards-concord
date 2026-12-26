import { describe, expect, it } from 'vitest';
import { nowDiscussing, type BoardTerm } from './callBoard';

const term = (label: string, altLabels: string[] = []): BoardTerm & { names: string[] } => ({ iri: `https://example.org/${label.replace(/\s/g, '')}`, label, kind: 'class', names: [label, ...altLabels] });
const line = (text: string) => ({ speaker: 'Tom Okafor', text });

describe('nowDiscussing', () => {
  const terms = [term('Session'), term('Opportunity'), term('Activity'), term('Volunteering activity')];

  it('picks the name said last in the newest line that names a term', () => {
    expect(nowDiscussing([line('An opportunity has sessions.'), line('In our CRM a shift is a recurring session.')], terms)?.label).toBe('Session');
    expect(nowDiscussing([line('A session belongs to an opportunity')], terms)?.label).toBe('Opportunity');
  });

  it('looks back past lines that name nothing, but not too far', () => {
    expect(nowDiscussing([line('Sessions repeat.'), line('Yes.'), line('Agreed.')], terms)?.label).toBe('Session');
    expect(nowDiscussing([line('Sessions repeat.'), ...Array.from({ length: 6 }, () => line('Yes.'))], terms)).toBeUndefined();
  });

  it('matches whole words, plurals and the longer of two names that end together', () => {
    expect(nowDiscussing([line('That is an obsession of mine')], terms)).toBeUndefined();
    expect(nowDiscussing([line('Opportunities near me')], [term('Opportunity', ['Opportunities'])])?.label).toBe('Opportunity');
    expect(nowDiscussing([line('a volunteering activity record')], terms)?.label).toBe('Volunteering activity');
  });

  it('shows nothing without terms', () => {
    expect(nowDiscussing([line('Sessions')], [])).toBeUndefined();
  });
});
