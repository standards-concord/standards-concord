//! Test ontology
//!
//! A small ontology used in tests.
//!
//! Rust types for data written as JSON, made by Concord. Do not edit: download it again instead.
//!
//! Cargo.toml needs these two lines. The feature reads numbers with a fraction exactly as they were written.
//!
//! ```toml
//! serde = { version = "1", features = ["derive"] }
//! serde_json = { version = "1", features = ["float_roundtrip"] }
//! ```
//!
//! Read a record with `serde_json::from_str`, or a document with several with `concord::Graph`. `check()` then lists
//! what is wrong with it, with rules that data must follow told apart from advice. It cannot look up a record that is
//! given by its address, and the types of a record that is not written in place are not known.

#![allow(clippy::all, dead_code, non_camel_case_types, non_upper_case_globals, unused_imports, unused_macros, unused_parens, unused_variables)]

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

/// The address of the JSON-LD context that says what the names in the data mean.
pub const CONTEXT: &str = "https://hub.example/def/test/1.0.0.context.jsonld";

/// The addresses of the classes.
pub mod classes {
    pub const AGENT: &str = "https://example.org/test#Agent";
    pub const EMPLOYEE: &str = "https://example.org/test#Employee";
    pub const ORGANISATION: &str = "https://example.org/test#Organisation";
    pub const PERSON: &str = "https://example.org/test#Person";
    pub const PLACE: &str = "https://example.org/test#Place";
}

/// The addresses of the properties.
pub mod properties {
    pub const AGE: &str = "https://example.org/test#age";
    pub const KNOWS: &str = "https://example.org/test#knows";
    pub const NAME: &str = "https://example.org/test#name";
    pub const WORKS_FOR: &str = "https://example.org/test#worksFor";
}



/// An entity that can act.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Agent {
    /// The record's address, or its "_:" label in this document.
    #[serde(rename = "@id", default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// The names of the record's classes.
    #[serde(rename = "@type", with = "concord::one_or_many_names")]
    pub types: Vec<String>,
    /// The name of an agent.
    #[serde(rename = "name", default, skip_serializing_if = "Vec::is_empty", deserialize_with = "concord::one_or_many")]
    pub name: Vec<String>,
    /// Everything else that the record says, kept as it was.
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

impl Agent {
    /// The name of the class in the data.
    pub const NAME: &'static str = "Agent";
    /// The address of the class.
    pub const ADDRESS: &'static str = "https://example.org/test#Agent";

    /// A record with nothing filled in yet.
    pub fn new() -> Self {
        Self { id: None, types: vec![Self::NAME.to_owned()], name: Vec::new(), other: Map::new() }
    }

    /// What is wrong with the record. An empty list means that it follows every rule that this file can check.
    pub fn check(&self) -> Vec<concord::Problem> {
        let mut found = Vec::new();
        concord::Record::check_at(self, "", &mut found);
        found
    }
}

impl concord::Record for Agent {
    fn address(&self) -> Option<&str> {
        self.id.as_deref()
    }
    fn type_names(&self) -> &[String] {
        &self.types
    }
    fn check_at(&self, place: &str, found: &mut Vec<concord::Problem>) {
        concord::check_head(self.address(), &self.types, &self.other, Some(Self::NAME), place, found);
    }
}

/// An agent that is a human being.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Person {
    /// The record's address, or its "_:" label in this document.
    #[serde(rename = "@id", default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// The names of the record's classes.
    #[serde(rename = "@type", with = "concord::one_or_many_names")]
    pub types: Vec<String>,
    /// The age of a person in years.
    #[serde(rename = "age", default, skip_serializing_if = "Vec::is_empty", deserialize_with = "concord::one_or_many")]
    pub age: Vec<i64>,
    /// Relates a person to a person they know.
    #[serde(rename = "knows", default, skip_serializing_if = "Vec::is_empty", deserialize_with = "concord::one_or_many")]
    pub knows: Vec<concord::Link<AnyPerson>>,
    /// The name of an agent.
    #[serde(rename = "name", default, skip_serializing_if = "Vec::is_empty", deserialize_with = "concord::one_or_many")]
    pub name: Vec<String>,
    /// Relates a person to an organisation that employs them.
    #[serde(rename = "worksFor", default, skip_serializing_if = "Vec::is_empty", deserialize_with = "concord::one_or_many")]
    pub works_for: Vec<concord::Link<Organisation>>,
    /// Everything else that the record says, kept as it was.
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

impl Person {
    /// The name of the class in the data.
    pub const NAME: &'static str = "Person";
    /// The address of the class.
    pub const ADDRESS: &'static str = "https://example.org/test#Person";

    /// A record with nothing filled in yet.
    pub fn new() -> Self {
        Self { id: None, types: vec![Self::NAME.to_owned()], age: Vec::new(), knows: Vec::new(), name: Vec::new(), works_for: Vec::new(), other: Map::new() }
    }

    /// What is wrong with the record. An empty list means that it follows every rule that this file can check.
    pub fn check(&self) -> Vec<concord::Problem> {
        let mut found = Vec::new();
        concord::Record::check_at(self, "", &mut found);
        found
    }
}

impl concord::Record for Person {
    fn address(&self) -> Option<&str> {
        self.id.as_deref()
    }
    fn type_names(&self) -> &[String] {
        &self.types
    }
    fn check_at(&self, place: &str, found: &mut Vec<concord::Problem>) {
        concord::check_head(self.address(), &self.types, &self.other, Some(Self::NAME), place, found);
        {
            let at = format!("{place}/knows");
            for (i, v) in self.knows.iter().enumerate() {
                let at = format!("{at}/{i}");
                v.check_at(&at, false, found);
            }
        }
        {
            let at = format!("{place}/worksFor");
            for (i, v) in self.works_for.iter().enumerate() {
                let at = format!("{at}/{i}");
                v.check_at(&at, false, found);
            }
        }
    }
}

/// A person who is employed by an organisation.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Employee {
    /// The record's address, or its "_:" label in this document.
    #[serde(rename = "@id", default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// The names of the record's classes.
    #[serde(rename = "@type", with = "concord::one_or_many_names")]
    pub types: Vec<String>,
    /// The age of a person in years.
    #[serde(rename = "age", default, skip_serializing_if = "Vec::is_empty", deserialize_with = "concord::one_or_many")]
    pub age: Vec<i64>,
    /// Relates a person to a person they know.
    #[serde(rename = "knows", default, skip_serializing_if = "Vec::is_empty", deserialize_with = "concord::one_or_many")]
    pub knows: Vec<concord::Link<AnyPerson>>,
    /// The name of an agent.
    #[serde(rename = "name", default, skip_serializing_if = "Vec::is_empty", deserialize_with = "concord::one_or_many")]
    pub name: Vec<String>,
    /// Relates a person to an organisation that employs them.
    #[serde(rename = "worksFor", default, skip_serializing_if = "Vec::is_empty", deserialize_with = "concord::one_or_many")]
    pub works_for: Vec<concord::Link<Organisation>>,
    /// Everything else that the record says, kept as it was.
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

impl Employee {
    /// The name of the class in the data.
    pub const NAME: &'static str = "Employee";
    /// The address of the class.
    pub const ADDRESS: &'static str = "https://example.org/test#Employee";

    /// A record with nothing filled in yet.
    pub fn new() -> Self {
        Self { id: None, types: vec![Self::NAME.to_owned()], age: Vec::new(), knows: Vec::new(), name: Vec::new(), works_for: Vec::new(), other: Map::new() }
    }

    /// What is wrong with the record. An empty list means that it follows every rule that this file can check.
    pub fn check(&self) -> Vec<concord::Problem> {
        let mut found = Vec::new();
        concord::Record::check_at(self, "", &mut found);
        found
    }
}

impl concord::Record for Employee {
    fn address(&self) -> Option<&str> {
        self.id.as_deref()
    }
    fn type_names(&self) -> &[String] {
        &self.types
    }
    fn check_at(&self, place: &str, found: &mut Vec<concord::Problem>) {
        concord::check_head(self.address(), &self.types, &self.other, Some(Self::NAME), place, found);
        {
            let at = format!("{place}/knows");
            for (i, v) in self.knows.iter().enumerate() {
                let at = format!("{at}/{i}");
                v.check_at(&at, false, found);
            }
        }
        {
            let at = format!("{place}/worksFor");
            for (i, v) in self.works_for.iter().enumerate() {
                let at = format!("{at}/{i}");
                v.check_at(&at, false, found);
            }
        }
    }
}

/// An agent that is a group of people.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Organisation {
    /// The record's address, or its "_:" label in this document.
    #[serde(rename = "@id", default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// The names of the record's classes.
    #[serde(rename = "@type", with = "concord::one_or_many_names")]
    pub types: Vec<String>,
    /// The name of an agent.
    #[serde(rename = "name", default, skip_serializing_if = "Vec::is_empty", deserialize_with = "concord::one_or_many")]
    pub name: Vec<String>,
    /// Everything else that the record says, kept as it was.
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

impl Organisation {
    /// The name of the class in the data.
    pub const NAME: &'static str = "Organisation";
    /// The address of the class.
    pub const ADDRESS: &'static str = "https://example.org/test#Organisation";

    /// A record with nothing filled in yet.
    pub fn new() -> Self {
        Self { id: None, types: vec![Self::NAME.to_owned()], name: Vec::new(), other: Map::new() }
    }

    /// What is wrong with the record. An empty list means that it follows every rule that this file can check.
    pub fn check(&self) -> Vec<concord::Problem> {
        let mut found = Vec::new();
        concord::Record::check_at(self, "", &mut found);
        found
    }
}

impl concord::Record for Organisation {
    fn address(&self) -> Option<&str> {
        self.id.as_deref()
    }
    fn type_names(&self) -> &[String] {
        &self.types
    }
    fn check_at(&self, place: &str, found: &mut Vec<concord::Problem>) {
        concord::check_head(self.address(), &self.types, &self.other, Some(Self::NAME), place, found);
    }
}

/// A location in space.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Place {
    /// The record's address, or its "_:" label in this document.
    #[serde(rename = "@id", default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// The names of the record's classes.
    #[serde(rename = "@type", with = "concord::one_or_many_names")]
    pub types: Vec<String>,
    /// Everything else that the record says, kept as it was.
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

impl Place {
    /// The name of the class in the data.
    pub const NAME: &'static str = "Place";
    /// The address of the class.
    pub const ADDRESS: &'static str = "https://example.org/test#Place";

    /// A record with nothing filled in yet.
    pub fn new() -> Self {
        Self { id: None, types: vec![Self::NAME.to_owned()], other: Map::new() }
    }

    /// What is wrong with the record. An empty list means that it follows every rule that this file can check.
    pub fn check(&self) -> Vec<concord::Problem> {
        let mut found = Vec::new();
        concord::Record::check_at(self, "", &mut found);
        found
    }
}

impl concord::Record for Place {
    fn address(&self) -> Option<&str> {
        self.id.as_deref()
    }
    fn type_names(&self) -> &[String] {
        &self.types
    }
    fn check_at(&self, place: &str, found: &mut Vec<concord::Problem>) {
        concord::check_head(self.address(), &self.types, &self.other, Some(Self::NAME), place, found);
    }
}

any_of! {
    /// A record of the class “person”, or of a kind of it.
    AnyPerson, Some(&[]), [Person "Person", Employee "Employee"]
}

any_of! {
    /// A record of any class.
    AnyRecord, None, [Agent "Agent", Person "Person", Employee "Employee", Organisation "Organisation", Place "Place"]
}

static CLASSES: &[concord::Class] = &[
    concord::Class { name: "Agent", address: "https://example.org/test#Agent", kinds: &["Employee", "Organisation", "Person"] },
    concord::Class { name: "Person", address: "https://example.org/test#Person", kinds: &["Employee"] },
    concord::Class { name: "Employee", address: "https://example.org/test#Employee", kinds: &[] },
    concord::Class { name: "Organisation", address: "https://example.org/test#Organisation", kinds: &[] },
    concord::Class { name: "Place", address: "https://example.org/test#Place", kinds: &[] },
];
/// Every name that a property has in the data, and the addresses of those properties, which have to go by their names.
static PROPERTY_NAMES: &[&str] = &["age", "knows", "name", "worksFor"];
static NAMED_ADDRESSES: &[&str] = &["https://example.org/test#age", "https://example.org/test#knows", "https://example.org/test#name", "https://example.org/test#worksFor"];

/// The patterns that text has to match, as steps for `concord::matches`.
mod patterns {
    use super::concord::Step::{self, *};

    pub static ADDRESS: &[Step] = &[Start, Fork(2, 9), One(&[(95, 95)]), One(&[(58, 58)]), One(&[(0, 8), (14, 31), (33, 159), (161, 5759), (5761, 8191), (8203, 8231), (8234, 8238), (8240, 8286), (8288, 12287), (12289, 65278), (65280, 1114111)]), Fork(6, 8), One(&[(0, 8), (14, 31), (33, 159), (161, 5759), (5761, 8191), (8203, 8231), (8234, 8238), (8240, 8286), (8288, 12287), (12289, 65278), (65280, 1114111)]), Go(5), Go(17), One(&[(65, 90), (97, 122)]), Fork(11, 13), One(&[(43, 43), (45, 46), (48, 57), (65, 90), (97, 122)]), Go(10), One(&[(58, 58)]), Fork(15, 17), Not(&[(9, 13), (32, 32), (34, 34), (60, 60), (62, 62), (92, 92), (94, 94), (96, 96), (123, 125), (160, 160), (5760, 5760), (8192, 8202), (8232, 8233), (8239, 8239), (8287, 8287), (12288, 12288), (65279, 65279)]), Go(14), End, Done];
    pub static WEB_ADDRESS: &[Step] = &[Start, One(&[(65, 90), (97, 122)]), Fork(3, 5), One(&[(43, 43), (45, 46), (48, 57), (65, 90), (97, 122)]), Go(2), One(&[(58, 58)]), Fork(7, 9), Not(&[(9, 13), (32, 32), (34, 34), (60, 60), (62, 62), (92, 92), (94, 94), (96, 96), (123, 125), (160, 160), (5760, 5760), (8192, 8202), (8232, 8233), (8239, 8239), (8287, 8287), (12288, 12288), (65279, 65279)]), Go(6), End, Done];
}

