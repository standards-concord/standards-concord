/**
 * The value of a rule that asks for one ("has the value 4"): its term in the ontology, and how the shapes check it. A
 * literal is its text and its datatype, so "4" as text is not the number 4, and no data on a property of whole numbers
 * could have it.
 */
import type { Literal, Term } from 'n3';
import type { Restriction } from './types.js';
import { NS } from './ns.js';
import { literal, nn, typedLit } from './rdf.js';
import { orderOf, valueProblem } from './fieldRules.js';
import { derives, primitiveOf } from './xsdTypes.js';

const TEXT = NS.xsd + 'string';
const INTEGER = NS.xsd + 'integer';

/** What a rule says of the literal it asks for. */
export function literalSaid(t: Literal): Pick<Restriction, 'literal' | 'datatype' | 'language'> {
  return { literal: t.value, ...(t.language ? { language: t.language } : t.datatype.value !== TEXT && { datatype: t.datatype.value }) };
}

/** The value a rule asks for, as it says it. */
export function ruleValue(r: Restriction): Term {
  if (r.literal === undefined) return nn(r.filler!);
  return r.language ? literal(r.literal, r.language) : r.datatype ? typedLit(r.literal, r.datatype) : literal(r.literal);
}

/** A number written the way XML Schema does, which is not INF or NaN. */
const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/**
 * The value as data has it, where the property's values are `written` as this datatype. Whole numbers, text and the
 * rest are one term. Another number can be written in many ways (0.5, 0.50, 5.0E-1), so it is compared as a number.
 */
export function valueInData(r: Restriction, written: string | undefined): { term: Term } | { number: Literal } {
  const said = ruleValue(r);
  if (said.termType !== 'Literal' || r.language) return { term: said };
  let datatype = r.datatype ?? TEXT;
  // Ontologies from before the datatype was kept have every value as text. A property can also have changed its datatype since.
  if (written && ![NS.rdfs + 'Literal', NS.rdf + 'langString'].includes(written) && (!r.datatype || primitiveOf(written) === primitiveOf(datatype)) && !valueProblem(r.literal!, written)) datatype = written;
  const term = typedLit(r.literal!, datatype);
  if (orderOf(datatype) !== 'number' || !NUMBER.test(r.literal!)) return { term };
  return derives(datatype, INTEGER) && (!r.datatype || r.datatype === datatype) ? { term } : { number: term };
}

/** The one way to write a whole number, as data has it. */
export const tidyValue = (value: string, datatype: string): string => (derives(datatype, INTEGER) && /^[+-]?\d+$/.test(value) ? BigInt(value.replace(/^\+/, '')).toString() : value);
