# Data as JSON

An app that keeps plain JSON can use an ontology without an RDF library. Every published version, the working draft and every fork has two files for it, beside the other formats:

| File | What it is |
| --- | --- |
| `/def/<ontology>/<version>.context.jsonld` | The JSON-LD context. It gives each plain name in the JSON its meaning. |
| `/def/<ontology>/<version>.schema.json` | A [JSON Schema](https://json-schema.org/draft/2020-12) that checks the same JSON in any language. |

A program in Rust can use [types made for the same JSON](rust.md) instead.

Both are on the Source page under *More formats*, on the public page, in each release, and in the MCP tool `get_ontology`. A release published before they existed gets them when the server next refreshes its pages.

```json
{
  "@context": "https://<site>/def/volunteering/1.0.0.context.jsonld",
  "@id": "https://example.org/park-clean-up",
  "@type": "VolunteeringOpportunity",
  "title": ["Park clean-up"],
  "offeredBy": [{ "@id": "https://example.org/friends-of-the-park", "@type": "Organisation" }],
  "hasRole": [{ "@type": "Role", "title": ["Litter picker"] }]
}
```

## How the JSON is written

The names and the counts are those of the generated TypeScript classes, so all three agree.

- A property that can have only one value is written as that value. Any other property is always a list, even with one value in it. So is a property whose values are [kept in order](ordered-lists.md), whose list can hold a value twice.
- A link is the full address of a record, or the record itself, nested. On a property that takes [links or text](either-properties.md), text is text, so an address there is `{ "@id": "https://…" }`, and a value that is neither text, a whole number nor true or false has its datatype beside it: `{ "@value": "2026-12-24", "@type": "http://www.w3.org/2001/XMLSchema#date" }`. Data sent to the full check has to hold every record it links to, because nothing is looked up on the web.
- A code is the full address of the code. The schema lists the codes with their names.
- Whole numbers, floating point numbers and booleans are JSON values. A decimal is text, such as `"12.50"`, because JSON-LD reads a JSON number with a fraction as floating point and `xsd:decimal` data must stay exact.
- Dates, times and durations are text. Text in a language is `{ "@value": "Hello", "@language": "en" }`.
- Properties of other vocabularies are allowed under their full address. A plain name the ontology doesn't have is refused, because JSON-LD would drop it without a word.

The document is one record, or several in `@graph`. `#/$defs/<Class>` in the schema is the schema of one class.

## What each rule becomes

| Rule | In the schema |
| --- | --- |
| At least one value, exactly one value | `required`, `minItems`, `maxItems`, or a single value |
| Lowest and highest number | `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, or a `pattern` for a decimal |
| Length and pattern | `minLength`, `maxLength`, `pattern` |
| Only these codes | `oneOf`, one `const` with a `title` for each code, in [the order the editors chose](features.md) |
| The value it has to have | `const`, or a `pattern` that takes a decimal however it is written |
| A link or text | `anyOf`, one entry for each kind of value |
| [At least one](rules-between-fields.md) of several properties | `anyOf` of `required` |
| Exactly one of them | `oneOf` of `required` |
| At most one of them | `not` for each two of them |
| When one is given, another is needed | `dependentRequired`, or `if` and `then` where either is a list |
| Any other condition | `if` and `then`, with `contains` for what a list includes |
| Types a record has to state, or not | `contains` on `@type`, or `not` |
| Kinds of a class | `Any<Class>`: the record is checked by the rules of the type it says it has |
| [Values of a linked record](rules-between-fields.md#a-value-of-a-linked-record) | The property's values in a record that is written in place. An address passes, as it says nothing of the record |
| One value compared with another (before, the same as), in this record or a linked one | The description only, and the `$comment` at the top. JSON Schema can't compare two values |
| Advice ("should" and "may") | The description only. It never fails data. |

An empty list says the same as leaving the property out, in the schema as in RDF. A rule between properties can name one that nothing else says the class has. The schema and the context have a name for it, which the TypeScript classes don't.

## What it can't check

JSON Schema looks at one JSON value at a time. It can't check that a linked record exists or is of the right type, or add up what two places say about one record. A few datatypes and patterns have no equal in it either. A date is written without a time zone (`2026-12-24`, not `2026-12-24Z`), which is stricter than the shapes. A date with a time has to be on a day that the calendar has. The `$comment` at the top of each schema lists what that schema leaves out. Use it for a quick check while writing, and the SHACL shapes for the full one: paste the data on *Validate data*, or POST it to the version's address with `Content-Type: application/ld+json`. Concord never fetches a context, but it knows the one that belongs to the version you check against, so the document above works as it is.

The code is `packages/core/src/jsonSchema.ts` (the schema), `dataContext.ts` (the context) and `dataModel.ts` (what both are written from). `packages/core/test/jsonSchema.test.ts` checks the same documents with the schema and with the shapes, and `jsonSchemaRules.test.ts` does so with random records for each kind of rule between properties.
