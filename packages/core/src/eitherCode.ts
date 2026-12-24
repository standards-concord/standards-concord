/**
 * Generated accessors for a property that takes links or text (docs/either-properties.md): their values are a union
 * (`Place | string`), read by what each value in the data is. The converter only writes accessors of one type, so it
 * is given a text one, whose type and mappings are replaced here.
 */
import { NS } from './ns.js';
import { derives, primitiveOf } from './xsdTypes.js';

const XSD = NS.xsd;
const ANY = NS.rdfs + 'Literal';

export interface EitherCode {
  /** The union, in TypeScript. */
  type: string;
  read: string;
  write: string;
}

type Js = 'string' | 'number' | 'boolean' | 'Date' | 'ILangString';

function jsType(datatype: string): Js {
  const p = primitiveOf(datatype);
  if (datatype === NS.rdf + 'langString') return 'ILangString';
  if ([XSD + 'decimal', XSD + 'double', XSD + 'float'].includes(p)) return 'number';
  if (p === XSD + 'boolean') return 'boolean';
  return p === XSD + 'date' || p === XSD + 'dateTime' ? 'Date' : 'string';
}

/**
 * `links` are the classes a link can be read as, each with its IRI and (if it has one) its generated class; `thing` is
 * the wrapper for any other. `writtenAs` gives the datatype a value of a datatype is written as.
 */
export function eitherCode(links: { iri: string; name: string }[], thing: string | undefined, datatypes: string[], writtenAs: (datatype: string) => string): EitherCode {
  const js = new Set<Js>(datatypes.flatMap((d) => (d === ANY ? (['string', 'number', 'boolean', 'Date'] as const) : [jsType(d)])));
  const any = datatypes.includes(ANY);
  // The most widely read datatype of each kind first: a moment is more than its date, and a decimal more than a whole number.
  const first = (type: Js, ...wanted: string[]) => {
    const fit = datatypes.filter((d) => d !== ANY && jsType(d) === type);
    return wanted.find((w) => any || fit.includes(w)) ?? fit[0];
  };
  const whole = datatypes.find((d) => derives(d, XSD + 'integer')) ?? (any ? XSD + 'integer' : undefined);
  const as: Record<string, string | undefined> = {
    string: js.has('string') ? first('string', XSD + 'string') : undefined,
    whole,
    number: js.has('number') ? first('number', XSD + 'double', XSD + 'decimal', XSD + 'float') : undefined,
    boolean: js.has('boolean') ? XSD + 'boolean' : undefined,
    Date: js.has('Date') ? first('Date', XSD + 'dateTime', XSD + 'date') : undefined,
  };
  const names = [...new Set([...links.map((l) => l.name), ...(thing ? [thing] : [])])];
  const type = [...names, ...['string', 'number', 'boolean', 'Date', 'ILangString'].filter((t) => js.has(t as Js))].join(' | ');
  const written = Object.fromEntries(Object.entries(as).filter(([, d]) => d).map(([k, d]) => [k, writtenAs(d!)]));
  return {
    type,
    read: `eitherAs<${type}>([${links.map((l) => `[${JSON.stringify(l.iri)}, ${l.name}]`).join(', ')}], ${thing ?? 'undefined'}, ${JSON.stringify([...js])})`,
    write: `eitherFrom<${type}>(${JSON.stringify(written)})`,
  };
}

/** Puts the union in place of text in one property's accessors. */
export function withEither(text: string, name: string, path: string, code: EitherCode): string {
  const at = `subjectPredicate(this, ${JSON.stringify(path)}, `;
  const to = `object(this, ${JSON.stringify(path)}, value, `;
  return text
    .replaceAll(new RegExp(`^(\\s*(?:get|set) ${name.replace(/\$/g, '\\$')}\\()([^\\n]*)$`, 'gm'), (_m, head: string, rest: string) => head + rest.replace(/\bstring\b/g, () => code.type))
    .replaceAll(`${at}LiteralAs.string, LiteralFrom.string`, () => `${at}${code.read}, ${code.write}`)
    .replaceAll(`${at}LiteralAs.string`, () => `${at}${code.read}`)
    .replaceAll(`${to}LiteralFrom.string`, () => `${to}${code.write}`);
}

export const EITHER_IMPORTS = ['LiteralAs', 'LiteralFrom', 'TermFrom', 'TermWrapper'];

/** Types from @rdfjs/types that only these helpers need. */
export const EITHER_TYPES = 'DatasetCore, Literal, ';

/** What every such accessor uses. */
export const EITHER_HELPERS = `/** Reads a value that is a link in one place and text in another. A link is an instance of the class the data says it is of, and text is a number, a date or whatever else its datatype makes it. */
function eitherAs<T>(links: [string, new (term: Term, dataset: DatasetCore, factory: DataFactory) => T][], other: (new (term: Term, dataset: DatasetCore, factory: DataFactory) => T) | undefined, text: string[]): ITermAsValueMapping<T> {
  return (term: TermWrapper): T => {
    if (term.termType !== "Literal") {
      const type = term.factory.namedNode("${NS.rdf}type");
      const known = links.length > 1 || (other && links.length) ? links.find(([iri]) => term.dataset.match(term as never, type, term.factory.namedNode(iri)).size > 0) : links[0];
      const Link = known?.[1] ?? other ?? links[0]?.[1];
      if (!Link) throw new TypeError(\`Expected text, but found a link to \${term.value}\`);
      return new Link(term as unknown as Term, term.dataset, term.factory);
    }
    const datatype = (term as unknown as Literal).datatype.value;
    const name = datatype.replace("${XSD}", "");
    if (text.includes("ILangString") && datatype === "${NS.rdf}langString") return LiteralAs.langString(term) as T;
    if (text.includes("boolean") && name === "boolean") return LiteralAs.boolean(term) as T;
    if (text.includes("Date") && /^date(Time(Stamp)?)?$/.test(name)) return new Date(term.value) as T;
    if (text.includes("number") && /^(decimal|double|float|.*integer|.*(long|int|short|byte))$/i.test(name) && name !== datatype) return Number(term.value.replace("INF", "Infinity")) as T;
    return term.value as T;
  };
}

/** Writes a value that is a link in one place and text in another, with the datatype for what it is. */
function eitherFrom<T>(datatypes: { string?: string; whole?: string; number?: string; boolean?: string; Date?: string }): ITermFromValueMapping<T> {
  return (value: T, factory: DataFactory): Term => {
    if (value instanceof TermWrapper) return TermFrom.instance(value, factory);
    if (typeof value === "object" && value !== null && "lang" in value) return LiteralFrom.langString(value as unknown as ILangString, factory);
    let [lexical, datatype] = [String(value), datatypes.string];
    if (value instanceof Date) {
      datatype = datatypes.Date;
      lexical = datatype === "${XSD}date" ? value.toISOString().slice(0, 10) : value.toISOString();
    } else if (typeof value === "number") {
      datatype = (Number.isInteger(value) ? datatypes.whole : undefined) ?? datatypes.number ?? datatypes.whole;
      lexical = lexical.replace("Infinity", "INF");
    } else if (typeof value === "boolean") datatype = datatypes.boolean;
    return factory.literal(lexical, factory.namedNode(datatype ?? "${XSD}string"));
  };
}`;
