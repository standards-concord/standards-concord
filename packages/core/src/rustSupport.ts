/** The part of a generated Rust file that is the same in every one (rust.ts): what records, links and checks are made of. */
export const RUST_SUPPORT = String.raw`/// What the records are made of. This part is the same in every file that Concord writes.
pub mod concord {
    use serde::de::{DeserializeOwned, Error as _};
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use serde_json::{Map, Value};
    use std::cmp::Ordering;
    use std::collections::HashSet;
    use std::fmt;

    /// How strongly a rule is meant.
    #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
    pub enum Level {
        /// Data that breaks it does not follow the model.
        Must,
        /// Advice that data should follow.
        Should,
        /// A suggestion.
        May,
    }

    /// Something that a check found.
    #[derive(Clone, Debug, PartialEq, Eq, Hash)]
    pub struct Problem {
        pub level: Level,
        /// Where in the record, such as "/member/0/name". Empty for the record itself.
        pub place: String,
        pub message: String,
    }

    impl fmt::Display for Problem {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            let level = match self.level { Level::Must => "must", Level::Should => "should", Level::May => "may" };
            write!(f, "{level}: {}: {}", if self.place.is_empty() { "/" } else { &self.place }, self.message)
        }
    }

    /// What a check has found so far, and which records it has been through.
    #[derive(Default)]
    pub struct Findings {
        problems: Vec<Problem>,
        /// Each place with the class whose rules the record there was checked by. A record with several types is met once for each of them,
        /// and so is every record inside it.
        seen: HashSet<(String, &'static str)>,
    }

    impl Findings {
        pub fn add(&mut self, problem: Problem) {
            self.problems.push(problem);
        }
    }

    /// What is wrong with a record, with nothing said twice.
    pub(super) fn problems_of(records: &[impl Record], place: impl Fn(usize) -> String) -> Vec<Problem> {
        let mut found = Findings::default();
        for (i, r) in records.iter().enumerate() {
            r.check_at(&place(i), &mut found);
        }
        let mut said = HashSet::new();
        found.problems.retain(|p| said.insert(p.clone()));
        found.problems
    }

    /// A record of any class.
    pub trait Record: Serialize + DeserializeOwned {
        /// The record's address, if it has one.
        fn address(&self) -> Option<&str>;
        /// The names of its classes, or the addresses of classes that are not in this file.
        fn type_names(&self) -> &[String];
        /// Adds what is wrong with the record, which is at this place, to the list.
        fn check_at(&self, place: &str, found: &mut Findings);
    }

    /// A link to a record: its address, or the record itself in place.
    #[derive(Clone, Debug, PartialEq)]
    pub enum Link<T> {
        Address(String),
        Record(Box<T>),
    }

    impl<T> From<T> for Link<T> {
        fn from(record: T) -> Self {
            Link::Record(Box::new(record))
        }
    }

    impl<T: Record> Link<T> {
        /// The address of the linked record, if it has one.
        pub fn address(&self) -> Option<&str> {
            match self { Link::Address(a) => Some(a), Link::Record(r) => r.address() }
        }
        /// Whether the record has one of these types. An address alone does not say.
        pub(super) fn is(&self, types: &[&str]) -> Option<bool> {
            match self { Link::Address(_) => None, Link::Record(r) => Some(has_type(r.type_names(), types)) }
        }
        pub(super) fn check_at(&self, place: &str, named: bool, found: &mut Findings) {
            match self {
                Link::Address(a) => check_address(Some(a), place, named, found),
                Link::Record(r) => {
                    if named {
                        check_address(r.address(), place, true, found);
                    }
                    r.check_at(place, found);
                }
            }
        }
    }

    impl<T: Serialize> Serialize for Link<T> {
        fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
            match self { Link::Address(a) => s.serialize_str(a), Link::Record(r) => r.serialize(s) }
        }
    }

    impl<'de, T: DeserializeOwned> Deserialize<'de> for Link<T> {
        fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
            match Value::deserialize(d)? {
                Value::String(a) => Ok(Link::Address(a)),
                v => read(v).map(|r| Link::Record(Box::new(r))),
            }
        }
    }

    /// A value of a property that takes links or text. Each value says which it is: a link is an object with "@id".
    #[derive(Clone, Debug, PartialEq)]
    pub enum LinkOrText<T> {
        /// { "@id": "…" } and nothing more.
        Address(String),
        /// A record in place.
        Record(Box<T>),
        Text(String),
        Number(serde_json::Number),
        Flag(bool),
        /// A value with its datatype, such as a date, or text with its language.
        Literal(Literal),
    }

    /// A value with its datatype or its language beside it.
    #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct Literal {
        #[serde(rename = "@value")]
        pub value: Value,
        #[serde(rename = "@type", default, skip_serializing_if = "Option::is_none")]
        pub datatype: Option<String>,
        #[serde(rename = "@language", default, skip_serializing_if = "Option::is_none")]
        pub language: Option<String>,
    }

    /// Text and the language it is in.
    #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct LangText {
        #[serde(rename = "@value")]
        pub value: String,
        #[serde(rename = "@language")]
        pub language: String,
    }

    impl<T: Record> LinkOrText<T> {
        /// The address of the linked record, if this is a link and the record has one.
        pub fn address(&self) -> Option<&str> {
            match self { Self::Address(a) => Some(a), Self::Record(r) => r.address(), _ => None }
        }
        pub fn is_link(&self) -> bool {
            matches!(self, Self::Address(_) | Self::Record(_))
        }
        /// Text with no datatype or language beside it.
        pub fn text(&self) -> Option<&str> {
            match self { Self::Text(t) => Some(t), _ => None }
        }
        pub fn whole_number(&self) -> Option<i64> {
            match self { Self::Number(n) => n.as_i64(), _ => None }
        }
        pub fn flag(&self) -> Option<bool> {
            match self { Self::Flag(b) => Some(*b), _ => None }
        }
        /// The text and its language, where it has one.
        pub fn in_language(&self) -> Option<(&str, &str)> {
            match self {
                Self::Literal(Literal { value: Value::String(v), datatype: None, language: Some(l) }) => Some((v, l)),
                _ => None,
            }
        }
        /// The value, if it is written with this datatype.
        pub fn typed(&self, datatype: &str) -> Option<&Value> {
            match self {
                Self::Literal(l) if l.language.is_none() && l.datatype.as_deref() == Some(datatype) => Some(&l.value),
                _ => None,
            }
        }
        pub(super) fn is(&self, types: &[&str]) -> Option<bool> {
            match self { Self::Address(_) => None, Self::Record(r) => Some(has_type(r.type_names(), types)), _ => Some(false) }
        }
        pub(super) fn check_at(&self, place: &str, named: bool, found: &mut Findings) {
            match self {
                Self::Address(a) => check_address(Some(a), place, named, found),
                Self::Record(r) => {
                    if named {
                        check_address(r.address(), place, true, found);
                    }
                    r.check_at(place, found);
                }
                Self::Literal(l) => {
                    let plain = l.value.is_string() || l.value.is_number() || l.value.is_boolean();
                    check(plain, Level::Must, place, "\"@value\" has to be text, a number, true or false", found);
                    check(l.datatype.as_deref().is_none_or(is_web_address), Level::Must, place, "\"@type\" has to be the address of a datatype", found);
                }
                _ => {}
            }
        }
    }

    impl<T: Serialize> Serialize for LinkOrText<T> {
        fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
            match self {
                Self::Address(a) => s.collect_map([("@id", a)]),
                Self::Record(r) => r.serialize(s),
                Self::Text(t) => s.serialize_str(t),
                Self::Number(n) => n.serialize(s),
                Self::Flag(b) => s.serialize_bool(*b),
                Self::Literal(l) => l.serialize(s),
            }
        }
    }

    impl<'de, T: DeserializeOwned> Deserialize<'de> for LinkOrText<T> {
        fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
            match Value::deserialize(d)? {
                Value::String(t) => Ok(Self::Text(t)),
                Value::Number(n) => Ok(Self::Number(n)),
                Value::Bool(b) => Ok(Self::Flag(b)),
                Value::Object(o) if o.contains_key("@value") => read(Value::Object(o)).map(Self::Literal),
                Value::Object(o) => match o.get("@id") {
                    Some(Value::String(a)) if o.len() == 1 => Ok(Self::Address(a.clone())),
                    _ => read(Value::Object(o)).map(|r| Self::Record(Box::new(r))),
                },
                _ => Err(D::Error::custom("expected a link, text, a number, true or false")),
            }
        }
    }

    /// A record of a class that is not in this file, kept as it was.
    #[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
    pub struct Unknown {
        #[serde(rename = "@id", default, skip_serializing_if = "Option::is_none")]
        pub id: Option<String>,
        #[serde(rename = "@type", default, skip_serializing_if = "Vec::is_empty", with = "one_or_many_names")]
        pub types: Vec<String>,
        #[serde(flatten)]
        pub other: Map<String, Value>,
    }

    impl Record for Unknown {
        fn address(&self) -> Option<&str> {
            self.id.as_deref()
        }
        fn type_names(&self) -> &[String] {
            &self.types
        }
        fn check_at(&self, place: &str, found: &mut Findings) {
            check_head(self.address(), &self.types, &self.other, None, place, found);
        }
    }

    /// Several records in one document.
    #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct Graph<T> {
        #[serde(rename = "@context", default, skip_serializing_if = "Option::is_none")]
        pub context: Option<Value>,
        #[serde(rename = "@graph")]
        pub records: Vec<T>,
    }

    impl<T: Record> Graph<T> {
        /// What is wrong with the records. An empty list means that they follow every rule that this file can check.
        pub fn check(&self) -> Vec<Problem> {
            problems_of(&self.records, |i| format!("/@graph/{i}"))
        }
    }

    /* ---- reading and writing ---- */

    /// A class: its name in the data, its address, and the names of the classes that are kinds of it.
    pub(super) struct Class {
        pub name: &'static str,
        pub address: &'static str,
        pub kinds: &'static [&'static str],
    }

    pub(super) fn read<T: DeserializeOwned, E: serde::de::Error>(v: Value) -> Result<T, E> {
        serde_json::from_value(v).map_err(E::custom)
    }

    /// A list, or one value on its own, which counts as a list of one.
    pub(super) fn one_or_many<'de, D: Deserializer<'de>, T: DeserializeOwned>(d: D) -> Result<Vec<T>, D::Error> {
        match Value::deserialize(d)? {
            Value::Null => Ok(Vec::new()),
            Value::Array(items) => items.into_iter().map(read).collect(),
            v => Ok(vec![read(v)?]),
        }
    }

    pub(super) mod one_or_many_names {
        use serde::{Deserializer, Serialize, Serializer};

        pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
            super::one_or_many(d)
        }
        pub fn serialize<S: Serializer>(names: &[String], s: S) -> Result<S::Ok, S::Error> {
            if let [name] = names { s.serialize_str(name) } else { names.serialize(s) }
        }
    }

    /// Those of these classes that a record is read as: each one it has, unless it also has a kind of it.
    pub(super) fn choose(types: &[&str], among: &[&'static str]) -> Vec<&'static str> {
        let chosen = |name: &&&'static str| types.contains(*name) && !super::CLASSES.iter().any(|c| c.name == **name && c.kinds.iter().any(|k| types.contains(k)));
        among.iter().filter(chosen).copied().collect()
    }

    pub(super) fn types_of(v: &Value) -> Vec<&str> {
        match v.get("@type") {
            Some(Value::String(t)) => vec![t],
            Some(Value::Array(ts)) => ts.iter().filter_map(Value::as_str).collect(),
            _ => Vec::new(),
        }
    }

    /// Checks a record that has several types by the rules of another of them.
    pub(super) fn check_as<T: Record>(record: &impl Serialize, class: &'static str, place: &str, found: &mut Findings) {
        if found.seen.contains(&(place.to_owned(), class)) {
            return;
        }
        match serde_json::to_value(record).and_then(serde_json::from_value::<T>) {
            Ok(r) => r.check_at(place, found),
            Err(e) => found.add(Problem { level: Level::Must, place: place.to_owned(), message: e.to_string() }),
        }
    }

    /* ---- checking ---- */

    pub(super) fn check(holds: bool, level: Level, place: &str, message: &str, found: &mut Findings) {
        if !holds {
            found.add(Problem { level, place: place.to_owned(), message: message.to_owned() });
        }
    }

    fn has_type(types: &[String], wanted: &[&str]) -> bool {
        types.iter().any(|t| wanted.contains(&t.as_str()))
    }

    pub(super) fn is_address(a: &str) -> bool {
        matches(a, super::patterns::ADDRESS)
    }
    pub(super) fn is_web_address(a: &str) -> bool {
        matches(a, super::patterns::WEB_ADDRESS)
    }

    fn check_address(a: Option<&str>, place: &str, named: bool, found: &mut Findings) {
        let good = a.is_some_and(if named { is_web_address } else { is_address });
        check(good, Level::Must, place, if named { "has to have a web address in full" } else { "has to have an address in full, or a \"_:\" label" }, found);
    }

    /// The address, the types and the names of a record. False for one that has been checked by the rules of this class already.
    pub(super) fn check_head(id: Option<&str>, types: &[String], other: &Map<String, Value>, class: Option<&'static str>, place: &str, found: &mut Findings) -> bool {
        if !found.seen.insert((place.to_owned(), class.unwrap_or_default())) {
            return false;
        }
        if id.is_some() {
            check_address(id, &format!("{place}/@id"), false, found);
        }
        let at = format!("{place}/@type");
        for t in types {
            let known = super::CLASSES.iter().any(|c| c.name == t) || (is_web_address(t) && !super::CLASSES.iter().any(|c| c.address == t));
            check(known, Level::Must, &at, &format!("{t:?} is not the name of a class here, or the address in full of any other class"), found);
        }
        if let Some(name) = class {
            let names: Vec<&str> = types.iter().map(String::as_str).collect();
            check(!choose(&names, &[name]).is_empty(), Level::Must, &at, &format!("has to be {name:?}, and not a kind of it that has rules of its own"), found);
        }
        for name in other.keys() {
            let known = name == "@context" || super::PROPERTY_NAMES.contains(&name.as_str()) || (is_web_address(name) && !super::NAMED_ADDRESSES.contains(&name.as_str()));
            check(known, Level::Must, place, &format!("{name:?} is not the name of a property here, so JSON-LD would drop it"), found);
        }
        true
    }

    /// Whether a record says that it has this type.
    pub(super) fn states(types: &[String], name: &str) -> bool {
        types.iter().any(|t| t == name)
    }

    pub(super) fn no_repeats<T: Serialize>(values: &[T]) -> bool {
        let mut seen = HashSet::new();
        values.iter().all(|v| serde_json::to_string(v).is_ok_and(|text| seen.insert(text)))
    }

    /// Whether the calendar has the day at the start of a date, or of a date and time.
    pub(super) fn day_exists(v: &str) -> bool {
        let mut parts = v.trim_start_matches('-').splitn(3, '-');
        let (Some(y), Some(m), Some(d)) = (parts.next(), parts.next(), parts.next()) else { return false };
        // The last four digits of a year say whether it is a leap year.
        let (y, m, d) = (y.get(y.len().saturating_sub(4)..), m.get(..2), d.get(..2));
        let number = |x: Option<&str>| x.and_then(|x| x.parse::<u32>().ok());
        let (Some(y), Some(m), Some(d)) = (number(y), number(m), number(d)) else { return false };
        let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
        let days = match m { 2 => if leap { 29 } else { 28 }, 4 | 6 | 9 | 11 => 30, _ => 31 };
        (1..=12).contains(&m) && (1..=days).contains(&d)
    }

    /// Compares two numbers by their digits, so that none are lost.
    pub(super) fn order(a: &str, b: &str) -> Ordering {
        fn parts(v: &str) -> (bool, &str, &str) {
            let (whole, fraction) = v.trim_start_matches(['+', '-']).split_once('.').unwrap_or((v.trim_start_matches(['+', '-']), ""));
            let (whole, fraction) = (whole.trim_start_matches('0'), fraction.trim_end_matches('0'));
            (v.starts_with('-') && !(whole.is_empty() && fraction.is_empty()), whole, fraction)
        }
        let ((below, aw, af), (b_below, bw, bf)) = (parts(a), parts(b));
        let size = aw.len().cmp(&bw.len()).then_with(|| aw.cmp(bw)).then_with(|| af.cmp(bf));
        match (below, b_below) {
            (false, true) => Ordering::Greater,
            (true, false) => Ordering::Less,
            (true, true) => size.reverse(),
            _ => size,
        }
    }

    /// Compares two dates, times, or dates with times. None where one has a time zone and the other has not, as nothing says which is first.
    pub(super) fn when(a: &str, b: &str) -> Option<Ordering> {
        /// Whole seconds, the digits of the rest, and whether it has a time zone.
        fn moment(v: &str) -> Option<(i128, &str, bool)> {
            // No number that is read here can be so large that counting its seconds overflows.
            let number = |x: &str| x.parse::<i64>().ok().map(i128::from);
            let (before, v) = match v.strip_prefix('-') { Some(v) => (true, v), None => (false, v) };
            let (date, time) = match v.split_once('T') {
                Some((d, t)) => (Some(d), Some(t)),
                None if v.contains(':') && v.find(':') == Some(2) => (None, Some(v)),
                None => (Some(v), None),
            };
            let mut seconds = 0;
            let (mut rest, mut zoned) = ("", false);
            if let Some(date) = date {
                let mut p = date.splitn(3, '-').map(number);
                let (mut y, m, d) = (p.next()??, p.next()??, p.next()??);
                if before {
                    y = -y;
                }
                // Days since the start of March in the year 0, when leap days come last.
                let (y, m) = if m > 2 { (y, m - 3) } else { (y - 1, m + 9) };
                seconds = (365 * y + y.div_euclid(4) - y.div_euclid(100) + y.div_euclid(400) + (153 * m + 2) / 5 + d - 1) * 86_400;
            }
            if let Some(time) = time {
                let end = time.find(['Z', '+', '-']).unwrap_or(time.len());
                let (clock, zone) = time.split_at(end);
                let mut p = clock.splitn(3, ':');
                let (h, m, s) = (p.next()?, p.next()?, p.next()?);
                let (s, fraction) = s.split_once('.').unwrap_or((s, ""));
                rest = fraction.trim_end_matches('0');
                seconds += number(h)? * 3600 + number(m)? * 60 + number(s)?;
                zoned = !zone.is_empty();
                if let Some((h, m)) = zone.get(1..).and_then(|z| z.split_once(':')) {
                    let ahead = number(h)? * 3600 + number(m)? * 60;
                    seconds -= if zone.starts_with('-') { -ahead } else { ahead };
                }
            }
            Some((seconds, rest, zoned))
        }
        let (a, b) = (moment(a)?, moment(b)?);
        (a.2 == b.2).then(|| a.cmp(&b))
    }

    /// Whether every value of one list is before every value of another. That is so when each is before the first of them.
    pub(super) fn all_before<V: AsRef<str>>(a: impl Iterator<Item = V>, b: impl Iterator<Item = V>, compare: impl Fn(&str, &str) -> Option<Ordering>, holds: fn(Ordering) -> bool) -> bool {
        let mut a = a.peekable();
        let mut b = b;
        let (true, Some(mut first)) = (a.peek().is_some(), b.next()) else { return true };
        for v in b {
            match compare(v.as_ref(), first.as_ref()) {
                None => return false,
                Some(Ordering::Less) => first = v,
                _ => {}
            }
        }
        a.all(|v| compare(v.as_ref(), first.as_ref()).is_some_and(holds))
    }

    /// Whether two lists have the same values. One with no address is the same as no other.
    pub(super) fn same_values(a: impl Iterator<Item = Option<String>>, b: impl Iterator<Item = Option<String>>) -> bool {
        let (a, b): (HashSet<_>, HashSet<_>) = (a.collect(), b.collect());
        !a.contains(&None) && a == b
    }

    pub(super) fn share_a_value(a: impl Iterator<Item = Option<String>>, mut b: impl Iterator<Item = Option<String>>) -> bool {
        let a: HashSet<_> = a.flatten().collect();
        b.any(|v| v.is_some_and(|v| a.contains(&v)))
    }

    /// One step of a pattern.
    pub(super) enum Step {
        /// One of these characters.
        One(&'static [(u32, u32)]),
        /// Any character but these.
        Not(&'static [(u32, u32)]),
        Fork(usize, usize),
        Go(usize),
        Start,
        End,
        Done,
    }

    /// Whether a pattern is found in a text, in time in proportion to its length.
    pub(super) fn matches(text: &str, steps: &[Step]) -> bool {
        let mut seen = vec![usize::MAX; steps.len()];
        let mut reached = Vec::new();
        let mut chars = text.chars();
        let mut at = 0;
        loop {
            let c = chars.next();
            let mut waiting = Vec::new();
            reached.push(0);
            while let Some(i) = reached.pop() {
                if std::mem::replace(&mut seen[i], at) == at {
                    continue;
                }
                match &steps[i] {
                    Step::Done => return true,
                    Step::Go(to) => reached.push(*to),
                    Step::Fork(a, b) => reached.extend([*b, *a]),
                    Step::Start if at == 0 => reached.push(i + 1),
                    Step::End if c.is_none() => reached.push(i + 1),
                    Step::Start | Step::End => {}
                    Step::One(ranges) => waiting.push((i, *ranges, true)),
                    Step::Not(ranges) => waiting.push((i, *ranges, false)),
                }
            }
            let Some(c) = c else { return false };
            let c = c as u32;
            reached.extend(waiting.into_iter().filter(|(_, ranges, wanted)| ranges.iter().any(|(a, b)| (*a..=*b).contains(&c)) == *wanted).map(|(i, ..)| i + 1));
            at += 1;
        }
    }
}
`;

/** Enums of records, by their "@type". Each class with kinds has one, and so do all the classes together. */
export const RUST_ANY = String.raw`macro_rules! any_of {
    ($(#[$doc:meta])* $name:ident, $others:expr, [$($class:ident $json:literal),*]) => {
        $(#[$doc])*
        #[derive(Clone, Debug, PartialEq)]
        pub enum $name {
            $($class(Box<$class>),)*
            /// A record of a class that is not in this file.
            Other(Box<concord::Unknown>),
        }

        impl $name {
            /// What is wrong with the record. An empty list means that it follows every rule that this file can check.
            pub fn check(&self) -> Vec<concord::Problem> {
                concord::problems_of(std::slice::from_ref(self), |_| String::new())
            }
        }

        $(impl From<$class> for $name {
            fn from(record: $class) -> Self {
                Self::$class(Box::new(record))
            }
        })*

        impl concord::Record for $name {
            fn address(&self) -> Option<&str> {
                match self { $(Self::$class(r) => r.address(),)* Self::Other(r) => r.address() }
            }
            fn type_names(&self) -> &[String] {
                match self { $(Self::$class(r) => r.type_names(),)* Self::Other(r) => r.type_names() }
            }
            fn check_at(&self, place: &str, found: &mut concord::Findings) {
                let read_as = match self {
                    $(Self::$class(r) => { r.check_at(place, found); $json })*
                    Self::Other(r) => {
                        r.check_at(place, found);
                        let others: Option<&[&str]> = $others;
                        let good = others.is_none_or(|others| r.types.iter().any(|t| others.contains(&t.as_str())));
                        concord::check(good, concord::Level::Must, place, "is not of the class that this link is for", found);
                        ""
                    }
                };
                let types: Vec<&str> = self.type_names().iter().map(String::as_str).collect();
                for name in concord::choose(&types, &[$($json),*]) {
                    match name {
                        _ if name == read_as => {}
                        $($json => concord::check_as::<$class>(self, $json, place, found),)*
                        _ => {}
                    }
                }
            }
        }

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                match self { $(Self::$class(r) => r.serialize(s),)* Self::Other(r) => r.serialize(s) }
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                let v = Value::deserialize(d)?;
                match concord::choose(&concord::types_of(&v), &[$($json),*]).first() {
                    $(Some(&$json) => concord::read(v).map(|r| Self::$class(Box::new(r))),)*
                    _ => concord::read(v).map(|r| Self::Other(Box::new(r))),
                }
            }
        }
    };
}
`;

/** Codes, as an enum that keeps any it doesn't know. */
export const RUST_CODES = String.raw`macro_rules! codes {
    ($(#[$doc:meta])* $name:ident, [$($(#[$about:meta])* $code:ident $address:literal),*]) => {
        $(#[$doc])*
        #[derive(Clone, Debug, PartialEq, Eq, Hash)]
        pub enum $name {
            $($(#[$about])* $code,)*
            /// A code that this file does not know, by its address.
            Other(String),
        }

        impl $name {
            /// The codes that this file knows, in the list's order.
            pub const ALL: &'static [Self] = &[$(Self::$code),*];

            /// The code's address.
            pub fn address(&self) -> &str {
                match self { $(Self::$code => $address,)* Self::Other(a) => a }
            }
        }

        impl From<&str> for $name {
            fn from(address: &str) -> Self {
                match address { $($address => Self::$code,)* a => Self::Other(a.to_owned()) }
            }
        }

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                s.serialize_str(self.address())
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                String::deserialize(d).map(|a| Self::from(a.as_str()))
            }
        }
    };
}
`;
