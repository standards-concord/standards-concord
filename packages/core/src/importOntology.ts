/**
 * Starting an ontology from one that already exists: an OWL file someone has, in Turtle or RDF/XML.
 *
 * The file's own statements are kept as they are. What Concord needs and the file leaves out (a header,
 * title, description, version, preferred prefix and namespace) is filled in from what the person typed.
 * A licence is never assumed: a file without one is refused until the person says which it is, that there is none, or
 * that they don't know, and the header then says that.
 */
import { NS, RDF_TYPE, isSafeNamespace, isSafePrefix, isWellKnown, today } from './ns.js';
import { langLit, nn, objects, subjects, typedLit } from './rdf.js';
import { relinkAxiomNotes } from './ruleNotes.js';
import { OntologyGraph, T, declareAnnotationProperties, looksLikeIRI } from './graph.js';
import { setMetadata } from './changes.js';
import { eitherFieldRules } from './eitherFieldRules.js';
import { declareEitherVocabulary } from './eitherRules.js';
import { ORDERED, keepListsInOrder, orderedProperties } from './orderedLists.js';
import { mergeDoubleKinds } from './propertyKind.js';
import { isLicenseStatus, type LicenseStatus } from './licence.js';
import { claimedClasses, setProfile } from './profile.js';

export interface ImportOntologyOptions {
  title: string;
  description: string;
  prefix: string;
  /** Licence address, for a file that names none. */
  license?: string;
  /** For a file that names no licence, instead of `license`: it states none, or the person doesn't know. */
  licenseStatus?: LicenseStatus;
  /** Namespace of the ontology's own terms. Worked out from the file when missing. */
  namespace?: string;
  /** Make it a profile: the file's rules about borrowed classes then hold only for data that follows it. */
  profile?: boolean;
}

export interface ImportedOntology {
  graph: OntologyGraph;
  /** The version the file says it is, as x.y.z, if it does. */
  version?: string;
  /** The version IRI the file gives, if it does. */
  versionIRI?: string;
  /** Making it a profile took back claims the file makes about borrowed classes. */
  retracts: boolean;
  /** What Concord had to change to keep the ontology valid, in full sentences. */
  notes?: string[];
}

/** The file can't be started from; the message says why, for the person who gave it. */
export class ImportOntologyError extends Error {}

/** Everything up to and including the last # or /. */
const namespaceOf = (iri: string) => /^[^]*[#/]/.exec(iri)?.[0] ?? '';

/**
 * "2.3.0", "v2.3" or "Version 2.3.0", or else the end of a version IRI, as x.y.z. A date is no version number, and
 * neither is a part too long to count on from. Trimmed first: two runs of spaces in the pattern would take quadratic
 * time over a long one, and the text is anyone's.
 */
function versionOf(info = '', iri = ''): string | undefined {
  const m = /^(?:version|ver|v)?[\s.:]*(\d+(?:\.\d+)+|\d+$)/i.exec(info.trim().slice(0, 200)) ?? /[/#v](\d+(?:\.\d+)+)[/#]?$/i.exec(iri.slice(-200));
  const parts = m?.[1].split('.').slice(0, 3) ?? [];
  if (!parts.length || parts.some((x) => x.length > 9) || (parts.length === 1 && parts[0].length > 5)) return undefined;
  return [parts[0], parts[1] ?? '0', parts[2] ?? '0'].map(Number).join('.');
}

export async function importOntology(text: string, opts: ImportOntologyOptions): Promise<ImportedOntology> {
  const fail = (message: string): never => {
    throw new ImportOntologyError(message);
  };
  let parsed: OntologyGraph;
  try {
    parsed = await OntologyGraph.fromTurtle(text);
  } catch (err) {
    return fail(`The file couldn't be read as Turtle or RDF/XML: ${(err as Error).message}`);
  }
  const { store, prefixes } = parsed;
  relinkAxiomNotes(store);
  const named = (type: string) => subjects(store, RDF_TYPE, type).filter((t) => t.termType === 'NamedNode').map((t) => t.value);
  const declared = [T.Class, T.RdfsClass, T.ObjectProperty, T.DatatypeProperty, T.AnnotationProperty, T.Datatype, T.ConceptScheme, T.Concept].flatMap(named);
  if (!declared.length) fail('The file has no classes, properties, datatypes or code lists, so there is no ontology in it to start from.');
  if (store.countQuads(null, nn(RDF_TYPE), nn(NS.sh + 'NodeShape'), null) + store.countQuads(null, nn(RDF_TYPE), nn(NS.sh + 'PropertyShape'), null) > 0)
    fail('The file has SHACL shapes in it. Concord writes the shapes itself, from the ontology’s restrictions, ranges and datatypes, so leave them out of the file.');
  const headers = named(T.Ontology);
  if (headers.length > 1) fail(`The file describes ${headers.length} ontologies (${headers.slice(0, 3).map((h) => `<${h}>`).join(', ')}). Give one ontology at a time.`);

  if (opts.namespace !== undefined && !isSafeNamespace(opts.namespace)) fail(`The namespace must be a full address such as https://example.org/vol#, not “${opts.namespace.slice(0, 60)}”.`);
  const own = declared.filter((iri) => !isWellKnown(iri));
  let namespace = opts.namespace ?? (headers.length ? (objects(store, headers[0], NS.vann + 'preferredNamespaceUri')[0]?.value ?? '') : '');
  if (!namespace) {
    // The namespace most of the declared terms are in, preferring one that goes with the header's own IRI.
    const count = new Map<string, number>();
    for (const iri of own) count.set(namespaceOf(iri), (count.get(namespaceOf(iri)) ?? 0) + 1);
    const withHeader = headers.length ? [headers[0], `${headers[0]}#`, `${headers[0]}/`].find((n) => count.has(n)) : undefined;
    namespace = withHeader ?? [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? '';
  }
  if (!isSafeNamespace(namespace)) fail('Concord couldn’t tell which namespace the ontology’s own terms are in. Give the namespace.');
  // A profile can define nothing of its own, only rules for other vocabularies' terms (one started empty here can be
  // released that way), so a namespace the file's own header states needs no terms in it.
  // But not when its terms are next to it (http for https, / for #): then the header is wrong.
  const stated = headers.length ? objects(store, headers[0], NS.vann + 'preferredNamespaceUri')[0]?.value : undefined;
  const bare = (iri: string) => iri.replace(/^https?:/, '').replace(/[#/]+$/, '');
  const near = [namespace, ...headers].map(bare);
  const profile = namespace === stated && !isWellKnown(namespace) && !own.some((iri) => near.includes(bare(namespaceOf(iri))));
  if (!profile && !own.some((iri) => iri.startsWith(namespace))) fail(`None of the file’s terms are in <${namespace}>. Give the namespace its own terms use.`);

  const iri = headers[0] ?? namespace.replace(/[#/]$/, '');
  if (!looksLikeIRI(iri)) fail(`The ontology’s own address <${iri.slice(0, 80)}> isn’t a full one.`);
  if (!headers.length) store.addQuad(nn(iri), nn(RDF_TYPE), nn(T.Ontology));
  const g = new OntologyGraph(store, prefixes);
  const has = (p: string) => objects(store, iri, p).length > 0;
  const meta = g.metadata();
  if (opts.licenseStatus !== undefined && !isLicenseStatus(opts.licenseStatus)) fail('The licence can only be said to be “none” or “unknown”.');
  // What the person says goes before a status in the file, which only says that the last people didn't know.
  const status = meta.license || opts.license ? undefined : opts.licenseStatus ?? meta.licenseStatus;
  if (!meta.license && !opts.license && !status) fail('The file doesn’t say what licence it is under. Add the licence’s address, such as https://creativecommons.org/licenses/by/4.0/, or say that it has none or that you don’t know.');
  if (!meta.license && !status && !looksLikeIRI(opts.license!)) fail(`The licence must be a full address, not “${opts.license!.slice(0, 60)}”.`);
  const prefix = meta.preferredPrefix && isSafePrefix(meta.preferredPrefix) ? meta.preferredPrefix : opts.prefix;
  if (!isSafePrefix(prefix)) fail(`“${prefix.slice(0, 40)}” can’t be used as a prefix.`);
  const version = versionOf(meta.versionInfo, meta.versionIRI);
  setMetadata(g, {
    ...(meta.title ? {} : { title: opts.title }),
    ...(meta.description ? {} : { description: opts.description }),
    ...(meta.license ? {} : status ? { licenseStatus: status } : { license: opts.license }),
    ...(meta.versionInfo ? {} : { versionInfo: version ?? '0.1.0' }),
    preferredPrefix: prefix,
    preferredNamespace: namespace,
  });
  const o = nn(iri);
  // Only for a file with no version at all: a made-up IRI for one that has would later pass for a published version.
  if (!meta.versionIRI && !meta.versionInfo) store.addQuad(o, nn(NS.owl + 'versionIRI'), nn(`${iri.replace(/[#/]$/, '')}/0.1.0`));
  if (!has(NS.dcterms + 'created')) store.addQuad(o, nn(NS.dcterms + 'created'), typedLit(today(), NS.xsd + 'date') as never);
  if (!has(NS.dcterms + 'bibliographicCitation')) store.addQuad(o, nn(NS.dcterms + 'bibliographicCitation'), langLit(`${meta.title ?? opts.title}. ${iri}`) as never);
  declareAnnotationProperties(store, [
    ...['title', 'description', ...(status ? [] : ['license']), 'created', 'bibliographicCitation'].map((p) => NS.dcterms + p), NS.vann + 'preferredNamespacePrefix', NS.vann + 'preferredNamespaceUri', NS.skos + 'definition',
  ]);
  // The namespace goes by the ontology's prefix, whatever (or nothing) the file called it.
  for (const [p, ns] of Object.entries(g.prefixes)) if (p === '' && ns === namespace) delete g.prefixes[p];
  if (g.prefixes[prefix] !== undefined && g.prefixes[prefix] !== namespace) fail(`The file uses the prefix “${prefix}” for <${g.prefixes[prefix]}>. Choose another prefix for this ontology.`);
  g.prefixes[prefix] = namespace;
  if (g.view().eitherProperties || eitherFieldRules(store).length) declareEitherVocabulary(store);
  const { graph, notes } = mergeDoubleKinds(new OntologyGraph(g.store, g.prefixes));
  notes.push(...keepListsInOrder(graph.store).map((p) => `<${p}> was said to hold an RDF list (rdfs:range rdf:List), which OWL 2 DL has no place for. It now says that the order of its values matters, which asks the same of data. Its range is what each value in the list is, and is still to be filled in.`));
  if (orderedProperties(graph.store).size) declareAnnotationProperties(graph.store, [ORDERED]);
  // Also for a file that says it is a profile but states some of its rules as plain claims.
  const asProfile = opts.profile || graph.isProfile;
  const retracts = asProfile && claimedClasses(graph).length > 0;
  if (asProfile) setProfile(graph, true);
  return { graph, version, versionIRI: meta.versionIRI, retracts, ...(notes.length && { notes }) };
}
