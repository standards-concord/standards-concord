# Properties whose values are kept in order

The steps of a recipe, the authors of a paper and the stops of a bus come in an order. Plain RDF data can't say so: a record has several values for a property, and no value comes first. So Concord lets an editor tick **The order of its values matters** on a property. Data then gives the values in one list.

```turtle
r:pancakes v:steps ( r:mix r:rest r:fry ) .
```

```json
{ "@type": "Recipe", "steps": ["https://…/mix", "https://…/rest", "https://…/fry"] }
```

A list can hold a value more than once ("stir, bake, stir"), which plain values can't.

## Where to say it

- On the property's page in Browse, under Order.
- In the form for a new property that takes a link or text, and in the forms for a new attribute or relationship on the class diagram.
- With the operation `setOrdered { iri, ordered }`, or `ordered: true` when a property is added.
- In a file: import reads the mark below. A file whose property has the range `rdf:List` is read as ordered too, with a note that asks for the kind of value. One that also has another range, or that a rule is about, is left as it is, as both are said of the list there and not of the values in it.

It is said of the property, so it holds on every class. The address of a property has one meaning, a JSON-LD context gives it one shape, and code can then read it the same way on every record. Two classes that need it differently need two properties.

## How it is stored

```turtle
v:steps a owl:ObjectProperty ;
    rdfs:range v:Step ;
    linkml:list_elements_ordered true .
```

`linkml:list_elements_ordered` is LinkML's own term for exactly this. It is declared as an annotation property, so the file stays OWL 2 DL. `rdfs:range rdf:List` would not: OWL 2 DL keeps `rdf:List`, `rdf:first` and `rdf:rest` for its own syntax.

**The ontology speaks of the values in the list, not of the list.** The range of `steps` is Step, and "at least 2" means at least two places in the list. An empty list has no values.

## What changes

| Where | What it says |
|---|---|
| SHACL | Rules about values use the path `( v:steps [ sh:zeroOrMorePath rdf:rest ] rdf:first )`. A count above one counts the places in the list, as SHACL counts a repeated value once. One more rule asks for a single, complete list: every place has one value and one next place, and the list ends |
| JSON-LD context | `"@container": "@list"` |
| JSON Schema | An array, also when there can be only one value. `minItems` and `maxItems` count the places. No `uniqueItems`, as a value may repeat |
| TypeScript and JavaScript | A read-only array. Setting it writes a new list and removes the old one. Reading data that has no complete list throws an error that says so |
| Rust | A `Vec`, in which a value may repeat |
| LinkML | `list_elements_ordered: true` with `multivalued: true` |
| Validate data | The same checks, and a message that asks for one complete list when the values are given one by one |

## Rules

Rules about how many values there are, what they are, codes, advice and messages work as before, about the values in the list. [Rules between fields](rules-between-fields.md) can ask whether there are values, or whether one of them is a certain value. They can't compare an ordered property with another one, as SHACL compares whole values and here that is the list. For the same reason a rule can't follow an ordered link to another record, or ask a linked record for a value of an ordered property.

These are refused, with the reason in words:

- a characteristic, such as functional or symmetric
- a super-property, sub-property, inverse, equivalent or disjoint property, a property chain or a key
- facts about individuals in the ontology itself, as OWL can't hold the list

## Versions

Turning it on or off for a released property is major, as data written for one doesn't fit the other (`order-kept`, `order-dropped`). On a new property it is part of the addition. Asking for what is already so is refused, which also shows when two people propose the same change.

## Limits

- A reasoner that reads raw data sees the list as the property's value, and would take the list to be a Step. Concord opens the lists before it checks data against the ontology's logic. Other tools have to do the same, or use the shapes.
- A SPARQL query has to go through the list: `?recipe v:steps/rdf:rest*/rdf:first ?step`. Questions that Concord turns into queries do so. The path gives the values but not their order.
- Concord never turns existing data into lists, as only its owner knows the order.

## Rejected

- **For one class only.** One property would then be a list in some records and not in others, which neither a JSON-LD context nor a generated type can say.
- **A term of Concord's own, or JSON-LD's `@container`.** LinkML's term says it of the property. JSON-LD's is about how one file is written.
- **A number on each value** (`schema:position`). It works, and an ontology can still be modelled so, but the values then need records of their own.
