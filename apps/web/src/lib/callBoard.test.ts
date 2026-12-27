import { describe, expect, it } from 'vitest';
import type { OntologyView } from '@concord/shared';
import { boardTerms, nowDiscussing } from './callBoard';

type Term = { iri: string; label: string; altLabels?: string[]; definition?: string };
const t = (label: string, altLabels: string[] = []): Term => ({ iri: `https://example.org/${label.replace(/\W/g, '')}`, label, altLabels });
const view = (classes: Term[], properties: Term[] = []) =>
  ({ classes, objectProperties: properties, datatypeProperties: [], annotationProperties: [], individuals: [], conceptSchemes: [], concepts: [] }) as unknown as OntologyView;
const line = (text: string) => ({ speaker: 'Tom Okafor', text });

describe('nowDiscussing', () => {
  const terms = boardTerms(view([t('Session', ['shift']), t('Opportunity'), t('Activity'), t('Volunteering activity')], [t('person'), t('has session')]));

  it('picks the name said last in the newest line that names a term', () => {
    expect(nowDiscussing([line('An opportunity has sessions.'), line('In our CRM a shift is a recurring session.')], terms)?.label).toBe('Session');
    expect(nowDiscussing([line('A session belongs to an opportunity')], terms)?.label).toBe('Opportunity');
    expect(nowDiscussing([line('Coordinators think in shifts')], terms)?.label).toBe('Session');
  });

  it('looks back past lines that name nothing, but not too far', () => {
    expect(nowDiscussing([line('Sessions repeat.'), line('Yes.'), line('Agreed.')], terms)?.label).toBe('Session');
    expect(nowDiscussing([line('Sessions repeat.'), ...Array.from({ length: 6 }, () => line('Yes.'))], terms)).toBeUndefined();
  });

  it('matches whole words, plurals, hyphens and the longer of two names that end together', () => {
    expect(nowDiscussing([line('That is an obsession of mine')], terms)).toBeUndefined();
    expect(nowDiscussing([line('Which opportunities pay expenses?')], terms)?.label).toBe('Opportunity');
    expect(nowDiscussing([line('a volunteering activity record')], terms)?.label).toBe('Volunteering activity');
    expect(nowDiscussing([line('a volunteering-activity record')], terms)?.label).toBe('Volunteering activity');
    expect(nowDiscussing([line('Which volunteering activities count?')], terms)?.label).toBe('Volunteering activity');
  });

  it('matches text however its accents were typed', () => {
    const cafe = boardTerms(view([t('Café')]));
    expect(nowDiscussing([line('the cafe\u0301 opens at nine')], cafe)?.label).toBe('Café');
  });

  it('prefers a class to an everyday word that names a property, and uses that word only when nothing else is near', () => {
    expect(nowDiscussing([line('A session needs a person in charge')], terms)?.label).toBe('Session');
    expect(nowDiscussing([line('Sessions repeat.'), line('Hours per person is sensitive')], terms)?.label).toBe('Session');
    expect(nowDiscussing([line('Hours per person is sensitive')], terms)?.label).toBe('person');
    // "has session" used to win here: it repeats the class's name, so the class is what is being discussed.
    expect(nowDiscussing([line('The opportunity has sessions')], terms)?.label).toBe('Session');
    expect(nowDiscussing([line('Only a has-session link')], boardTerms(view([], [t('has session')])))?.label).toBe('has session');
  });

  it('prefers a longer name to a one-word class said after it', () => {
    const v = boardTerms(view([t('Data'), t('Personal data controller')]));
    expect(nowDiscussing([line('The personal data controller keeps the data')], v)?.label).toBe('Personal data controller');
  });

  it('matches a plural however a word ending in y was pluralised', () => {
    const v = boardTerms(view([t('Survey')]));
    expect(nowDiscussing([line('All the surveys we ran')], v)?.label).toBe('Survey');
  });

  it('shows nothing without terms', () => {
    expect(nowDiscussing([line('Sessions')], [])).toBeUndefined();
  });

  it('keeps up with a vocabulary the size of DPV', () => {
    const big = boardTerms(view(Array.from({ length: 1500 }, (_, i) => t(`Processing purpose number ${i}`, [`Purpose${i}`]))));
    const lines = Array.from({ length: 6 }, (_, i) => line(`We talked about data sharing and retention, item ${i}, with nothing from the vocabulary in it at all.`));
    const start = performance.now();
    for (let i = 0; i < 5; i++) nowDiscussing(lines, big);
    expect((performance.now() - start) / 5).toBeLessThan(50);
    expect(nowDiscussing([line('That is purpose1499 again')], big)?.label).toBe('Processing purpose number 1499');
  });

  // Checking only a name's first word let 1,500 "has …" names through to the full pattern on every line that says
  // "has", which made each pass slow.
  it('keeps up when many names start with a common word', () => {
    const big = boardTerms(view([], Array.from({ length: 1500 }, (_, i) => t(`has processing step ${i}`))));
    const lines = Array.from({ length: 6 }, (_, i) => line(`Each one has a purpose, and it has data, and it is what it is, item ${i}.`));
    nowDiscussing(lines, big); // warm up
    const start = performance.now();
    for (let i = 0; i < 5; i++) nowDiscussing(lines, big);
    // About half a millisecond a pass; checking only the first word took about 250.
    expect((performance.now() - start) / 5).toBeLessThan(50);
    expect(nowDiscussing([line('It has processing step 42')], big)?.label).toBe('has processing step 42');
  });
});
