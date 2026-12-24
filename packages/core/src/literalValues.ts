/**
 * The one value that a `value` rule asks a text, number, date or yes/no property for ("is illustrative" is yes). It is
 * written with the property's own datatype: to OWL and SHACL, true and the text "true" are different values, so a rule
 * that asked for the text would let no correct data through.
 */
import type { Term } from 'n3';
import type { OntologyGraph } from './graph.js';
import { NS } from './ns.js';
import { literal, typedLit } from './rdf.js';
import { MAX_TEST_VALUE, valueProblem } from './fieldRules.js';
import { valueDatatype } from './fieldRuleGraph.js';
import { TEXT_ANNOTATIONS } from './termRules.js';

const STRING = NS.xsd + 'string';

/** The value as an RDF term, of the datatype that the property's range says. */
export function valueTerm(g: OntologyGraph, property: string, value: string): Term {
  const datatype = valueDatatype(g, property) ?? STRING;
  return datatype === STRING ? literal(value) : typedLit(value, datatype);
}

/** A value that someone wrote for a rule, ready to be stored; throws why the property can't have it. */
export function checkedValue(g: OntologyGraph, property: string, given: unknown, warnings: string[]): string {
  if (typeof given !== 'string' || !given.trim()) throw new Error('the value a rule asks for can’t be empty');
  if (given.length > MAX_TEST_VALUE) throw new Error(`the value a rule asks for can have at most ${MAX_TEST_VALUE} characters`);
  const datatype = valueDatatype(g, property);
  if (!datatype || datatype === STRING) {
    if (!datatype && !TEXT_ANNOTATIONS.has(property)) warnings.push(`<${property}> has no datatype here, so the rule asks for the plain text ${JSON.stringify(given)}. For a number, a date or yes or no, set the property's range first`);
    return given;
  }
  const trimmed = given.trim();
  const value = datatype === NS.xsd + 'boolean' ? { 1: 'true', 0: 'false', yes: 'true', no: 'false' }[trimmed.toLowerCase()] ?? trimmed : trimmed;
  const problem = valueProblem(value, datatype);
  if (problem) throw new Error(`${JSON.stringify(given.slice(0, 80))} can't be a value of <${property}>: it ${problem}`);
  for (const range of g.store.getObjects(property, NS.rdfs + 'range', null)) {
    const d = g.term(range.value);
    if (d?.kind === 'datatype' && d.values && !d.values.includes(value)) throw new Error(`${JSON.stringify(value.slice(0, 80))} is not one of the values <${range.value}> allows`);
  }
  return value;
}
