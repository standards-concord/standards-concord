/**
 * The one value that a `value` rule asks a text, number, date or yes/no property for ("is illustrative" is yes). It is
 * written with the property's own datatype: to OWL and SHACL, true and the text "true" are different values, so a rule
 * that asked for the text would let no correct data through.
 */
import type { Quad_Object, Quad_Subject, Term } from 'n3';
import type { OntologyGraph } from './graph.js';
import { NS } from './ns.js';
import { literal, nn, typedLit } from './rdf.js';
import { MAX_TEST_VALUE, valueProblem } from './fieldRules.js';
import { valueDatatype } from './fieldRuleGraph.js';
import { TEXT_ANNOTATIONS } from './termRules.js';

const STRING = NS.xsd + 'string';

const DATE = /^-?\d{4,}-(\d{2})-(\d{2})(T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;
/** What is wrong with a date, or a date and time, which `valueProblem` leaves to others. */
function dateProblem(value: string, datatype: string): string | undefined {
  const time = datatype === NS.xsd + 'dateTime' || datatype === NS.xsd + 'dateTimeStamp';
  if (!time && datatype !== NS.xsd + 'date') return undefined;
  const m = DATE.exec(value);
  if (m && !!m[3] === time && +m[1] >= 1 && +m[1] <= 12 && +m[2] >= 1 && +m[2] <= new Date(Date.UTC(2000, +m[1], 0)).getUTCDate()) return undefined;
  return time ? 'must be a date and time such as 2026-01-31T09:30:00Z' : 'must be a date such as 2026-01-31';
}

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
  const problem = valueProblem(value, datatype) ?? dateProblem(value, datatype);
  if (problem) throw new Error(`${JSON.stringify(given.slice(0, 80))} can't be a value of <${property}>: it ${problem}`);
  for (const range of g.store.getObjects(property, NS.rdfs + 'range', null)) {
    const d = g.term(range.value);
    if (d?.kind === 'datatype' && d.values && !d.values.includes(value)) throw new Error(`${JSON.stringify(value.slice(0, 80))} is not one of the values <${range.value}> allows`);
  }
  return value;
}

/** Writes the values that rules ask of a property again once its range has changed, as they are now of another datatype. Returns the classes with such rules. */
export function retypeValues(g: OntologyGraph, property: string, warnings: string[]): string[] {
  const s = g.store;
  const has = nn(NS.owl + 'hasValue');
  return s.getSubjects(nn(NS.owl + 'onProperty'), nn(property), null).flatMap((rule) => {
    const old = s.getObjects(rule, has, null)[0];
    const classes = s.getSubjects(nn(NS.rdfs + 'subClassOf'), rule, null).map((c) => g.ruleClassOf(c.value)?.target ?? c.value);
    if (old?.termType !== 'Literal' || !classes.length) return [];
    let next: Term;
    try {
      next = valueTerm(g, property, checkedValue(g, property, old.value, []));
    } catch (e) {
      warnings.push(`a rule on <${classes[0]}> can no longer be met: ${(e as Error).message}`);
      return [];
    }
    if (next.equals(old)) return [];
    s.removeQuads(s.getQuads(rule, has, old, null));
    s.addQuad(rule as Quad_Subject, has, next as Quad_Object);
    return classes;
  });
}
