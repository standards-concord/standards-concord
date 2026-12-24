# Data as JSON

An app that keeps plain JSON can use an ontology without an RDF library. Every published version, the working draft and every fork has two files for it, beside the other formats:

| File | What it is |
| --- | --- |
| `/def/<ontology>/<version>.context.jsonld` | The JSON-LD context. It gives each plain name in the JSON its meaning. |
| `/def/<ontology>/<version>.schema.json` | A [JSON Schema](https://json-schema.org/draft/2020-12) that checks the same JSON in any language. |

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

- A property that can have only one value is written as that value. Any other property is always a list, even with one value in it.
- A link is the full address of a record, or the record itself, nested. Data sent to the full check has to hold every record it links to, because nothing is looked up on the web.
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
| Only these codes | `oneOf`, one `const` with a `title` for each code |
| Kinds of a class | `Any<Class>`: the record is checked by the rules of the type it says it has |
| Advice ("should" and "may") | The description only. It never fails data. |

## What it can't check

JSON Schema looks at one JSON value at a time. It can't check that a linked record exists or is of the right type, or add up what two places say about one record. A few datatypes and patterns have no equal in it either. The `$comment` at the top of each schema lists what that schema leaves out. Use it for a quick check while writing, and the SHACL shapes for the full one: paste the data on *Validate data*, or POST it to the version's address with `Content-Type: application/ld+json`. Concord never fetches a context, but it knows the one that belongs to the version you check against, so the document above works as it is.

The code is `packages/core/src/jsonSchema.ts` (the schema), `dataContext.ts` (the context) and `dataModel.ts` (what both are written from). `packages/core/test/jsonSchema.test.ts` checks the same documents with the schema and with the shapes.
