# Rules between fields

A restriction on a class is about one property at a time. Some rules are about two or more properties of the same record:

- **A comparison.** A loan's start date must be before its end date.
- **How many of several.** A contact has an email address or a phone number, or both.
- **A condition.** When the status is "closed", a closing date is needed.

Two more are about one record in the same way, though not about two properties:

- **Values that go together.** When a list of facets includes "refinance", it also has to include a cash-out status.
- **Types.** A record of an income credential also has to say that it is a verifiable credential.

And two are about [a record that this one links to](#a-value-of-a-linked-record):

- **A comparison over a link.** The appraisal's completion date must be before the closing date.
- **A value of a linked record.** The application's status must be approved.

Concord keeps these as **rules between fields** of a class (`fieldRules` in the view, `packages/core/src/fieldRules.ts`). Like other rules they can be a must, a "should" or a "may", carry [their own messages](profiles.md#messages-and-web-addresses), and hold only for data that follows a [profile](profiles.md).

## What can be said

| Kind | Says | SHACL |
| --- | --- | --- |
| `compare` | one value is before (less than), not after (not more than), the same as, or different from another | `sh:lessThan`, `sh:lessThanOrEquals`, `sh:equals`, `sh:disjoint` |
| `group` | at least one, exactly one or at most one of 2 to 10 properties is given | `sh:or`, `sh:xone` |
| `condition` | when a property is given, is not given, or has one of some values, another is needed, must not be given, must have one of some values, or must include, or not include, one of some values | `sh:or` of the opposite of the first part and the second part |
| `types` | a record states all of 1 to 10 types, or none of them | `sh:hasValue`, or `sh:not`, on `rdf:type` |
| `compare` with a `link` | the same comparisons, of a value of each linked record with a value of this one | the same, on the path `( link property )` |
| `linked` | each value that the linked records have for a property is one of 1 to 200 values | `sh:in` on the path `( link property )` |

A property with several values:

- "Before" and "not after" compare every value with every value. "The same as" compares the two sets, so if one is given the other has to be. "Different from" means they share no value.
- Both of these go by how a value is written, as SHACL does: `1` and `1.0` aren't the same. Two properties whose datatypes have no written value in common (a decimal and a double) can't be compared this way.
- "When status is closed" holds as soon as one of its values is `closed`. "Must be X or Y" asks for a value, and that every value is one of them.
- "Must include X or Y" asks that at least one value is one of them, whatever the others are. "Must not include X or Y" asks that no value is.

### Values that go together

Both parts of a condition can be about the same property when the first is "has one of these values" and the second is "includes" or "does not include" others:

```json
{ "kind": "condition",
  "when": { "property": "v:facet", "is": "oneOf", "values": ["v:refinance"] },
  "then": { "property": "v:facet", "is": "includes", "values": ["v:cashOut", "v:limitedCashOut", "v:noCashOut"] } }
```

It reads "When facet includes refinance, it must also include cash-out, limited cash-out or no cash-out". With `"is": "excludes"` and one value on each side it reads "Facet must not include both refinance and purchase". The two parts can't name the same value. For a property that holds at most one value, Concord warns that the rule has nothing to do.

To ask for a cash-out status only when refinancing, add the rule the other way round as well: "When facet includes cash-out, limited cash-out or no cash-out, it must also include refinance". To allow at most one of them, use [how many values come from some codes](rules-about-values.md#how-many-values-come-from-one-code-list).

### The types a record states

```json
{ "kind": "types", "is": "includes", "types": ["cred:VerifiableCredential"] }
```

"A record must also state the type verifiable credential" asks that the data itself names the type. A type that only follows from another, because one class is a subclass of the other, doesn't count, as many programs read the data without the ontology. `"is": "excludes"` asks that a record names none of the types. Each type has to be a class of the ontology, so a class of another vocabulary has to be reused first. A class can't forbid its own type, or ask for one it is disjoint with. It also can't ask for a type that another of its musts forbids, or the other way round. When the other must is a broader class's, both can be added, because each class may be right by itself, and [lint](lint-rules.md) reports the narrower class (`rule-types-contradict`).

Renaming a class that a rule about types names is a minor change, as every rename is. A rule that names a renamed class or property asks for the new one from then on, so data that states only the old type has to be updated. The old address says what replaced it.

### A value of a linked record

```json
{ "kind": "compare", "link": "v:appraisal", "property": "v:completedOn", "compare": "lessThan", "other": "v:closingOn" }
{ "kind": "linked", "link": "v:application", "property": "v:status", "values": ["v:approved"] }
```

The first reads "The appraisal's completion date must be before closing date", and the second "The application's status must be approved". `link` is an object property of the record that has the rule. `property` belongs to the record at its other end, and `other` to the record that has the rule. A rule follows one link only.

- **A linked record that isn't in the data breaks nothing.** Data often names a record by its address and describes it somewhere else, and a rule can't judge what it can't see. The same goes for a linked record that doesn't give the value, and for no link at all. To insist on them, ask for the link with a rule of this class, and for the value with a rule of the other class.
- **Several linked records are all checked.** "Before", "not after" and "different from" hold for every value of every one. "Must be approved" holds for every status of every application. "The same as" compares all their values together with all the values here, so if the linked records give a value, this record has to give the same.
- **The linked record's value comes first.** SHACL compares what is at the end of a path with a property of the record itself, and has no "greater than". So "the appraisal is completed before the closing date" can be said here, and "the application date is before the appraisal's completion date" can't. Say the second one as a rule of the appraisal, if that has a link back: "The purchase's application date must be before completion date". (`sh:not` around the opposite comparison would let a record with several values pass as soon as one pair is right, and an inverse path would also read the dates of every other purchase with the same appraisal. Both would be wrong without saying so.)
- **The link can't be a property that takes text as well**, and a property that takes links or text can't be asked for one of some values.

Values in a condition are codes or other individuals for a property that links to things. For other properties they are text, numbers, dates or yes/no, read by the property's datatype: `5` and `5.0` are the same number. Text in a language ("closed"@en) isn't recognised, so give the property the datatype `xsd:string`, or better, a code list.

## Design: OWL where OWL can say it, an annotation where it can't

**Groups and conditions are true OWL 2 DL**, so they are ordinary anonymous superclasses, held where any other rule is held: on the class, or on a [rule class](profiles.md#design-a-rule-class) for advice and for a profile's rules about borrowed classes. "Given" is `p some owl:Thing` (or `rdfs:Literal`), and "not given" is its complement:

```turtle
# At least one of email and phone
v:Contact rdfs:subClassOf [ a owl:Class ; owl:unionOf ( _:hasEmail _:hasPhone ) ] .
_:hasEmail a owl:Restriction ; owl:onProperty v:email ; owl:someValuesFrom rdfs:Literal .
_:hasPhone a owl:Restriction ; owl:onProperty v:phone ; owl:someValuesFrom rdfs:Literal .

# When status is closed, a closing date is needed: status isn't closed, or there is a closing date
v:Case rdfs:subClassOf [ a owl:Class ; owl:unionOf (
    [ a owl:Class ; owl:complementOf [ a owl:Restriction ; owl:onProperty v:status ; owl:hasValue v:closed ] ]
    [ a owl:Restriction ; owl:onProperty v:closedOn ; owl:someValuesFrom rdfs:Literal ] ) ] .
```

| Rule | OWL |
| --- | --- |
| at least one of A, B | (A given) or (B given) |
| exactly one of A, B | ((A given) and (B not given)) or ((B given) and (A not given)) |
| at most one of A, B | (A not given) or (B not given). With three or more, each part is "all the others not given" |
| when P then Q | (not P) or Q |
| P is one of V | `p some {V}`, or `p value v` for one value |
| Q must be one of V | (`q some {V}`) and (`q only {V}`) |
| Q must include one of V | `q some {V}`, or `q value v` for one value |
| Q must not include any of V | not (`q some {V}`) |

The reasoner reads them, so it finds a rule that contradicts another. OWL assumes that anything not said may still be true: a contact with neither email nor phone is not a contradiction to a reasoner. The shapes are what check that data gives it, as for every "at least one" restriction.

**OWL 2 DL can't compare two values.** A comparison is kept as an annotation on an axiom that claims nothing, exactly as a rule that only asks for web addresses is:

```turtle
v:Loan rdfs:subClassOf _:rule .
_:rule a owl:Restriction ; owl:onProperty v:start ; owl:allValuesFrom rdfs:Literal .
[] a owl:Axiom ; owl:annotatedSource v:Loan ; owl:annotatedProperty rdfs:subClassOf ; owl:annotatedTarget _:rule ;
    sh:lessThan v:end ; sh:message "A loan has to end after it starts."@en .
```

`sh:lessThan` and the others are declared annotation properties. The published OWL says nothing false of anyone's class, and reasoners ignore the comparison, so they don't notice two that contradict each other.

**Reading a file** recognises these patterns whoever wrote them, in any order, with `min 1`, `max 0` or `only owl:Nothing` in place of the forms above. Any other expression stays an expression, as before. Two rules that mean the same are written one way: "when A is given, B must not be" is "at most one of A and B", "when A is not given, B is needed" is "at least one of A and B", "when A is not given, B must not be" is "when B is given, A is needed", and "when A is x, B must not include y" is the same as "when B is y, A must not include x". When the way it is kept isn't the way it was asked for, the form shows both before the change is proposed.

**A comparison over a link** is on the same kind of axiom, about the link. `sh:path` names the property of the linked record. It is one address, not the list that a SHACL path is, because OWL 2 DL has no place for a list in an annotation:

```turtle
v:Purchase rdfs:subClassOf _:rule .
_:rule a owl:Restriction ; owl:onProperty v:appraisal ; owl:allValuesFrom owl:Thing .
[] a owl:Axiom ; owl:annotatedSource v:Purchase ; owl:annotatedProperty rdfs:subClassOf ; owl:annotatedTarget _:rule ;
    sh:path v:completedOn ; sh:lessThan v:closingOn .
```

**A value of a linked record is true OWL 2 DL**: `application only (status only {approved})`. The reasoner reads it. Concord reads a file that has this expression as this rule.

**What types a record states is a check on data, and claims nothing in OWL.** OWL has no way to say it. To OWL a record that is an income credential *is* a credential as soon as the one class is a subclass of the other, whether or not the data says so, and `rdf:type` can't be a property in a class expression. So the rule doesn't add a superclass, and doesn't pretend to. It is a SHACL shape on the class, held as an annotation:

```turtle
v:IncomeCredential sh:node [ sh:property [ sh:path rdf:type ; sh:hasValue cred:VerifiableCredential ] ] ,
    [ sh:property [ sh:path rdf:type ; sh:not [ sh:hasValue v:Draft ] ] ] .
```

The `sh:` terms are declared annotation properties, so the file stays OWL 2 DL. The shapes use `sh:hasValue` because it looks at the types as they are written. `sh:class` would follow subclasses. The reasoner doesn't see these rules, and its report says so.

## With a property whose values are in order

A rule can ask whether a property whose values are [kept in order](ordered-lists.md) is given, or whether one of its values is a certain one. It can't compare such a property with another.

## With a property that takes links or text

A rule can also name a property that takes [links or text](either-properties.md). To OWL that is an annotation property, and OWL 2 DL can't have one in a class expression. So a rule that names one is kept as a check on data, on the class itself:

```turtle
# At least one of location and phone
v:Visit sh:node [ sh:not [ sh:not [ sh:property [ sh:path v:location ; sh:minCount 1 ] ] ,
                                  [ sh:property [ sh:path v:phone ; sh:minCount 1 ] ] ] ] .
```

SHACL reads this as it stands. `sh:not` twice says "one of these", because SHACL's own `sh:or` takes a list, and OWL 2 DL has no place for one in an annotation. The derived shapes use `sh:or` as for any other rule. Strength and messages are on the node. The code is in `packages/core/src/eitherFieldRules.ts`.

- **Everything else is the same**: the words, the form, the data checks, versions, LinkML and the edits.
- **The reasoner doesn't see these rules**, and its report says so.
- **Values in a condition** are codes, or text with a datatype: `{ "property": "schema:location", "is": "oneOf", "values": ["online"], "datatype": "xsd:string" }`. One rule is about codes or about text, not both.
- **Before and after** need a number, a date or a time on both sides, so such a property can only be the same as another or different from it.
- **When a property changes its kind**, its rules move to the other way of writing them. If a rule couldn't hold any more (a comparison of dates, or a text value of a property that will only link), the change is refused and names the rule.

## Everywhere else

- **Data checks.** A comparison, or a rule about types, is a property shape on the class's node shape. A group or a condition is a node shape of its own (`ContactShape-atLeastOne-email-phone`), so that it has its own message and severity. Each has a `sh:message`: the rule's own, or the rule in words. `sh:description` always has the rule in words.
- **Before or less than.** The words follow the datatypes of the two properties. For a property without one, such as one of another vocabulary, they follow the datatypes that rules on classes here give it, if those agree. Otherwise the sentence says both.
- **Words.** The app, the public pages, change requests and the shapes all say the same sentence: "Start date must be before end date". Advice says "should".
- **Edits.** `addFieldRule`, `removeFieldRule` and `updateFieldRule` (for messages). A class can't have the same rule twice at different strengths. To change a rule, remove it and add another in one change request; the app does this.
- **Removing a class** takes it out of the rules about types, and is refused if it is the only type a rule names. A renamed class is renamed in the rule.
- **Refused edits**: comparing values that can't be compared (a date with a date and time, text with a number), values the property can't have, and a condition with the same property on both sides that isn't about which of its values go together. `5` and `05` are the same value, so they can't be on both sides.
- **Renaming and removing.** A renamed property is renamed in the rule. A renamed code is kept beside its new name, as in lists of allowed codes. Removing a property removes the rules that name it, as a link or as a property of the linked record too. Removing a code takes it out of the rule, and is refused if it is the only one.
- **Versions.** Adding, removing or changing a must is major. Advice is minor and a message is a patch.
- **SHACL compact syntax** has comparisons, types and values of linked records. "The same as" over a link needs an alternative, so it is left out in the same way as groups. The syntax has no way to write alternatives between properties, so groups and conditions are left out and a note at the top says which.
- **LinkML** says groups and conditions with its own `rules`, `any_of`, `exactly_one_of` and `none_of`, which its JSON Schema generator reads where it can. Comparisons, types, rules about linked records, strengths and messages are kept in an annotation that Concord reads back.
- **The [JSON Schema](json-schema.md#what-each-rule-becomes)** checks groups, conditions and types, and the values of a linked record that is written in place. Comparisons and advice are in its descriptions.
- **The [Rust types](rust.md)** check all of them, comparisons and advice too. They see a linked record only where it is written in place. One that is elsewhere in the same document, and linked by its address, is checked by SHACL and passed by Rust and the JSON Schema.
- **Generated TypeScript and JavaScript** have the rules in comments. The classes read one property at a time and don't check records.

## Limits

- Only properties of the record itself, and in a comparison or a rule about values, of a record one link away. A rule can't follow two links, go back along a link, or count the values that meet a condition. Groups and conditions can't look into a linked record.
- A comparison over a link can't put this record's value first. See [above](#a-value-of-a-linked-record).
- A condition about one property can't say that the list includes a value when it does *not* include another. "At least one of these codes" is [a rule about how many](rules-about-values.md#how-many-values-come-from-one-code-list).
- A rule about types can't say "at least one of these types", or "these types and no others". It also can't be a part of a condition.
- Another SHACL validator checks a record that states only a narrower type by the rules of the broader class only if it's given the class hierarchy. Concord's data check adds it.
- One property on each side. Several can be required with several rules.
- Only numbers, dates, dates with times, and times can be before or after each other. A time with a time zone can't always be put in order with one without, and then the check fails, as SHACL says.
- Concord doesn't read SHACL shapes as rules. It refuses a file of shapes on import, and `sh:lessThan` in someone's shapes graph stays there.

## Rejected

- **SHACL shapes embedded beside the OWL.** Two sources of truth, and shapes are always derived.
- **A vocabulary of our own for groups and conditions.** OWL can say them, so other tools and the reasoner can use them.
- **`max 0` for "not given".** OWL 2 DL forbids cardinalities on transitive properties. The complement is always allowed.
- **A list of properties in an annotation.** An RDF list isn't a valid annotation value in OWL 2 DL.
- **A comparison on the property** (`v:start sh:lessThan v:end`). It would hold for every class that uses the property, and couldn't be advice or carry a message.
- **SWRL rules or data range predicates for comparisons.** Few tools read them, and they aren't part of OWL 2 DL.
