import { describe, expect, it } from 'vitest';
import { ShapesIndex, describeFindings, displayPrefixes } from './shaclFindings';
import { parseTurtle } from './turtleDoc';
import { inOrder, cannotCompare } from './fieldRuleChoices';
import type { OntologyView } from '@concord/core/types';

const E = 'https://example.org/';
const SH = 'http://www.w3.org/ns/shacl#';
const shapes = `@prefix sh: <${SH}> . @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> . @prefix e: <${E}> . @prefix x: <${E}shapes#> .
x:R a sh:NodeShape ; sh:targetClass e:Recipe ;
  sh:property [ sh:path ( e:steps [ sh:zeroOrMorePath rdf:rest ] rdf:first ) ; sh:class e:Step ; sh:minCount 1 ] ,
    [ sh:path e:steps ; sh:maxCount 1 ; sh:node x:OrderedList ; sh:message "Give one list."@en ] ,
    [ sh:path ( e:steps [ sh:zeroOrMorePath rdf:rest ] ) ; sh:qualifiedMinCount 2 ; sh:qualifiedValueShape [ sh:property [ sh:path rdf:first ; sh:minCount 1 ] ] ; sh:message "The list needs at least 2 values"@en ] .`;
const text = `@prefix e: <${E}> .
e:cake a e:Recipe ; e:steps ( e:mix e:oven ) .
e:mix a e:Step .
e:oven a e:Tool .
e:soup a e:Recipe ; e:steps e:mix , e:oven .
e:air a e:Recipe ; e:steps () .`;

describe('problems in a property whose values are in order', () => {
  const doc = parseTurtle(text);
  const find = (component: string, focus: string, value: string | null, message: string | null) => describeFindings(
    [{ focusNode: `<${E}${focus}>`, path: `<${E}steps>`, value, severity: 'Violation', sourceConstraintComponent: `${SH}${component}ConstraintComponent`, message } as never],
    { doc, text, prefixes: displayPrefixes(doc), shapes: new ShapesIndex(shapes) },
  )[0];

  it('point at the value inside the list, and say what it has to be', () => {
    const f = find('Class', 'cake', `<${E}oven>`, null);
    expect(f.text).toBe('Value e:oven is of type e:Tool but must be of type e:Step');
    expect(f.ranges.map((r) => text.slice(r.from, r.to))).toEqual(['e:oven']);
    expect(f.at?.line).toBe(2);
  });

  it('ask for one list in the words of the shape, and never count the list as a value', () => {
    expect(find('MaxCount', 'soup', null, 'Give one list.').text).toBe('Give one list.');
    const one = find('Node', 'soup', `<${E}mix>`, 'Give one list.');
    expect([one.text, one.ranges.map((r) => text.slice(r.from, r.to))]).toEqual(['Give one list.', ['e:mix']]);
    expect(find('MinCount', 'air', null, 'Fewer than 1 values').text).toBe('e:air requires at least 1 e:steps');
    expect(find('QualifiedMinCount', 'cake', null, 'The list needs at least 2 values').text).toBe('The list needs at least 2 values');
  });
});

it('a property whose values are in order isn’t offered for a comparison', () => {
  const p = (name: string, ordered?: true) => ({ iri: E + name, kind: 'datatypeProperty', label: name, domain: [], range: ['http://www.w3.org/2001/XMLSchema#date'], superProperties: [], characteristics: [], ...(ordered && { ordered }) });
  const v = { classes: [], objectProperties: [], datatypeProperties: [p('start'), p('end'), p('tested', true)], annotationProperties: [], individuals: [], concepts: [], conceptSchemes: [] } as unknown as OntologyView;
  expect([inOrder(v, `${E}tested`), inOrder(v, `${E}start`)]).toEqual([true, false]);
  expect([cannotCompare(v, 'lessThan', `${E}start`, `${E}end`), cannotCompare(v, 'lessThan', `${E}start`, `${E}tested`)]).toEqual([false, true]);
});
