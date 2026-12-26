# Rules about the values themselves

A rule on a class can say how many values a property has and what kind of thing they are ([profiles.md](profiles.md#messages-and-web-addresses) covers messages and web addresses). This page is about four rules that look closer: how a web address looks, one exact value, how many values come from one code list, and properties as values.

## How a web address looks

"The address of the status list starts with https://." In the rule form, tick **Each value must have a web address** and choose how each address looks: it starts with certain text (one start on each line), or it matches a pattern.

```turtle
v:Entry rdfs:subClassOf _:rule .
_:rule a owl:Restriction ; owl:onProperty v:statusList ; owl:cardinality 1 .
[] a owl:Axiom ; owl:annotatedSource v:Entry ; owl:annotatedProperty rdfs:subClassOf ; owl:annotatedTarget _:rule ;
    sh:nodeKind sh:IRI ; sh:pattern "^https?://" .
```

- **OWL has no words for it**, so it is an annotation on the rule, as a message is. The rule stays true for a reasoner, and only the data check asks for more. The SHACL shape has the same `sh:pattern`.
- **It always comes with `sh:nodeKind sh:IRI`.** A thing with no address can't match a pattern, and to SHACL that is a different mistake with its own explanation. A `sh:pattern` without the other in an imported file is left alone and not shown as a rule.
- **The pattern is SHACL's**, found anywhere in the address unless `^` ties it to the start or `$` to the end. Up to ten starts of at most 200 characters are written as one pattern, and `^https?://` in an imported file is shown as "start with “http://” or “https://”". Its exact text is kept until someone changes the starts.
- **Not for text, and not for a property that takes links or text.** There the text would be held to the pattern too.
- **In an edit**, `addressPattern` is a field of a restriction and of `updateRestriction`'s `set`, where null takes it away. Setting it asks for a web address as well. `expect.addressPattern` refuses the edit if someone else changed it first.
- **Versions**: for a must, asking for it or changing it is major and dropping it is minor. For advice, all of these are minor.
- **LinkML** has no pattern for addresses, so the rule is kept in the `owl_rules` annotation. The JSON Schema checks it.

## One exact value

"Every record in the demo is flagged as made up." For a property that holds text, a number, a date or yes and no, choose **Always yes, or always no** or **One exact value** under "Its values are". In OWL it is `owl:hasValue`, with the property's own datatype, and in SHACL `sh:hasValue`.

It asks for that value to be among those given. To allow no other, add "Exactly 1" in the same form. Two rules that each ask for a value on the same property ask for both.

## How many values come from one code list

A property can take codes from several lists. `dcterms:type` on a loan application may hold its purpose, its occupancy and its kind of repayment. "Exactly one Purpose code, and at most one Occupancy code" is two rules. For each, choose a number, choose the code list (or some codes from it), and under **What the number counts** choose **Only the values that are one of these**.

```turtle
v:Application rdfs:subClassOf
    [ a owl:Restriction ; owl:onProperty dcterms:type ; owl:qualifiedCardinality 1 ;
      owl:onClass [ a owl:Class ; owl:oneOf ( v:buy v:build v:refinance ) ] ] .
```

```turtle
sh:property [ sh:path dcterms:type ; sh:qualifiedMinCount 1 ; sh:qualifiedMaxCount 1 ;
              sh:qualifiedValueShape [ sh:in ( v:buy v:build v:refinance ) ] ]
```

- **It is plain OWL 2 DL.** Reasoners read it, though they don't refuse two codes unless something says that the two are different.
- **Other values are left alone.** To limit them as well, add an "only" rule.
- **A whole list or a set of codes.** A rule about a list (`filler`) follows the list when codes are added. A rule about some codes (`oneOf`) stays as it is.
- **Not on a property that takes links or text**, and not with datatypes as the values.
- **LinkML** says it with `has_member` for a whole list, and keeps every rule in `owl_rules`. The JSON Schema uses `contains` with `minContains` and `maxContains`.

## Properties as values

Some data is about data: "which detail was checked" is the name, the birth date or the address, and each of these is a property of the ontology. An "only" rule can list properties as the values it allows. Choose **Some properties of this ontology** in the form, or put their addresses in `oneOf`.

OWL 2 DL allows one name for a property and for an individual, and reads the two apart by where they are used. The rule is `owl:oneOf` with the properties' addresses. They don't become codes: a term that is both a property and a code would have two labels, two histories and two places in Browse. So `reuseConcept` refuses a property and points here.

## Still not possible

- A condition within one property, such as "a cash-out code only if the purpose is a refinance", where both are values of `dcterms:type`. [Rules between fields](rules-between-fields.md) are about two properties. Give one of them a property of its own.
- A comparison across records, beyond [one link](rules-between-fields.md#a-value-of-a-linked-record), which needs SPARQL.
- A rule about `rdf:type`. The class already says that.
