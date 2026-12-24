# Semantic versioning of Concord ontology changes and releases

## Definitions

Source locations refer to the code as of release 0.58.1 (the version first published as PR 31 cited revision `9c6eac72fa48d31038a68ecf3ce846108d78b144`). Algorithm E and the steps that cite it refer to 0.63.0. Line anchors into files changed since 0.58.1 may have drifted. Function names remain authoritative.

**Ontology draft.** At a working revision, `G = (T, π)` comprises a set `T` of asserted RDF triples `(subject, predicate, object)` and a prefix map `π`. The header subject is the first named instance of `owl:Ontology` in IRI order, if any. [graph.ts, `OntologyGraph`, `ontologyIRI`](../packages/core/src/graph.ts#L115-L200) · [changeRequests.ts, `readDraft`](../apps/server/src/services/changeRequests.ts#L431-L437)

**Change request.** A request is a stored proposal by one author for one ontology. Write `Q = (id, ontologyId, authorId, E, d, status)` for its relevant fields. Its `ops` array is an ordered sequence `E = ⟨e₀, …, eₙ₋₁⟩` of 0–1,000 edits. Optional `declaredLevel` (`d`) records a minimum level, rule, message and optional IRI. Status starts as `draft`. Other values are `triage`, `review`, `voting`, `approved`, `needs-work`, `merged`, `released`, `rejected` and `withdrawn`. [shared/src/index.ts, `ChangeRequest`](../packages/shared/src/index.ts#L1194-L1291), [`ChangeRequestStatus`](../packages/shared/src/index.ts#L992-L1002) · [changeRequests.ts, `checkEditCount`, `createNow`](../apps/server/src/services/changeRequests.ts#L212-L316)

**Edit operation.** Each `eᵢ` is a record whose `op` selects a graph transformation. Its other fields supply the operands. [types.ts, `ChangeOp`](../packages/core/src/types.ts#L177-L248), [`CodeListOp`](../packages/core/src/types.ts#L128-L135)

**Application.** Set `G₀ ← clone(G)`. For `i = 0, …, n−1` in order, check and execute `eᵢ` on `Gᵢ` with `applyOne`, then check provenance. Call the resulting state of the copy `Gᵢ₊₁`. Each edit thus sees all earlier edits. On the first failed precondition, unknown operation or other exception, stop and throw `ChangeOpError` with zero-based `opIndex = i` and the cause in the message. No partial graph is returned. Success returns `ApplyResult` containing `Gₙ`, warnings and sorted distinct touched IRIs. Warnings permit continuation. Either way, `G` is unchanged. [changes.ts, `ChangeOpError`, `ApplyResult`, `applyChangeOps`](../packages/core/src/changes.ts#L19-L69), [`applyOne`](../packages/core/src/changes.ts#L131-L575)

**Structural difference.** `D(G,H)` records net changes to projected terms and header metadata, plus canonical triple additions, removals and counts. [diff.ts, `diffOntologies`](../packages/core/src/diff.ts#L183-L213)

**Change level, rule and reason.** Levels have total order `patch < minor < major`. A classification rule pairs an identifier and default level with a condition implemented in the classifier or supplied by declaration. A reason records the rule identifier, effective level, message and optional affected IRI. A classification contains a level and a list of reasons. [classify.ts, `ClassificationRule`, `CLASSIFICATION_RULES`, `RANK`](../packages/core/src/classify.ts#L19-L81) · [types.ts, `ClassificationReason`, `ChangeClassification`](../packages/core/src/types.ts#L309-L319)

**Release.** A release record groups request IDs for one ontology and carries a level, version number, version IRI and status (`draft`, `voting`, `published` or `rejected`). The project's `currentVersion` is its last released version, initially `0.0.0`. [shared/src/index.ts, `Release`](../packages/shared/src/index.ts#L1429-L1452), [`OntologyProject`](../packages/shared/src/index.ts#L238-L266)

## Edit operations and preconditions

### Shared checks

| Check | Meaning on the current copy | Source |
|---|---|---|
| Declared | After prefix expansion, the IRI has some `rdf:type`. An explicit class has type `owl:Class` or `rdfs:Class`. | [ns.ts, `expandIRI`](../packages/core/src/ns.ts#L219-L231), [graph.ts, `kindsOf`, `isDeclared`, `isClassIri`](../packages/core/src/graph.ts#L213-L236) |
| Known | Declared, in a well-known namespace, a built-in datatype or beginning with an import IRI. A datatype is built-in or typed `rdfs:Datatype`. | [changes.ts, `requireKnown`](../packages/core/src/changes.ts#L139-L143), [`inImports`, `isDatatype`](../packages/core/src/changes.ts#L581-L587), [ns.ts, `isWellKnown`, `isBuiltinDatatype`](../packages/core/src/ns.ts#L166-L180) |
| Class reference | An explicit class, a well-known IRI other than a built-in datatype, or an IRI beginning with an import IRI. | [changes.ts, `requireClass`](../packages/core/src/changes.ts#L148-L151) |
| New term | A namespace exists. The concatenated namespace and local name occur in no triple as subject. Require a non-blank label and, except for `addIndividual`, a non-blank definition. A label clash produces a warning. | [changes.ts, `newTerm`](../packages/core/src/changes.ts#L186-L211) |
| Local name | Classes match `^[A-Z][A-Za-z0-9]*$`, properties `^[a-z][A-Za-z0-9]*$`, individuals `^[A-Za-z0-9][A-Za-z0-9-]*$`. | [termRules.ts, `isValidLocalName`, `termNamespace`](../packages/core/src/termRules.ts#L2-L17) |
| Provenance | The properties `dcterms:provenance`, `dcterms:created`, `dcterms:contributor` and `dcterms:modified` cannot be edit targets, mapping predicates or fact predicates. Statements naming them as subject or object cannot change except to add annotation-property declarations. Header metadata has separate setters. | [changes.ts, `applyChangeOps`, `aboutRecorded`, `notRecorded`](../packages/core/src/changes.ts#L47-L101), [`applyOne`](../packages/core/src/changes.ts#L131-L185) |
| Restriction | Property and IRI fillers must be known. `some` and `only` require an IRI filler, `value` a filler or literal, and `min`, `max`, `exactly` a non-negative integer cardinality. Object properties exclude datatype fillers. Datatype properties require any IRI filler to be a datatype except for `value`. A new restriction may name `rdfs:label` or `rdfs:comment` (datatype fillers only) but no other undeclared `owl:`, `rdf:`, `rdfs:` or `xsd:` term. Matching treats `owl:Thing` as absent. | [changes.ts, `normaliseRestriction`, `findRestriction`](../packages/core/src/changes.ts#L605-L667) |
| Annotation update | Supplied labels must be non-blank. Each `expect` value must match the current value after trimming, equating missing and empty values and comparing lists as sets without blanks. | [changes.ts, `sameAnnotationValue`](../packages/core/src/changes.ts#L113-L129), [`applyOne`](../packages/core/src/changes.ts#L383-L402) |
| Code hierarchy | Codes and schemes must resolve to SKOS concepts and concept schemes respectively. Trimmed non-blank notations must be unique per scheme. A parent must be a code with identical non-empty scheme membership and introduce no broader cycle. | [changes.ts, `requireScheme`, `requireCode`, `checkNotation`, `checkBroader`](../packages/core/src/changes.ts#L213-L239) |

### Operation-specific checks

Line numbers refer to [changes.ts, `applyOne`](../packages/core/src/changes.ts#L131-L575) for typed inputs.

| Operation | Effect and preconditions | Lines |
|---|---|---|
| `addClass` | New class. Superclasses, equivalents and disjoint partners must pass the class reference check. Validate each restriction. | [335–346](../packages/core/src/changes.ts#L335-L346) |
| `addObjectProperty` | New property. Domains are class references, ranges known non-datatypes, super-properties and inverse known, characteristics recognised. A code list requires an existing scheme and no explicit range values. | [347–373](../packages/core/src/changes.ts#L347-L373) |
| `addDatatypeProperty` | New property. Domains are class references, ranges known datatypes, super-properties known. May be functional. Both property additions warn for an absent domain and for an absent range without a code list. | [347–373](../packages/core/src/changes.ts#L347-L373) |
| `addIndividual` | New individual with at least one type, all class references. Fact predicates must be known. Object-property values must be known after creation. | [374–382](../packages/core/src/changes.ts#L374-L382), [`factValue`](../packages/core/src/changes.ts#L669-L678) |
| `updateAnnotations` | Replace supplied annotations on a declared term, preserving other-language translations. Reject `expect` keys outside the recognised non-mapping fields. A label clash produces a warning. | [383–402](../packages/core/src/changes.ts#L383-L402), [`annotate`](../packages/core/src/changes.ts#L162-L185) |
| `setSuperClasses` | Replace named parents of an explicitly declared class. Exclude itself. Only newly asserted parents need the class reference check. | [403–414](../packages/core/src/changes.ts#L403-L414) |
| `setDomainRange` | Replace supplied sides of a declared object or datatype property, applying the corresponding domain and range checks above. Empty arrays clear values. | [415–436](../packages/core/src/changes.ts#L415-L436) |
| `addRestriction` | Add a valid restriction to an explicitly declared class with no matching restriction, at this strength or another. With `strength` `should` or `may` it is [advice](profiles.md). | [437–445](../packages/core/src/changes.ts#L437-L445) |
| `removeRestriction` | Remove a matching restriction from a declared term. Skip the class and known-IRI checks, retaining other restriction checks. | [446–455](../packages/core/src/changes.ts#L446-L455) |
| `addDisjointness` | Assert disjointness for at least two distinct class references. | [456–467](../packages/core/src/changes.ts#L456-L467) |
| `removeDisjointness` | Supply at least two distinct IRIs and remove at least one asserted pair or overlap of two or more members of an all-disjoint axiom. Preserve other pairs. | [468–506](../packages/core/src/changes.ts#L468-L506) |
| `setCharacteristics` | Replace characteristics of a declared object or datatype property. Object properties allow `functional`, `inverseFunctional`, `transitive`, `symmetric`, `asymmetric`, `reflexive` and `irreflexive`. Datatype properties allow only `functional`. | [507–519](../packages/core/src/changes.ts#L507-L519), [`characteristicType`](../packages/core/src/changes.ts#L589-L593), [types.ts, `PropertyCharacteristic`](../packages/core/src/types.ts#L26-L33) |
| `deprecateTerm` | Mark a declared term deprecated. Require a non-blank reason and, if supplied, a distinct known replacement. | [520–530](../packages/core/src/changes.ts#L520-L530), [`deprecate`](../packages/core/src/changes.ts#L680-L689) |
| `removeTerm` | Delete a declared term and referencing axioms, with warnings. Refuse schemes with members and codes with narrower codes. | [531–540](../packages/core/src/changes.ts#L531-L540), [`removeTerm`](../packages/core/src/changes.ts#L695-L728) |
| `renameTerm` | Move axioms, rewrite references and deprecate the declared original. Require a distinct destination without subject triples. Apply class naming to classes and schemes, individual naming to codes and sole-kind individuals, otherwise property naming. | [541–553](../packages/core/src/changes.ts#L541-L553), [`renameTerm`](../packages/core/src/changes.ts#L731-L761) |
| `setMetadata` | Require a header. Replace recognised fields excluding ontology IRI and imports. Each supplied preferred prefix or namespace needs exactly one safe value. Non-empty dates must pass the date or date-time check. | [554–560](../packages/core/src/changes.ts#L554-L560), [`setMetadata`, `isXsdDateOrDateTime`](../packages/core/src/changes.ts#L763-L848) |
| `setProfile` | Require a header and a change of state. Mark the ontology as a [profile](profiles.md) or not, and move its must rules about borrowed classes on to rule classes or back. | [changes.ts, `setProfile`](../packages/core/src/changes.ts), [profile.ts](../packages/core/src/profile.ts) |
| `addImport` | Require a header and an unlisted, whitespace-free target with HTTP, HTTPS, URN or FTP scheme. | [561–570](../packages/core/src/changes.ts#L561-L570), [graph.ts, `looksLikeIRI`](../packages/core/src/graph.ts#L111-L113) |
| `addConceptScheme` | New SKOS scheme using class naming. | [255–259](../packages/core/src/changes.ts#L255-L259) |
| `addConcept` | New SKOS code using individual naming, with definition and existing scheme. Check notation and optional parent, otherwise place at the top. | [260–272](../packages/core/src/changes.ts#L260-L272) |
| `reuseConcept` | A code another vocabulary defines, at its own address, in an existing scheme. Refuse this ontology's namespace, reserved vocabularies and malformed addresses. | [300–324](../packages/core/src/changes.ts#L300-L324) |
| `updateConcept` | Update a code or scheme. Check expectations and restrict fields to label, definition, notation, alternative labels, examples and editorial note. Schemes cannot set notation or examples. Check changed notation. | [273–296](../packages/core/src/changes.ts#L273-L296) |
| `moveConcept` | Code must belong to a scheme. If supplied, expected parent must match the first broader code or null. Check new parent or move to the top on null. | [297–313](../packages/core/src/changes.ts#L297-L313) |
| `deprecateConcept` | Deprecate a code with a non-blank reason. Any replacement must be another code with identical non-empty scheme membership. | [314–330](../packages/core/src/changes.ts#L314-L330) |
| `setCodeList` | Replace an object property's range with a restriction to an existing scheme, or clear the range on null. With `onClass`, set or clear an `only` restriction to the scheme on that class instead. | [398–401](../packages/core/src/changes.ts#L398-L401), [`setCodeList`](../packages/core/src/changes.ts#L267-L294) |

## Algorithm 1. Classify a request

1. Read the current draft `G` for `Q`. Set `H ← applyChangeOps(G, E, ctx).graph`, where `ctx` supplies the author's name if available and the date. On `ChangeOpError` at index `i`, record failed validation with code `change-not-applicable`, report edit number `i+1` and the cause, and stop without computing a new level. [changeRequests.ts, `preview`](../apps/server/src/services/changeRequests.ts#L367-L371), [`checkAndWrite`](../apps/server/src/services/changeRequests.ts#L450-L491)
2. Compute `D ← diffOntologies(G,H)` as follows. [diff.ts, `diffOntologies`](../packages/core/src/diff.ts#L183-L213)
   1. Record any header changes as one modified ontology entry. Index each graph's projected terms by (kind, IRI). For each key and field, compare old and new value sets `A,B`, recording `added = B ∖ A` and `removed = A ∖ B`. Encode restrictions with `restrictionString`. For retained properties with a code list afterwards, omit both ranges. If only the old side has a list, omit its range. [graph.ts, `view`](../packages/core/src/graph.ts#L242-L276) · [diff.ts, `metadataChange`](../packages/core/src/diff.ts#L115-L138), [`fieldValues`, `allTerms`, `compareFields`](../packages/core/src/diff.ts#L15-L101)
   2. In sorted key order, report addition or removal for one-sided keys, otherwise deprecation or restoration on a flag transition, otherwise modification for non-empty field differences. Skip unchanged keys. [diff.ts, `diffOntologies`](../packages/core/src/diff.ts#L191-L206)
   3. Let `C(G)` contain lines for named-subject triples and unreferenced blank-node roots, expanding blank nodes by sorted structure and lists in order. Store sorted additions `C(H) ∖ C(G)`, removals `C(G) ∖ C(H)` and their sizes. [diff.ts, `canonicalTriples`](../packages/core/src/diff.ts#L140-L153) · [rdf.ts, `canonical`](../packages/core/src/rdf.ts#L95-L106)
3. In `classifyChange(D,G,H)`, index term additions and removals by IRI. Call an IRI **new** if indexed as added. For each newly deprecated IRI `x`, let `y` be its first added `replacedBy` value. If `y` is new, record rename `x ↦ y`. [classify.ts, `classifyChange`](../packages/core/src/classify.ts#L157-L190)
4. For each entry in `D.terms`, emit all applicable computed reasons from the table below. [classify.ts, `classifyChange`](../packages/core/src/classify.ts#L192-L358)
   1. For the header, apply metadata and import rules. For additions and removals, skip well-known annotation properties and apply only whole-term rules to the rest.
   2. For retained terms, first process deprecation transitions. In each field rewrite renamed references on both sides (whole IRIs, angle-bracketed IRIs and compact names immediately after `{`), cancel common values and skip empty differences.
   3. Apply annotation and mapping rules. If newly deprecated, check only notation, code hierarchy and scheme membership thereafter. Otherwise apply all remaining field rules.
5. Deduplicate by (rule, IRI, message). If no reason fired anywhere, emit exactly one `no-op`. Set `L ← max {r.level ∣ r ∈ reasons}`. Sort by descending level, then ascending rule and IRI. [classify.ts, `emit`](../packages/core/src/classify.ts#L161-L168), [`classifyChange`](../packages/core/src/classify.ts#L362-L369)
6. If `L` is below major, compare entailments (Algorithm E) with `G` as the earlier and `H` as the later version, and add its reasons. A gained or lost entailment makes `L` major and drops a `no-op` reason. If either version cannot be classified, the only reason added is `entailment-unchecked` (patch), and `L` stays as it was. [changeRequests.ts, `preview`](../apps/server/src/services/changeRequests.ts) · [entailments.ts, `entailmentReasons`, `withEntailments`](../packages/core/src/entailments.ts)
7. Validate `H` separately. If `d` exists, append its reason without sorting or deduplicating again and set `L ← max(L, d.level)`. Otherwise keep the computed result. [changeRequests.ts, `preview`](../apps/server/src/services/changeRequests.ts#L367-L381), [`checkAndWrite`](../apps/server/src/services/changeRequests.ts#L466-L471) · [classify.ts, `withDeclaredLevel`](../packages/core/src/classify.ts#L392-L396)
8. A merged or released request keeps the checks for its committed edit. The [re-triage endpoint](../apps/server/src/routes/api.ts#L869-L875) returns 409 before charging for a check. Discard any results still in flight when the request merges or its edits change. Retry stale drafts when needed. If an edit cannot apply (`change-not-applicable`) or the check cannot finish (`triage-failed`), store failed validation and clear the difference, classification, KGCL and analysis. A completed check stores its results even if validation fails. Truncate only the two triple lists to 400 lines each. [changeRequests.ts, `triage`](../apps/server/src/services/changeRequests.ts#L393-L400), [`checkAndWrite`, `trimDiff`](../apps/server/src/services/changeRequests.ts#L450-L520)

### Scope of reasoning

The classifier uses limited subsumption reasoning for domains and for ranges except those of datatype properties. [classify.ts, `subsumptionOracle`](../packages/core/src/classify.ts#L92-L139) builds `⊑` by reflexive transitive closure over **both** graphs' named subclass and subproperty edges, bidirectional named class equivalences, edges from named union members to the named class declared equivalent to that union, and `XSD_PARENT`. Every input is below `owl:Thing`, every built-in datatype below `rdfs:Literal`.

Take old and new conjunct sets `O,N` from the property views, retaining unchanged values, applying renames to named IRIs and enclosing expression strings in braces. Without a graph, use that side's removed or added values. Define `B(O,N) ⇔ ∀n ∈ N, ∃o ∈ O : o ⊑ n`. [classify.ts, `constraintSet`](../packages/core/src/classify.ts#L375-L385), [`compareConstraint`](../packages/core/src/classify.ts#L141-L151)

| `B(O,N)` | `B(N,O)` | Verdict |
|---|---|---|
| true | true | Same, emit no reason |
| true | false | Broadened |
| false | true | Narrowed |
| false | false | Replaced |

Application, differencing, the other computed rules and numbering are syntactic; only Algorithm E reasons over the whole ontology. [changeRequests.ts, `preview`](../apps/server/src/services/changeRequests.ts#L367-L381) separately requests OWL reasoning. An unavailable verdict, inconsistency or unsatisfiable class fails [cq.ts, `validate`](../packages/core/src/cq.ts#L86-L95). Validation does not raise the level; Algorithm E can.

### Classification rules

Levels follow [classify.ts, `CLASSIFICATION_RULES`](../packages/core/src/classify.ts#L25-L78). Locations identify `classifyChange` branches except for the declared reason. “Ordinary addition” excludes kind changes and rename targets. Term, code and scheme removal rules require the removed IRI to be absent from the additions index.

| Rule ID | Condition | Level | Location |
|---|---|---|---|
| `import-added` | Import added | minor | [205](../packages/core/src/classify.ts#L205) |
| `import-removed` | Import removed, including replacement | major | [206](../packages/core/src/classify.ts#L206) |
| `namespace-changed` | Old ontology IRI, preferred namespace or preferred prefix removed or replaced | major | [207–208](../packages/core/src/classify.ts#L207-L208) |
| `metadata-changed` | Other metadata change, including first assignment of a namespace field | patch | [209–210](../packages/core/src/classify.ts#L209-L210), [272–273](../packages/core/src/classify.ts#L272-L273) |
| `term-kind-changed` | Addition and removal at the same IRI under different kinds | major | [221](../packages/core/src/classify.ts#L221) |
| `code-list-added` | Ordinary addition of a scheme | minor | [222](../packages/core/src/classify.ts#L222) |
| `code-added` | Ordinary addition of a code | minor | [222](../packages/core/src/classify.ts#L222) |
| `term-added` | Other ordinary addition, including its own axioms | minor | [222](../packages/core/src/classify.ts#L222) |
| `code-list-removed` | Scheme removed | major | [225–230](../packages/core/src/classify.ts#L225-L230) |
| `code-removed` | Code removed | major | [225–230](../packages/core/src/classify.ts#L225-L230) |
| `term-removed` | Other term removed, even if previously deprecated | major | [225–230](../packages/core/src/classify.ts#L225-L230) |
| `term-renamed` | Deprecation with a rename as defined in step 3 | minor | [236](../packages/core/src/classify.ts#L236) |
| `term-deprecated` | Other new deprecation | minor | [238](../packages/core/src/classify.ts#L238) |
| `deprecation-without-replacement` | New deprecation without an added `replacedBy` value, alongside `term-deprecated` | patch | [239](../packages/core/src/classify.ts#L239) |
| `term-undeprecated` | Deprecation flag cleared | minor | [242](../packages/core/src/classify.ts#L242) |
| `label-or-definition-removed` | Label or definition removed without addition in that field | major | [258–259](../packages/core/src/classify.ts#L258-L259) |
| `annotation-changed` | Other label or definition change, comment, alternative labels, examples, editorial note or source change, or `replacedBy` or `deprecated` change outside a deprecation transition | patch | [257–267](../packages/core/src/classify.ts#L257-L267) |
| `definition-reworded` | Definition both removed and added, alongside `annotation-changed` | patch | [262](../packages/core/src/classify.ts#L262) |
| `meaning-changed` | Explicit `new-meaning` declaration for a changed existing definition, supplied via `withDeclaredLevel` | major | [termEdits.ts, `proposeTermEdit`](../apps/server/src/services/termEdits.ts#L97-L124), [codeListEdits.ts, `proposeCodeListEdit`](../apps/server/src/services/codeListEdits.ts#L63-L118) |
| `mapping-added` | Mapping added | minor | [269](../packages/core/src/classify.ts#L269) |
| `mapping-removed` | Mapping removed | major | [270](../packages/core/src/classify.ts#L270) |
| `code-notation-added` | Notation added without removal | minor | [282](../packages/core/src/classify.ts#L282) |
| `code-notation-changed` | Notation removed or replaced | major | [282](../packages/core/src/classify.ts#L282) |
| `code-moved` | `broader`, `inScheme` or `topConceptOf` changed, once per code | major | [284–286](../packages/core/src/classify.ts#L284-L286) |
| `code-list-set` | Property gains or switches scheme, even to a new one | major | [288–291](../packages/core/src/classify.ts#L288-L291) |
| `code-list-cleared` | Property loses its scheme without gaining another | minor | [291](../packages/core/src/classify.ts#L291) |
| `axiom-relates-new-term` | Added named superclass, equivalent class, disjoint partner or super-property is new, or inverse additions are all new with no removal | minor | [296](../packages/core/src/classify.ts#L296), [302](../packages/core/src/classify.ts#L302), [312](../packages/core/src/classify.ts#L312), [341](../packages/core/src/classify.ts#L341), [347](../packages/core/src/classify.ts#L347) |
| `superclass-removed` | Named superclass removed | major | [294](../packages/core/src/classify.ts#L294) |
| `superclass-added-existing` | Added named superclass outside the additions index | major (minor with `lenientSubsumption`, unset in `preview`) | [295–298](../packages/core/src/classify.ts#L295-L298) |
| `equivalence-changed` | Equivalence removed, anonymous equivalence added or named equivalent added outside the additions index | major | [300–305](../packages/core/src/classify.ts#L300-L305) |
| `class-expression-changed` | Anonymous superclass expression outside the restrictions field changed | major | [307–308](../packages/core/src/classify.ts#L307-L308) |
| `disjointness-added` | Disjoint partner added outside the additions index | major | [310–313](../packages/core/src/classify.ts#L310-L313) |
| `disjointness-removed` | Disjoint partner lost and absent from the removals index | major | [315](../packages/core/src/classify.ts#L315) |
| `restriction-universal-added` | Added `only` restriction | major | [318–321](../packages/core/src/classify.ts#L318-L321) |
| `restriction-existential-added` | Added `some` or `value` restriction | major | [318–321](../packages/core/src/classify.ts#L318-L321) |
| `cardinality-added` | Other restriction added (`min`, `max`, `exactly`) | major | [318–321](../packages/core/src/classify.ts#L318-L321) |
| `restriction-removed` | Restriction removed, including the old side of a replacement | major | [323](../packages/core/src/classify.ts#L323) |
| `advice-changed` | Advice (`should` or `may`) added, removed, or changed from one to the other | minor | [classify.ts](../packages/core/src/classify.ts) |
| `restriction-relaxed` | The same restriction goes from must to advice | major | [classify.ts](../packages/core/src/classify.ts) |
| `advice-made-required` | The same restriction goes from advice to must | major | [classify.ts](../packages/core/src/classify.ts) |
| `profile-set` | Ontology marked as a profile | major (minor when it had no must rules about borrowed classes) | [classify.ts](../packages/core/src/classify.ts) |
| `profile-cleared` | Ontology no longer a profile | major (minor when it has no such rules) | [classify.ts](../packages/core/src/classify.ts) |
| `datatype-range-changed` | Any datatype-property range change | major | [328–331](../packages/core/src/classify.ts#L328-L331) |
| `domain-range-broadened` | Domain or eligible range broadened | minor | [334](../packages/core/src/classify.ts#L334) |
| `domain-narrowed` | Domain narrowed | major | [335](../packages/core/src/classify.ts#L335) |
| `range-narrowed` | Eligible range narrowed | major | [335](../packages/core/src/classify.ts#L335) |
| `domain-range-replaced` | Domain or eligible range judged replaced | major | [336](../packages/core/src/classify.ts#L336) |
| `superproperty-changed` | Super-property removed or one outside the additions index added | major | [339–344](../packages/core/src/classify.ts#L339-L344) |
| `inverse-changed` | Inverse changed except for additions exclusively relating new terms without removals | major | [346–348](../packages/core/src/classify.ts#L346-L348) |
| `property-characteristic-added` | Property characteristic added | major | [351](../packages/core/src/classify.ts#L351) |
| `property-characteristic-removed` | Property characteristic removed | major | [352](../packages/core/src/classify.ts#L352) |
| `individual-assertion-added` | Individual type or fact added | minor | [354–355](../packages/core/src/classify.ts#L354-L355) |
| `individual-assertion-removed` | Individual type or fact removed | major | [354–356](../packages/core/src/classify.ts#L354-L356) |
| `entailment-added` | Algorithm E: a subsumption between classes of the earlier version is entailed only by the later one, or such a class becomes unsatisfiable | major | [entailments.ts, `compareHierarchies`](../packages/core/src/entailments.ts) |
| `entailment-removed` | Algorithm E: a subsumption between classes of the earlier version is entailed only by the earlier one, or such a class stops being unsatisfiable | major | [entailments.ts, `compareHierarchies`](../packages/core/src/entailments.ts) |
| `entailment-unchecked` | Algorithm E could not classify one of the versions (no verdict, inconsistent, budget, refused graph, or more than 2,000,000 entailed pairs) | patch | [entailments.ts, `compareHierarchies`](../packages/core/src/entailments.ts) |
| `no-op` | No computed reason. Message is `no changes` for zero changed lines, otherwise `N triple-level change(s) with no term-level effect` where `N = addedTriples + removedTriples` | patch | [362–365](../packages/core/src/classify.ts#L362-L365) |

## Algorithm E. Compare entailments

Edits the rules each call minor can together change what existing classes entail. For example, a new class `N` with `N ⊑ Place`, and the existing `Person` given `N` as a superclass, make `Person ⊑ Place` entailed. The rules see only a term addition and an axiom relating an existing class to a new one (`term-added`, `axiom-relates-new-term`), both minor. Algorithm E compares entailments, after Ecco. It runs only when the level is below major, so it can raise the level but never lower it. [entailments.ts](../packages/core/src/entailments.ts)

1. **Classify each version.** For each of the earlier version `G` and the later version `H`, drop `owl:imports` and replace datatypes outside the OWL 2 datatype map with `rdfs:Literal`, as validation does. Run sparq's `checkOwlDl` with its default work budget. Require a consistent ontology with complete classification. Take the asserted named `rdfs:subClassOf` edges, both directions of named `owl:equivalentClass` and sparq's unasserted entailed pairs, then close them transitively. Keep the pairs `A ⊑ B` with `A ≠ B`, `B ≠ owl:Thing`, neither `owl:Nothing` and `A` satisfiable. Also keep the set of unsatisfiable classes. If a version is not classified, or there are more than 2,000,000 pairs, emit one `entailment-unchecked` reason at patch and stop. For a release, the same happens if the last published version cannot be read. On the server this runs in the reasoner worker, one job at a time with validation, under its own time limit (`REASONER_HIERARCHY_TIMEOUT_MS`, 20 s by default). Every answer sparq gives, including an undecided one, is cached by the hash of the Turtle, up to 4,000,000 pairs in all, and a cached answer does not wait in the queue. Timeouts and worker failures are not cached. For a request the after-graph is classified twice, once here and once by validation. This is an accepted cost. [reasoner.ts, `entailedHierarchy`](../packages/core/src/reasoner.ts) · [pool.ts, `hierarchyInWorker`](../apps/server/src/reasoner/pool.ts)
2. **Signature.** Let `Σ` contain the classes `G` declares (`owl:Class` or `rdfs:Class`), every class in `G`'s pairs and `G`'s unsatisfiable classes. A class declared in `G` but not in `H` is left out, because `term-removed` or `term-kind-changed` already makes the change major. A rename `x ↦ y` is a class of `G` that `H` newly deprecates with `dcterms:isReplacedBy y`, where `G` did not declare `y` and `H` does. Read `x` as `y` in `H`.
3. **Compare.** For `A, B ∈ Σ`, a pair entailed by `H` but not by `G` is gained (`entailment-added`). A pair entailed by `G` but not by `H` is lost (`entailment-removed`). A class that becomes unsatisfiable is gained, and one that stops being unsatisfiable is lost. Pairs whose subclass is unsatisfiable on the other side are not compared pairwise.
4. **Report.** List a pair only if it does not follow from another listed difference through a class `C` where `A ⊑ C` changed and `C ⊑ B` holds, or `A ⊑ C` holds and `C ⊑ B` changed. Among equivalent classes, the first IRI stands for the group. Report gains in both directions as one equivalence. When a class outside `Σ` lies between the two classes in `H`, name it (“through `ex:N`”). List at most 12 reasons and count the rest in the last one. Each reason names `A` as its IRI.

**For a request**, `G` is the working draft and `H` is the draft after the request's edits (Algorithm 1, step 6). The merge-time re-check reruns it. If a later check of the same edits gets no verdict, it keeps the `entailment-added` and `entailment-removed` reasons from the earlier check and adds a note. A reasoner with no verdict therefore never lowers a level it raised. A check that finishes and finds nothing replaces them. [entailments.ts, `keepEarlierEntailments`](../packages/core/src/entailments.ts) **For a release**, `G` is the last published version and `H` is the working draft (Algorithm 2, step 2). The comparison runs on the classes of the last published version, so it can catch effects missed by levels stored before this check existed, or by request checks with no verdict.

Limits: only named-class subsumption and satisfiability are compared. Property hierarchies, individual types and data are not compared, and imported ontologies are not loaded. Vocabularies outside OWL 2 DL get `entailment-unchecked`. For example, sparq does not read an `rdfs:Class` without `owl:Class` as an OWL class, or object/data property punning. With the default budget, sparq stops classifying random taxonomies at about 10,000 classes.

## Merge-time re-check

1. At approval save `approvedAs = (level, confirmation, voted)`. A missing classification defaults to `minor`. The `definition-reworded` reason requires independent confirmation. [changeRequests.ts, `advanceNow`](../apps/server/src/services/changeRequests.ts#L953-L964), [`needsConfirmation`](../apps/server/src/services/changeRequests.ts#L157), [`governanceFor`](../apps/server/src/services/changeRequests.ts#L641-L669)
2. Check the release vote policy before reserving validation budget. Under the ontology locks, require `approved` and rerun Algorithm 1 on the latest draft. Abort on changed status, edits or draft revision. An inapplicable edit clears approval, starts another review round and sets `needs-work`. If approval no longer holds, return to the approving stage. [changeRequests.ts, `merge`, `mergeNow`](../apps/server/src/services/changeRequests.ts#L1115-L1163), [`draftMovedOn`](../apps/server/src/services/changeRequests.ts#L1253-L1260), [`approvalHolds`, `revokeApproval`](../apps/server/src/services/changeRequests.ts#L675-L693)
3. In [changeRequests.ts, `mergeBlocker`](../apps/server/src/services/changeRequests.ts#L1310-L1341), take the first applicable branch.
   1. If validation failed, block with `needs-work`.
   2. If `approvedAs` exists and [`approvalLost`](../apps/server/src/services/changeRequests.ts#L1269-L1273) holds, block with the governance outcome.
   3. If `approvedAs` is absent, require a passed vote or fresh approval under review rules, else return to `review`.
   4. If **`L > approvedAs.level`** or confirmation is newly required, return to `review`. Otherwise allow progression.
4. On a blocker, clear `approvedAs`, save the status and immediately reassess any return to review. Otherwise reapply with date and request provenance. The transaction that commits the graph and marks the request `merged` checks the current release vote policy again alongside publication, revision and approval checks. [changeRequests.ts, `publicationOf`](../apps/server/src/services/changeRequests.ts#L1021-L1033), [`mergeNow`](../apps/server/src/services/changeRequests.ts#L1133-L1242)

### Merges during a release vote

Each ontology has a **Hold merges during a release vote** setting under **Governance → Ownership, oversight and automation**. All templates start with it on. A saved policy that omits `automation.holdMergesDuringReleaseVote` also holds merges. W3C Working Group is one of several examples. Owners can change the setting independently of the voting rules. [`GovernancePolicy`](../packages/shared/src/index.ts#L189-L222) · [templates](../apps/server/src/services/governance.ts#L37-L168)

- **On.** A voting release holds merges until publication or rejection, including after the vote passes. A manual merge returns 409. An editor who approves what a request publishes keeps that approval and sees why the merge is waiting. Automatic merges wait for a later governance check. [`approvePublication`, `mergeHold`, `checkMergeHold`](../apps/server/src/services/changeRequests.ts#L1063-L1106) · [`advanceNow`](../apps/server/src/services/changeRequests.ts#L971-L987)
- **Off.** Merges can continue. A merge that changes the set of merged requests rejects the voting release straight away, keeping its votes, because the vote no longer authorises publication. Redraft for a fresh decision under the rules for the new level.
- **After a failed vote.** The clock checks change requests before releases. When it rejects a release, it skips automatic drafting for that ontology for the rest of that check. The next check retries deferred merges before a replacement ballot can open. [`runTick`](../apps/server/src/services/simulation.ts#L617-L622) · [`tick`](../apps/server/src/services/changeRequests.ts#L1397-L1405) · [`releaseTick`](../apps/server/src/services/releases.ts#L476-L495)

## Algorithm 2. Number and stamp a release

1. Let `P` be this project's merged requests without a release ID, ordered by request number. Find the newest draft or voting release `R`. If `P` is empty, refuse drafting. [releases.ts, `listReleases`](../apps/server/src/services/releases.ts#L38-L39), [`pendingChanges`](../apps/server/src/services/releases.ts#L62-L66), [`draftRelease`](../apps/server/src/services/releases.ts#L196-L207)
2. Compute `L ← max({patch} ∪ {q.classification.level ∣ q ∈ P})`, substituting `minor` for each missing classification. If `L` is below major and a version has been published, run Algorithm E from that version to the working draft. Store its reasons on the release as `entailments`, add them to the drafted notes under “Changes in what existing classes entail”, and raise `L` to major if any is major. Each answer is remembered by the ontology, previous version, and the IDs and levels of the pending requests. Page views, the plan and publication reuse it. An undecided answer is asked for again by the plan, drafting and publication; page views reuse it for five minutes. Drafting compares before its database transaction, and inside it uses only finished comparisons, never waiting for one in progress. If a merge lands in between, it leaves the transaction before writing anything and compares again, up to three times. After that, it drafts with an `entailment-unchecked` note. It never reasons inside the transaction. Publication refreshes a draft whose requests changed under the ontology's locks. The release page that offered Publish has usually already compared those contents, so the answer is remembered. A draft or vote whose contents have not changed since before this check keeps its stored level until it is redrafted. `GET /api/ontologies/:id/releases/next` returns the same plan to signed-in users for the Draft a release dialog. [releases.ts, `releaseContents`, `releasePlan`, `draftRelease`](../apps/server/src/services/releases.ts) If the vote covers a different set, reject that release attempt and keep its votes on the original ID. Redrafting creates a new release subject to its own approval. [releases.ts, `releaseContents`](../apps/server/src/services/releases.ts#L68-L77), [`advanceRelease`](../apps/server/src/services/releases.ts#L268-L301)
3. Set `v ← bumpVersion(project.currentVersion, L)`. Trim and match the prefix `^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?`. Fail if unmatched. Read components `(a,b,c)`, defaulting missing components to zero and ignoring trailing text. Render the selected tuple with dots. [version.ts, `bumpVersion`](../packages/core/src/version.ts#L11-L19)

   | Level | Result |
   |---|---|
   | patch | `(a,b,c+1)` |
   | minor | `(a,b+1,0)` |
   | major | `(a+1,0,0)` |

4. Save the release with the IDs in `P`, `L`, `v` and version IRI (project ontology IRI stripped of one trailing `/` or `#`, followed by `/` and `v`). Open a vote if required. [releases.ts, `versionIRI`](../apps/server/src/services/releases.ts#L60), [`draftRelease`](../apps/server/src/services/releases.ts#L196-L242)
5. Preview the current changes, level, version, version IRI and generated notes when reading a draft. For both manual and automatic publication, read `P` again under the working draft lock. If the set changed, refuse publication under an existing vote and recompute the contents of an unvoted draft. A changed set with steward-written notes or a new vote requirement needs a redraft. The page sends the version shown on Publish. If that number changed while the page was open, the server returns 409 and the page refreshes for review. [releases.ts, `releasePreview`](../apps/server/src/services/releases.ts#L138-L151) · [`publishable`, `publishNow`](../apps/server/src/services/releases.ts#L311-L358)
6. Clone the working graph and require a header. Set `owl:versionIRI` to the release record's exact version IRI, `owl:versionInfo` to `v` and both `dcterms:modified` and `dcterms:issued` to the publication date. Update a matching version in `dcterms:bibliographicCitation`. [version.ts, `stampRelease`](../packages/core/src/version.ts#L39-L68)
7. Construct the prior IRI as in step 4 with `currentVersion`. For `0.0.0`, use the upstream version IRI recorded from the original Turtle seed. When that field is absent, use the graph’s version IRI unless it matches the initial placeholder (the base from step 4 followed by `/0.1.0`). Never link a release to itself. Without a predecessor, clear `owl:priorVersion` and both compatibility links. Otherwise set `owl:priorVersion` and exactly one link, `owl:backwardCompatibleWith` for patch and minor or `owl:incompatibleWith` for major. [ontologies.ts, `createProject`](../apps/server/src/services/ontologies.ts#L65-L124) · [releases.ts, `publishNow`](../apps/server/src/services/releases.ts#L346-L358) · [version.ts, `stampRelease`](../packages/core/src/version.ts#L39-L57)
8. Recheck the draft revision, release record and approval at commit. Publish the stamped graph, mark all included requests released and set `currentVersion ← v` in one transaction. [releases.ts, `publishNow`](../apps/server/src/services/releases.ts#L404-L437) · [changeRequests.ts, `markReleased`](../apps/server/src/services/changeRequests.ts#L95-L105)

## Worked examples

Assume [the volunteering fixture](../packages/core/fixtures/volunteering.ttl#L128-L133), project version `0.1.0` and no declared levels.

1. **Optional property.** Run [`addDatatypeProperty`](../packages/core/src/changes.ts#L347-L373) with local name `preferredShift`, label “preferred shift”, definition “A shift preferred by a volunteer.” and range `[xsd:string]`. The missing domain produces a warning. Then [`setDomainRange`](../packages/core/src/changes.ts#L415-L436) sets its domain to `[vol:Volunteer]`. Reversing the order fails at index 0 because the property is undeclared. In the stated order, only [`term-added`](../packages/core/src/classify.ts#L217-L224) fires. Alone, this minor request gives `0.2.0`.
2. **Removal.** After that merge, [`removeTerm(vol:preferredShift)`](../packages/core/src/changes.ts#L531-L540) triggers [`term-removed`](../packages/core/src/classify.ts#L225-L230). Releasing both requests together gives `max(minor, major) = major`, hence `1.0.0`. Combining the edits within one request instead leaves only a well-known annotation-property declaration, yielding [`no-op`](../packages/core/src/classify.ts#L362-L365) at patch.

## Summary

Concord classifies the net effect of ordered edits, taking the maximum of all reason levels and any declared minimum. When the rules find nothing major, the reasoner compares what both versions entail over the earlier version's classes, and any gained or lost subsumption makes the change major. Merge repeats this calculation. OWL validation can independently block merging. The release increment comes from the highest request level, raised to major when the last release and the draft differ in what they entail.
