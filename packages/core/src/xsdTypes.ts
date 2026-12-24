/**
 * XML Schema's built-in datatype hierarchy, kept apart from the rest of core so the web app can use it
 * without pulling in the RDF code (it says why a byte is an acceptable integer when it explains a finding).
 */
const XSD = 'http://www.w3.org/2001/XMLSchema#';

/** XML Schema's built-in datatype derivations: each datatype and the one it is derived from. */
export const XSD_BASE: Record<string, string> = {
  integer: 'decimal', nonPositiveInteger: 'integer', negativeInteger: 'nonPositiveInteger', long: 'integer', int: 'long', short: 'int', byte: 'short',
  nonNegativeInteger: 'integer', unsignedLong: 'nonNegativeInteger', unsignedInt: 'unsignedLong', unsignedShort: 'unsignedInt', unsignedByte: 'unsignedShort',
  positiveInteger: 'nonNegativeInteger', normalizedString: 'string', token: 'normalizedString', language: 'token', Name: 'token', NCName: 'Name',
  NMTOKEN: 'token', ID: 'NCName', IDREF: 'NCName', ENTITY: 'NCName', dateTimeStamp: 'dateTime', yearMonthDuration: 'duration', dayTimeDuration: 'duration',
};

/** Whether built-in datatype `a` is `b` or derived from it. */
export const derives = (a: string, b: string): boolean => {
  for (let x: string | undefined = a; x; x = x.startsWith(XSD) && XSD_BASE[x.slice(XSD.length)] ? XSD + XSD_BASE[x.slice(XSD.length)] : undefined) if (x === b) return true;
  return false;
};

/** The built-in XML Schema datatypes derived from `dt` (not `dt` itself): a literal written as one of them is a `dt` value too. */
export function derivedTypes(dt: string): string[] {
  return Object.keys(XSD_BASE)
    .map((l) => XSD + l)
    .filter((d) => d !== dt && derives(d, dt));
}

/** The primitive a built-in datatype is derived from (xsd:decimal for xsd:byte), or the datatype itself. */
export function primitiveOf(dt: string): string {
  let x = dt;
  while (x.startsWith(XSD) && XSD_BASE[x.slice(XSD.length)]) x = XSD + XSD_BASE[x.slice(XSD.length)];
  return x;
}

/** Bounds of the built-in integer types (each also has its base's). */
export const INTEGER_BOUNDS: Record<string, [string | undefined, string | undefined]> = {
  nonPositiveInteger: [undefined, '0'],
  negativeInteger: [undefined, '-1'],
  long: ['-9223372036854775808', '9223372036854775807'],
  int: ['-2147483648', '2147483647'],
  short: ['-32768', '32767'],
  byte: ['-128', '127'],
  nonNegativeInteger: ['0', undefined],
  unsignedLong: ['0', '18446744073709551615'],
  unsignedInt: ['0', '4294967295'],
  unsignedShort: ['0', '65535'],
  unsignedByte: ['0', '255'],
  positiveInteger: ['1', undefined],
};

/**
 * The datatype a value of `dt` is written as. A datatype the ontology defines is never a literal's own datatype (#27):
 * the shapes check its values as the datatype from outside the ontology it comes down to, so they are written as that.
 */
export function writtenAs(dt: string, bases: Map<string, string[]>, seen = new Set<string>()): string {
  const own = bases.get(dt);
  if (!own || seen.has(dt)) return dt;
  seen.add(dt);
  for (const b of own) {
    const w = writtenAs(b, bases, seen);
    // Text the ontology defines is checked as xsd:string, even on xsd:token and the like (see combineDatatypes).
    if (!bases.has(w)) return primitiveOf(w) === XSD + 'string' ? XSD + 'string' : w;
  }
  return dt;
}
