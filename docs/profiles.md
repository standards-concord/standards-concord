# Profiles and advice

Two things an OWL ontology can't say with a plain restriction on a class:

- **A rule about someone else's class, for our data only.** `schema:Place rdfs:subClassOf [exactly 1 schema:name]` claims it of every Place in the world. A **profile** needs it to hold only in data that follows the profile.
- **Advice.** "A visit *should* have a note" is not a claim about visits at all. It should come out as a SHACL warning.

## Design: a rule class

Such a rule goes on a class of the ontology's own, kept for the purpose:

```turtle
v:Place-rules a owl:Class ;                     # v:Place-should and v:Place-may hold advice
    rdfs:label "Place in this profile"@en ;
    rdfs:subClassOf schema:Place , [ a owl:Restriction ; owl:onProperty schema:name ; owl:cardinality 1 ] ;
    sh:targetClass schema:Place .               # advice adds sh:severity sh:Warning, or sh:Info for "may"
```

The OWL is ordinary OWL 2 DL and says something true: places described as this profile asks have one name. Nothing says that every Place is one. `sh:targetClass` and `sh:severity` are declared annotation properties, so reasoners ignore them. The header of a profile has `dcterms:type prof:Profile` (the same address as text, where the ontology itself uses `dcterms:type` for text).

- **Everywhere else a rule belongs to the class it is about.** `view()` folds rule classes away, so shapes, LinkML, code, comparisons and Browse show the rule on `schema:Place`. Marking an ontology changes no shape. Advice changes only `sh:severity`.
- **Musts about the ontology's own classes stay plain claims**, and so do all musts in an ontology that isn't a profile. Files change only when someone marks the ontology or adds advice.
- **Marking is a change request** (`setProfile`). It is major if rules about borrowed classes stop, or start, being claims. Changing a must to advice is major, as removing it is, and so is making advice a must. Adding, changing or removing advice is minor.
- **The logic check assumes a profile's rules**, so it still finds two that contradict each other. The published file doesn't assume them.
- **Data that breaks only advice is valid.** The app and the JSON report list a warning. The SHACL report keeps to the standard, where any result means `sh:conforms false`.

## Messages and web addresses

A rule can carry **its own message** for the person whose data breaks it, one per language. A rule about a link can also ask that **each value has a web address** of its own (an IRI), so details written in place as a blank node fail. OWL has no words for either: a message is not logic, and to OWL a nameless thing is as good as a named one. Both are kept as annotations on the rule's own axiom:

```turtle
v:Visit rdfs:subClassOf _:rule .
_:rule a owl:Restriction ; owl:onProperty v:to ; owl:someValuesFrom v:Place .
[] a owl:Axiom ; owl:annotatedSource v:Visit ; owl:annotatedProperty rdfs:subClassOf ; owl:annotatedTarget _:rule ;
    sh:message "Say where the visit was."@en ; sh:nodeKind sh:IRI .
```

This is OWL 2's way to say something about an axiom. The rule is still asserted, which is right here: unlike advice, a message or an address doesn't make the rule any less true. `sh:message` and `sh:nodeKind` are declared annotation properties, and the reasoner's copy leaves these annotations out. The shapes are still derived from the ontology. A rule that asks only for an address is stored as `only owl:Thing`, which claims nothing.

- **The annotation goes where its rule goes**: through a rename, on to a rule class or back, and out when the rule, its class or its property is removed. Other people's annotations on the same axiom are kept. An import whose annotation holds a copy of the rule is joined up with the real one.
- **Each failing check shows its own rule's message.** Rules about one property usually share a property shape, and SHACL shows a shape's message for every check in it. So a check whose rule has a message gets a property shape of its own, and checks with the same messages share one. If two rules ask for the same check, the stricter one's message is shown, as only that one is checked; if they are equally strict, both are. Rules that allow different codes are each checked with their own codes, so a value gets only the messages of the rules that refuse it. Lint notes a message that nobody can see (`rule-message-unused`).
- **An address is asked of every value**, whichever of the property's rules says so, at that rule's strength: advice gives a warning.
- **In reports**, the message comes first and what exactly was found comes under it. In the JSON report `message` is the English one (or else one with no language, or the first), and `messages` has them all. The SHACL report has every language.
- **For versions**, a message is a patch. Asking for an address is major and no longer asking is minor; on advice, either is minor.
- **Elsewhere**: LinkML keeps both in an `owl_rules` annotation, which only Concord reads. Generated code has them in its comments and doesn't check addresses itself.

Any absolute IRI counts as a web address, `urn:` ones included, and nobody checks that it opens. A message is plain text of up to 500 characters, with no placeholders for the value found. Domains, ranges and characteristics can't carry a message, only rules on a class. A property that takes [links or text](either-properties.md) keeps its rules, with their messages, strength and web address, in a form of its own.

An ontology that uses neither has the same files as before.

## Rules between fields

Rules about two or more properties of a record (start before end, an email or a phone, a closing date when the status is closed), and rules about a value of a linked record, are held in the same places and take the same strengths and messages. [Rules between fields](rules-between-fields.md) says how each is written.

A rule can also say how those addresses have to look, such as starting with https:// ([rules-about-values.md](rules-about-values.md)).

## Datatypes as values

Some data describes other data. A spreadsheet's column might say `v:valueType xsd:date`: its value is the address of the datatype, not a date. A rule can list the datatypes such a property allows, in the same place as [a rule that lists codes](features.md).

A code has to be an individual, and OWL 2 DL doesn't let a built-in datatype be one. An `owl:oneOf` of `xsd:date` would put the whole ontology outside it. So the rule is stored as `only owl:Thing`, which claims nothing, and the list is kept as annotations on the rule's axiom:

```turtle
v:Column rdfs:subClassOf _:rule .
_:rule a owl:Restriction ; owl:onProperty v:valueType ; owl:allValuesFrom owl:Thing .
[] a owl:Axiom ; owl:annotatedSource v:Column ; owl:annotatedProperty rdfs:subClassOf ; owl:annotatedTarget _:rule ;
    dcterms:references xsd:date , xsd:string .
```

- **The data is checked, the logic is not.** The shapes have `sh:in ( xsd:date xsd:string )`, as for codes. The reasoner's copy leaves the annotations out, so it can't notice two such rules that have nothing in common; the shapes then allow no value.
- **Why `dcterms:references`.** It says only that the rule refers to these datatypes, which is true. `sh:in` would need an RDF list, and OWL 2 DL has no annotation that holds one. An annotation that refers to anything but datatypes, such as a paper, is left alone. As OWL keeps annotations and data apart, an ontology with such a rule can't also use `dcterms:references` as a property of its data.
- **Built-in datatypes and the ontology's own** can be listed, but not together with codes. Give each its own rule.
- **On a property that takes links or text**, the rule is kept as that property's other rules are ([either-properties.md](either-properties.md)), with a `sh:hasValue` for each datatype and no `dcterms:references`.
- **Everything else is as for codes**: advice, messages, versions (fewer datatypes is major, more is minor), LinkML, generated code and agents. A code list itself can't hold a datatype, for the reason above.

## Limits

Profile marking moves rules only. A named superclass, equivalent or disjoint class, domain, range or characteristic stated about a borrowed term is still a claim about everyone's data. Lint warns about each one (`profile-claim`). In SPARQL and the downloaded files, rule classes appear as the classes they are.

An imported class counts as a rule class only if it looks exactly like one: named as above, holding a rule, saying nothing else and used nowhere else. Any other class that has a `sh:targetClass` stays an ordinary class.

## Rejected

- **Annotate the axiom with a severity.** An annotated axiom is still asserted, so every reasoner would treat the advice as a must.
- **Point an annotation at a loose restriction.** An unused class expression has no place in OWL 2 DL, and other tools drop it on loading.
- **Keep plain claims in the draft and rewrite them when publishing.** The draft and the release would differ, and a published file would not import back to what was agreed.
- **Write shapes by hand beside the OWL.** Shapes are always derived.
- **Put a message on the restriction itself.** OWL 2 DL has no annotations on class expressions, and other tools drop them.
- **A rule class for each message.** It works, but adds a class to the ontology for every sentence.
- **A property of our own for the link.** `sh:targetClass` and `sh:severity` already mean this.
