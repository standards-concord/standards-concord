import { describe, expect, it } from 'vitest';
import { compareExpected, describeExpected, parseExpected, runCompetencyQuestions } from '../src/index.js';
import { expectedFromAnswer } from '../src/cqExpected.js';
import { loadFixture } from './helpers.js';

const VOL = 'https://w3id.org/odi/volunteering#';

describe('expected answers for competency questions', () => {
  // A question used to pass whenever its query returned any row, even the wrong ones.
  it('a SELECT question with an expected answer passes only when its rows match', async () => {
    const g = await loadFixture();
    const sparql = 'SELECT ?c WHERE { ?c rdfs:subClassOf vol:Agent }';
    const [right, wrong, atLeast, tooMany] = await runCompetencyQuestions(g, [
      { question: 'right', sparql, expected: { kind: 'rows', match: 'exactly', rows: [{ c: 'vol:Organisation' }, { c: `${VOL}Person` }] } },
      { question: 'wrong', sparql, expected: { kind: 'rows', match: 'exactly', rows: [{ c: 'vol:Organisation' }, { c: 'vol:Volunteer' }] } },
      { question: 'at least', sparql, expected: { kind: 'rows', match: 'at-least', rows: [{ c: '<' + VOL + 'Person>' }] } },
      { question: 'exactly one', sparql, expected: { kind: 'rows', match: 'exactly', rows: [{ c: 'vol:Person' }] } },
    ]);
    expect(right.satisfied).toBe(true);
    expect(right.check?.matched).toBe(true);
    expect(wrong.satisfied).toBe(false);
    expect(wrong.check?.missing).toEqual([{ c: 'vol:Volunteer' }]);
    expect(wrong.check?.unexpected).toEqual([{ c: `${VOL}Person` }]);
    expect(atLeast.satisfied).toBe(true);
    expect(tooMany.satisfied).toBe(false);
    expect(tooMany.check?.unexpectedCount).toBe(1);
    expect(tooMany.check?.missing).toEqual([]);
  });

  it('an ASK question can expect no, and fails when it says yes', async () => {
    const g = await loadFixture();
    const [no, yes, askForRows] = await runCompetencyQuestions(g, [
      { question: 'no volunteers in the schema', sparql: 'ASK { ?v a vol:Volunteer }', expected: { kind: 'ask', value: false } },
      { question: 'classes exist', sparql: 'ASK { ?c a owl:Class }', expected: { kind: 'ask', value: false } },
      { question: 'ask expecting rows', sparql: 'ASK { ?c a owl:Class }', expected: { kind: 'rows', match: 'exactly', rows: [] } },
    ]);
    expect(no.satisfied).toBe(true);
    expect(yes.satisfied).toBe(false);
    expect(yes.check?.message).toBe('Expected no, got yes');
    expect(askForRows.satisfied).toBe(false);
    expect(askForRows.check?.message).toMatch(/ASK query/);
  });

  it('exactly no rows passes on an empty answer, and questions without an expected answer behave as before', async () => {
    const g = await loadFixture();
    const [empty, plain] = await runCompetencyQuestions(g, [
      { question: 'nothing', sparql: 'SELECT ?v WHERE { ?v a vol:Volunteer }', expected: { kind: 'rows', match: 'exactly', rows: [] } },
      { question: 'plain', sparql: 'SELECT ?v WHERE { ?v a vol:Volunteer }' },
    ]);
    expect(empty.satisfied).toBe(true);
    expect(plain.satisfied).toBe(false);
    expect(plain.check).toBeUndefined();
  });

  it('compares rows as sets and needs the same variables bound', () => {
    const exp = { kind: 'rows' as const, match: 'exactly' as const, rows: [{ a: '1', b: '2' }] };
    expect(compareExpected(exp, { rows: [{ a: '1', b: '2' }, { b: '2', a: '1' }] }).matched).toBe(true);
    expect(compareExpected(exp, { rows: [{ a: '1' }] }).matched).toBe(false);
    expect(compareExpected(exp, { rows: [{ a: '1', b: '2', c: '3' }] }).matched).toBe(false);
  });

  it('reads expected answers from untrusted input', () => {
    expect(parseExpected(null)).toBeUndefined();
    expect(parseExpected({ kind: 'ask', value: true })).toEqual({ kind: 'ask', value: true });
    expect(parseExpected({ kind: 'rows', rows: [{ '?x': 'a', y: '' }, { x: '' }, { x: 'a' }] })).toEqual({ kind: 'rows', match: 'exactly', rows: [{ x: 'a' }] });
    expect(() => parseExpected({ kind: 'ask', value: 'yes' })).toThrow(/true or false/);
    expect(() => parseExpected({ kind: 'rows', match: 'at-least', rows: [] })).toThrow(/at least one/);
    expect(() => parseExpected({ kind: 'rows', rows: [{ 'not a var': 'x' }] })).toThrow(/variable name/);
    expect(() => parseExpected({ kind: 'rows', rows: [{ x: 3 }] })).toThrow(/text/);
    expect(() => parseExpected({ kind: 'rows', rows: Array.from({ length: 201 }, () => ({ x: 'a' })) })).toThrow(/200/);
    expect(() => parseExpected({ kind: 'maybe' })).toThrow();
  });

  // "Fill in the current answer" used to save blank node labels, which change on every run, so the question could never pass.
  it('marks blank nodes in answers and refuses them in expected answers; values are kept exactly', async () => {
    const g = await loadFixture();
    const data = '@prefix ex: <https://example.org/x#> . [] ex:p " padded " .';
    const [r] = await runCompetencyQuestions(g, [{ question: 'blank', sparql: 'SELECT ?s ?o WHERE { ?s <https://example.org/x#p> ?o }', exampleData: data }]);
    expect(r.rows[0].s).toMatch(/^_:/);
    expect(r.rows[0].o).toBe(' padded ');
    expect(() => parseExpected({ kind: 'rows', rows: [{ s: r.rows[0].s }] })).toThrow(/blank node/);
    // A row without the blank node, as typed, round-trips and matches.
    const [again] = await runCompetencyQuestions(g, [{ question: 'literal', sparql: 'SELECT ?o WHERE { ?s <https://example.org/x#p> ?o }', exampleData: data, expected: parseExpected({ kind: 'rows', rows: [{ o: ' padded ' }] }) }]);
    expect(again.satisfied).toBe(true);
  });

  // Filling in an answer with a blank-node row kept "exactly", so the blank row came back unexpected on every run;
  // and an empty literal never matched, because only the expected side read it as unbound.
  it('an answer filled in from the current one passes when run again', async () => {
    const g = await loadFixture();
    for (const [sparql, data] of [
      ['SELECT ?s ?o WHERE { ?s <https://example.org/x#p> ?o }', '@prefix ex: <https://example.org/x#> . ex:a ex:p "" . [] ex:p "x" . ex:c ex:p "y" .'],
      ['CONSTRUCT { ?s ?p ?o } WHERE { ?s <https://example.org/x#p> ?o . BIND(<https://example.org/x#p> AS ?p) }', '@prefix ex: <https://example.org/x#> . ex:a ex:p [] . ex:c ex:p "y" .'],
      ['SELECT ?s WHERE { ?s <https://example.org/x#p> ?o }', '@prefix ex: <https://example.org/x#> . ex:a ex:p "1" . ex:c ex:p "2" .'],
    ]) {
      const [now] = await runCompetencyQuestions(g, [{ question: 'q', sparql, exampleData: data }]);
      const filled = expectedFromAnswer(now.rows);
      const expected = parseExpected({ kind: 'rows', match: filled.atLeast ? 'at-least' : 'exactly', rows: filled.rows });
      const [again] = await runCompetencyQuestions(g, [{ question: 'q', sparql, exampleData: data, expected }]);
      expect(again.check, sparql).toMatchObject({ matched: true });
    }
    expect(expectedFromAnswer([{ s: '_:b1' }, { s: 'a' }])).toMatchObject({ rows: [{ s: 'a' }], atLeast: true, blank: 1 });
    expect(expectedFromAnswer([{ s: 'a' }, { s: 'b' }])).toMatchObject({ atLeast: false });
    expect(expectedFromAnswer([{ s: 'a' }, { s: 'b' }, { s: 'c' }], 2)).toMatchObject({ rows: [{ s: 'a' }, { s: 'b' }], atLeast: true, truncated: true });
  });

  it('describes an expected answer in plain words', () => {
    expect(describeExpected({ kind: 'ask', value: false })).toBe('No');
    expect(describeExpected({ kind: 'rows', match: 'exactly', rows: [] })).toBe('No rows');
    expect(describeExpected({ kind: 'rows', match: 'at-least', rows: [{ a: '1' }, { a: '2' }] })).toBe('At least these 2 rows');
  });
});
