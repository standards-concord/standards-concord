import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import jsonld from 'jsonld';
import { Writer, type Quad } from 'n3';
import { checkData, DEFAULT_DATA_BASE, NS, type OntologyGraph, parseData, prepareOntology, serialize, toShacl, XSD } from '../src/index.js';
import { derives } from '../src/xsdTypes.js';

export type Json = Record<string, unknown>;

/** An ontology with its context and its JSON Schema in a real validator, in its strictest mode: a mistake in the schema itself throws. */
export interface Checks {
  graph: OntologyGraph;
  schema: Json;
  context: Json;
  validate: ValidateFunction;
  /** What JSON Schema says is wrong, as "/place keyword". */
  json: (doc: unknown) => string[];
  /** What the SHACL shapes say is wrong with the same document, read as JSON-LD with the context. */
  shacl: (doc: unknown) => Promise<string[]>;
  /** The addresses of those of these records that the shapes refuse, all checked at once. */
  refused: (docs: Json[]) => Promise<Set<string>>;
  /** RDF as the document the context makes of it. */
  document: (turtle: string) => Promise<{ '@graph': Json[] }>;
}

export async function checksOf(graph: OntologyGraph): Promise<Checks> {
  const schema = JSON.parse(await serialize(graph, 'jsonschema')) as Json;
  const context = (JSON.parse(await serialize(graph, 'context')) as { '@context': Json })['@context'];
  const ajv = new Ajv2020({ strict: true, strictRequired: false, allErrors: true });
  addFormats.default(ajv);
  const validate = ajv.compile(schema);
  const prepared = await prepareOntology(graph, await toShacl(graph));
  const check = (doc: unknown) =>
    checkData(prepared, JSON.stringify({ '@context': context, ...(Array.isArray(doc) ? { '@graph': doc } : (doc as Json)) }), 'jsonld', { baseIRI: DEFAULT_DATA_BASE, maxTriples: 20_000 });
  const shacl = async (doc: unknown) => {
    const out = await check(doc);
    return out.results.filter((r) => r.severity === 'Violation').map((r) => `${r.path?.split(/[#/]/).pop() ?? ''} ${r.constraint.split('#')[1].replace('ConstraintComponent', '')}`);
  };
  const refused = async (docs: Json[]) => new Set((await check(docs)).results.filter((r) => r.severity === 'Violation').map((r) => r.focusNode));
  const json = (doc: unknown) => (validate(Array.isArray(doc) ? { '@graph': doc } : doc) ? [] : validate.errors!.map((e) => `${e.instancePath} ${e.keyword}`));
  return { graph, schema, context, validate, json, shacl, refused, document: (turtle) => documentOf(turtle, context) };
}

/** Turtle as JSON-LD with a context: whole numbers, floating point, and true and false as JSON's own. */
export async function documentOf(turtle: string, context: Json): Promise<{ '@graph': Json[] }> {
  const quads = (await parseData(turtle, 'turtle', { baseIRI: DEFAULT_DATA_BASE })) as unknown as Quad[];
  const nquads = new Writer({ format: 'N-Quads' }).quadsToString(quads);
  const expanded = (await jsonld.fromRDF(nquads as never, { format: 'application/n-quads' })) as unknown;
  const native = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(native);
    if (!x || typeof x !== 'object') return x;
    const o = x as Json;
    const dt = o['@type'];
    if (typeof o['@value'] === 'string' && typeof dt === 'string' && dt.startsWith(NS.xsd)) {
      const value = dt === XSD.boolean ? o['@value'] === 'true' : derives(dt, NS.xsd + 'integer') || dt === NS.xsd + 'double' || dt === NS.xsd + 'float' ? Number(o['@value']) : o['@value'];
      return dt === NS.xsd + 'integer' || dt === NS.xsd + 'boolean' ? { '@value': value } : { ...o, '@value': value };
    }
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, native(v)]));
  };
  const out = (await jsonld.compact(native(expanded) as never, context as never, { graph: true })) as Json;
  return { '@graph': out['@graph'] as Json[] };
}
