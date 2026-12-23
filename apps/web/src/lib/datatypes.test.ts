import { describe, expect, it } from 'vitest';
import { blankLimits, datatypeProblem, definitionFrom, formCovers, limitsOf } from './datatypes';

const XSD = 'http://www.w3.org/2001/XMLSchema#';

describe('the datatype form', () => {
  it('turns each kind of limit into a definition, and back', () => {
    const cases = [
      { base: `${XSD}string`, values: ['low', 'high'] },
      { base: `${XSD}decimal`, facets: { minInclusive: '-90', maxInclusive: '90' } },
      { base: `${XSD}integer`, facets: { minInclusive: '1' } },
      { base: `${XSD}string`, facets: { minLength: 1, maxLength: 80, pattern: '[A-Z]+' } },
      { base: `${XSD}anyURI`, facets: { pattern: 'https?://.+' } },
      { base: `${XSD}double`, facets: { maxInclusive: '1' } },
    ];
    for (const d of cases) {
      expect(definitionFrom(limitsOf(d), d.base)).toEqual(d);
      expect(formCovers(d)).toBe(true);
    }
  });

  it('does not offer to edit what it cannot show, which saving would drop', () => {
    expect(formCovers({ base: `${XSD}decimal`, facets: { minExclusive: '0' } })).toBe(false);
    expect(formCovers({ base: `${XSD}string`, values: [' padded'] })).toBe(false);
    expect(formCovers({ base: `${XSD}date`, facets: { minInclusive: '2020-01-01' } })).toBe(false);
    expect(formCovers({ base: `${XSD}string`, expressions: ['a or b'] })).toBe(false);
    expect(formCovers({ base: `${XSD}string` })).toBe(false);
  });

  it('says what is wrong', () => {
    const p = (l: Partial<typeof blankLimits>) => datatypeProblem({ ...blankLimits, ...l });
    expect(p({})).toBe('List at least one value.');
    expect(p({ values: 'a\nb\na' })).toBe('“a” is listed twice.');
    expect(p({ kind: 'numbers' })).toMatch(/lowest or a highest/);
    expect(p({ kind: 'numbers', min: '1.5', whole: 'yes' })).toBe('“1.5” isn’t a whole number.');
    expect(p({ kind: 'numbers', min: '5', max: '1' })).toMatch(/higher than/);
    expect(p({ kind: 'text', pattern: '(' })).toMatch(/valid regular expression/);
    expect(p({ kind: 'text', minLength: '1' })).toBeUndefined();
  });
});
