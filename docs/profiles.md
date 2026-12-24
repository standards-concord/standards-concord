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

## Limits

Profile marking moves rules only. A named superclass, equivalent or disjoint class, domain, range or characteristic stated about a borrowed term is still a claim about everyone's data. Lint warns about each one (`profile-claim`). In SPARQL and the downloaded files, rule classes appear as the classes they are.

An imported class counts as a rule class only if it looks exactly like one: named as above, holding a rule, saying nothing else and used nowhere else. Any other class that has a `sh:targetClass` stays an ordinary class.

## Rejected

- **Annotate the axiom** (`owl:Axiom` with a severity). An annotated axiom is still asserted, so every reasoner would treat the advice as a must.
- **Point an annotation at a loose restriction.** An unused class expression has no place in OWL 2 DL, and other tools drop it on loading.
- **Keep plain claims in the draft and rewrite them when publishing.** The draft and the release would differ, and a published file would not import back to what was agreed.
- **Write shapes by hand beside the OWL.** Shapes are always derived.
- **A property of our own for the link.** `sh:targetClass` and `sh:severity` already mean this.
