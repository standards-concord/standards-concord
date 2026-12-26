/**
 * OntologyGraph: an OWL ontology held as RDF in an N3.js Store, plus the
 * read-only `OntologyView` projection used for display, diffing and linting.
 */
import { Parser, Store } from 'n3';
import { termNamespace } from './termRules.js';
import type { Quad, Term, Literal } from 'n3';
import type {
  ConceptView, ConceptSchemeView, ClassView, DatatypeFacets, DatatypeView, FieldRule, IndividualView, IRI, OntologyMetadata, OntologyView, PropertyCharacteristic,
  PropertyView, Restriction, RuleStrength, TermAnnotations, TermView,
} from './types.js';
import { NS, RDF_TYPE, STANDARD_PREFIXES, isBuiltinDatatype, isSafeNamespace, isSafePrefix, today } from './ns.js';
import {
  cloneStore, firstObject, hasType, langLit, manchesterExpr, namedNode, nn, objects, readList,
  subjects, typedLit, quad, defaultGraph,
} from './rdf.js';
import { licenseStatusOf } from './licence.js';
import { ANNOTATED_SOURCE, readRuleNotes } from './ruleNotes.js';
import { fieldRuleOf } from './fieldRuleGraph.js';
import { eitherFieldRules } from './eitherFieldRules.js';
import { heldRuleKey, orderCodes } from './fieldRules.js';
import { eitherRules, isEither, valueKinds } from './eitherRules.js';
import { datatypesOf } from './datatypeChoices.js';
import { isOrderedProperty } from './orderedLists.js';
import { literalSaid } from './ruleValues.js';
import { inCodeOrder } from './codeSort.js';
import { writeTurtle } from './turtle.js';
import { allTerms, searchTerms } from './termIndex.js';
import { REMOTE_REFUSED, noRemoteDocuments } from './jsonld-loader.js';

export const CHARACTERISTIC_TYPES: Record<PropertyCharacteristic, string> = {
  functional: NS.owl + 'FunctionalProperty',
  inverseFunctional: NS.owl + 'InverseFunctionalProperty',
  transitive: NS.owl + 'TransitiveProperty',
  symmetric: NS.owl + 'SymmetricProperty',
  asymmetric: NS.owl + 'AsymmetricProperty',
  reflexive: NS.owl + 'ReflexiveProperty',
  irreflexive: NS.owl + 'IrreflexiveProperty',
};

export const MAPPING_PROPERTIES = [
  NS.skos + 'exactMatch', NS.skos + 'closeMatch', NS.skos + 'broadMatch', NS.skos + 'narrowMatch',
  NS.skos + 'relatedMatch', NS.rdfs + 'seeAlso',
];

/** Annotation predicates projected into TermAnnotations (everything else on a term is "other"). */
export const P = {
  prefLabel: NS.skos + 'prefLabel',
  notation: NS.skos + 'notation',
  inScheme: NS.skos + 'inScheme',
  broader: NS.skos + 'broader',
  topConceptOf: NS.skos + 'topConceptOf',
  label: NS.rdfs + 'label',
  comment: NS.rdfs + 'comment',
  definition: NS.skos + 'definition',
  iaoDefinition: NS.obo + 'IAO_0000115',
  altLabel: NS.skos + 'altLabel',
  example: NS.skos + 'example',
  editorialNote: NS.skos + 'editorialNote',
  historyNote: NS.skos + 'historyNote',
  source: NS.dcterms + 'source',
  provenance: NS.dcterms + 'provenance',
  isDefinedBy: NS.rdfs + 'isDefinedBy',
  deprecated: NS.owl + 'deprecated',
  replacedBy: NS.dcterms + 'isReplacedBy',
  iaoReplacedBy: NS.obo + 'IAO_0100001',
  subClassOf: NS.rdfs + 'subClassOf',
  equivalentClass: NS.owl + 'equivalentClass',
  disjointWith: NS.owl + 'disjointWith',
  domain: NS.rdfs + 'domain',
  range: NS.rdfs + 'range',
  subPropertyOf: NS.rdfs + 'subPropertyOf',
  inverseOf: NS.owl + 'inverseOf',
  members: NS.owl + 'members',
  created: NS.dcterms + 'created',
  contributor: NS.dcterms + 'contributor',
} as const;

/** What a property says its values are: its range, or the looser "range includes" of DCMI and schema.org. */
/** rdfs:label and its kin, which RDFS vocabularies subclass without typing them. */
const BUILTIN_ANNOTATION_PROPERTIES = new Set(['label', 'comment', 'seeAlso', 'isDefinedBy'].map((n) => NS.rdfs + n));
/** How a vocabulary writes its own terms: OWL, or RDFS and SKOS, and which predicates give its properties' domains and ranges. */
export interface TermStyle { kind: 'owl' | 'rdfs-skos'; domainBy: string[]; rangeBy: string[] }

/** The "domain includes" predicates of DCMI and schema.org, which a property may give instead of rdfs:domain. */
export const DOMAIN_HINTS = ['http://purl.org/dc/dcam/domainIncludes', NS.schema + 'domainIncludes', 'http://schema.org/domainIncludes'];
/** rdfs:range, then the "range includes" predicates of DCMI and schema.org. */
export const RANGE_HINTS = [NS.rdfs + 'range', 'http://purl.org/dc/dcam/rangeIncludes', NS.schema + 'rangeIncludes', 'http://schema.org/rangeIncludes'];

export const T = {
  Concept: NS.skos + 'Concept',
  ConceptScheme: NS.skos + 'ConceptScheme',
  Ontology: NS.owl + 'Ontology',
  Class: NS.owl + 'Class',
  RdfsClass: NS.rdfs + 'Class',
  ObjectProperty: NS.owl + 'ObjectProperty',
  DatatypeProperty: NS.owl + 'DatatypeProperty',
  AnnotationProperty: NS.owl + 'AnnotationProperty',
  NamedIndividual: NS.owl + 'NamedIndividual',
  Restriction: NS.owl + 'Restriction',
  AllDisjointClasses: NS.owl + 'AllDisjointClasses',
  Datatype: NS.rdfs + 'Datatype',
  /** A property as RDFS says it, with no OWL type: what vocabularies written in RDFS and SKOS (DPV) declare. */
  RdfProperty: NS.rdf + 'Property',
  Thing: NS.owl + 'Thing',
  Nothing: NS.owl + 'Nothing',
} as const;

/** Local declarations make this subset usable in OWL 2 DL without importing SKOS. */
export const SKOS_DECLARATIONS = new Map<string, string>([
  [T.Concept, T.Class], [T.ConceptScheme, T.Class],
  [P.inScheme, T.ObjectProperty], [P.broader, T.ObjectProperty], [P.topConceptOf, T.ObjectProperty],
  [P.notation, T.DatatypeProperty], [P.prefLabel, T.AnnotationProperty],
]);
export function declareSkos(store: Store): void {
  for (const [iri, type] of SKOS_DECLARATIONS) store.addQuad(nn(iri), nn(RDF_TYPE), nn(type));
}

/**
 * A class that only holds rules (docs/profiles.md): `X subClassOf target` and the rules, annotated with the class whose
 * data they check. It lets a rule be written down without claiming that everything in `target` obeys it.
 */
export interface RuleClass {
  iri: string;
  target: string;
  /** Missing for the musts of a profile. */
  strength?: RuleStrength;
}
export const RULES_FOR = NS.sh + 'targetClass';
export const RULE_SEVERITY = NS.sh + 'severity';
export const SEVERITY_IRI: Record<RuleStrength, string> = { should: NS.sh + 'Warning', may: NS.sh + 'Info' };
/** `<ontology> dcterms:type prof:Profile` marks a profile. */
export const PROFILE = { p: NS.dcterms + 'type', o: NS.prof + 'Profile' };

/** A code's place in its lists: `v:sent sh:order 2`. */
export const CODE_ORDER = NS.sh + 'order';

/** The facets a DatatypeDefinition can hold. */
export const DATATYPE_FACETS = new Set(['minInclusive', 'maxInclusive', 'minExclusive', 'maxExclusive', 'minLength', 'maxLength', 'pattern']);

export interface EmptyOntologyOptions {
  iri: string;
  namespace: string;
  prefix: string;
  title: string;
  description?: string;
  creators?: string[];
  license?: string;
  /** Addition: dcat:keyword values. */
  keywords?: string[];
}

const DEFAULT_LICENSE = 'https://creativecommons.org/licenses/by/4.0/';

/** IRI-valued metadata (license/creator) is stored as an IRI when it looks like one. */
export function looksLikeIRI(s: string): boolean {
  return /^(https?|urn|ftp):/i.test(s.trim()) && !/\s/.test(s.trim());
}

/** How `ruleHolder` names a rule class, and all that it writes on one. */
const RULE_CLASS_NAME = /-(rules|should|may)(-\d+)?$/;
const RULE_CLASS_SAYS = new Set([RDF_TYPE, P.label, P.comment, P.isDefinedBy, P.subClassOf, RULES_FOR, RULE_SEVERITY]);

export class OntologyGraph {
  readonly store: Store;
  readonly prefixes: Record<string, string>;
  /** The codes rules list, once read, by the rule's node. Set only while nothing can change those that are there. */
  choices?: Map<string, IRI[] | undefined>;
  /** What the rules between properties say (`fieldRuleKey`) and how strictly, once read, by the rule's node. Set only while nothing can change those that are there. */
  fieldRuleKeys?: Map<string, { key: string; strength?: RuleStrength } | undefined>;

  constructor(store: Store, prefixes: Record<string, string> = {}) {
    this.store = store;
    this.prefixes = { ...STANDARD_PREFIXES, ...prefixes };
    // Make sure the preferred prefix is usable for output.
    const pref = this.literalOf(this.ontologyIRI, NS.vann + 'preferredNamespacePrefix');
    // Only a well-formed prefix: one from editable metadata such as "@import" must never reach a JSON-LD context.
    if (pref && isSafePrefix(pref) && !(pref in this.prefixes) && this.namespace && isSafeNamespace(this.namespace)) this.prefixes[pref] = this.namespace;
  }

  /* ---------------------------------------------------------------------- */
  /* Construction                                                            */
  /* ---------------------------------------------------------------------- */

  /** Parses Turtle (or RDF/XML when the text looks like XML). */
  static async fromTurtle(turtle: string, baseIRI?: string): Promise<OntologyGraph> {
    const head = turtle.trimStart();
    if (head.startsWith('<?xml') || head.startsWith('<rdf:RDF')) return parseRdfXml(turtle, baseIRI);
    return parseN3(turtle, 'Turtle', baseIRI);
  }

  static async parse(text: string, format: 'turtle' | 'rdfxml' | 'jsonld' | 'ntriples'): Promise<OntologyGraph> {
    switch (format) {
      case 'turtle': return OntologyGraph.fromTurtle(text);
      case 'ntriples': return parseN3(text, 'N-Triples');
      case 'rdfxml': return parseRdfXml(text);
      case 'jsonld': return parseJsonLd(JSON.parse(text));
      default: throw new Error(`Unsupported input format: ${format as string}`);
    }
  }

  /** A new ontology with a FAIR header (title, description, license, creators, versioning, vann). */
  static empty(opts: EmptyOntologyOptions): OntologyGraph {
    const store = new Store();
    const o = nn(opts.iri);
    const add = (p: string, obj: Term) => store.addQuad(o, nn(p), obj as any);
    const date = today();
    add(RDF_TYPE, nn(T.Ontology));
    add(NS.dcterms + 'title', langLit(opts.title));
    if (opts.description) add(NS.dcterms + 'description', langLit(opts.description));
    add(NS.dcterms + 'license', nn(opts.license ?? DEFAULT_LICENSE));
    for (const c of opts.creators ?? []) add(NS.dcterms + 'creator', looksLikeIRI(c) ? nn(c) : typedLit(c, NS.xsd + 'string'));
    add(NS.dcterms + 'created', typedLit(date, NS.xsd + 'date'));
    add(NS.dcterms + 'modified', typedLit(date, NS.xsd + 'date'));
    add(NS.owl + 'versionInfo', typedLit('0.1.0', NS.xsd + 'string'));
    add(NS.owl + 'versionIRI', nn(`${opts.iri.replace(/[#/]$/, '')}/0.1.0`));
    add(NS.vann + 'preferredNamespacePrefix', typedLit(opts.prefix, NS.xsd + 'string'));
    add(NS.vann + 'preferredNamespaceUri', typedLit(opts.namespace, NS.xsd + 'anyURI'));
    for (const k of opts.keywords ?? []) add(NS.dcat + 'keyword', langLit(k));
    const who = (opts.creators ?? []).filter((c) => !looksLikeIRI(c)).join(', ');
    add(NS.dcterms + 'bibliographicCitation',
      typedLit(`${who ? who + '. ' : ''}${opts.title}. Version 0.1.0. ${opts.iri}`, NS.xsd + 'string'));
    declareAnnotationProperties(store, [
      NS.dcterms + 'title', NS.dcterms + 'description', NS.dcterms + 'license', NS.dcterms + 'creator',
      NS.dcterms + 'created', NS.dcterms + 'modified', NS.dcterms + 'bibliographicCitation',
      NS.vann + 'preferredNamespacePrefix', NS.vann + 'preferredNamespaceUri', NS.skos + 'definition',
      ...(opts.keywords?.length ? [NS.dcat + 'keyword'] : []),
    ]);
    return new OntologyGraph(store, { [opts.prefix]: opts.namespace });
  }

  clone(): OntologyGraph {
    return new OntologyGraph(cloneStore(this.store), this.prefixes);
  }

  /* ---------------------------------------------------------------------- */
  /* Basic accessors                                                         */
  /* ---------------------------------------------------------------------- */

  get size(): number {
    return this.store.size;
  }

  get ontologyIRI(): string {
    const onts = subjects(this.store, RDF_TYPE, T.Ontology).filter((t) => t.termType === 'NamedNode').map((t) => t.value).sort();
    return onts[0] ?? '';
  }

  get namespace(): string {
    const iri = this.ontologyIRI;
    const declared = iri ? this.literalOf(iri, NS.vann + 'preferredNamespaceUri') : undefined;
    return termNamespace({ iri, preferredNamespace: declared }, this.prefixes);
  }

  toTurtle(): Promise<string> {
    return Promise.resolve(writeTurtle(this.store, this.prefixes, { ontologyIRI: this.ontologyIRI }));
  }

  /** First literal value of a predicate (or IRI value), preferring @en. */
  literalOf(s: string, p: string): string | undefined {
    if (!s) return undefined;
    return pickPreferred(objects(this.store, s, p));
  }

  /** The declared kinds of an IRI in this graph. */
  kindsOf(iri: string): Set<TermView['kind']> {
    const kinds = new Set<TermView['kind']>();
    const types = objects(this.store, iri, RDF_TYPE).map((t) => t.value);
    for (const t of types) {
      if (t === T.Class || t === T.RdfsClass) kinds.add('class');
      else if (t === T.ObjectProperty || (Object.values(CHARACTERISTIC_TYPES).includes(t) && t !== CHARACTERISTIC_TYPES.functional)) kinds.add('objectProperty');
      else if (t === T.DatatypeProperty) kinds.add('datatypeProperty');
      else if (t === T.AnnotationProperty) kinds.add(isEither(this.store, iri) ? 'eitherProperty' : 'annotationProperty');
      else if (t === T.NamedIndividual) kinds.add('individual');
      else if (t === T.Datatype) kinds.add('datatype');
    }
    // Only a kind its super-property or range settles: a guess must not reach the checks or the published shapes.
    if (types.includes(T.RdfProperty) && !['objectProperty', 'datatypeProperty', 'annotationProperty', 'eitherProperty'].some((k) => kinds.has(k as TermView['kind']))) {
      const plain = this.plainPropertyKind(iri);
      if (plain) kinds.add(plain);
    }
    if (!kinds.has('individual') && types.some((t) => this.isClassIri(t))) kinds.add('individual');
    if (types.includes(T.Concept)) { kinds.delete('individual'); kinds.add('concept'); }
    if (types.includes(T.ConceptScheme)) { kinds.delete('individual'); kinds.add('conceptScheme'); }
    return kinds;
  }

  /**
   * The kind an rdf:Property with no OWL type is, when the graph settles it: the kind of a typed super-property
   * (rdfs:label and the like count as annotation properties), else what its rdfs:range says its values are, else
   * DCMI's and schema.org's "range includes". Undefined when nothing says, or the hints disagree.
   */
  plainPropertyKind(iri: string, seen = new Set<string>()): 'objectProperty' | 'datatypeProperty' | 'annotationProperty' | undefined {
    seen.add(iri);
    for (const sup of objects(this.store, iri, P.subPropertyOf).map((t) => t.value)) {
      if (BUILTIN_ANNOTATION_PROPERTIES.has(sup)) return 'annotationProperty';
      if (seen.has(sup)) continue;
      // Its OWL types, not kindsOf, which would come back here for a plain one (and loop on a cycle).
      if (hasType(this.store, sup, T.AnnotationProperty)) return 'annotationProperty';
      if (hasType(this.store, sup, T.DatatypeProperty)) return 'datatypeProperty';
      if (hasType(this.store, sup, T.ObjectProperty) || Object.entries(CHARACTERISTIC_TYPES).some(([k, t]) => k !== 'functional' && hasType(this.store, sup, t))) return 'objectProperty';
      if (hasType(this.store, sup, T.RdfProperty)) {
        const k = this.plainPropertyKind(sup, seen);
        if (k) return k;
      }
    }
    const literal = (r: string) => isBuiltinDatatype(r) || hasType(this.store, r, T.Datatype);
    for (const hints of [[NS.rdfs + 'range'], RANGE_HINTS.slice(1)]) {
      const ranges = hints.flatMap((p) => objects(this.store, iri, p)).map((t) => t.value);
      if (!ranges.length) continue;
      if (ranges.every(literal)) return 'datatypeProperty';
      if (!ranges.some(literal)) return 'objectProperty';
      return undefined;
    }
    return undefined;
  }

  /** True when the IRI is declared (has any rdf:type) in this graph. */
  isDeclared(iri: string): boolean {
    return this.store.countQuads(nn(iri), nn(RDF_TYPE), null, null) > 0;
  }

  isClassIri(iri: string): boolean {
    return hasType(this.store, iri, T.Class) || hasType(this.store, iri, T.RdfsClass);
  }

  /** Whether this is a profile: its rules about borrowed classes hold only for data that follows it. */
  get isProfile(): boolean {
    return !!this.ontologyIRI && objects(this.store, this.ontologyIRI, PROFILE.p).some((o) => o.value === PROFILE.o);
  }

  /**
   * The rule class this IRI names, if it is one: named as Concord names them, holding a rule, saying nothing else, and
   * used nowhere else. Any other class with a sh:targetClass is someone's own, and is never hidden or tidied away.
   */
  ruleClassOf(iri: string): RuleClass | undefined {
    const s = this.store;
    if (!RULE_CLASS_NAME.test(iri) || s.countQuads(null, nn(iri), null, null)) return undefined;
    // Its own rules' annotations may name it.
    if (s.getQuads(null, null, nn(iri), null).some((q) => q.predicate.value !== ANNOTATED_SOURCE || q.subject.termType !== 'BlankNode')) return undefined;
    const about = s.getQuads(nn(iri), null, null, null);
    if (!about.every((q) => RULE_CLASS_SAYS.has(q.predicate.value) && (q.predicate.value !== RDF_TYPE || q.object.value === T.Class))) return undefined;
    if (!about.some((q) => q.predicate.value === P.subClassOf && q.object.termType === 'BlankNode')) return undefined;
    const targets = objects(s, iri, RULES_FOR);
    if (targets.length !== 1 || targets[0].termType !== 'NamedNode' || !hasType(s, iri, T.Class)) return undefined;
    const target = targets[0].value;
    const named = objects(s, iri, P.subClassOf).filter((t) => t.termType === 'NamedNode');
    if (target === iri || named.length !== 1 || named[0].value !== target) return undefined;
    const severity = firstObject(s, iri, RULE_SEVERITY)?.value;
    if (!severity || severity === NS.sh + 'Violation') return { iri, target };
    const strength = (Object.keys(SEVERITY_IRI) as RuleStrength[]).find((k) => SEVERITY_IRI[k] === severity);
    // Advice is only ever simple rules, so an expression here is someone's own class.
    return strength && objects(s, iri, P.subClassOf).every((t) => t.termType !== 'BlankNode' || this.restrictionOf(t) || fieldRuleOf(s, iri, t)) ? { iri, target, strength } : undefined;
  }

  /** Every rule class, or those holding rules for one class. */
  ruleClasses(target?: string): RuleClass[] {
    return this.store.getSubjects(nn(RULES_FOR), target ? nn(target) : null, null)
      .map((t) => t.value).sort().map((iri) => this.ruleClassOf(iri)).filter((r) => r !== undefined);
  }

  /** The anonymous superclasses that are a class's rules, wherever they are held. */
  ruleNodes(cls: string): { holder: string; node: Term; strength?: RuleStrength }[] {
    return [{ iri: cls, strength: undefined }, ...this.ruleClasses(cls)].flatMap((r) =>
      objects(this.store, r.iri, P.subClassOf).filter((t) => t.termType === 'BlankNode').map((node) => ({ holder: r.iri, node, ...(r.strength && { strength: r.strength }) })));
  }

  /* ---------------------------------------------------------------------- */
  /* View projection                                                         */
  /* ---------------------------------------------------------------------- */

  view({ includeVocabularyDeclarations = false }: { includeVocabularyDeclarations?: boolean } = {}): OntologyView {
    // The app hides SKOS declarations; public documentation also lists the vocabularies it uses.
    const named = (type: string) =>
      subjects(this.store, RDF_TYPE, type).filter((t) => t.termType === 'NamedNode').map((t) => t.value).filter((i) => includeVocabularyDeclarations || !i.startsWith(NS.skos));
    const uniqSorted = (xs: string[]) => [...new Set(xs)].sort();
    const ont = this.ontologyIRI;

    // A rule class shows as rules of the class it is about, never as a term.
    const ruleClasses = new Set(this.ruleClasses().map((r) => r.iri));
    const classIris = uniqSorted([...named(T.Class), ...named(T.RdfsClass)].filter((i) => i !== T.Thing && i !== T.Nothing && !ruleClasses.has(i)));
    const objIris = uniqSorted([
      ...named(T.ObjectProperty),
      ...Object.entries(CHARACTERISTIC_TYPES).filter(([k]) => k !== 'functional').flatMap(([, t]) => named(t)),
    ]);
    // Typed only rdf:Property (RDFS and SKOS vocabularies such as DPV): shown as the kind of property its range suggests.
    const plain = named(T.RdfProperty).filter((i) => !hasType(this.store, i, T.ObjectProperty) && !hasType(this.store, i, T.DatatypeProperty) && !hasType(this.store, i, T.AnnotationProperty)
      && !Object.entries(CHARACTERISTIC_TYPES).some(([k, t]) => k !== 'functional' && hasType(this.store, i, t)));
    // One that nothing settles is listed with the object properties, but kindsOf leaves it kindless, so checks and shapes don't rely on the guess.
    const plainKind = new Map(plain.map((i) => [i, this.plainPropertyKind(i) ?? 'objectProperty']));
    objIris.push(...plain.filter((i) => plainKind.get(i) === 'objectProperty'));
    objIris.sort();
    const dtIris = uniqSorted([...named(T.DatatypeProperty), ...plain.filter((i) => plainKind.get(i) === 'datatypeProperty')]);
    const apIris = uniqSorted([...named(T.AnnotationProperty).filter((i) => !isEither(this.store, i)), ...plain.filter((i) => plainKind.get(i) === 'annotationProperty')]);
    const eitherIris = uniqSorted(named(T.AnnotationProperty)).filter((i) => isEither(this.store, i));
    const datatypeIris = uniqSorted(named(T.Datatype).filter((i) => !isBuiltinDatatype(i)));
    const classSet = new Set(classIris);
    const indIris = uniqSorted([
      ...named(T.NamedIndividual),
      ...this.store.getQuads(null, nn(RDF_TYPE), null, null)
        .filter((q) => q.subject.termType === 'NamedNode' && classSet.has(q.object.value))
        .map((q) => q.subject.value),
    ]).filter((i) => i !== ont && !this.kindsOf(i).has('concept') && !this.kindsOf(i).has('conceptScheme'));

    return {
      metadata: this.metadata(),
      classes: classIris.map((i) => this.classView(i)),
      objectProperties: objIris.map((i) => this.propertyView(i, 'objectProperty')),
      datatypeProperties: dtIris.map((i) => this.propertyView(i, 'datatypeProperty')),
      annotationProperties: apIris.map((i) => this.propertyView(i, 'annotationProperty')),
      ...(eitherIris.length && { eitherProperties: eitherIris.map((i) => this.propertyView(i, 'eitherProperty')) }),
      datatypes: datatypeIris.map((i) => this.datatypeView(i)),
      individuals: indIris.map((i) => this.individualView(i)),
      conceptSchemes: named(T.ConceptScheme).sort().map((i) => this.conceptSchemeView(i)),
      concepts: named(T.Concept).sort().map((i) => this.conceptView(i)),
      prefixes: { ...this.prefixes },
      tripleCount: this.size,
    };
  }

  /**
   * How the vocabulary writes its own terms. 'rdfs-skos' when its classes are mostly rdfs:Class and skos:Concept with no
   * owl:Class (the Data Privacy Vocabulary's style), so new terms can be written the same way; otherwise 'owl'.
   */
  termStyle(): TermStyle {
    const ns = this.namespace;
    const mine = (iri: string) => !!ns && iri.startsWith(ns);
    const typed = (t: string) => this.store.getQuads(null, nn(RDF_TYPE), nn(t), null).map((q) => q.subject).filter((x) => x.termType === 'NamedNode' && mine(x.value)).map((x) => x.value);
    const concepts = new Set(typed(T.Concept));
    // A property Concord wrote in this style keeps its OWL type, and it is a concept: it doesn't count as OWL.
    const owl = new Set([...typed(T.Class), ...typed(T.ObjectProperty), ...typed(T.DatatypeProperty)].filter((i) => !(concepts.has(i) && hasType(this.store, i, T.RdfProperty))));
    const skosClasses = typed(T.RdfsClass).filter((i) => concepts.has(i) && !owl.has(i));
    const kind = skosClasses.length > 0 && skosClasses.length >= owl.size ? 'rdfs-skos' : 'owl';
    // Which predicates its own plain properties give domains and ranges with: rdfs:domain, or only the "includes" kind.
    const props = typed(T.RdfProperty).filter((i) => !owl.has(i));
    const used = (preds: string[]) => preds.filter((p) => props.some((i) => this.store.getQuads(nn(i), nn(p), null, null).length));
    const pick = (rdfs: string, includes: string[]) => {
      const u = used([rdfs, ...includes]);
      return kind === 'rdfs-skos' && u.length && !u.includes(rdfs) ? u : [rdfs];
    };
    return { kind, domainBy: pick(P.domain, DOMAIN_HINTS), rangeBy: pick(P.range, RANGE_HINTS.slice(1)) };
  }

  /**
   * The kinds the view lists an IRI under: kindsOf, plus "object property" for an rdf:Property whose kind nothing
   * settles (shown there as a guess). For finding and editing terms; checks and shapes use kindsOf, without the guess.
   */
  listedKinds(iri: string): Set<TermView['kind']> {
    const kinds = this.kindsOf(iri);
    if (hasType(this.store, iri, T.RdfProperty) && !kinds.has('objectProperty') && !kinds.has('datatypeProperty') && !kinds.has('annotationProperty') && !kinds.has('eitherProperty')) kinds.add('objectProperty');
    return kinds;
  }

  term(iri: string): TermView | undefined {
    const kinds = this.listedKinds(iri);
    if (kinds.has('concept')) return this.conceptView(iri);
    if (kinds.has('conceptScheme')) return this.conceptSchemeView(iri);
    if (kinds.has('class')) return this.classView(iri);
    if (kinds.has('objectProperty')) return this.propertyView(iri, 'objectProperty');
    if (kinds.has('datatypeProperty')) return this.propertyView(iri, 'datatypeProperty');
    if (kinds.has('eitherProperty')) return this.propertyView(iri, 'eitherProperty');
    if (kinds.has('annotationProperty')) return this.propertyView(iri, 'annotationProperty');
    if (kinds.has('datatype') && !isBuiltinDatatype(iri)) return this.datatypeView(iri);
    if (kinds.has('individual')) return this.individualView(iri);
    return undefined;
  }

  /** Ranked fuzzy search over labels, alt labels, local names and definitions. */
  search(query: string, limit = 20): TermView[] {
    return searchTerms(allTerms(this.view()), query, limit);
  }


  metadata(): OntologyMetadata {
    const iri = this.ontologyIRI;
    const lit = (p: string) => this.literalOf(iri, p);
    const all = (p: string) => (iri ? objects(this.store, iri, p).map((t) => this.agentName(t)) : []).sort();
    const rights = iri ? [NS.dcterms + 'license', NS.dc + 'rights', NS.dcterms + 'rights'].map((p) => objects(this.store, iri, p)) : [];
    const license = rights.map((values) => pickPreferred(values.filter((t) => !licenseStatusOf(t.value)))).find((x) => x !== undefined);
    return clean({
      iri,
      versionIRI: lit(NS.owl + 'versionIRI'),
      versionInfo: lit(NS.owl + 'versionInfo'),
      priorVersion: lit(NS.owl + 'priorVersion'),
      backwardCompatibleWith: iri ? objects(this.store, iri, NS.owl + 'backwardCompatibleWith').map((t) => t.value).sort() : [],
      incompatibleWith: iri ? objects(this.store, iri, NS.owl + 'incompatibleWith').map((t) => t.value).sort() : [],
      title: lit(NS.dcterms + 'title') ?? lit(NS.dc + 'title') ?? lit(P.label),
      description: lit(NS.dcterms + 'description') ?? lit(NS.dc + 'description') ?? lit(P.comment),
      license,
      licenseStatus: license === undefined ? rights.flat().map((t) => licenseStatusOf(t.value)).find((x) => x) : undefined,
      creators: [...all(NS.dcterms + 'creator'), ...all(NS.dc + 'creator')],
      contributors: [...all(NS.dcterms + 'contributor'), ...all(NS.dc + 'contributor')],
      publisher: lit(NS.dcterms + 'publisher') ?? lit(NS.dc + 'publisher'),
      created: lit(NS.dcterms + 'created'),
      modified: lit(NS.dcterms + 'modified'),
      issued: lit(NS.dcterms + 'issued'),
      preferredPrefix: lit(NS.vann + 'preferredNamespacePrefix'),
      preferredNamespace: lit(NS.vann + 'preferredNamespaceUri'),
      profile: this.isProfile || undefined,
      imports: iri ? objects(this.store, iri, NS.owl + 'imports').map((t) => t.value).sort() : [],
    }) as OntologyMetadata;
  }

  private agentName(t: Term): string {
    if (t.termType === 'BlankNode') {
      return pickPreferred([...objects(this.store, t, NS.foaf + 'name'), ...objects(this.store, t, NS.schema + 'name'), ...objects(this.store, t, P.label)]) ?? '';
    }
    return t.value;
  }

  private annotations(iri: string): TermAnnotations & { definedBy?: IRI[]; deprecated?: boolean; replacedBy?: IRI } {
    const s = this.store;
    const vals = (p: string) => sortedValues(objects(s, iri, p).filter(isEnOrPlain));
    const mappings: Record<IRI, IRI[]> = {};
    for (const p of MAPPING_PROPERTIES) {
      const v = objects(s, iri, p).filter((t) => t.termType === 'NamedNode').map((t) => t.value).sort();
      if (v.length) mappings[p] = v;
    }
    const dep = objects(s, iri, P.deprecated).some((t) => t.value === 'true' || t.value === '1');
    return clean({
      label: (this.kindsOf(iri).has('concept') || this.kindsOf(iri).has('conceptScheme') ? pickPreferred(objects(s, iri, P.prefLabel)) : undefined) ?? pickPreferred(objects(s, iri, P.label)),
      definition: pickPreferred([...objects(s, iri, P.definition), ...objects(s, iri, P.iaoDefinition)]),
      comment: pickPreferred(objects(s, iri, P.comment)),
      altLabels: vals(P.altLabel),
      examples: vals(P.example),
      editorialNote: pickPreferred(objects(s, iri, P.editorialNote)),
      source: sortedValues(objects(s, iri, P.source)),
      definedBy: sortedValues(objects(s, iri, P.isDefinedBy).filter((t) => t.termType === 'NamedNode')),
      mappings: Object.keys(mappings).length ? mappings : undefined,
      deprecated: dep || undefined,
      replacedBy: (firstObject(s, iri, P.replacedBy) ?? firstObject(s, iri, P.iaoReplacedBy))?.value,
    });
  }

  classView(iri: string): ClassView {
    const s = this.store;
    const superClasses = objects(s, iri, P.subClassOf).filter((t) => t.termType === 'NamedNode').map((t) => t.value);
    const restrictions: Restriction[] = [];
    const superExprs: string[] = [];
    const conjuncts: NonNullable<ClassView['superClassConjuncts']> = [];
    const fieldRules: FieldRule[] = [];
    /** The codes a rule names, in the order their list has. */
    const ordered = (codes: string[]) => inCodeOrder(codes.map((code) => ({ iri: code, order: this.placeOf(code) }))).map((c) => c.iri);
    for (const { node, holder, strength } of this.ruleNodes(iri)) {
      const between = fieldRuleOf(s, holder, node);
      if (between) {
        const { messages } = readRuleNotes(s, holder, node);
        fieldRules.push({ ...between, ...(strength && { strength }), ...(messages && { messages }) });
        continue;
      }
      const r = this.restrictionOf(node);
      if (r?.oneOf) r.oneOf = ordered(r.oneOf);
      if (r) restrictions.push({ ...r, ...(strength && { strength }), ...readRuleNotes(s, holder, node) });
      else if (!strength) {
        const expression = manchesterExpr(s, node, this.prefixes);
        superExprs.push(expression);
        const parts = this.conjunctsOf(node);
        if (parts) conjuncts.push({ expression, ...parts });
      }
    }
    for (const { rule } of eitherRules(s, iri)) restrictions.push({ ...rule, ...(rule.oneOf && { oneOf: ordered(rule.oneOf) }) });
    for (const { rule } of eitherFieldRules(s, iri)) fieldRules.push(rule);
    const eq = [...objects(s, iri, P.equivalentClass), ...subjects(s, P.equivalentClass, iri)];
    const disjoint = new Set<string>([
      ...objects(s, iri, P.disjointWith), ...subjects(s, P.disjointWith, iri),
    ].filter((t) => t.termType === 'NamedNode').map((t) => t.value));
    for (const ax of subjects(s, RDF_TYPE, T.AllDisjointClasses)) {
      const members = objects(s, ax, P.members).flatMap((h) => readList(s, h) ?? []).map((t) => t.value);
      if (members.includes(iri)) members.forEach((m) => m !== iri && disjoint.add(m));
    }
    disjoint.delete(iri);
    return clean({
      iri,
      kind: 'class' as const,
      ...this.annotations(iri),
      superClasses: [...new Set(superClasses)].sort(),
      equivalentClasses: [...new Set(eq.filter((t) => t.termType === 'NamedNode' && t.value !== iri).map((t) => t.value))].sort(),
      disjointWith: [...disjoint].sort(),
      restrictions: restrictions.sort((a, b) => restrictionKey(a).localeCompare(restrictionKey(b))),
      fieldRules: nonEmpty(fieldRules.sort((a, b) => heldRuleKey(a).localeCompare(heldRuleKey(b))).map((r) => orderCodes(r, ordered))),
      superClassExpressions: superExprs.length ? superExprs.sort() : undefined,
      superClassConjuncts: conjuncts.length ? conjuncts.sort((a, b) => a.expression.localeCompare(b.expression)) : undefined,
      equivalentExpressions: nonEmpty(eq.filter((t) => t.termType === 'BlankNode').map((t) => manchesterExpr(s, t, this.prefixes)).sort()),
      broader: nonEmpty([...new Set(objects(s, iri, P.broader).filter((t) => t.termType === 'NamedNode' && t.value !== iri).map((t) => t.value))].sort()),
    }) as ClassView;
  }

  /**
   * The parts of an anonymous intersection (`A and (p min 2)`), when every part is a named
   * class, a simple restriction or another such intersection. A subclass of an intersection
   * is a subclass of each part, so these can be summarised like ordinary axioms.
   */
  conjunctsOf(node: Term): { classes: IRI[]; restrictions: Restriction[] } | undefined {
    const head = firstObject(this.store, node, NS.owl + 'intersectionOf');
    const members = head && readList(this.store, head);
    if (!members?.length) return undefined;
    const out = { classes: [] as IRI[], restrictions: [] as Restriction[] };
    for (const m of members) {
      if (m.termType === 'NamedNode') out.classes.push(m.value);
      else if (m.termType === 'BlankNode') {
        const r = this.restrictionOf(m);
        if (r) {
          out.restrictions.push(r);
          continue;
        }
        const inner = this.conjunctsOf(m);
        if (!inner) return undefined;
        out.classes.push(...inner.classes);
        out.restrictions.push(...inner.restrictions);
      } else return undefined;
    }
    return out;
  }

  /**
   * Parses an owl:Restriction blank node into the simple `Restriction` form. With `about`, only if it is about that
   * property, and without spelling out the codes it lists: for looking through many rules.
   */
  restrictionOf(node: Term, about?: IRI): Restriction | undefined {
    const s = this.store;
    const one = (p: string) => firstObject(s, node, NS.owl + p);
    const prop = one('onProperty');
    if (!prop || prop.termType !== 'NamedNode' || (about !== undefined && prop.value !== about)) return undefined;
    const r: Restriction = { property: prop.value, kind: 'some' };
    const setFiller = (f: Term | undefined) => {
      if (!f) return;
      // A list this ontology doesn't declare stays an expression: read as a filler it would pass for a class.
      const found = this.codeListOf(f);
      const list = found && hasType(s, found, T.ConceptScheme) ? found : undefined;
      if (f.termType === 'NamedNode' || list) r.filler = list ?? f.value;
      else {
        const codes = this.choiceOf(f);
        if (!codes || about === undefined) r.fillerExpression = manchesterExpr(s, f, this.prefixes);
        if (codes) r.oneOf = codes;
      }
    };
    if (one('someValuesFrom')) { r.kind = 'some'; setFiller(one('someValuesFrom')); }
    else if (one('allValuesFrom')) {
      r.kind = 'only';
      setFiller(one('allValuesFrom'));
      const datatypes = r.filler === T.Thing ? datatypesOf(s, node) : [];
      if (datatypes.length) (delete r.filler, (r.oneOf = datatypes));
    }
    else if (one('hasValue')) {
      r.kind = 'value';
      const v = one('hasValue')!;
      if (v.termType === 'Literal') Object.assign(r, literalSaid(v as Literal));
      else r.filler = v.value;
    } else {
      const cards: [string, Restriction['kind']][] = [
        ['minCardinality', 'min'], ['maxCardinality', 'max'], ['cardinality', 'exactly'],
        ['minQualifiedCardinality', 'min'], ['maxQualifiedCardinality', 'max'], ['qualifiedCardinality', 'exactly'],
      ];
      const hit = cards.find(([p]) => one(p));
      if (!hit) return undefined;
      r.kind = hit[1];
      r.cardinality = Number(one(hit[0])!.value);
      setFiller(one('onClass') ?? one('onDataRange'));
    }
    return clean(r) as Restriction;
  }

  propertyView(iri: string, kind: PropertyView['kind']): PropertyView {
    const s = this.store;
    const types = objects(s, iri, RDF_TYPE).map((t) => t.value);
    const named = (ts: Term[]) => [...new Set(ts.filter((t) => t.termType === 'NamedNode').map((t) => t.value))].sort();
    const inv = [...objects(s, iri, P.inverseOf), ...subjects(s, P.inverseOf, iri)].find((t) => t.termType === 'NamedNode' && t.value !== iri);
    const dom = objects(s, iri, P.domain);
    const rng = objects(s, iri, P.range);
    const codeList = rng.length === 1 ? this.codeListOf(rng[0]) : undefined;
    return clean({
      iri,
      kind,
      ...this.annotations(iri),
      domain: named(dom),
      range: kind === 'eitherProperty' ? valueKinds(s, iri) : named(rng),
      codeList,
      ordered: isOrderedProperty(s, iri) || undefined,
      domainExpressions: nonEmpty(dom.filter((t) => t.termType === 'BlankNode').map((t) => manchesterExpr(s, t, this.prefixes)).sort()),
      rangeExpressions: codeList ? undefined : nonEmpty(rng.filter((t) => t.termType === 'BlankNode').map((t) => manchesterExpr(s, t, this.prefixes)).sort()),
      superProperties: named(objects(s, iri, P.subPropertyOf)),
      domainIncludes: nonEmpty(named(DOMAIN_HINTS.flatMap((p) => objects(s, iri, p)))),
      rangeIncludes: kind === 'eitherProperty' ? undefined : nonEmpty(named(RANGE_HINTS.slice(1).flatMap((p) => objects(s, iri, p)))),
      inverseOf: inv?.value,
      characteristics: (Object.entries(CHARACTERISTIC_TYPES) as [PropertyCharacteristic, string][])
        .filter(([, t]) => types.includes(t)).map(([c]) => c),
    }) as PropertyView;
  }

  /** Recognises exactly the governed code-list range, independent of RDF list ordering. */
  codeListOf(node: Term): string | undefined {
    if (node.termType !== 'BlankNode') return undefined;
    const head = firstObject(this.store, node, NS.owl + 'intersectionOf');
    const members = head && readList(this.store, head);
    if (members?.length !== 2 || !members.some((m) => m.termType === 'NamedNode' && m.value === T.Concept)) return undefined;
    const r = members.find((m) => m.termType === 'BlankNode');
    if (!r) return undefined;
    const restriction = this.restrictionOf(r);
    return restriction?.kind === 'value' && restriction.property === P.inScheme && restriction.filler && !restriction.literal ? restriction.filler : undefined;
  }

  /** The members of an anonymous owl:oneOf class that only lists IRIs (a rule's chosen codes), sorted. */
  choiceOf(node: Term): IRI[] | undefined {
    if (node.termType !== 'BlankNode') return undefined;
    if (!this.choices) return this.readChoice(node);
    if (!this.choices.has(node.value)) this.choices.set(node.value, this.readChoice(node));
    return this.choices.get(node.value);
  }

  private readChoice(node: Term): IRI[] | undefined {
    const about = this.store.getQuads(node, null, null, null);
    const heads = about.filter((q) => q.predicate.value === NS.owl + 'oneOf');
    if (heads.length !== 1 || !about.every((q) => q === heads[0] || (q.predicate.value === RDF_TYPE && q.object.value === T.Class))) return undefined;
    const members = readList(this.store, heads[0].object as Term);
    return members?.length && members.every((m) => m.termType === 'NamedNode') ? [...new Set(members.map((m) => m.value))].sort() : undefined;
  }

  /** A datatype the ontology defines, with its one definition read as a list of values or as facets when it is that simple. */
  datatypeView(iri: string): DatatypeView {
    const s = this.store;
    const defs = objects(s, iri, P.equivalentClass);
    const simple = defs.length === 1 ? this.datatypeDefinitionOf(defs[0]) : undefined;
    return clean({
      iri,
      kind: 'datatype' as const,
      ...this.annotations(iri),
      ...simple,
      expressions: simple ? undefined : nonEmpty(defs.map((t) => manchesterExpr(s, t, this.prefixes)).sort()),
    }) as DatatypeView;
  }

  private datatypeDefinitionOf(node: Term): Pick<DatatypeView, 'base' | 'values' | 'facets'> | undefined {
    const s = this.store;
    if (node.termType === 'NamedNode') return isBuiltinDatatype(node.value) ? { base: node.value } : undefined;
    const oneOf = firstObject(s, node, NS.owl + 'oneOf');
    if (oneOf) {
      const items = readList(s, oneOf) as Literal[] | undefined;
      const types = new Set(items?.map((t) => (t.termType === 'Literal' && !t.language ? t.datatype.value : '')));
      if (!items?.length || types.size !== 1 || types.has('')) return undefined;
      // In the order written, which people read meaning into (low, medium, high); comparisons ignore it.
      return { base: [...types][0], values: [...new Set(items.map((t) => t.value))] };
    }
    const base = firstObject(s, node, NS.owl + 'onDatatype');
    if (base?.termType !== 'NamedNode' || !isBuiltinDatatype(base.value)) return undefined;
    const list = firstObject(s, node, NS.owl + 'withRestrictions');
    const facets: Record<string, string | number> = {};
    for (const f of (list && readList(s, list)) ?? []) {
      for (const q of s.getQuads(f as any, null, null, null)) {
        const name = q.predicate.value.startsWith(NS.xsd) ? q.predicate.value.slice(NS.xsd.length) : '';
        // The same facet twice, or one with no field of its own, is left to the expression.
        if (!DATATYPE_FACETS.has(name) || name in facets) return undefined;
        facets[name] = name.endsWith('Length') ? Number(q.object.value) : q.object.value;
      }
    }
    return { base: base.value, facets: Object.keys(facets).length ? (facets as DatatypeFacets) : undefined };
  }

  conceptSchemeView(iri: string): ConceptSchemeView {
    const named = (p: string) => subjects(this.store, p, iri).filter((t) => t.termType === 'NamedNode').map((t) => t.value).sort();
    // Edits look at lists often, and most have no order: the first code without a place says so.
    const placed: { iri: string; order: number }[] = [];
    let ordered = true;
    for (const t of subjects(this.store, P.inScheme, iri)) {
      if (t.termType !== 'NamedNode') continue;
      const order = this.placeOf(t.value);
      if (!(ordered = order !== undefined)) break;
      placed.push({ iri: t.value, order: order! });
    }
    const codeOrder = ordered && placed.length ? inCodeOrder(placed).map((c) => c.iri) : undefined;
    const top = new Set(named(P.topConceptOf));
    return { iri, kind: 'conceptScheme', ...this.annotations(iri), topConcepts: codeOrder && [...top].every((c) => codeOrder.includes(c)) ? codeOrder.filter((c) => top.has(c)) : [...top], ...(codeOrder && { codeOrder }) };
  }

  /** A code's place in the lists it is in, when it has one. */
  placeOf(code: string): number | undefined {
    const places = objects(this.store, code, CODE_ORDER);
    const n = places.length === 1 && places[0].termType === 'Literal' && places[0].value.trim() ? Number(places[0].value) : NaN;
    return Number.isFinite(n) ? n : undefined;
  }

  conceptView(iri: string): ConceptView {
    const values = (p: string) => objects(this.store, iri, p).filter((t) => t.termType === 'NamedNode').map((t) => t.value).sort();
    return { iri, kind: 'concept', ...this.annotations(iri), notation: this.literalOf(iri, P.notation), ...(this.placeOf(iri) !== undefined && { order: this.placeOf(iri) }), inScheme: values(P.inScheme), broader: values(P.broader), topConceptOf: values(P.topConceptOf), narrower: subjects(this.store, P.broader, iri).filter((t) => t.termType === 'NamedNode').map((t) => t.value).sort() };
  }

  individualView(iri: string): IndividualView {
    const s = this.store;
    const facts: Record<IRI, string[]> = {};
    for (const q of s.getQuads(nn(iri), null, null, null)) {
      const p = q.predicate.value;
      if (p === RDF_TYPE || ANNOTATION_PREDICATES.has(p) || (hasType(s, p, T.AnnotationProperty) && !isEither(s, p))) continue;
      (facts[p] ??= []).push(q.object.value);
    }
    for (const k of Object.keys(facts)) facts[k].sort();
    return clean({
      iri,
      kind: 'individual' as const,
      ...this.annotations(iri),
      types: objects(s, iri, RDF_TYPE).filter((t) => t.termType === 'NamedNode' && t.value !== T.NamedIndividual).map((t) => t.value).sort(),
      facts,
    }) as IndividualView;
  }
}

/** Annotation predicates that never count as individual "facts". */
export const ANNOTATION_PREDICATES = new Set<string>([
  P.label, P.comment, P.definition, P.iaoDefinition, P.altLabel, P.example, P.editorialNote, P.historyNote,
  P.source, P.provenance, P.isDefinedBy, P.deprecated, P.replacedBy, P.iaoReplacedBy, P.created, P.contributor,
  NS.skos + 'prefLabel', NS.skos + 'note', NS.skos + 'scopeNote', NS.skos + 'changeNote', NS.dcterms + 'modified',
  NS.dcterms + 'creator', ...MAPPING_PROPERTIES,
]);

/** Adds `p a owl:AnnotationProperty` for the given predicates (OWL 2 DL requires declarations). */
export function declareAnnotationProperties(store: Store, preds: string[]): void {
  for (const p of preds) {
    if (p.startsWith(NS.rdfs) || p.startsWith(NS.owl) || p.startsWith(NS.rdf)) continue; // built-ins need no declaration
    if (store.countQuads(nn(p), nn(RDF_TYPE), null, null) === 0) store.addQuad(nn(p), nn(RDF_TYPE), nn(T.AnnotationProperty));
  }
}

/* ------------------------------------------------------------------------ */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------ */

export function restrictionKey(r: Restriction): string {
  return [r.property, r.kind, r.filler ?? (r.oneOf && `{${[...r.oneOf].sort().join(' ')}}`) ?? (r.anyOf && `(${[...r.anyOf].sort().join(' or ')})`) ?? r.fillerExpression ?? '', r.cardinality ?? '', r.literal ?? '', ...(r.strength ? [r.strength] : [])].join(' ');
}

function isEnOrPlain(t: Term): boolean {
  return t.termType !== 'Literal' || !(t as Literal).language || (t as Literal).language.startsWith('en');
}

/** Picks one value deterministically: @en literal, then untagged, then any (sorted). */
export function pickPreferred(ts: Term[]): string | undefined {
  if (!ts.length) return undefined;
  const rank = (t: Term) => {
    if (t.termType !== 'Literal') return 1;
    const l = (t as Literal).language;
    return l === 'en' ? 0 : l.startsWith('en') ? 0.5 : !l ? 1 : 2;
  };
  return [...ts].sort((a, b) => rank(a) - rank(b) || a.value.localeCompare(b.value))[0].value;
}

function sortedValues(ts: Term[]): string[] | undefined {
  const v = [...new Set(ts.map((t) => t.value))].sort();
  return v.length ? v : undefined;
}

function nonEmpty<T>(xs: T[]): T[] | undefined {
  return xs.length ? xs : undefined;
}

/** Drops undefined fields so views compare and serialise cleanly. */
function clean<T extends object>(o: T): T {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k];
  return o;
}

/* ------------------------------------------------------------------------ */
/* Parsing                                                                   */
/* ------------------------------------------------------------------------ */

function toDefaultGraph(quads: Quad[]): Store {
  const store = new Store();
  for (const q of quads) store.addQuad(quad(q.subject, q.predicate, q.object, defaultGraph()) as Quad);
  return store;
}

async function parseN3(text: string, format: 'Turtle' | 'N-Triples' | 'N-Quads', baseIRI?: string): Promise<OntologyGraph> {
  const prefixes: Record<string, string> = {};
  const parser = new Parser({ format, baseIRI });
  const quads = parser.parse(text, null, (prefix, iri) => {
    prefixes[prefix] = typeof iri === 'string' ? iri : iri.value;
  });
  return new OntologyGraph(toDefaultGraph(quads), prefixes);
}

async function parseRdfXml(text: string, baseIRI?: string): Promise<OntologyGraph> {
  const { RdfXmlParser } = await import('rdfxml-streaming-parser');
  const quads: Quad[] = await new Promise((resolve, reject) => {
    const out: Quad[] = [];
    const parser = new RdfXmlParser({ baseIRI: baseIRI ?? '' });
    parser.on('data', (q: Quad) => out.push(q));
    parser.on('error', reject);
    parser.on('end', () => resolve(out));
    parser.write(text);
    parser.end();
  });
  const prefixes: Record<string, string> = {};
  for (const m of text.matchAll(/xmlns:([A-Za-z_][\w.-]*)\s*=\s*"([^"]*)"/g)) {
    if (m[1] !== 'rdf' || m[2] === NS.rdf) prefixes[m[1]] = m[2];
  }
  return new OntologyGraph(toDefaultGraph(quads), prefixes);
}

async function parseJsonLd(doc: any): Promise<OntologyGraph> {
  const jsonld = (await import('jsonld')).default;
  // Never fetch remote contexts or @import: a document must not make the server request URLs.
  const nquads = (await jsonld.toRDF(doc, { format: 'application/n-quads', documentLoader: noRemoteDocuments as any }).catch((err: any) => {
    // jsonld wraps the loader's refusal in a generic dereferencing error: say plainly what happened.
    for (let e = err; e; e = e.details?.cause ?? e.cause) if (String(e.message).startsWith(REMOTE_REFUSED)) throw new Error(e.message);
    throw err;
  })) as unknown as string;
  const g = await parseN3(nquads, 'N-Quads');
  const prefixes: Record<string, string> = {};
  const ctxs = ([] as unknown[]).concat(doc?.['@context'] ?? []);
  for (const c of ctxs) {
    if (c && typeof c === 'object') {
      for (const [k, v] of Object.entries(c as Record<string, unknown>)) {
        if (typeof v === 'string' && !k.startsWith('@') && /[#/:]$/.test(v)) prefixes[k] = v;
      }
    }
  }
  return new OntologyGraph(g.store, prefixes);
}

// Re-exported for modules that need to build terms against the graph.
export { namedNode };
