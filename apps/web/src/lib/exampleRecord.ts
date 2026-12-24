import type { OntologyView } from '@concord/shared';
import type { DatatypeView, IndividualView, ConceptView } from '@concord/core/types';
import { compactIRI, localName } from '@concord/core/names';
import { buildModel, isDatatype, OWL_THING, RDFS_LITERAL, XSD, type Slot } from './ontologyModel';

const DATA = 'https://example.org/data/';
/** Records that one example links to, at most: enough to show how records connect. */
const RECORDS = 6;

/** A value each built-in datatype accepts. */
const VALUE: Record<string, string> = {
  date: '2026-01-31', dateTime: '2026-01-31T09:00:00Z', dateTimeStamp: '2026-01-31T09:00:00Z', time: '09:00:00', duration: 'P1D', dayTimeDuration: 'P1D', yearMonthDuration: 'P1M',
  gYear: '2026', gYearMonth: '2026-01', gMonth: '--01', gDay: '---31', gMonthDay: '--01-31',
  integer: '1', nonNegativeInteger: '1', positiveInteger: '1', nonPositiveInteger: '0', negativeInteger: '-1', int: '1', long: '1', short: '1', byte: '1', unsignedInt: '1', unsignedLong: '1', unsignedShort: '1', unsignedByte: '1',
  decimal: '1.5', double: '1.5', float: '1.5', boolean: 'true', anyURI: 'https://example.org/', language: 'en',
};

const quote = (text: string) => `"${text.replace(/[\\"]/g, '\\$&').replace(/\s+/g, ' ')}"`;

/**
 * One record of a class that gives everything its rules ask for, with the records it has to link to, in Turtle: a
 * start for people who have never written any, using only names that exist. A value it can't work out (text that must
 * match a pattern, say) is left to the reader, and the check then says what is missing.
 */
export function exampleRecord(view: OntologyView, namespace: string): string | undefined {
  const model = buildModel(view);
  const slotsOf = (iri: string) => model.allSlots(iri).flatMap((g) => g.slots).filter((s) => !s.property.deprecated);
  const abstract = (iri: string) => (model.children.get(iri)?.length ?? 0) > 0;
  const start = [...model.classes.values()]
    .filter((c) => c.iri.startsWith(namespace) && !c.deprecated)
    .map((c) => ({ c, slots: slotsOf(c.iri).length }))
    .sort((a, b) => Number(abstract(a.c.iri)) - Number(abstract(b.c.iri)) || b.slots - a.slots)[0]?.c;
  if (!start) return undefined;

  const used = new Set<string>([namespace, DATA]);
  const prefixes: Record<string, string> = { ...view.prefixes, ex: DATA };
  const name = (iri: string) => {
    const short = compactIRI(iri, prefixes);
    const ns = !/^[<]/.test(short) && /^[\w.-]*:[\w-]+$/.test(short) ? prefixes[short.slice(0, short.indexOf(':'))] : undefined;
    if (!ns) return `<${iri}>`;
    used.add(ns);
    return short;
  };
  const datatypes = new Map<string, DatatypeView>((view.datatypes ?? []).map((d) => [d.iri, d]));
  const text = (iri: string) => (model.properties.get(iri)?.label ?? localName(iri)).toLowerCase();

  function literal(type: string | undefined, property: string): string | undefined {
    const custom = type ? datatypes.get(type) : undefined;
    if (custom) {
      if (custom.values?.length) return `${quote(custom.values[0])}^^${name(custom.base ?? `${XSD}string`)}`;
      const { pattern, minLength, maxLength, minInclusive, maxInclusive, ...others } = custom.facets ?? {};
      if (pattern || minLength || maxLength || Object.values(others).some((v) => v !== undefined)) return undefined;
      const bound = minInclusive ?? maxInclusive;
      return bound !== undefined ? `${quote(bound)}^^${name(custom.base!)}` : custom.base ? literal(custom.base, property) : undefined;
    }
    if (!type || type === `${XSD}string` || type === RDFS_LITERAL) return quote(`An example ${text(property)}`);
    if (type.endsWith('#langString')) return `${quote(`An example ${text(property)}`)}@en`;
    const lexical = VALUE[localName(type)];
    return type.startsWith(XSD) && lexical !== undefined ? `${quote(lexical)}^^${name(type)}` : undefined;
  }

  const ids = new Map<string, string>();
  const queue: string[] = [];
  const record = (cls: string): string | undefined => {
    const known = ids.get(cls);
    if (known) return known;
    if (ids.size >= RECORDS) return undefined;
    const id = `ex:${localName(cls).replace(/[^A-Za-z0-9_-]/g, '')}-1`;
    ids.set(cls, id);
    queue.push(cls);
    return id;
  };
  function value(slot: Slot): string | undefined {
    const p = slot.property;
    const fixed = slot.qualified.find((q) => q.kind === 'value');
    if (fixed) return fixed.filler ? name(fixed.filler) : fixed.literal !== undefined ? quote(fixed.literal) : undefined;
    const needed = slot.qualified.find((q) => q.n > 0 && (q.kind === 'some' || q.kind === 'min' || q.kind === 'exactly') && q.filler)?.filler;
    const type = needed ?? slot.range.find((r) => r !== OWL_THING);
    const list = p.codeList ?? (type && view.conceptSchemes?.some((s) => s.iri === type) ? type : undefined);
    if (list) {
      const code: ConceptView | undefined = view.concepts?.find((c) => c.inScheme.includes(list) && !c.deprecated);
      return code && name(code.iri);
    }
    if (p.kind === 'datatypeProperty' || (type && (isDatatype(type) || datatypes.has(type)))) return literal(type, p.iri);
    if (!type) return undefined;
    const individual: IndividualView | undefined = view.individuals.find((i) => i.types.includes(type));
    return individual ? name(individual.iri) : record(type);
  }

  record(start.iri);
  const blocks: string[] = [];
  for (let cls = queue.shift(); cls; cls = queue.shift()) {
    // The first record shows its optional properties too; the ones it links to only what they must have.
    const slots = slotsOf(cls).filter((s) => s.max !== 0 && !s.conflict && (cls === start.iri || s.min > 0));
    const lines = slots.flatMap((s) => {
      const v = value(s);
      return v === undefined ? [] : [`${name(s.property.iri)} ${v}`];
    });
    const [head, ...rest] = [`${ids.get(cls)} a ${name(cls)}`, ...lines];
    blocks.push(`${[head, ...rest.map((l) => `  ${l}`)].join(' ;\n')} .`);
  }
  const header = Object.entries(prefixes).filter(([, ns]) => used.has(ns)).map(([p, ns]) => `@prefix ${p}: <${ns}> .`);
  return `${header.join('\n')}\n\n# An example to change: made-up values for everything the rules ask for.\n\n${blocks.join('\n\n')}\n`;
}
