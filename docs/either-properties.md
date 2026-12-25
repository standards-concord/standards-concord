# Properties that take a link or text

Some properties hold a link in one place and text in another. `schema:location` is a Place or an address written out, `dcterms:creator` a person or a name, `schema:byDay` a day's address or a word. OWL 2 DL gives every property one kind: an object property links to things, and a datatype property holds text, numbers or dates. So an ontology that needs both has a third kind of property in Concord, called **Link or text** (`eitherProperty` in the API). It covers two needs:

- **One class at a time.** On a visit the location is a Place, and on a poster it is text.
- **Either on one class.** The value may be a Place, or anything with an address, or text, or a date.

## Design

To OWL, such a property is an **annotation property**. That is the one kind whose values may be things or text, and it is valid OWL 2 DL. OWL's logic says nothing about annotations, so nothing false is claimed. What the values can be is said beside it, in vocabularies made for that:

```turtle
v:location a owl:AnnotationProperty ;
    rdfs:label "location"@en ;
    rdfs:domain v:Visit ;
    dcam:rangeIncludes v:Place , xsd:string .             # one of these, not all of them

v:Visit sh:property
    [ sh:path v:location ; sh:minCount 1 ; sh:message "Say where it was."@en ] ,                     # required
    [ sh:path v:location ; sh:class v:Place ] .                                                      # only a Place
v:Event sh:property
    [ sh:path v:location ; sh:not [ sh:not [ sh:class v:Place ] , [ sh:datatype xsd:string ] ] ] .   # a Place or text
```

- **What the property can hold** is `dcam:rangeIncludes`, which Dublin Core uses for exactly this. `rdfs:range` would be wrong: two ranges mean that every value is both. An annotation property is Link or text when its `dcam:rangeIncludes` names something to link to and some kind of text or value. `owl:Thing` stands for a link to anything, and `rdfs:Literal` for any text, number or date.
- **A class's rules** are SHACL property shapes on the class, one for each rule. In SHACL each means what the rule means, and in OWL it is an annotation. So the rules are data checks only. They need no rule class, in a profile or for advice (`sh:severity` is on the rule itself), as they claim nothing about the class.
- **"One of these kinds"** is written as "not none of these" (`sh:not` twice) in the ontology. SHACL's usual `sh:or` takes an RDF list, and OWL 2 DL allows a list only inside its own axioms. The SHACL file that Concord derives uses `sh:or`.
- **At least one of something** (`some`) is stored as `min 1`, which means the same.
- **The reasoner** gets the ontology without these rules, and says so in its report. It checks everything else as before.

## Rules

Every rule works: required, at least, at most, exactly, a given value, only one kind, only codes from a list, only these codes, advice, a message of its own, and a real web address. A new form of `only` names several kinds (`anyOf`): classes, `owl:Thing`, datatypes, `rdfs:Literal` and code lists. A rule that asks for a web address asks it of the links. Text passes, unless another rule leaves text out.

The kinds on the property itself are checked on the classes in its domain, as a range is. A rule on a class narrows them.

[Rules between fields](rules-between-fields.md#with-a-property-that-takes-links-or-text) can name such a property, and its values can be limited to [some datatypes](profiles.md#datatypes-as-values) as a link's can.

What OWL says about a property as a whole isn't there for this kind: characteristics, an inverse, super-properties and a code list for every class. "At most one" on a class takes the place of functional.

## Changing a property's kind

`setPropertyKind` turns a link or a text property into Link or text, and back. Its rules move with it, those between fields included. A rule that counted every value still does, and a rule that names a kind keeps it. A functional property becomes "at most 1" on each class of its domain, and a code list on the whole property becomes a rule on those classes. A domain that is "one class or another" becomes a rule on each of them, as the domain of an annotation property is always a named class. What can't be kept (a super-property, an inverse, another characteristic) is dropped with a warning. The change is refused if the property is part of a longer class expression, as that would change what the expression means. Turning it back is refused while a rule or a recorded value still needs the other kind, and the message names it.

For versions, changing the kind is major in both directions: code that expected one kind of value may meet the other, and what the logic concluded from the property is gone. Allowing more kinds of value, on the property or in a rule, is minor. Allowing fewer is major.

A file that declares one property as both an object and a datatype property is outside OWL 2 DL. Importing it makes the property Link or text, and New ontology shows a note that says so before the ontology opens. The note is also in the first release's notes.

## In each format

| Format | What it says |
|---|---|
| Turtle, RDF/XML, JSON-LD | As above, and it reads back the same |
| SHACL | `sh:or` of `sh:class`, `sh:datatype`, `sh:nodeKind` or `sh:in` |
| TypeScript and JavaScript | A union, such as `Place \| string`. A value that is a link is wrapped in its class, and a literal is read by its datatype |
| JSON Schema | `anyOf` of the kinds. A link is `{ "@id": … }` or a nested record, never plain text ([data as JSON](json-schema.md)) |
| LinkML | `any_of`, on the slot and in `slot_usage`. The rules are also in full in the `owl_rules` annotation, for reading back |
| Manchester syntax | The property as an annotation property. The rules are left out, as the syntax has no place for them |

## Limits

- Other OWL tools show the property as an annotation property, so a query tool that lists only object and datatype properties leaves it out.
- The logic check can't find that two rules about such a property contradict each other.
- A property that holds several kinds of text and no link (a date or a date and time) stays a datatype property.

## Rejected

- **Declare it as both kinds.** That is outside OWL 2 DL, and reasoners refuse the whole file.
- **`rdf:Property` alone.** OWL 2 DL needs every property declared as one of its three kinds.
- **Two properties, one for links and one for text.** People's data uses one address, `schema:location`, and shapes and code have to check that one.
- **`owl:Restriction` about an annotation property.** This is how rules about `rdfs:label` are kept. The file is then outside OWL 2 DL in every other tool.
- **Marking the ontology's object property with a note that text is fine too.** The OWL would still claim that every value is a thing.
- **Rules only in the SHACL file.** Shapes are always derived from the ontology, so a rule has to be in it.
