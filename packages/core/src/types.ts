/**
 * Core ontology types shared by the engine, the server and the web app.
 *
 * The OWL ontology (as RDF) is always the source of truth. `OntologyView` is a
 * read-only projection for display; `ChangeOp` is the only way the platform
 * (and the LLM) mutates an ontology, so every change is structured, diffable
 * and classifiable.
 */

export type IRI = string;

export type ChangeLevel = 'patch' | 'minor' | 'major';

export type OutputFormat =
  | 'turtle'
  | 'ntriples'
  | 'rdfxml'
  | 'jsonld'
  | 'manchester'
  | 'linkml'
  | 'shacl'
  | 'shaclc'
  | 'typescript'
  | 'javascript'
  /** JSON Schema for data written as JSON-LD with `context`, the JSON-LD context for data. */
  | 'jsonschema'
  | 'context'
  /** Rust types for the same data. */
  | 'rust';

export type PropertyCharacteristic =
  | 'functional'
  | 'inverseFunctional'
  | 'transitive'
  | 'symmetric'
  | 'asymmetric'
  | 'reflexive'
  | 'irreflexive';

export type RestrictionKind = 'some' | 'only' | 'min' | 'max' | 'exactly' | 'value';

/** How strongly a rule is meant when it isn't a must: advice that data should follow, or something worth mentioning. */
export type RuleStrength = 'should' | 'may';

/** Text shown when data breaks a rule. `language` is a tag such as "en"; missing when it isn't said. */
export interface RuleMessage {
  text: string;
  language?: string;
}

export interface Restriction {
  property: IRI;
  kind: RestrictionKind;
  /** Class IRI, datatype IRI (e.g. xsd:string expanded), for `only` also a code list, or for `value` an IRI/literal. */
  filler?: IRI;
  /**
   * Instead of a filler, for `only`: the only codes (or other individuals) allowed, whichever list they are in; the only properties, each
   * meant as its own address; or the only datatypes, likewise (docs/profiles.md). For `some`, `min`, `max` and `exactly`: the codes or
   * properties that are counted, where the property may have other values too (docs/rules-about-values.md).
   */
  oneOf?: IRI[];
  /**
   * For `only` on a property that takes links or text, instead of a filler: the kinds of value allowed, any of them. Classes,
   * owl:Thing (a link to anything), datatypes, rdfs:Literal (any text, number or date) and code lists.
   */
  anyOf?: IRI[];
  /** For `value` restrictions on datatype properties: the value as data writes it ("true", "5"), of the property's datatype. */
  literal?: string;
  /** The datatype of `literal`, missing for text. Worked out from the property's range when an edit leaves it out. */
  datatype?: IRI;
  /** The language of `literal`, for a property that holds text in a language. */
  language?: string;
  cardinality?: number;
  /** Missing for a must. Advice makes no claim about the class (docs/profiles.md): data that breaks it still conforms. */
  strength?: RuleStrength;
  /** What to tell the person whose data breaks the rule, once per language. Not part of what the rule claims. */
  messages?: RuleMessage[];
  /** For a rule on a link: every value of the property has to have an address of its own (an IRI), not be a nameless node. */
  nodeKind?: 'iri';
  /** With `nodeKind`: a SHACL pattern that the address of every value has to match, such as "^https://" (docs/rules-about-values.md). */
  addressPattern?: string;
  /** Addition: Manchester rendering of a complex (anonymous) filler, e.g. "(vol:A or vol:B)". */
  fillerExpression?: string;
}

/** One half of a condition: what is asked of one property of the record. */
export interface FieldTest {
  property: IRI;
  /**
   * given: it has a value. notGiven: it has none. oneOf: it has one of `values` (in `then`: it is given, and has no other value).
   * Only in `then`: includes: at least one of its values is one of `values`, whatever the others are. excludes: none of them is.
   */
  is: 'given' | 'notGiven' | 'oneOf' | 'includes' | 'excludes';
  /** For oneOf, includes and excludes: codes or other individuals (IRIs) for a property that links to things, or else values as they are written in data. */
  values?: string[];
  /** The datatype of `values`, missing for codes. Worked out from the property's range when an edit leaves it out. */
  datatype?: IRI;
}

/** A rule between two or more properties of the same record (docs/rules-between-fields.md). */
export type FieldRule = (
  /** The value of `property` is before or less than (lessThan), not after or not more than (lessThanOrEquals), the same as (equals) or different from (disjoint) the value of `other`. */
  | { kind: 'compare'; property: IRI; compare: 'lessThan' | 'lessThanOrEquals' | 'equals' | 'disjoint'; other: IRI; /** The property that leads to other records, when `property` is about those and not about this one. */ link?: IRI }
  /** How many of these 2 to 10 properties have a value. */
  | { kind: 'group'; count: 'atLeastOne' | 'exactlyOne' | 'atMostOne'; properties: IRI[] }
  /** Whenever `when` is so, `then` has to be. They are about the same property only for "when it has one of these, it also includes, or excludes, one of those". */
  | { kind: 'condition'; when: FieldTest; then: FieldTest }
  /** The types a record gives for itself: it has to state all of these (includes) or none of them (excludes). What follows from a stated type doesn't count. */
  | { kind: 'types'; is: 'includes' | 'excludes'; types: IRI[] }
  /** Each value that the records `link` leads to have for `property` is one of these. Missing values, and records that aren't in the data, break nothing. */
  | { kind: 'linked'; link: IRI; property: IRI; values: string[]; /** Of the values. Missing for codes. */ datatype?: IRI }
) & {
  /** Missing for a must. */
  strength?: RuleStrength;
  /** What to tell the person whose data breaks the rule, once per language. */
  messages?: RuleMessage[];
};

export interface TermAnnotations {
  label?: string;
  /** skos:definition — a genus–differentia definition is expected for classes. */
  definition?: string;
  comment?: string;
  altLabels?: string[];
  examples?: string[];
  /** Free-text editorial note, e.g. where the term came from. */
  editorialNote?: string;
  /** dcterms:source — a use case, meeting or URL the term was elicited from. */
  source?: string[];
  /**
   * Addition: mapping annotations (skos:exactMatch/closeMatch/broadMatch/narrowMatch/relatedMatch,
   * rdfs:seeAlso), keyed by the mapping property IRI.
   */
  mappings?: Record<IRI, IRI[]>;
}

export interface TermBase extends TermAnnotations {
  iri: IRI;
  /** Ontologies named by rdfs:isDefinedBy, including terms outside their namespace. */
  definedBy?: IRI[];
  deprecated?: boolean;
  replacedBy?: IRI;
}

export interface ClassView extends TermBase {
  kind: 'class';
  superClasses: IRI[];
  equivalentClasses: IRI[];
  disjointWith: IRI[];
  restrictions: Restriction[];
  /** Addition: rules between properties of the same record. Absent when there are none. */
  fieldRules?: FieldRule[];
  /** Addition: anonymous non-restriction superclasses (e.g. unions), in Manchester syntax. */
  superClassExpressions?: string[];
  /**
   * Addition: for each anonymous superclass that is an intersection of named classes and
   * simple restrictions, its parts (the expression is also in superClassExpressions).
   */
  superClassConjuncts?: { expression: string; classes: IRI[]; restrictions: Restriction[] }[];
  /** Addition: anonymous equivalent class expressions (logical definitions), in Manchester syntax. */
  equivalentExpressions?: string[];
  /**
   * Addition: the class's skos:broader terms. Vocabularies written in RDFS and SKOS (DPV) make each term a class and a
   * concept and give its place in the hierarchy this way, often with no rdfs:subClassOf.
   */
  broader?: IRI[];
}

export interface PropertyView extends TermBase {
  /** `eitherProperty` takes links or text (docs/either-properties.md). */
  kind: 'objectProperty' | 'datatypeProperty' | 'annotationProperty' | 'eitherProperty';
  domain: IRI[];
  /** For an `eitherProperty` a value is of any one of these; for the others, of all of them. */
  range: IRI[];
  superProperties: IRI[];
  inverseOf?: IRI;
  characteristics: PropertyCharacteristic[];
  /** Addition: anonymous domain/range expressions (e.g. unions), in Manchester syntax. */
  domainExpressions?: string[];
  rangeExpressions?: string[];
  /** Controlled values from this SKOS concept scheme; replaces the property range. */
  codeList?: IRI;
  /** The order of the values matters, so data holds them in one list (docs/ordered-lists.md). Absent when it doesn't. */
  ordered?: boolean;
  /**
   * Classes it is meant for or takes, given only by DCMI's or schema.org's "domain includes" and "range includes", as
   * RDFS and SKOS vocabularies such as DPV give them. Hints, not rules: they constrain nothing, so they are not in
   * domain and range. Absent when there are none.
   */
  domainIncludes?: IRI[];
  rangeIncludes?: IRI[];
}

export interface IndividualView extends TermBase {
  kind: 'individual';
  types: IRI[];
  /** property IRI -> values (IRIs or literal lexical forms) */
  facts: Record<IRI, string[]>;
}

export interface ConceptSchemeView extends TermBase {
  kind: 'conceptScheme';
  topConcepts: IRI[];
  /** All its codes in the order its editors chose. Missing when they chose none. */
  codeOrder?: IRI[];
}

export interface ConceptView extends TermBase {
  kind: 'concept';
  notation?: string;
  /** Its place in the lists it is in (sh:order). A list is in this order when all its codes have one (codeSort.ts). */
  order?: number;
  inScheme: IRI[];
  broader: IRI[];
  /** Inverse of skos:broader, computed without storing redundant triples. */
  narrower: IRI[];
  topConceptOf: IRI[];
}

/** Facets on a datatype's base: numeric bounds, or the length and pattern of text. */
export interface DatatypeFacets {
  /** Bounds are decimal lexical forms ("-90", "0.5"), kept exactly as written. */
  minInclusive?: string;
  maxInclusive?: string;
  minExclusive?: string;
  maxExclusive?: string;
  minLength?: number;
  maxLength?: number;
  /** An XML Schema pattern, which matches the whole value. */
  pattern?: string;
}

/** What a datatype the ontology defines allows: some of a built-in datatype's values, by listing them or by facets. */
export interface DatatypeDefinition {
  /** Built-in datatype IRI (full IRI). */
  base: IRI;
  /** The only values allowed. Not used together with facets. */
  values?: string[];
  facets?: DatatypeFacets;
}

export interface DatatypeView extends TermBase, Partial<DatatypeDefinition> {
  kind: 'datatype';
  /** Definitions that aren't a simple list of values or facets on a built-in datatype, in Manchester syntax. */
  expressions?: string[];
}

export type ConceptAnnotations = Pick<TermAnnotations, 'label' | 'definition' | 'altLabels' | 'examples' | 'editorialNote'> & { notation?: string };
export type CodeListOp =
  | ({ op: 'addConceptScheme' } & Pick<NewTermFields, 'localName' | 'label' | 'definition' | 'altLabels' | 'editorialNote' | 'source'>)
  | ({ op: 'addConcept'; scheme: IRI; notation?: string; broader?: IRI } & Pick<NewTermFields, 'localName' | 'label' | 'definition' | 'altLabels' | 'examples' | 'editorialNote' | 'source'>)
  /** Put a term from another vocabulary (schema:EventCancelled) in a code list, keeping its address. */
  | { op: 'reuseConcept'; iri: IRI; scheme: IRI; label: string; definition?: string; notation?: string; broader?: IRI }
  | { op: 'updateConcept'; iri: IRI; set: ConceptAnnotations; expect?: ConceptAnnotations }
  /** Without `scheme`, null puts the code at the top of every list it is in; with it, only of that one. */
  | { op: 'moveConcept'; iri: IRI; broader: IRI | null; scheme?: IRI; expect?: { broader: IRI | null } }
  /** Puts a code that is in one list in another as well. Without `broader` it sits under a parent it already has there, or at the top. */
  | { op: 'addConceptToScheme'; iri: IRI; scheme: IRI; broader?: IRI }
  /** Takes a code out of one of the lists it is in. It stays in the others. */
  | { op: 'removeConceptFromScheme'; iri: IRI; scheme: IRI }
  /** Puts all the codes of a list in this order; null lets it go back to having none. Applying fails if the order isn't `expect` any more. */
  | { op: 'setCodeOrder'; scheme: IRI; order: IRI[] | null; expect?: IRI[] | null }
  | { op: 'deprecateConcept'; iri: IRI; reason: string; replacedBy?: IRI }
  /** With `onClass`, only on records of that class: the way to list values for a property of another vocabulary. */
  | { op: 'setCodeList'; property: IRI; scheme: IRI | null; onClass?: IRI };

export type TermView = ClassView | PropertyView | DatatypeView | IndividualView | ConceptSchemeView | ConceptView;

export interface OntologyMetadata {
  iri: IRI;
  versionIRI?: IRI;
  versionInfo?: string;
  priorVersion?: IRI;
  backwardCompatibleWith?: IRI[];
  incompatibleWith?: IRI[];
  title?: string;
  description?: string;
  license?: string;
  /** With no licence: the ontology states none ("none"), or nobody involved knows what it is ("unknown"). Naming a licence ends it. */
  licenseStatus?: 'none' | 'unknown';
  creators: string[];
  contributors: string[];
  publisher?: string;
  created?: string;
  modified?: string;
  issued?: string;
  preferredPrefix?: string;
  preferredNamespace?: string;
  /** Its rules about other vocabularies' classes hold only for data that follows it (docs/profiles.md). */
  profile?: boolean;
  imports: IRI[];
}

export interface OntologyView {
  metadata: OntologyMetadata;
  classes: ClassView[];
  objectProperties: PropertyView[];
  datatypeProperties: PropertyView[];
  annotationProperties: PropertyView[];
  /** Properties whose values may be links or text. Absent when there are none. */
  eitherProperties?: PropertyView[];
  /** Datatypes the ontology defines. Absent in views saved before Concord listed them. */
  datatypes?: DatatypeView[];
  individuals: IndividualView[];
  conceptSchemes: ConceptSchemeView[];
  concepts: ConceptView[];
  prefixes: Record<string, string>;
  tripleCount: number;
}

/* ------------------------------------------------------------------------ */
/* Change operations                                                         */
/* ------------------------------------------------------------------------ */

interface NewTermFields extends TermAnnotations {
  /** Local name, e.g. "VolunteerRole". The engine mints `${namespace}${localName}`. */
  localName: string;
  label: string;
  definition: string;
}

export type ChangeOp =
  | CodeListOp
  | ({
      op: 'addClass';
      subClassOf?: IRI[];
      equivalentTo?: IRI[];
      disjointWith?: IRI[];
      restrictions?: Restriction[];
      fieldRules?: FieldRule[];
    } & NewTermFields)
  | ({
      op: 'addObjectProperty';
      codeList?: IRI;
      domain?: IRI[];
      range?: IRI[];
      subPropertyOf?: IRI[];
      inverseOf?: IRI;
      characteristics?: PropertyCharacteristic[];
      /** The order of the values matters: data holds them in one list. */
      ordered?: boolean;
    } & NewTermFields)
  | ({
      op: 'addDatatypeProperty';
      domain?: IRI[];
      /** XSD datatype IRI (full IRI). */
      range?: IRI[];
      subPropertyOf?: IRI[];
      functional?: boolean;
      /** The order of the values matters: data holds them in one list. */
      ordered?: boolean;
    } & NewTermFields)
  /** A property whose values may be links or text: `range` names both kinds (docs/either-properties.md). */
  | ({ op: 'addEitherProperty'; domain?: IRI[]; range: IRI[]; ordered?: boolean } & NewTermFields)
  /**
   * Makes a property take links or text (`eitherProperty`), or only one of them. Its rules move with it. `range` is what the values
   * can be afterwards; without it, what they were, and any text (or a link to anything) as well.
   */
  | { op: 'setPropertyKind'; iri: IRI; kind: 'eitherProperty' | 'objectProperty' | 'datatypeProperty'; range?: IRI[] }
  /** Defines a datatype: a closed list of values, or a built-in datatype narrowed by facets. */
  | ({ op: 'addDatatype' } & NewTermFields & DatatypeDefinition)
  /** Replaces what an existing datatype of this ontology allows. */
  | ({ op: 'setDatatype'; iri: IRI } & DatatypeDefinition)
  /**
   * Declares a term another vocabulary defines (schema:Place), so this ontology can say how it uses
   * it: restrictions, domains and derived shapes. The term keeps its IRI and its owner.
   */
  /** Takes back `reuseTerm`. Fails, saying what uses the term, while anything here does. */
  | { op: 'stopReusingTerm'; iri: IRI }
  | {
      op: 'reuseTerm';
      iri: IRI;
      kind: 'class' | 'objectProperty' | 'datatypeProperty' | 'eitherProperty';
      label: string;
      comment?: string;
      /** For an `eitherProperty`: what its values can be. Without it, a link to anything or text. */
      range?: IRI[];
    }
  | ({
      op: 'addIndividual';
      types: IRI[];
      facts?: Record<IRI, string[]>;
    } & Omit<NewTermFields, 'definition'> & { definition?: string })
  | {
      op: 'updateAnnotations';
      iri: IRI;
      set: TermAnnotations;
      /**
       * The values these fields had when the edit was proposed. Applying the op
       * fails if any of them has changed since (e.g. another edit merged first),
       * so a later merge never silently overwrites someone else's change.
       */
      expect?: Omit<TermAnnotations, 'mappings'>;
    }
  | {
      op: 'setSuperClasses';
      iri: IRI;
      superClasses: IRI[];
    }
  | {
      op: 'setDomainRange';
      iri: IRI;
      domain?: IRI[];
      range?: IRI[];
    }
  | { op: 'addRestriction'; classIri: IRI; restriction: Restriction }
  | { op: 'removeRestriction'; classIri: IRI; restriction: Restriction }
  /** Changes a rule's message or address setting. What it leaves out stays; an empty list or null clears. */
  | {
      op: 'updateRestriction';
      classIri: IRI;
      restriction: Restriction;
      set: { messages?: RuleMessage[]; nodeKind?: 'iri' | null; addressPattern?: string | null };
      /** The messages and the pattern (null for none) when the edit was proposed. Applying fails if they have changed since. */
      expect?: { messages?: RuleMessage[]; addressPattern?: string | null };
    }
  /** Adds a rule between properties of a class's records, such as a start before an end. To change one, remove it and add another. */
  | { op: 'addFieldRule'; classIri: IRI; rule: FieldRule }
  /** Removes a rule between properties. Its messages play no part in finding it. */
  | { op: 'removeFieldRule'; classIri: IRI; rule: FieldRule }
  /** Changes the messages of a rule between properties. An empty list clears them. */
  | {
      op: 'updateFieldRule';
      classIri: IRI;
      rule: FieldRule;
      set: { messages: RuleMessage[] };
      /** The messages when the edit was proposed. Applying fails if they have changed since. */
      expect?: { messages: RuleMessage[] };
    }
  | { op: 'addDisjointness'; classes: IRI[] }
  | { op: 'removeDisjointness'; classes: IRI[] }
  | { op: 'setCharacteristics'; iri: IRI; characteristics: PropertyCharacteristic[] }
  /** Says that the order of a property's values matters, so that data holds them in one list, or that it doesn't. Fails if that is so already. */
  | { op: 'setOrdered'; iri: IRI; ordered: boolean }
  | { op: 'deprecateTerm'; iri: IRI; reason: string; replacedBy?: IRI }
  | { op: 'removeTerm'; iri: IRI }
  | { op: 'renameTerm'; iri: IRI; newLocalName: string }
  | { op: 'setMetadata'; set: Partial<Omit<OntologyMetadata, 'iri' | 'imports' | 'profile'>> }
  /** Marks the ontology as a profile, or stops it being one, moving its rules about borrowed classes to match. */
  | { op: 'setProfile'; profile: boolean }
  | { op: 'addImport'; iri: IRI };

export type ChangeOpName = ChangeOp['op'];

/* ------------------------------------------------------------------------ */
/* Diff, classification and validation                                       */
/* ------------------------------------------------------------------------ */

export interface TermChange {
  iri: IRI;
  label?: string;
  kind: TermView['kind'] | 'ontology';
  change: 'added' | 'removed' | 'modified' | 'deprecated' | 'undeprecated';
  /** human-readable list of field-level changes, e.g. "range: xsd:string → xsd:date" */
  details: string[];
  /** Field-level detail for rule evaluation. */
  fields: FieldChange[];
}

export interface FieldChange {
  field:
    | 'notation'
    | 'inScheme'
    | 'broader'
    | 'topConceptOf'
    | 'codeList'
    | 'codeOrder'
    | 'label'
    | 'definition'
    | 'comment'
    | 'altLabels'
    | 'examples'
    | 'editorialNote'
    | 'source'
    | 'superClasses'
    | 'equivalentClasses'
    | 'disjointWith'
    | 'restrictions'
    /** Rules between the properties of the class's records. */
    | 'fieldRules'
    | 'domain'
    | 'range'
    | 'superProperties'
    | 'inverseOf'
    | 'characteristics'
    /** Whether the order of a property's values matters. */
    | 'ordered'
    | 'types'
    | 'facts'
    | 'deprecated'
    | 'replacedBy'
    | 'mappings'
    | 'datatype'
    | 'superClassExpressions'
    /** Messages of the class's rules, each with the rule it is for. */
    | 'ruleMessages'
    /** Properties whose values the class's rules want to have a web address. */
    | 'ruleAddresses'
    | 'equivalentExpressions'
    | 'metadata';
  added: string[];
  removed: string[];
}

export interface OntologyDiff {
  terms: TermChange[];
  addedTriples: number;
  removedTriples: number;
  /** N-Triples lines (sorted) for exact review; truncated by caller if huge. */
  addedNTriples: string[];
  removedNTriples: string[];
}

export interface ClassificationReason {
  rule: string;
  level: ChangeLevel;
  iri?: IRI;
  message: string;
}

export interface ChangeClassification {
  level: ChangeLevel;
  reasons: ClassificationReason[];
}

export type IssueSeverity = 'error' | 'warning' | 'info';

export interface Issue {
  severity: IssueSeverity;
  code: string;
  message: string;
  iri?: IRI;
  /** An error the ontology had before the change being checked, given as a warning: the change isn't what is wrong. */
  existing?: true;
  /** Every term it is about, when that is more than `iri`. */
  terms?: IRI[];
  /** Best-practice source, e.g. "OBO principle 6", "OOPS! P11", "FAIR F1". */
  reference?: string;
}

export type FairPrinciple = 'F' | 'A' | 'I' | 'R';

export interface FairCheck {
  id: string;
  principle: FairPrinciple;
  title: string;
  passed: boolean;
  /** 'not-checked' when the check needs information that wasn't available (e.g. no network); it is left out of the score. */
  status: 'pass' | 'fail' | 'not-checked';
  message: string;
  /** Addition: the FOOPS!/best-practice check this corresponds to, e.g. "FOOPS! PURL1". */
  reference?: string;
}

/** What happened when the ontology IRI was dereferenced over HTTP (done by the server, not in core). */
export interface FairResolution {
  /** The IRI returned an RDF serialisation when asked for one (Accept: text/turtle etc.). */
  rdf: boolean;
  /** The IRI returned HTML documentation when asked for text/html. */
  html: boolean;
  detail?: string;
}

export interface FairContext {
  /** Address checks begin only after the ontology's first published release. */
  unreleased?: boolean;
  resolution?: FairResolution;
}

export interface FairReport {
  /** 0..1: the mean of the F, A, I and R principle scores, so each principle counts equally. */
  score: number;
  /** Per principle: checks passed out of checks run (not-checked ones excluded). */
  byPrinciple: Record<FairPrinciple, { passed: number; total: number; score: number }>;
  checks: FairCheck[];
}

/** An OWL 2 DL profile violation the reasoner reported (OWL 2 Structural Specification §11 and related rules). */
export interface OwlProfileNote {
  /** sparq's violation kind, e.g. Undeclared, IllegalPunning, NonSimpleProperty. */
  kind: string;
  detail: string;
}

export interface ReasonerResult {
  /**
   * sparq: complete OWL 2 DL reasoning (WebAssembly). structural: the fast, incomplete checks.
   * hermit and pellet only appear in reports stored before Concord moved to sparq.
   */
  /** 'none': nothing could be checked (the OWL reasoner and the structural fallback both failed). */
  engine: 'sparq' | 'structural' | 'none' | 'hermit' | 'pellet';
  /** false when the OWL reasoner did not finish, so the structural checks filled in (see `error` and `checked`). */
  available: boolean;
  /**
   * How much the OWL reasoner decided. complete: consistency and every class's satisfiability.
   * consistency: the ontology is consistent, but not every class could be checked. none: no verdict.
   * Absent for the structural reasoner on its own and in reports stored before this field.
   */
  checked?: 'complete' | 'consistency' | 'none';
  consistent: boolean;
  unsatisfiable: IRI[];
  /** Inferred direct subclass axioms not asserted: [sub, super] */
  inferredSubClassOf: [IRI, IRI][];
  explanation?: string;
  /** OWL 2 DL profile violations that did not stop reasoning (e.g. an undeclared property). */
  profile?: OwlProfileNote[];
  durationMs: number;
  /** Time spent inside the reasoner itself, excluding loading and serialising. */
  checkMs?: number;
  error?: string;
}

/**
 * The answer a competency question should give. ASK queries expect yes or no; SELECT (and CONSTRUCT)
 * queries expect rows of variable bindings, compared as a set (order and duplicates ignored), either
 * at least these rows (others may come back too) or exactly these rows.
 */
export type CqExpected =
  | { kind: 'ask'; value: boolean }
  | { kind: 'rows'; match: 'at-least' | 'exactly'; rows: Record<string, string>[] };

/** How a question's answer compared with its expected answer. */
export interface CqCheck {
  expected: CqExpected;
  matched: boolean;
  /** Expected rows the query did not return (at most 20; `missingCount` counts them all). */
  missing: Record<string, string>[];
  missingCount: number;
  /** Rows the query returned that were not expected, when exactly the expected rows are wanted (at most 20). */
  unexpected: Record<string, string>[];
  unexpectedCount: number;
  /** Why it did not match, in plain words, when that isn't just missing or extra rows. */
  message?: string;
}

export interface CompetencyQuestionResult {
  /** The question's id, when it has one (use case questions do). */
  id?: string;
  question: string;
  sparql: string;
  ok: boolean;
  rows: Record<string, string>[];
  /** The ASK answer, when the query is an ASK query (rows then holds it as { result: 'true' | 'false' }). */
  boolean?: boolean;
  error?: string;
  /**
   * Whether the question passes. Without an expected answer: the query ran and returned at least one
   * row (or ASK said yes). With one: the query ran and its answer matched (`check` says how).
   */
  satisfied: boolean;
  /** Present when the question has an expected answer. */
  check?: CqCheck;
  /** The use case the question came from, if any. Results are shown only to people who may see it. */
  source?: string;
}

export interface ValidationReport {
  lint: Issue[];
  fair: FairReport;
  reasoner: ReasonerResult;
  competencyQuestions: CompetencyQuestionResult[];
  /**
   * true when lint has no errors and the OWL reasoner finished and found the ontology consistent with
   * no unsatisfiable classes. A check that did not finish never passes.
   */
  passed: boolean;
  /**
   * The verdict before the process's import rules (importRules.ts): set once they have been applied.
   * `passed` is then this and no `processFailures`.
   */
  checksPassed?: boolean;
  /** What the ontology's process (its governance policy's import rules) fails, in words. */
  processFailures?: string[];
  /** The working-draft revision the report is for, when the server validated its working draft. */
  revision?: string;
  /**
   * The ontology checked together with everything it imports (owl:imports), when it imports
   * anything. `reasoner` is then the verdict on that union, counting only this ontology's own classes.
   */
  imports?: ImportCheck;
  /**
   * For a proposed change: what it does to each federation the ontology belongs to while following
   * its working draft. Breaking a federation the ontology committed to makes `passed` false.
   */
  federations?: FederationImpact[];
}

/** An ontology loaded into an import closure. */
export interface ImportedOntologyRef {
  /** The owl:imports IRI as written. */
  iri: string;
  title: string;
  /** A release version, or 'draft'. */
  version: string;
  /** The ontology (or the root's IRI) whose owl:imports named this one. */
  via: string;
  /** Concord's id for the ontology, when Concord hosts it. */
  ontologyId?: string;
}

/** An ontology checked together with its import closure. */
export interface ImportCheck {
  imports: ImportedOntologyRef[];
  /** Imports that could not be loaded, so were not checked: not hosted on Concord, waiting for approval, or past the limit. */
  unresolved: { iri: string; via: string; reason: 'not-hosted' | 'held' | 'limit' }[];
  consistent: boolean;
  /** How much the reasoner decided about the union (as ReasonerResult.checked). */
  checked: 'complete' | 'consistency' | 'none';
  /** This ontology's own classes that are unsatisfiable once its imports are loaded. */
  unsatisfiable: IRI[];
  /** Classes of the imported ontologies that are unsatisfiable: theirs to fix, so they don't fail this one. */
  inheritedUnsatisfiable: IRI[];
  /**
   * What a failure comes from: this ontology alone (`import: null`), or each direct import
   * that fails together with this ontology.
   */
  blame: { import: string | null; title: string; inconsistent: boolean; unsatisfiable: IRI[] }[];
  /** Axioms this ontology states about another ontology's terms (it should constrain them, never re-define them). */
  foreignAxioms: { subject: IRI; predicate: IRI; object: string; owner: string }[];
  /** One ontology reached at two versions: both versions' axioms are in the union. */
  versionClashes: { ontologyId: string; title: string; versions: string[] }[];
  /** The union is consistent and none of this ontology's own classes is unsatisfiable. */
  passed: boolean;
  error?: string;
}

/** A federation's members checked alone and together (see federation.ts). */
export interface FederationCheck {
  /** Each member alone, with everything it imports. */
  members: { ontologyId: string; title: string; version: string; imports: number; consistent: boolean; checked: 'complete' | 'consistency' | 'none'; unsatisfiable: IRI[]; passed: boolean }[];
  /** Imports of a member that could not be loaded. */
  unresolved: { iri: string; via: string; reason: 'not-hosted' | 'held' | 'limit'; member: string }[];
  /** All members together: every impossible class, the member that declares it, and whether it is already impossible in a member alone (`alone`) or only in the combination. */
  joint: { consistent: boolean; checked: 'complete' | 'consistency' | 'none'; unsatisfiable: { iri: IRI; member: string | null; alone: boolean }[]; error?: string };
  /** Pairs of members that conflict when used together (member ids). */
  conflicts: { a: string; b: string; inconsistent: boolean; unsatisfiable: IRI[] }[];
  /** Statements a member makes about another member's terms. */
  foreignAxioms: { member: string; subject: IRI; predicate: IRI; object: string; owner: string }[];
  versionClashes: { ontologyId: string; title: string; versions: string[] }[];
  /** All members can be used together: consistent, with no impossible class. */
  passed: boolean;
  checkedAt: string;
}

/** What a proposed change does to a federation its ontology belongs to (following its working draft). */
export interface FederationImpact {
  federationId: string;
  slug: string;
  title: string;
  /** The ontology has committed to this federation, so breaking it fails the change. */
  committed: boolean;
  passedBefore: boolean;
  passedAfter: boolean;
  /** Classes the change makes impossible in the federation, that weren't before. */
  newlyUnsatisfiable: string[];
  /** The federation was consistent before the change and isn't after. */
  becomesInconsistent: boolean;
  /** The check couldn't run to the end. */
  error?: string;
}

/** One pinned ontology version. */
export interface FederationPin {
  role: 'member' | 'import';
  ontologyId?: string;
  title: string;
  ontologyIRI: string;
  version: string;
  versionIRI: string;
  /** `sha256:<hex>` over the version's RDFC-1.0 canonical form. */
  hash: string;
}
