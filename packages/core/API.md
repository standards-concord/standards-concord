# @concord/core — public API contract

All types are in `src/types.ts`. `src/index.ts` must export exactly these (plus the types):

```ts
// Graph handling (N3.js Store underneath)
export class OntologyGraph {
  static fromTurtle(turtle: string, baseIRI?: string): Promise<OntologyGraph>;   // also accepts RDF/XML if the text starts with '<?xml' or '<rdf:RDF'
  static parse(text: string, format: 'turtle' | 'rdfxml' | 'jsonld' | 'ntriples'): Promise<OntologyGraph>;
  static empty(opts: { iri: string; namespace: string; prefix: string; title: string; description?: string; creators?: string[]; license?: string }): OntologyGraph; // emits owl:Ontology header with FAIR metadata
  clone(): OntologyGraph;
  readonly store: import('n3').Store;
  readonly prefixes: Record<string, string>;
  readonly ontologyIRI: string;
  readonly namespace: string;            // preferred namespace (vann:preferredNamespaceUri) or derived from ontology IRI
  size: number;
  view(): OntologyView;
  term(iri: string): TermView | undefined;
  search(query: string, limit?: number): TermView[];   // label/altLabel/definition/local-name fuzzy match
  toTurtle(): Promise<string>;            // pretty, grouped by subject, ontology header first, stable ordering (deterministic output — important for git diffs)
}

export function serialize(graph: OntologyGraph, format: OutputFormat): Promise<string>;
export const FORMAT_INFO: Record<OutputFormat, { label: string; mediaType: string; extension: string }>;

// Changes
export function applyChangeOps(graph: OntologyGraph, ops: ChangeOp[], ctx?: { author?: string; date?: string; source?: string }):
  { graph: OntologyGraph; warnings: string[]; touched: string[] };     // returns a NEW graph, never mutates input. Throws ChangeOpError on invalid op (unknown IRI etc.)
export function replayOps(graph: OntologyGraph, ops: ChangeOp[], ctx?, after?): { graph: OntologyGraph; steps: { touched: string[]; error?: string }[] };
  // applies the edits one after another, leaving out those that fail (forks); `after` sees the graph after each
export class ChangeOpError extends Error { opIndex: number }
export function diffOntologies(before: OntologyGraph, after: OntologyGraph): OntologyDiff;
export function classifyChange(diff: OntologyDiff, before?: OntologyGraph, after?: OntologyGraph): ChangeClassification;
export const CLASSIFICATION_RULES: { id: string; level: ChangeLevel; description: string }[];  // for display in UI

// Versioning
export function bumpVersion(version: string, level: ChangeLevel): string;  // semver
export function stampRelease(graph: OntologyGraph, opts: { version: string; versionIRI?: string; versionIRIBase?: string; priorVersionIRI?: string | null; level: ChangeLevel; date: string; backwardCompatible: boolean }): OntologyGraph;
   // versionIRI takes precedence over the base. Pass null for no prior version, omit to infer from the graph.
   // sets owl:versionIRI (`${ontologyIRI}/${version}` by default unless base given), owl:versionInfo, owl:priorVersion, owl:backwardCompatibleWith or owl:incompatibleWith, dcterms:modified/issued

// Quality
export function lint(graph: OntologyGraph, opts?: { strict?: boolean }): Issue[];
export function fairCheck(graph: OntologyGraph): FairReport;
export function structuralReasoner(graph: OntologyGraph): ReasonerResult;  // pure TS: subclass closure, disjointness violations, unsatisfiable via disjoint ancestors, domain/range conflicts with disjointness, individuals typed with disjoint classes, cycles in subClassOf (warning, implies equivalence)
export function owlReasoner(graph: OntologyGraph, opts?: { budget?: { maxSteps?: number; maxNodes?: number } }): Promise<ReasonerResult>; // sparq's OWL 2 DL reasoner (checkOwlDl, WebAssembly; Node and browser): consistency, unsatisfiable classes, direct inferred subclasses, profile notes; falls back to structuralReasoner with available:false and the reason when sparq gives no verdict
export function runCompetencyQuestions(graph: OntologyGraph, cqs: { question: string; sparql: string; exampleData?: string }[]): Promise<CompetencyQuestionResult[]>; // sparq in-memory store per question: the ontology + optional example Turtle data (a separate document: its blank nodes never merge with the ontology's). SELECT/ASK give rows; CONSTRUCT/DESCRIBE give subject/predicate/object rows. sparq's npm build has no REGEX, REPLACE, NOW, RAND, UUID/STRUUID, MD5/SHA* or xsd:date() casts: a question using one fails with an error naming it
export function validate(graph: OntologyGraph, opts?: { cqs?: {question:string; sparql:string; exampleData?: string}[]; reasoner?: 'owl' | 'structural' }): Promise<ValidationReport>;

// Formats
export function toLinkML(graph: OntologyGraph): string;                   // YAML string; LinkML schema (id, name, prefixes, default_prefix, imports linkml:types, classes with is_a/mixins/description/slot_usage, slots with range/required/multivalued/domain, enums for owl:oneOf if present)
export function fromLinkML(yaml: string): Promise<OntologyGraph>;        // subset inverse
export function toManchester(graph: OntologyGraph): string;
export function toShacl(graph: OntologyGraph): Promise<string>;           // derive SHACL node shapes from classes + restrictions + domain/range (Turtle)
export function toDataContext(graph: OntologyGraph): string;              // JSON-LD context for data: the class and property names of the TypeScript classes
export function toJsonSchema(graph: OntologyGraph, opts?: { url?: string }): string; // JSON Schema (draft 2020-12) for documents in that context, with the rules of the SHACL shapes; url is the version's address, for $id
export function toRust(graph: OntologyGraph, opts?: { url?: string }): string; // Rust types (serde) for the same documents, with check() on each record; url is the version's address, for that of its context
export function namedContext(text: string): string | undefined;           // the address of the one remote context a JSON-LD document names
export function writeOutContext(text: string, context: string): string;   // the same document with that context written in place, so nothing is fetched

// Helpers
export function compactIRI(iri: string, prefixes: Record<string, string>): string;
export function expandIRI(curieOrIri: string, prefixes: Record<string, string>): string;
export function localName(iri: string): string;
export function isValidLocalName(name: string, kind: 'class' | 'property' | 'individual'): boolean; // UpperCamelCase classes, lowerCamelCase properties
export const XSD: Record<string, string>;  // common datatypes
export const NS: { owl, rdf, rdfs, xsd, skos, dcterms, dc, vann, prov, sh, schema, foaf, obo } // namespace strings
```

## Conventions enforced (strict mode)
- Every owl:Class / owl:ObjectProperty / owl:DatatypeProperty declared in the ontology namespace has exactly one `rdfs:label` (@en), exactly one `skos:definition`.
- Classes UpperCamelCase, properties lowerCamelCase, no spaces/underscores in local names.
- Class definitions should be genus–differentia ("A <superclass label> that …") – warning if the definition does not mention the label of a superclass (info level if no superclass).
- Every class except roots should have a superclass; warn on more than 7 direct subclasses? (info)
- No undeclared terms used in axioms (error) unless they are in owl:imports or well-known vocabularies (rdfs/owl/xsd/skos/dcterms/prov/schema/foaf).
- Properties should have domain and range (warning) ; datatype property range must be an XSD/rdf datatype (error if class).
- Object property range must not be a datatype (error).
- `owl:deprecated true` terms must have `rdfs:comment`/`skos:historyNote` reason (warning) and should have `dcterms:isReplacedBy` (info).
- Deprecated terms must not be used in axioms of non-deprecated terms (warning).
- Cycles in rdfs:subClassOf (error in strict).
- Ontology header: dcterms:title, dcterms:description, dcterms:license, dcterms:creator, owl:versionIRI, owl:versionInfo, vann:preferredNamespacePrefix/Uri (FAIR checks).
- Punning (IRI typed as both class and individual/property) → warning.
- Label collisions (two terms same label) → error.

Classification rules: see `src/classify.ts` CLASSIFICATION_RULES. Default semantics:
- major: removing a term; renaming (IRI change); changing a property's domain/range to something narrower or unrelated; adding superclass to an existing class (narrows instances? – actually it *broadens inferences*; treat as major if it can make existing data inconsistent: adding disjointness, adding restrictions only/cardinality max/exactly to existing class, making property functional/inverseFunctional/asymmetric/irreflexive); changing class to a different kind; removing superclass; un-deprecating?; changing namespace.
- minor: adding new terms; deprecating a term (with replacement); adding `some`/min restriction to new class only; broadening domain/range (to a superclass) ; adding altLabels/examples to terms *does* = patch.
- patch: annotation-only changes to existing terms (label wording, definition clarification, comment, examples, altLabels, editorial notes), metadata changes.
Overall level = max of reasons. Empty diff = patch with reason "no-op".

## Governed code lists

`OntologyView.conceptSchemes` and `.concepts` contain `ConceptSchemeView` and
`ConceptView`. Their `kind` values are `conceptScheme` and `concept`. They do
not also occur in `individuals`. SKOS declarations are hidden from UI-facing
class/property arrays, but retained in serialised RDF and Manchester syntax.
`allTerms`, `termDetail` and search include both kinds. Their display label
uses `skos:prefLabel`, falling back to `rdfs:label` for legacy graphs.

`CodeListOp` (a subset of `ChangeOp`) supports:

- `addConceptScheme { localName, label, definition, altLabels?, editorialNote?, source? }`
- `addConcept { scheme, localName, label, definition, notation?, broader?, altLabels?, examples?, editorialNote?, source? }`
- `reuseConcept { scheme, iri, label, definition?, notation?, broader? }`: a code another
  vocabulary defines, kept at its own address.
- `updateConcept { iri, set, expect? }`: codes or schemes; `set`/`expect` fields are
  `label`, `definition`, `notation`, `altLabels`, `examples`, `editorialNote`.
  Schemes have no notation or examples. Empty text/list clears a field, except
  label. Other-language annotations are retained. Expected values compare as
  trimmed text or sets, exactly like `updateAnnotations`.
- `moveConcept { iri, broader: IRI | null, scheme? }`: null makes a top-level code. Parents in lists
  that the new parent isn't in stay; `scheme` limits the move to one list.
- `addConceptToScheme { iri, scheme, broader? }`: puts an existing code in another list as well.
- `removeConceptFromScheme { iri, scheme }`: takes a code out of a list. It must be in another one.
- `setCodeOrder { scheme, order: IRI[] | null, expect? }`: the order of a list's codes, kept as `sh:order` on each. Null lets it go.
  Views then have `codeOrder` on the scheme and `order` on the code; `inCodeOrder` sorts codes by it.
- `deprecateConcept { iri, reason, replacedBy? }`: replacement is a different
  code that is in all of its schemes. Deprecation retains membership and data validity.
- `addRestriction`/`removeRestriction { classIri, restriction }`: `restriction.strength` is `should`
  or `may` for advice (docs/profiles.md); leave it out for a must.
  `restriction: { property, kind: 'only', oneOf: [code, …] }` allows only those codes. It is stored as
  `owl:allValuesFrom [ a owl:Class ; owl:oneOf ( … ) ]`; `sh:in` holds the codes that every such rule,
  every list on the class and the property's own list allow. To change the codes, remove the rule and add the new one.
  `oneOf` can list datatypes instead (`['xsd:date', 'xsd:string']`), as values: stored as `only owl:Thing` with `dcterms:references`
  annotations, and `sh:in` in the shapes (docs/profiles.md, "Datatypes as values").
  `restriction: { property, kind: 'only', anyOf: [kind, …] }`, for a property that takes links or text, allows
  any one of several kinds: classes, datatypes, code lists, `owl:Thing` (a link to anything) or `rdfs:Literal`.
  With `kind` `some`, `min`, `max` or `exactly`, `oneOf` or a code list as `filler` counts only those codes, whatever other values
  there are. `oneOf` can also list properties of the ontology. `kind: 'value'` with `literal` asks for one exact value.
  `addressPattern`, with `nodeKind: 'iri'`, says how the address of each value has to look; `updateRestriction` changes it, and null
  clears it (docs/rules-about-values.md).
- `addFieldRule`/`removeFieldRule { classIri, rule }` and `updateFieldRule { classIri, rule, set: { messages }, expect? }`:
  a rule between properties of the same record (docs/rules-between-fields.md). `rule` is one of
  `{ kind: 'compare', property, compare: 'lessThan' | 'lessThanOrEquals' | 'equals' | 'disjoint', other, link? }`,
  `{ kind: 'linked', link, property, values, datatype? }` (with `link`, `property` is of the record it leads to),
  `{ kind: 'group', count: 'atLeastOne' | 'exactlyOne' | 'atMostOne', properties }` and
  `{ kind: 'condition', when: test, then: test }`, where a test is `{ property, is: 'given' | 'notGiven' }` or
  `{ property, is: 'oneOf', values, datatype? }`. Each can have a `strength` and `messages`. To change what a rule
  says, remove it and add the new one. The properties can take links or text too; then `datatype` says that a test's values are text, not codes. `fieldRuleText(rule, words)` gives it as a sentence.
- `addEitherProperty { localName, label, definition, domain?, range }`: a property that takes links or text
  (docs/either-properties.md). `range` names at least one of each. `PropertyView.kind` is `eitherProperty`, and
  `OntologyView.eitherProperties` lists them; it is left out when there are none.
- `setPropertyKind { iri, kind, range? }`: turns an `objectProperty` or `datatypeProperty` into an
  `eitherProperty`, or back. Rules move with it. `setDomainRange` changes the kinds of one that takes both.
- `setOrdered { iri, ordered: boolean }`: whether the order of a property's values matters, so that data gives them in one
  RDF list (docs/ordered-lists.md). The three operations that add a property take `ordered: true`. `PropertyView.ordered` is
  true for one, and left out otherwise. Fails when it is already so, or when the ontology says what can't be said of a list.
- `stopReusingTerm { iri }`: takes back `reuseTerm`. Fails, saying what uses the term, while anything here does (`usesOfReused`).
- `setProfile { profile: boolean }`: marks the ontology as a profile or not.
- `setCodeList { property, scheme: IRI | null, onClass? }`: object properties only;
  replaces the entire range. Null removes it. With `onClass` the property itself is
  left alone and the class gets an `only` restriction whose filler is the list (the
  same as `addRestriction`). Use it for another vocabulary's property, whose range
  is not ours to set. `addObjectProperty.codeList`
  provides the same encoding at creation and is mutually exclusive with range.

Code names follow individual naming; scheme names use UpperCamelCase. Notation
is a plain literal unique within each scheme. A code can be in several schemes. Broader links must be
between codes that share a scheme, and acyclic. Removal refuses schemes containing codes and codes with
narrower codes. Rename rewrites all references and leaves the old IRI deprecated.

A new list and its first property association in the same request are minor
(`axiom-relates-new-term`). Assigning an existing list, or replacing a property’s
existing list, is major because the accepted values change.

The range is `skos:Concept and (skos:inScheme value :Scheme)` in OWL (an anonymous
intersection class). `PropertyView.codeList` exposes the scheme IRI, suppressing
the opaque range expression. Concord declares the small SKOS vocabulary subset
locally, without `owl:imports`. Top codes use only `skos:topConceptOf`; inverse
`topConcepts`/`narrower` fields are computed.

SHACL derives `sh:in` with every code IRI, including deprecated codes, and no
`sh:class` for the code-list range. Referenced codes need no type triples in data.
LinkML exports schemes as enums, keyed by notation or code local name, with full
code IRIs as `meaning`. Generated TypeScript/JavaScript uses IRI strings for now.
Manchester is an export format; Concord has no Manchester input parser.

The server endpoint `POST /api/ontologies/:id/code-list-edits` accepts
`CodeListEditInput` from `@concord/shared`: `{ ops, reason?, submit? }`. It requires
sign-in (401), validates strict operation shapes (400), limits requests to 50 ops,
text to 4,000 characters and lists to 50 items, then dry-runs the operations in
order (400 with the engine message on failure). It creates an editorial change
request; the draft changes only after review and merge. The origin is
`{ type: 'code-list-edit', scheme }`, naming the first affected scheme when several
lists are edited in one request.

For `updateConcept`, clients send `previous` rather than `expect`. Stale values
for edited fields return 409. The server records all edited fields' current values
as `expect`, protecting the later merge too. `definitionIntent: 'new-meaning'`
optionally declares a major meaning change; wording changes retain the existing
independent definition-review requirements. Other changes follow the dedicated
rules documented in `CLASSIFICATION_RULES`.
