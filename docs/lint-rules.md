# Ontology lint rules

Concord lints every proposed version of an ontology before it can be merged. This page lists each rule: what it checks, how severe it is, and the published practice it follows. The source is [`packages/core/src/lint.ts`](../packages/core/src/lint.ts). Every issue Concord reports carries a stable `code`, a message, the IRI it is about (when there is one) and a `reference` string naming its source. The reference strings live in `LINT_REFERENCES`.

## How lint is used

- **Strict mode is what Concord runs.** `validate()` in [`packages/core/src/cq.ts`](../packages/core/src/cq.ts) calls `lint(graph, { strict: true })` for change-request previews, fork edits and the draft health panel. The non-strict (lenient) mode exists only for library callers of `@concord/core`. It lowers some errors to warnings and skips three advisory rules. The tables below give the strict severity and, where it differs, the lenient one.
- **Errors block a merge; warnings and info do not.** An error the working draft already had counts as a warning on a change, so an imported file with many can be fixed bit by bit and released meanwhile. A change passes validation only when lint reports no `error`, and the OWL 2 DL reasoner finishes and finds the ontology (with its resolved imports) consistent and its own classes satisfiable. Warnings and info are shown to reviewers in the change request and draft health panels.
- **Scope.** "Local" means a term whose IRI starts with the ontology's namespace. Annotation, naming, definition and domain/range rules look only at local classes and object or datatype properties, so imported vocabularies are not linted. Rules about references (undeclared terms, deprecation, cycles, punning, built-ins) look at the whole graph.
- **Not lint.** FAIR scoring ([`fair.ts`](../packages/core/src/fair.ts)), reasoning ([`reasoner.ts`](../packages/core/src/reasoner.ts)), competency-question tests and SHACL data checks are separate checks with their own reports.

## Rules

Severity is the strict-mode severity; a value in brackets is the lenient-mode severity when it differs. "Strict only" rules do not run in lenient mode.

### Labels, definitions and annotations (local classes and properties)

| Code | Severity | Triggered when | Source |
|---|---|---|---|
| `missing-label` | error (warning) | The term has no `rdfs:label`. A term that is also a `skos:Concept` (the RDFS and SKOS style of vocabularies such as DPV) may have a `skos:prefLabel` instead. | OBO Foundry principle 12 (naming conventions); ROBOT report `missing_label`; OOPS! P08 (missing annotations) |
| `multiple-labels` | error | More than one `rdfs:label` in English (or untagged), or two labels in the same language. Synonyms belong in `skos:altLabel`. | ROBOT report `multiple_labels` (an ERROR in ROBOT) |
| `label-not-english` | warning, strict only | The term has labels, but none tagged `@en`. | OBO Foundry principle 12 |
| `missing-definition` | error (warning) | A non-deprecated term has no `skos:definition` or IAO definition (`IAO_0000115`). | OBO Foundry principle 6 (textual definitions); ROBOT report `missing_definition`; OOPS! P08 |
| `multiple-definitions` | error (warning) | More than one English (or untagged) definition. | ROBOT report `multiple_definitions`; OBO Foundry principle 6 |
| `annotation-whitespace` | warning | A label, definition, `skos:altLabel` or `rdfs:comment` has leading, trailing or repeated whitespace. | ROBOT report `label_whitespace` / `annotation_whitespace` |
| `label-collision` | error | Two non-deprecated classes, properties or individuals share a label (case-insensitive). | ROBOT report `duplicate_label` (an ERROR in ROBOT); OBO Foundry principle 12 |

### Definitions (local classes with a definition)

| Code | Severity | Triggered when | Source |
|---|---|---|---|
| `definition-circular` | warning | The definition starts with "A", "An" or "The" followed by the class's own label. | OOPS! P24 (recursive definitions); Seppälä, Ruttenberg & Smith (2017): avoid circularity |
| `definition-restates-label` | warning | The definition is only the label. | Seppälä et al. (2017): genus–differentia definitions; OBO Foundry principle 6 |
| `definition-not-genus-differentia` | warning | The class has a named superclass (or a named conjunct in an equivalent-class intersection), but the definition mentions none of them. Definitions should read "A *genus* that *differentia*". | Seppälä et al. (2017); OBO Foundry principle 6, which recommends the "a B that Cs" form |
| `missing-superclass` | info, strict only | The class has no named superclass and no `skos:broader` term. Reviewers confirm it is meant to be top-level. | Kendall & McGuinness (2019), *Ontology Engineering* |

### Naming (local classes and properties)

| Code | Severity | Triggered when | Source |
|---|---|---|---|
| `naming-class-case` | error (warning) | A class's local name is not UpperCamelCase letters and digits (`^[A-Z][A-Za-z0-9]*$`). | OOPS! P22 (different naming conventions); Garijo & Poveda-Villalón (2020), FAIR vocabulary best practice |
| `naming-datatype` | error (warning) | A datatype's local name has characters other than letters and digits. Both `RatingValue` and the XML Schema style `ratingValue` pass. | Same as `naming-class-case` |
| `naming-property-case` | error (warning) | A property's local name is not lowerCamelCase letters and digits (`^[a-z][A-Za-z0-9]*$`). | Same as above |

OBO principle 12 asks for spaces and no CamelCase in *labels*. These two rules are about IRI local names, which Concord mints from labels, so the two are consistent.

### Declarations and property typing

| Code | Severity | Triggered when | Source |
|---|---|---|---|
| `undeclared-term` | error | An IRI is used in an axiom, a list (`owl:unionOf` and similar), an `rdf:type`, or as a predicate, but is not declared and is not in an imported namespace, a well-known vocabulary or the built-in datatypes. | OWL 2 DL declaration requirements; ROBOT `validate-profile` |
| `missing-domain` | warning | A local, non-deprecated property has no `rdfs:domain`, and no `dcam:domainIncludes` or `schema:domainIncludes`. | OOPS! P11 (missing domain or range) |
| `missing-range` | warning | A local, non-deprecated property has no `rdfs:range`, and no `dcam:rangeIncludes` or `schema:rangeIncludes` (a linked code list counts as a range). | OOPS! P11 |
| `multiple-domains` | warning | A property has more than one domain axiom. OWL reads them as an intersection, which is often not what was meant. | OOPS! P19 (multiple domains or ranges) |
| `multiple-ranges` | warning | The same, for ranges. | OOPS! P19 |
| `datatype-range-is-class` | error | A datatype property's range is not a datatype. | OWL 2 DL typing constraints; OOPS! P35 (untyped property) |
| `object-range-is-datatype` | error | An object property's range is a datatype. | OWL 2 DL typing constraints |
| `datatype-not-owl2` | warning (info) | A datatype property's range is an XSD type outside the OWL 2 datatype map (for example `xsd:date`), so a DL reasoner cannot check its values. | OWL 2 Structural Specification §4 (datatype maps); ROBOT `validate-profile --profile DL` |
| `range-not-class` | warning | An object property's range is declared, but not as a class. | OWL 2 DL typing constraints |
| `property-kind-conflict` | error | An IRI is declared both an object property and a datatype property. Change it to one that takes [links or text](either-properties.md), or choose one kind. | OWL 2 DL: the two property kinds are disjoint |
| `punning` | warning | An IRI is both an individual and a class or property, or both a class and a property. | OWL 2 punning; OOPS! P31-style ambiguity |
| `illegal-builtin-use` | error | An axiom (subclass, domain, range and so on) is asserted about a term in the OWL, RDF, RDFS or XSD namespaces. | ROBOT report `illegal_use_of_built_in_vocabulary` |
| `profile-claim` | warning | Strict only. The ontology is a [profile](profiles.md) but states a superclass, equivalent or disjoint class, domain, range or characteristic of another vocabulary's term, which holds for everyone's data. | W3C Profiles Vocabulary; OWL 2 semantics of class axioms |
| `rule-message-unused` | info | A rule on a class has a [message](profiles.md#messages-and-web-addresses) that no data check can show, because a stricter rule about the same property is checked instead, or nothing is. | SHACL §2.1.5 (Declaring Messages for a Shape) |

### Deprecation and replacement (all terms)

| Code | Severity | Triggered when | Source |
|---|---|---|---|
| `deprecated-without-reason` | warning | A deprecated term has no `skos:historyNote`, `rdfs:comment` or OBO obsolescence reason (`IAO_0000231`). | OBO Foundry principle 19 (stability of term meaning) |
| `deprecated-without-replacement` | info | A deprecated term has no `dcterms:isReplacedBy`. | OBO Foundry principle 19 |
| `misused-replaced-by` | warning | A term is replaced by a term that is itself deprecated, or a term that is not deprecated has a replacement. | ROBOT report `misused_replaced_by` |
| `deprecated-term-used` | warning | A non-deprecated term still uses a deprecated one as a type, predicate or in an axiom. Replacement and mapping links are ignored. | OBO Foundry principle 19 (references to an obsolete term are replaced or removed); ROBOT report `deprecated_*_reference` |

### Class hierarchy

| Code | Severity | Triggered when | Source |
|---|---|---|---|
| `subclass-cycle` | error (warning) | `rdfs:subClassOf` forms a cycle, which makes every class in it equivalent. | OOPS! P06 (cycles in a class hierarchy) |
| `equivalent-pair` | warning | Two named classes are asserted equivalent. Usually one should be deprecated and replaced by the other. | ROBOT report `equivalent_pair` |
| `many-direct-subclasses` | info | A class has more than seven direct subclasses. | Kendall & McGuinness (2019): keep hierarchies navigable |
| `missing-disjointness` | info, strict only | Two or more local sibling classes (same superclasses, or all top-level) have no disjointness axiom between any of them. | OOPS! P10 (missing disjointness) |

### SKOS code lists (all concepts and concept schemes)

| Code | Severity | Triggered when | Source |
|---|---|---|---|
| `code-missing-pref-label` | error | A concept has no `skos:prefLabel`. | SKOS Reference §5 (Lexical Labels) |
| `skos-multiple-pref-labels` | warning | A concept or scheme has two `skos:prefLabel`s in the same language. | SKOS Reference §5, integrity condition S14 |
| `code-missing-definition` | warning | A concept or scheme has no definition. | SKOS Reference §7 (Documentation Properties) |
| `code-duplicate-label` | warning | Two non-deprecated codes in one list share a label (case-insensitive). Codes in different lists may ("other"). | SKOS Reference §5 (Lexical Labels) |
| `code-list-empty` | warning | A concept scheme has no concepts. | SKOS Reference §4 (Concept Schemes) |
| `code-order-incomplete` | info | Some codes of a list have a place in its order and others don't, so the order isn't used. | SHACL §2.3.2.2 (sh:order) |
| `code-missing-scheme` | error (warning for a class or property that is also a concept, as in DPV) | A concept is in no scheme. | SKOS Reference §4 |
| `code-invalid-scheme` | error | A concept's `skos:inScheme` value is not a concept scheme. | SKOS Reference §4 |
| `code-duplicate-notation` | error | Two concepts in one scheme share a `skos:notation`. | SKOS Reference §6 (Notations) |
| `code-invalid-broader` | error | A concept's `skos:broader` value is not a concept that shares a scheme with it. A concept that is also a class or property (a taxonomy term, as in DPV) may have broader terms in other schemes. | SKOS Reference §8 (Semantic Relations) |
| `code-broader-cycle` | error | `skos:broader` forms a cycle. | SKOS Reference §8 |
| `rule-code-not-allowed` | warning | A rule allows a code that the property's code list, or another rule about the property on the class or a broader one, leaves out, so it can never be used. The same for a code that a [rule between fields](rules-between-fields.md) names. | SKOS Reference §4 |
| `rule-cannot-compare` | error | A [rule between fields](rules-between-fields.md) compares two properties whose values can't be compared, such as a date with a date and time, so all data that has both breaks it. Concord refuses to add one, but an imported file can have one. | SHACL §4.5 (Property Pair Constraint Components) |
| `rule-types-contradict` | error | A must of a class asks that a record states a type, and a must of a broader class forbids it, or the other way round, so no record of the class can follow both. Two broader classes can contradict each other for a class beneath both. It is told once, of the broadest class that has both rules. Concord refuses two such rules on one class. | SHACL §2.1.3.2 (Class-based Targets) |
| `ordered-values-conflict` | error | The [values of a property are kept in order](ordered-lists.md), and the ontology also says something about it that can't be said of a list, such as that it is functional, has an inverse or holds a fact. Remove that, or say that the order doesn't matter. Concord refuses to add one, but an imported file can have one. | OWL 2 Structural Specification §2.4 (reserved vocabulary) |
| `property-invalid-code-list` | error | An object property is linked to a code list that is not a concept scheme. | SKOS Reference §4 |

### Ontology header

| Code | Severity | Triggered when | Source |
|---|---|---|---|
| `header-missing-ontology` | error | There is no `owl:Ontology` resource. | Garijo & Poveda-Villalón (2020); ROBOT report `missing_ontology_*` |
| `header-missing-title` | error (warning) | No `dcterms:title`. | Garijo & Poveda-Villalón (2020); ROBOT report `missing_ontology_title` |
| `header-missing-description` | error (warning) | No `dcterms:description`. | Garijo & Poveda-Villalón (2020); ROBOT report `missing_ontology_description` |
| `header-missing-license` | error (warning) | No `dcterms:license`. | Garijo & Poveda-Villalón (2020); ROBOT report `missing_ontology_license`; OOPS! P41 (no licence declared) |
| `header-license-not-stated` | warning | The header says that the ontology has no licence, or that nobody knows it (`dcterms:rights` with SPDX's `none` or `noassertion`). | Garijo & Poveda-Villalón (2020); FAIR R1.1; OOPS! P41 |
| `header-missing-creator` | warning | No `dcterms:creator`. | Garijo & Poveda-Villalón (2020) |
| `header-missing-versionIRI` | warning | No `owl:versionIRI`. Concord adds one at release. | Garijo & Poveda-Villalón (2020) |
| `header-missing-versionInfo` | warning | No `owl:versionInfo`. Concord adds one at release. | Garijo & Poveda-Villalón (2020) |
| `header-missing-prefix` | warning | No `vann:preferredNamespacePrefix`. | Garijo & Poveda-Villalón (2020) |
| `header-missing-namespace` | warning | No `vann:preferredNamespaceUri`. | Garijo & Poveda-Villalón (2020) |

## Why these rules

The rules adopt checks that ontology communities already run, rather than inventing new ones. Most come from four sources:

- **ROBOT's `report` command** is the standard automated quality report for OBO-style ontologies. Concord reuses its check names where it implements the same check, and keeps ROBOT's ERROR severity for duplicate and multiple labels.
- **The OBO Foundry principles** set the community norms for definitions (principle 6), labels (principle 12) and obsoletion (principle 19). The OBO Dashboard checks them automatically.
- **The OOPS! pitfall catalogue** lists common modelling mistakes found across many published ontologies: missing annotations, domains, ranges and disjointness, cycles, recursive definitions and missing licences.
- **FAIR vocabulary guidance** (Garijo & Poveda-Villalón) covers the ontology header: title, description, licence, creators, version IRIs and namespace metadata, which make an ontology findable and reusable.

The OWL 2 and SKOS specifications supply the remaining rules. Those catch things a reasoner or SKOS consumer would reject or misread. Concord's own additions are limited to thresholds (seven direct subclasses) and to the genus–differentia text match. That match is a heuristic: it checks only that the definition mentions a superclass's label.

Severities follow two rules. A problem that makes the ontology invalid OWL 2 DL or invalid SKOS, or that ROBOT itself reports as an ERROR, is an error. Problems that need judgement (a missing domain, a disjointness gap, a long sibling list) are warnings or info, so reviewers see them without them blocking the group's process.

## References

- Jackson, R.C., Balhoff, J.P., Douglass, E., et al.: ROBOT: A Tool for Automating Ontology Workflows. BMC Bioinformatics 20, 407 (2019). https://doi.org/10.1186/s12859-019-3002-3. Report checks: https://robot.obolibrary.org/report
- OBO Foundry principles: https://obofoundry.org/principles/fp-000-summary.html (principle 6, textual definitions; 12, naming conventions; 19, stability of term meaning). Jackson, R., Matentzoglu, N., Overton, J.A., et al.: OBO Foundry in 2021: operationalizing open data principles to evaluate ontologies. Database 2021, baab069. https://doi.org/10.1093/database/baab069
- Poveda-Villalón, M., Gómez-Pérez, A., Suárez-Figueroa, M.C.: OOPS! (OntOlogy Pitfall Scanner!): An On-line Tool for Ontology Evaluation. International Journal on Semantic Web and Information Systems 10(2) (2014). https://doi.org/10.4018/ijswis.2014040102. Catalogue: https://oops.linkeddata.es/catalogue.jsp
- Seppälä, S., Ruttenberg, A., Smith, B.: Guidelines for writing definitions in ontologies. Ciência da Informação 46(1), 73–88 (2017)
- Garijo, D., Poveda-Villalón, M.: Best Practices for Implementing FAIR Vocabularies and Ontologies on the Web. In: Applications and Practices in Ontology Design, Extraction, and Reasoning, Studies on the Semantic Web 49, IOS Press (2020). https://doi.org/10.3233/SSW200034
- Kendall, E.F., McGuinness, D.L.: Ontology Engineering. Synthesis Lectures on the Semantic Web, Morgan & Claypool (2019)
- W3C: OWL 2 Web Ontology Language Structural Specification and Functional-Style Syntax (Second Edition) (2012). https://www.w3.org/TR/owl2-syntax/
- W3C: SKOS Simple Knowledge Organization System Reference (2009). https://www.w3.org/TR/skos-reference/
