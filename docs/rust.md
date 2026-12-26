# Rust types

A program in Rust can read, write and check data that follows an ontology, with no JavaScript and no RDF library. Every published version, the working draft and every fork has one file for it, beside the other formats: `/def/<ontology>/<version>.rs`. It is on the Source page under *More formats*, on the public page, in each release, and in the MCP tool `get_ontology`.

The file is for the JSON that the version's own JSON-LD context gives, which is the JSON that its [JSON Schema](json-schema.md) checks. So a record written by the Rust types, by the TypeScript classes or by hand means the same thing.

## Use it

Save the file as a module of your program, such as `src/volunteering.rs`. The name of a module can't have dots or dashes, so the file's own name (`volunteering-1.0.0.rs`) won't do. It needs two crates and nothing else, and Rust 1.82 or later:

```toml
serde = { version = "1", features = ["derive"] }
serde_json = { version = "1", features = ["float_roundtrip"] }
```

The feature `float_roundtrip` makes `serde_json` read a number with a fraction exactly as it was written. Without it the last digit can change.

In a large ontology, records can hold each other in chains that are longer than Rust follows by itself (error E0320 or E0275). The top of the file then gives one line, `#![recursion_limit = "512"]`, for the start of your `main.rs` or `lib.rs`. A file for a thousand classes takes about a minute to compile.

```rust
mod volunteering;
use volunteering::{concord::Level, VolunteeringOpportunity};

let record: VolunteeringOpportunity = serde_json::from_str(text)?;
for problem in record.check() {
    if problem.level == Level::Must {
        eprintln!("{}: {}", problem.place, problem.message);
    }
}
let text = serde_json::to_string(&record)?;
```

`VolunteeringOpportunity::new(…)` takes what every record of the class has to have, and leaves the rest empty. `AnyRecord` reads a record of any class by its `@type`, and `concord::Graph<AnyRecord>` a document with several records in `@graph`. `CONTEXT` is the address to put in `"@context"`.

## What is in the file

| In the ontology | In Rust |
| --- | --- |
| A class | A struct with the definition as its documentation, and the constants `NAME` and `ADDRESS` |
| A class that has kinds, as the target of a link | An enum `Any<Class>` with one entry for each kind. The `@type` in the data says which |
| A code list | An enum with one entry for each code, in the list's order. A code that the file does not know is kept in `Other` |
| Exactly one value | The value itself |
| At most one value | `Option` |
| Any other number of values | `Vec`. One value on its own is read too, and always written as a list |
| A link | `Link<T>`: an address, or the record in place |
| A link or text | `LinkOrText`, where each value says which it is |
| A whole number | `i64`, or `u64` for `xsd:unsignedLong` |
| A decimal, a date, a time or a duration | `String`, as in the JSON. A decimal as `f64` would lose digits |
| A floating point number, true or false | `f64`, `bool` |
| Text in a language | `LangText` |
| The addresses of classes and properties | Constants in `classes` and `properties` |

A field has the name of the property in Rust's own style (`startDateTime` is `start_date_time`), with `_` after a name that Rust keeps for itself. Everything else that a record says is in `other` and is written out again, so nothing is dropped by reading and writing. One thing can change: `serde_json` reads a number of more than about 17 digits, where the file doesn't know it as a whole number, as the nearest `f64`.

## Reading and checking

Reading fails where the JSON has the wrong shape: a value that has to be there is missing, or is text where a number belongs. A whole number that is too big for its type also fails, and is never rounded. A whole number has to be written without a fraction, so `4.0` fails where the JSON Schema takes it.

`check()` finds the rest, in the record and in every record inside it: bounds, lengths, patterns, counts, the codes and values that a rule allows, linked records of the wrong class, rules between properties and about the values of a linked record written in place, the types that a record has to state, and names that JSON-LD would drop. Each problem has a place (`/hasRole/0/title`), a message, which is the rule's own where it has one, and a level: `Must`, `Should` or `May`. Only a `Must` means that the data does not follow the model.

It agrees with the JSON Schema, and goes further in three things: it compares one property with another, it checks a record inside another by the rules of every type it has, and it lists the advice that data does not follow.

It can't check that a linked record exists or what an address is the address of, or add up what two places say about one record. A pattern with `\w`, `\i` or `\c` is left out, because the file has no table of every script's letters. The documentation of each struct lists the rules of the ontology that its `check()` leaves out. The [SHACL shapes](json-schema.md#what-it-cant-check) are the full check.

## Why it is made this way

- **One file, not a crate.** There is nothing to publish or to trust but the file, and it can be committed beside the code that uses it.
- **`check()` apart from reading.** Data that breaks a rule can still be read, shown and mended.
- **A small pattern matcher in the file.** `serde` has no patterns, and the `regex` crate would be a third dependency. Concord turns each pattern into a list of steps, and forty lines of Rust walk them in time that grows only with the length of the text.
- **Data from strangers can be checked.** Reading stops at 128 levels of records inside records, which is `serde_json`'s own limit. A record that states several types is checked once for each, however deep it is. A very large document still takes time and memory, so limit the size of what you accept.
- **Text from the ontology can't become code.** Names keep to letters, digits and underscores, strings are escaped, and definitions are only ever comments.

## Proof

`pnpm --filter @concord/core rust-proof` writes the types of the example ontologies, compiles them with the local `cargo` and warnings as errors, and gives thousands of records, good and bad, to both `check()` and the JSON Schema: one for each value to try of each property, with nothing else wrong in it, and random ones. They have to agree, and each record has to come out as it went in. The shapes also check a sample of the records in which two properties are compared, as the schema can't. Where only Rust refuses a record, the SHACL shapes have to refuse it too. It needs `cargo` and crates.io, so it is for developers and does not run in CI. Run it after a change to the code below. `packages/core/test/rust.test.ts` keeps a golden file and runs in CI.

The code is `packages/core/src/rust.ts` (the types and checks), `rustSupport.ts` (the part that is the same in every file) and `rustPattern.ts` (patterns).
