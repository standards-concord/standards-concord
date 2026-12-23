import { describe, expect, it } from 'vitest';
import { patternProblem, patternUnrunnable } from '../src/patterns.js';

describe('datatype patterns', () => {
  it.each(['[A-Z]{2}[0-9]{4}', '\\S(.*\\S)?', 'https?://.+', '(?:ab)+', '[^a]+', '\\^\\$', '\\p{L}{1,200}', 'a{1000}', '[(?=]+', '\\\\1'])('takes %s', (p) => {
    expect(patternProblem(p)).toBeUndefined();
  });

  // Each of these used to be accepted, and then checked nothing (the first five) or refused the values it was written for (^…$).
  it.each([
    ['(?=.*[0-9])[a-z0-9]+', /look ahead/],
    ['(?<!a)b', /look ahead/],
    ['(a)\\1', /refer back/],
    ['((a{1,1000}){1,1000}){1,1000}', /repeats too much/],
    ['\\w{250}\\w{250}', /repeats too much/],
    ['^[A-Z]{2}$', /leave out \^ and \$/],
    ['\\bword', /word boundaries/],
    ['a\nb', /line break/],
    ['(', /valid regular expression/],
  ])('refuses %s', (p, why) => {
    expect(patternProblem(p)).toMatch(why);
  });

  it('an imported pattern with ^ still runs: there it is an ordinary character', () => {
    expect(patternUnrunnable('^a$')).toBeUndefined();
  });
});
