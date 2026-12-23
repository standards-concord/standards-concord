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

  it('stops being a number datatype when the values listed are not numbers', () => {
    const limits = { ...limitsOf({ base: `${XSD}decimal`, facets: { minInclusive: '1' } }), kind: 'values' as const };
    expect(definitionFrom({ ...limits, values: 'low\nhigh' }, `${XSD}decimal`).base).toBe(`${XSD}string`);
    expect(definitionFrom({ ...limits, values: '1\n2.5' }, `${XSD}decimal`).base).toBe(`${XSD}decimal`);
    expect(definitionFrom({ ...limits, values: '1\n2.5' }, `${XSD}integer`).base).toBe(`${XSD}string`);
  });

  it('widens a bounded number datatype when the new numbers do not fit it', () => {
    const numbers = { ...limitsOf({ base: `${XSD}positiveInteger`, facets: { maxInclusive: '5' } }), min: '0' };
    expect(definitionFrom(numbers, `${XSD}positiveInteger`).base).toBe(`${XSD}integer`);
    expect(definitionFrom({ ...numbers, min: '1' }, `${XSD}positiveInteger`).base).toBe(`${XSD}positiveInteger`);
    expect(definitionFrom({ ...blankLimits, values: '1000' }, `${XSD}byte`).base).toBe(`${XSD}integer`);
    expect(definitionFrom({ ...blankLimits, values: '100' }, `${XSD}byte`).base).toBe(`${XSD}byte`);
  });

  it('says what is wrong', () => {
    const p = (l: Partial<typeof blankLimits>) => datatypeProblem({ ...blankLimits, ...l });
    expect(p({})).toBe('List at least one value.');
    expect(p({ values: 'a\nb\na' })).toBe('“a” is listed twice.');
    expect(p({ kind: 'numbers' })).toMatch(/lowest or a highest/);
    expect(p({ kind: 'numbers', min: '1.5', whole: 'yes' })).toBe('“1.5” isn’t a whole number.');
    expect(p({ kind: 'numbers', min: '5', max: '1' })).toMatch(/higher than/);
    expect(p({ kind: 'text', pattern: '(' })).toMatch(/valid regular expression/);
    expect(p({ kind: 'text', pattern: '^[A-Z]{2}$' })).toMatch(/leave out \^ and \$/);
    expect(p({ kind: 'text', minLength: '1' })).toBeUndefined();
  });
});
