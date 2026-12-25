# Rules between fields

A restriction on a class is about one property at a time. Some rules are about two or more properties of the same record:

- **A comparison.** A loan's start date must be before its end date.
- **How many of several.** A contact has an email address or a phone number, or both.
- **A condition.** When the status is "closed", a closing date is needed.

Concord keeps these as **rules between fields** of a class (`fieldRules` in the view, `packages/core/src/fieldRules.ts`). Like other rules they can be a must, a "should" or a "may", carry [their own messages](profiles.md#messages-and-web-addresses), and hold only for data that follows a [profile](profiles.md).

## What can be said

| Kind | Says | SHACL |
| --- | --- | --- |
| `compare` | one value is before (less than), not after (not more than), the same as, or different from another | `sh:lessThan`, `sh:lessThanOrEquals`, `sh:equals`, `sh:disjoint` |
| `group` | at least one, exactly one or at most one of 2 to 10 properties is given | `sh:or`, `sh:xone` |
| `condition` | when a property is given, is not given, or has one of some values, another is needed, must not be given, or must have one of some values | `sh:or` of the opposite of the first part and the second part |

A property with several values:

- "Before" and "not after" compare every value with every value. "The same as" compares the two sets, so if one is given the other has to be. "Different from" means they share no value.
- Both of these go by how a value is written, as SHACL does: `1` and `1.0` aren't the same. Two properties whose datatypes have no written value in common (a decimal and a double) can't be compared this way.
- "When status is closed" holds as soon as one of its values is `closed`. "Must be X or Y" asks for a value, and that every value is one of them.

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

The reasoner reads them, so it finds a rule that contradicts another. OWL assumes that anything not said may still be true: a contact with neither email nor phone is not a contradiction to a reasoner. The shapes are what check that data gives it, as for every "at least one" restriction.

**OWL 2 DL can't compare two values.** A comparison is kept as an annotation on an axiom that claims nothing, exactly as a rule that only asks for web addresses is:

```turtle
v:Loan rdfs:subClassOf _:rule .
_:rule a owl:Restriction ; owl:onProperty v:start ; owl:allValuesFrom rdfs:Literal .
[] a owl:Axiom ; owl:annotatedSource v:Loan ; owl:annotatedProperty rdfs:subClassOf ; owl:annotatedTarget _:rule ;
    sh:lessThan v:end ; sh:message "A loan has to end after it starts."@en .
```

`sh:lessThan` and the others are declared annotation properties. The published OWL says nothing false of anyone's class, and reasoners ignore the comparison, so they don't notice two that contradict each other.

**Reading a file** recognises these patterns whoever wrote them, in any order, with `min 1`, `max 0` or `only owl:Nothing` in place of the forms above. Any other expression stays an expression, as before. Two rules that mean the same are written one way: "when A is given, B must not be" is "at most one of A and B", "when A is not given, B is needed" is "at least one of A and B", and "when A is not given, B must not be" is "when B is given, A is needed".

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

- **Data checks.** A comparison is a property shape on the class's node shape. A group or a condition is a node shape of its own (`ContactShape-atLeastOne-email-phone`), so that it has its own message and severity. Each has a `sh:message`: the rule's own, or the rule in words. `sh:description` always has the rule in words.
- **Words.** The app, the public pages, change requests and the shapes all say the same sentence: "Start date must be before end date". Advice says "should".
- **Edits.** `addFieldRule`, `removeFieldRule` and `updateFieldRule` (for messages). A class can't have the same rule twice at different strengths. To change a rule, remove it and add another in one change request; the app does this.
- **Refused edits**: comparing values that can't be compared (a date with a date and time, text with a number), values the property can't have, and a condition with the same property on both sides.
- **Renaming and removing.** A renamed property is renamed in the rule. A renamed code is kept beside its new name, as in lists of allowed codes. Removing a property removes the rules that name it. Removing a code takes it out of the rule, and is refused if it is the only one.
- **Versions.** Adding, removing or changing a must is major. Advice is minor and a message is a patch.
- **SHACL compact syntax** has comparisons. It has no way to write alternatives between properties, so groups and conditions are left out and a note at the top says which.
- **LinkML** says groups and conditions with its own `rules`, `any_of`, `exactly_one_of` and `none_of`, which its JSON Schema generator reads where it can. Comparisons, strengths and messages are kept in an annotation that Concord reads back.
- **The [JSON Schema](json-schema.md#what-each-rule-becomes)** checks groups and conditions. Comparisons and advice are in its descriptions.
- **Generated TypeScript and JavaScript** have the rules in comments. The classes read one property at a time and don't check records.

## Limits

- Only properties of the record itself. A rule can't look inside a linked record, follow a path, or count the values that meet a condition.
- The two parts of a condition are about different properties. "When type is refinance, another type is also needed" can't be said.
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
