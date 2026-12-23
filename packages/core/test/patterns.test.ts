import { describe, expect, it } from 'vitest';
import { OntologyGraph, ShapesValidator, parseData, toShacl } from '../src/index.js';
import { patternProblem, patternUnrunnable } from '../src/patterns.js';

describe('datatype patterns', () => {
  it.each(['[A-Z]{2}[0-9]{4}', '\\S(.*\\S)?', 'https?://.+', '(?:ab)+', '[^a]+', '\\^\\$', '\\p{L}{1,200}', 'a{1000}', '[(?=]+', '\\\\1', '[0-9]{4}\\-[0-9]{2}', '\\w{1,255}', '\\p{L}{1,255}', '[\\p{L} ]{1,255}', '[\\w .\\-]+', '[^\\[\\]]+', '\\d{1,500}'])('takes %s', (p) => {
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
    ['[^[\\]]+', /square bracket/],
    ['[]', /can’t be empty/],
    ['[a&&b]+', /Inside a character class/],
    ['[+--]', /Inside a character class/],
    ['[\\b]', /\\b/],
    ['\\0', /character itself/],
    ['\\d{1,5000}', /repeats too much/],
    ['a'.repeat(501), /500/],
    ['(', /valid regular expression/],
  ])('refuses %s', (p, why) => {
    expect(patternProblem(p)).toMatch(why);
  });

  /** What data checks make of a value, for a pattern in an ontology file. */
  async function passes(pattern: string, value: string) {
    const E = 'https://example.org/p#';
    const g = await OntologyGraph.fromTurtle(`@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix p: <${E}> .
<https://example.org/p> a owl:Ontology . p:C a owl:Class . p:v a owl:DatatypeProperty ; rdfs:domain p:C ; rdfs:range p:T .
p:T a rdfs:Datatype ; owl:equivalentClass [ a rdfs:Datatype ; owl:onDatatype xsd:string ; owl:withRestrictions ( [ xsd:pattern ${JSON.stringify(pattern)} ] ) ] .`);
    const data = await parseData(`<urn:x> a <${E}C> ; <${E}v> ${JSON.stringify(value)} .`, 'turtle', { baseIRI: 'https://example.org/d' });
    return (await ShapesValidator.fromTurtle(await toShacl(g)).validate(data)).conforms;
  }

  // XML Schema's own escapes aren't JavaScript's: judging files by JavaScript's rules stopped these being checked at all.
  it.each([['[0-9]{4}\\-[0-9]{2}', '2026-01', 'nonsense'], ['\\i\\c*', 'ab', '1 2'], ['\\w{1,255}', 'ab', '!!'], ['^a$', '^a$', 'a']])('in an ontology file, %s is still checked', async (p, good, bad) => {
    expect(await passes(p, good)).toBe(true);
    expect(await passes(p, bad)).toBe(false);
  });

  // The size limit is only useful while the engine still runs everything just under it.
  it.each(['\\w{1,357}', '\\p{L}{1,357}', '[\\p{L}\\p{N} ]{1,357}', '\\W{1,357}', '\\D{1,1000}', '\\d{1,1000}', '\\S{1,1000}', '(\\w{1,20}){1,17}', '[^a]{1,5000}'])('the engine runs %s, the largest taken', async (p) => {
    expect(patternProblem(p)).toBeUndefined();
    expect(await passes(p, 'a!b 1 é')).toBe(false);
  });

  it('a lookahead in an ontology file is left out rather than seeming to check', () => {
    expect(patternUnrunnable('(?=a)b')).toMatch(/look ahead/);
  });

  it('takes no time over a pattern written to stall it', () => {
    // Every unclosed [ used to be searched for to the end: 80,000 of them took 7 seconds, on the server's one thread.
    const from = performance.now();
    patternUnrunnable('['.repeat(500_000));
    expect(performance.now() - from).toBeLessThan(1000);
  });
});
