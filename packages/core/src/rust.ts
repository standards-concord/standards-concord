/**
 * Rust types for data that follows the ontology: one file with a struct for each class and an enum for each code list,
 * for the JSON that the version's own JSON-LD context gives (dataContext.ts). Names, counts and types come from the data
 * model that the JSON Schema is written from, and `check()` asks for what the schema asks. See docs/rust.md.
 *
 * The parts that are the same in every file are in rustSupport.ts, and patterns become steps in rustPattern.ts.
 */
import { inCodeOrder } from './codeSort.js';
import { contextTerms } from './dataContext.js';
import { type DataClass, type DataModel, type DataProperty, dataModel } from './dataModel.js';
import { identifierFrom } from './codemodel.js';
import type { ValueKind } from './eitherShapes.js';
import { orderOf } from './fieldRules.js';
import type { OntologyGraph } from './graph.js';
import { ADDRESS, ecmaPattern, LEXICAL, WEB_ADDRESS } from './jsonPatterns.js';
import { datatypeSchema, messageOf, PLAIN } from './jsonSchema.js';
import { humanize, localName, NS } from './ns.js';
import { rustSteps } from './rustPattern.js';
import { RUST_LINKED, rustLinked } from './linkedData.js';
import { type LinkedRule, followsLink } from './linkedRules.js';
import { RUST_ANY, RUST_CODES, RUST_SUPPORT } from './rustSupport.js';
import type { PropShape } from './shacl.js';
import type { FieldRule, FieldTest, OntologyView, RuleStrength, TermView } from './types.js';
import { WHOLE_NUMBER_PATTERN } from './valuespace.js';
import { primitiveOf, writtenAs } from './xsdTypes.js';
import type { Literal, Term } from 'n3';

const XSD = NS.xsd;
const LANG = NS.rdf + 'langString';

export interface RustOptions {
  /** This version's public address without an extension, for the address of its JSON-LD context. */
  url?: string;
}

/** Rust's own words, and those it keeps for later. */
const KEYWORDS = new Set(('as async await break const continue crate dyn else enum extern false fn for gen if impl in let loop match mod move mut pub ref return self static struct super trait true ' +
  'type unsafe use where while abstract become box do final macro override priv try typeof union unsized virtual yield').split(' '));
/** Types that the file or the code that serde writes in it refers to by a short name, so no class can have it. */
const TYPES = ['Self', 'Other', 'Box', 'Option', 'Some', 'None', 'Result', 'Ok', 'Err', 'String', 'Vec', 'From', 'Into', 'Clone', 'Copy', 'Debug', 'Default', 'PartialEq', 'Eq', 'Hash', 'Drop', 'Fn', 'FnMut', 'FnOnce',
  'Iterator', 'IntoIterator', 'Extend', 'ToString', 'ToOwned', 'AsRef', 'AsMut', 'Send', 'Sync', 'Sized', 'Unpin', 'Ord', 'PartialOrd', 'TryFrom', 'TryInto', 'FromIterator', 'DoubleEndedIterator', 'ExactSizeIterator',
  'Serialize', 'Deserialize', 'Serializer', 'Deserializer', 'Value', 'Map'];

/* ------------------------------- text and names ------------------------------- */

/** Characters that can't be seen, or change the direction of the text around them. Rust refuses some of these in a file. */
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}]/u;

/** Any text as a Rust string. */
export const rustString = (s: string) =>
  `"${[...s].map((c) => (c === '"' || c === '\\' ? `\\${c}` : !HIDDEN.test(c) ? c : /\p{Cs}/u.test(c) ? '\\u{fffd}' : `\\u{${c.codePointAt(0)!.toString(16)}}`)).join('')}"`;

/** Text from the ontology as doc comments. Rustdoc reads them as Markdown, where an example in code would even be run. */
function docs(indent: string, ...texts: (string | undefined)[]): string[] {
  const paragraphs = texts.flatMap((t) => (t ?? '').split(/\r\n|[\r\n\u2028\u2029\u0085\v\f]/)).map((l) => [...l.trim()].filter((c) => !HIDDEN.test(c)).join('')).filter(Boolean);
  return paragraphs.flatMap((l, i) => [...(i ? [`${indent}///`] : []), `${indent}/// ${l.replace(/[\\`[\]<>*]/g, '\\$&').replace(/^([~#+=-])/, '\\$1')}`]);
}

const snake = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase();

function allocate(wanted: string, taken: Set<string>): string {
  let name = KEYWORDS.has(wanted) || taken.has(wanted) ? `${wanted}_` : wanted;
  const base = wanted;
  for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
  taken.add(name);
  return name;
}
const strings = (xs: string[]) => `&[${xs.map(rustString).join(', ')}]`;
const count = (n: number) => `${n} value${n === 1 ? '' : 's'}`;

/** A test of one value `v` as a Rust expression, and what to say of a value that fails it. */
interface Test { is: string; says: string }
const [YES, NO] = ['true', 'false'];
const and = (xs: string[]) => {
  const left = [...new Set(xs)].filter((x) => x !== YES);
  return left.includes(NO) ? NO : left.length ? left.join(' && ') : YES;
};
const or = (xs: string[]) => {
  const left = [...new Set(xs)].filter((x) => x !== NO);
  return left.includes(YES) ? YES : left.length === 1 ? left[0] : left.length ? `(${left.map((x) => (x.includes('&&') ? `(${x})` : x)).join(' || ')})` : NO;
};

interface Field {
  p: DataProperty;
  name: string;
  /** What one value is. */
  type: string;
  /** plain: always there. */
  holds: 'plain' | 'option' | 'list';
}

export function toRust(graph: OntologyGraph, opts: RustOptions = {}): string {
  return new Writer(graph, dataModel(graph), opts).file();
}

class Writer {
  private readonly view: OntologyView;
  private readonly terms: Map<string, TermView>;
  private readonly taken = new Set(TYPES);
  private readonly structs = new Map<string, string>();
  private readonly anyRecord: string;
  /** Enums of records and of codes, by what is in them. */
  private readonly unions = new Map<string, { name: string; text: string }>();
  private readonly codeEnums = new Map<string, { name: string; variants: Map<string, string>; text: string[] }>();
  private readonly patterns = new Map<string, { name: string; steps: string[] } | undefined>();
  private readonly patternNames = new Set(['ADDRESS', 'WEB_ADDRESS']);
  /** What `check()` leaves out, for the class being written. */
  private missing: string[] = [];
  /** Whether a rule looks into linked records. */
  private readsLinked = false;

  constructor(graph: OntologyGraph, private readonly model: DataModel, private readonly opts: RustOptions) {
    this.view = graph.view();
    this.terms = new Map<string, TermView>([...this.view.classes, ...this.view.objectProperties, ...this.view.datatypeProperties, ...this.view.conceptSchemes, ...this.view.concepts, ...this.view.individuals].map((t) => [t.iri, t]));
    for (const c of model.classes) this.structs.set(c.iri, allocate(c.name, this.taken));
    this.anyRecord = allocate('AnyRecord', this.taken);
    for (const s of this.view.conceptSchemes) {
      const codes = this.view.concepts.filter((k) => k.inScheme.includes(s.iri)).map((k) => k.iri);
      if (codes.length) this.codeEnum(codes, identifierFrom(localName(s.iri), 'pascal'), s.definition ?? s.comment ?? this.label(s.iri));
    }
  }

  private readonly label = (iri: string) => this.terms.get(iri)?.label ?? humanize(localName(iri));
  private about(iri: string): string {
    const t = this.terms.get(iri);
    return t?.definition ?? t?.comment ?? this.label(iri);
  }

  file(): string {
    const { model, opts } = this;
    const meta = this.view.metadata;
    const structs = model.classes.map((c) => this.struct(c));
    const paths = new Map<string, string>();
    for (const c of model.classes) for (const p of c.properties) if (!paths.has(p.path)) paths.set(p.path, p.name);
    const constants = (entries: [string, string][]) => {
      const taken = new Set<string>();
      return entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([iri, name]) => `    pub const ${allocate(snake(name).toUpperCase(), taken)}: &str = ${rustString(iri)};`);
    };
    const kinds = (c: DataClass) => model.kindsOf(c.iri).filter((iri) => !model.isKind(c.iri, iri)).flatMap((iri) => model.byIri.get(iri)?.name ?? []);
    const everyone = `any_of! {\n    /// A record of any class.\n    ${this.anyRecord}, None, [${this.members(model.classes)}]\n}`;
    const { renamed } = contextTerms(model);
    const limit = recursionLimit(model);
    const intro = docs('', meta.title ?? 'Ontology', meta.description).map((l) => l.replace('///', '//!'));
    return [
      ...intro,
      '//!',
      '//! Rust types for data written as JSON, made by Concord. Do not edit: download it again instead.',
      '//!',
      '//! Cargo.toml needs these two lines. The feature reads numbers with a fraction exactly as they were written.',
      '//!',
      '//! ```toml',
      '//! serde = { version = "1", features = ["derive"] }',
      '//! serde_json = { version = "1", features = ["float_roundtrip"] }',
      '//! ```',
      '//!',
      ...(limit
        ? ['//! The crate\'s main.rs or lib.rs also has to start with this line. The records here can hold each other in chains that are', '//! longer than Rust follows by itself.', '//!', '//! ```toml', `//! #![recursion_limit = "${limit}"]`, '//! ```', '//!']
        : []),
      '//! Read a record with `serde_json::from_str`, or a document with several with `concord::Graph`. `check()` then lists',
      '//! what is wrong with it, with rules that data must follow told apart from advice. It cannot look up a record that is',
      '//! given by its address, and the types of a record that is not written in place are not known.',
      '',
      '#![allow(clippy::all, dead_code, non_camel_case_types, non_upper_case_globals, unused_imports, unused_macros, unused_parens, unused_variables)]',
      '',
      'use serde::{Deserialize, Deserializer, Serialize, Serializer};',
      'use serde_json::{Map, Value};',
      '',
      ...(opts.url ? ['/// The address of the JSON-LD context that says what the names in the data mean.', `pub const CONTEXT: &str = ${rustString(`${opts.url}.context.jsonld`)};`, ''] : []),
      '/// The addresses of the classes.',
      'pub mod classes {', ...constants(model.classes.map((c) => [c.iri, c.name])), '}',
      '',
      '/// The addresses of the properties.',
      'pub mod properties {', ...constants([...paths]), '}',
      '',
      RUST_CODES, RUST_ANY,
      ...[...this.codeEnums.values()].flatMap((e) => [...e.text, '']),
      ...structs.flat(),
      ...[...this.unions.values()].flatMap((u) => [u.text, '']),
      everyone,
      '',
      'static CLASSES: &[concord::Class] = &[',
      ...model.classes.map((c) => `    concord::Class { name: ${rustString(c.name)}, address: ${rustString(c.iri)}, kinds: ${strings(kinds(c))} },`),
      '];',
      '/// Every name that a property has in the data, and the addresses of those properties, which have to go by their names.',
      `static PROPERTY_NAMES: &[&str] = ${strings([...new Set(model.classes.flatMap((c) => c.properties.map((p) => p.name)))].sort())};`,
      `static NAMED_ADDRESSES: &[&str] = ${strings([...paths.keys()].filter((p) => !renamed.has(p)).sort())};`,
      '',
      '/// The patterns that text has to match, as steps for `concord::matches`.',
      'mod patterns {',
      '    use super::concord::Step::{self, *};',
      '',
      ...[...this.patterns].flatMap(([pattern, x]) => (x ? [`    // ${rustString(pattern)}`, `    pub static ${x.name}: &[Step] = &[${x.steps.join(', ')}];`] : [])),
      `    pub static ADDRESS: &[Step] = &[${rustSteps(ADDRESS)!.join(', ')}];`,
      `    pub static WEB_ADDRESS: &[Step] = &[${rustSteps(WEB_ADDRESS)!.join(', ')}];`,
      '}',
      '',
      RUST_SUPPORT,
      ...(this.readsLinked ? [RUST_LINKED] : []),
    ].join('\n');
  }

  /** The steps of a pattern, named after what it was first for. */
  private pattern(p: string, about: string): string | undefined {
    if (!this.patterns.has(p)) {
      const steps = rustSteps(p);
      this.patterns.set(p, steps && { name: allocate(snake(identifierFrom(about, 'camel')).toUpperCase(), this.patternNames), steps });
    }
    const known = this.patterns.get(p);
    return known && `patterns::${known.name}`;
  }

  /* --------------------------------- enums --------------------------------- */

  private members(classes: DataClass[]): string {
    return classes.map((c) => `${this.structs.get(c.iri)!} ${rustString(c.name)}`).join(', ');
  }

  /** The type of a record of a class: its struct, or an enum with one for each kind of it. */
  private record(iri: string): string {
    const known = this.unions.get(iri);
    if (known) return known.name;
    const others = [iri, ...this.model.kindsOf(iri)].filter((x) => !this.model.byIri.has(x));
    const mine = [iri, ...this.model.kindsOf(iri)].flatMap((x) => this.model.byIri.get(x) ?? []);
    if (mine.length === 1 && !others.length) return this.structs.get(mine[0].iri)!;
    const name = allocate(`Any${this.structs.get(iri) ?? identifierFrom(localName(iri), 'pascal')}`, this.taken);
    const text = ['any_of! {', ...docs('    ', `A record of the class “${this.label(iri)}”${mine.length + others.length > 1 ? ', or of a kind of it' : ''}.`), `    ${name}, Some(${strings(others)}), [${this.members(mine)}]`, '}'].join('\n');
    this.unions.set(iri, { name, text });
    return name;
  }
  /** What a record can say it is, to be of a class. */
  private typesOf(iri: string): string {
    return strings([iri, ...this.model.kindsOf(iri)].map((x) => this.model.byIri.get(x)?.name ?? x));
  }

  private codeEnum(iris: string[], wanted: string, about: string) {
    const order = new Map(this.view.concepts.map((c) => [c.iri, c.order]));
    const codes = inCodeOrder([...new Set(iris)].sort().map((iri) => ({ iri, order: order.get(iri) }))).map((x) => x.iri);
    const key = [...codes].sort().join(' ');
    const known = this.codeEnums.get(key);
    if (known) return known;
    const name = allocate(wanted, this.taken);
    const taken = new Set(['Other', 'Self', 'ALL']);
    const variants = new Map(codes.map((iri) => [iri, allocate(identifierFrom(localName(iri), 'pascal'), taken)]));
    const text = [
      'codes! {', ...docs('    ', about), `    ${name}, [`,
      ...codes.flatMap((iri, i) => [...docs('        ', this.label(iri), this.terms.get(iri)?.definition), `        ${variants.get(iri)} ${rustString(iri)}${i < codes.length - 1 ? ',' : ''}`]),
      '    ]', '}',
    ];
    const made = { name, variants, text };
    this.codeEnums.set(key, made);
    return made;
  }

  /** The enum for a property whose values are codes: its code list's, where they all come from one. */
  private codesOf(c: DataClass, p: DataProperty) {
    const codes = [...new Set(p.checks.filter((x) => !x.strength).flatMap((x) => [...(x.in ?? []), ...(x.anyOf ?? []).flatMap((a) => a.of.flatMap((k) => k.in ?? []))]))];
    const list = codes.length ? [...this.codeEnums.values()].find((e) => codes.every((iri) => e.variants.has(iri))) : undefined;
    return list ?? this.codeEnum(codes, `${this.structs.get(c.iri)}${identifierFrom(p.name, 'pascal')}`, `The codes that “${this.label(p.path)}” can have.`);
  }

  /* -------------------------------- structs -------------------------------- */

  private field(c: DataClass, p: DataProperty, taken: Set<string>): Field {
    return { p, name: allocate(snake(p.name), taken), type: this.valueType(c, p), holds: p.many ? 'list' : p.min > 0 ? 'plain' : 'option' };
  }

  private valueType(c: DataClass, p: DataProperty): string {
    if (p.kind === 'code') return this.codesOf(c, p).name;
    if (p.kind === 'link') return `concord::Link<${this.linked(p)}>`;
    if (p.kind === 'literal') return { bool: 'bool', whole: 'i64', long: 'u64', float: 'f64', lang: 'concord::LangText', text: 'String' }[held(p.datatype!)];
    return `concord::LinkOrText<${this.anyRecord}>`;
  }

  /** The classes that a link's record has to be of, none a kind of another. */
  private asked(p: DataProperty): string[] {
    const all = [...new Set(p.checks.filter((x) => !x.strength).flatMap((x) => [x, ...(x.alsoTypes ?? [])].flatMap((t) => t.cls ?? [])))];
    return all.filter((a) => !all.some((b) => b !== a && this.model.isKind(b, a) && !(this.model.isKind(a, b) && a < b)));
  }
  private linked(p: DataProperty): string {
    const asked = this.asked(p);
    return asked.length === 1 ? this.record(asked[0]) : this.anyRecord;
  }

  private struct(c: DataClass): string[] {
    const name = this.structs.get(c.iri)!;
    this.missing = [];
    const taken = new Set(['id', 'types', 'other']);
    const fields = c.properties.map((p) => this.field(c, p, taken));
    const plain = fields.filter((f) => f.holds === 'plain');
    const checks = [...fields.flatMap((f) => this.checks(c, f)), ...this.rules(c, fields)];
    const left = [...new Set(this.missing)];
    const type = (f: Field) => ({ plain: f.type, option: `Option<${f.type}>`, list: `Vec<${f.type}>` })[f.holds];
    const serde = (f: Field) => {
      const rename = `rename = ${rustString(f.p.name)}`;
      return { plain: rename, option: `${rename}, default, skip_serializing_if = "Option::is_none"`, list: `${rename}, default, skip_serializing_if = "Vec::is_empty", deserialize_with = "concord::one_or_many"` }[f.holds];
    };
    return [
      ...docs('', this.about(c.iri), ...left.map((x) => `Not checked by “check”: ${x}`)),
      '#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]',
      `pub struct ${name} {`,
      '    /// The record\'s address, or its "_:" label in this document.',
      '    #[serde(rename = "@id", default, skip_serializing_if = "Option::is_none")]',
      '    pub id: Option<String>,',
      '    /// The names of the record\'s classes.',
      '    #[serde(rename = "@type", with = "concord::one_or_many_names")]',
      '    pub types: Vec<String>,',
      ...fields.flatMap((f) => [...docs('    ', this.about(f.p.path), this.terms.get(f.p.path)?.deprecated ? 'No longer recommended.' : undefined), `    #[serde(${serde(f)})]`, `    pub ${f.name}: ${type(f)},`]),
      '    /// Everything else that the record says, kept as it was.',
      '    #[serde(flatten)]',
      '    pub other: Map<String, Value>,',
      '}', '',
      `impl ${name} {`,
      '    /// The name of the class in the data.',
      `    pub const NAME: &'static str = ${rustString(c.name)};`,
      '    /// The address of the class.',
      `    pub const ADDRESS: &'static str = ${rustString(c.iri)};`,
      '',
      `    /// A record with ${plain.length ? 'what every one has' : 'nothing filled in yet'}.`,
      `    pub fn new(${plain.map((f) => `${f.name}: ${f.type}`).join(', ')}) -> Self {`,
      `        Self { id: None, types: vec![Self::NAME.to_owned()], ${fields.map((f) => (f.holds === 'plain' ? `${f.name}, ` : `${f.name}: ${f.holds === 'list' ? 'Vec::new()' : 'None'}, `)).join('')}other: Map::new() }`,
      '    }',
      '',
      '    /// What is wrong with the record. An empty list means that it follows every rule that this file can check.',
      '    pub fn check(&self) -> Vec<concord::Problem> {',
      '        concord::problems_of(std::slice::from_ref(self), |_| String::new())',
      '    }',
      '}', '',
      `impl concord::Record for ${name} {`,
      '    fn address(&self) -> Option<&str> {', '        self.id.as_deref()', '    }',
      '    fn type_names(&self) -> &[String] {', '        &self.types', '    }',
      '    fn check_at(&self, place: &str, found: &mut concord::Findings) {',
      ...(checks.length
        ? ['        if !concord::check_head(self.address(), &self.types, &self.other, Some(Self::NAME), place, found) {', '            return;', '        }', ...checks.map((l) => `        ${l}`)]
        : ['        concord::check_head(self.address(), &self.types, &self.other, Some(Self::NAME), place, found);']),
      '    }', '}', '',
    ];
  }

  /* --------------------------- one property's checks --------------------------- */

  private missed(p: DataProperty, what: string): string {
    this.missing.push(`${this.label(p.path)}: ${what}.`);
    return YES;
  }

  private checks(c: DataClass, f: Field): string[] {
    const { p } = f;
    const out: string[] = [];
    const about = (holds: string, level: string, says: string) => holds !== YES && out.push(`concord::check(${holds}, ${level}, &at, ${rustString(says)}, found);`);
    // How many, and how many of some of them.
    for (const strength of [undefined, 'should', 'may'] as const) {
      const shapes = p.checks.filter((x) => x.strength === strength);
      const level = LEVEL[strength ?? 'must'];
      const least = Math.max(0, ...shapes.map((x) => x.minCount ?? 0));
      const most = Math.min(...shapes.map((x) => x.maxCount ?? Infinity));
      const says = (check: 'minCount' | 'maxCount', n: number, words: string) => shapes.map((x) => (x[check] === n ? said(x, check) : undefined)).find(Boolean) ?? words;
      if (least > 0 && f.holds !== 'plain') about(least === 1 ? given(f) : f.holds === 'list' ? `self.${f.name}.len() >= ${least}` : NO, level, says('minCount', least, `needs at least ${count(least)}`));
      else if (least > 1) about(NO, level, says('minCount', least, `needs at least ${count(least)}`));
      if (least > 1 && f.holds === 'list' && !p.ordered && (p.kind === 'code' || p.kind === 'literal')) about(`concord::no_repeats(&self.${f.name})`, level, 'has the same value twice, which counts as one');
      if (most !== Infinity && (f.holds === 'list' || most < 1)) about(f.holds === 'list' ? `self.${f.name}.len() <= ${most}` : f.holds === 'option' ? `self.${f.name}.is_none()` : NO, level, says('maxCount', most, `takes at most ${count(most)}`));
      for (const x of shapes) {
        const some = (is: string, min: number, max: number | undefined, words: string) => {
          if (is === YES && min <= 1 && max === undefined) return;
          const n = `${each(f)}.filter(|&v| ${this.on(p, is)}).count()`;
          about([...(min ? [`${n} >= ${min}`] : []), ...(max !== undefined ? [`${n} <= ${max}`] : [])].join(' && ') || YES, level, words);
        };
        x.hasValues?.forEach((v, i) => some(this.oneValue(p, v), 1, undefined, said(x, 'hasValues', i) ?? `needs the value ${v.termType === 'Literal' ? `“${v.value}”` : `“${this.label(v.value)}”`}`));
        x.qualified.forEach((q, i) => {
          const words = said(x, 'qualified', i);
          if (q.shape.number) {
            const is = this.literalIs(p, q.shape.number.value, q.shape.number.datatype.value);
            return some(is ?? this.missed(p, `whether one is ${q.shape.number.value}`), is ? 1 : 0, undefined, words ?? `needs the value ${q.shape.number.value}`);
          }
          const what = q.shape.cls ? ` of the class “${this.label(q.shape.cls)}”` : q.shape.any ? ` that ${q.shape.any === 'link' ? 'are links' : 'are text'}` : q.shape.datatype ? ` of the type ${localName(q.shape.datatype)}` : q.shape.codes ? ' among the codes that a rule names' : '';
          if (q.min) some(this.qualified(p, q.shape, true), q.min, undefined, words ?? `needs at least ${count(q.min)}${what}`);
          if (q.max !== undefined) some(this.qualified(p, q.shape, false), 0, q.max, words ?? `takes at most ${count(q.max)}${what}`);
        });
      }
    }
    // What each value is.
    const inside: string[] = [];
    if (p.kind === 'link' || p.kind === 'either' || p.kind === 'any') inside.push(`v.check_at(&at, ${p.checks.some((x) => !x.strength && x.nodeKind)}, found);`);
    for (const strength of [undefined, 'should', 'may'] as const) {
      const shapes = p.checks.filter((x) => x.strength === strength);
      for (const t of [...(strength ? [] : this.base(p)), ...shapes.flatMap((x) => this.tests(c, p, x))]) if (t.is !== YES) inside.push(`concord::check(${t.is}, ${LEVEL[strength ?? 'must']}, &at, ${rustString(t.says)}, found);`);
    }
    const tests = [...new Set(inside)];
    if (tests.length) {
      if (f.holds === 'list') out.push(`for (i, v) in self.${f.name}.iter().enumerate() {`, '    let at = format!("{at}/{i}");');
      else if (f.holds === 'option') out.push(`if let Some(v) = &self.${f.name} {`);
      else out.push(`let v = &self.${f.name};`);
      const lines = [this.scalar(p), ...tests].filter(Boolean);
      out.push(...(f.holds === 'plain' ? lines : [...lines.map((l) => `    ${l}`), '}']));
    }
    return out.length ? ['{', `    let at = format!("{place}/${p.name}");`, ...out.map((l) => `    ${l}`), '}'] : [];
  }

  /** Text, numbers, true and false are tested by themselves, and the rest where they are. */
  private scalar(p: DataProperty): string {
    if (p.kind !== 'literal') return '';
    const how = held(p.datatype!);
    return how === 'text' ? 'let v: &str = v.as_str();' : how === 'lang' ? '' : 'let v = *v;';
  }
  private on(p: DataProperty, is: string): string {
    const s = this.scalar(p);
    return s ? `{ ${s} ${is} }` : is;
  }

  /** What the type of the property says, before any rule. */
  private base(p: DataProperty): Test[] {
    if (p.impossible) return [{ is: NO, says: 'can have no value, as the rules ask for types that no value has together' }];
    if (p.kind === 'literal') return this.datatypeTests(p.datatype!);
    if (p.kind === 'link') {
      const asked = this.asked(p);
      return asked.length > 1 ? asked.map((iri) => ({ is: `v.is(${this.typesOf(iri)}) != Some(false)`, says: `is not a record of the class “${this.label(iri)}”` })) : [];
    }
    return [];
  }

  /** What one shape asks of each value. */
  private tests(c: DataClass, p: DataProperty, x: PropShape): Test[] {
    const out: Test[] = [];
    const add = (is: string, says: string | undefined, words: string) => out.push({ is, says: says ?? words });
    const link = p.kind === 'link' || p.kind === 'either' || p.kind === 'any';
    if (p.impossible && !x.strength) return [];
    if (x.in) add(this.among(c, p, x.in), said(x, 'in'), 'is not one of the codes allowed here');
    if (x.strength) for (const [t, words] of [[x, said(x, 'cls') ?? said(x, 'datatype')], ...(x.alsoTypes ?? []).map((t, i) => [t, said(x, 'alsoTypes', i)])] as [{ cls?: string; datatype?: string }, string | undefined][]) {
      if (t.cls) add(link ? `v.is(${this.typesOf(t.cls)}) != Some(false)` : p.kind === 'literal' ? NO : YES, words, `is not a record of the class “${this.label(t.cls)}”`);
      if (t.datatype) add(this.textKind(p, { datatype: t.datatype }), words, `is not of the type ${localName(t.datatype)}`);
    }
    if (x.values) {
      if (p.kind === 'literal') out.push(...this.facets(p, p.datatype!, x.values).map((t) => ({ ...t, says: said(x, 'values') ?? t.says })));
      else if (p.kind !== 'code' && p.kind !== 'link') add(this.textKind(p, { values: x.values }), said(x, 'values'), 'is not a value of the type asked for');
    }
    for (const { of, messages } of x.anyOf ?? []) {
      if (p.kind === 'code' && !of.filter((k) => !isText(k)).every((k) => k.in)) continue;
      add(or(of.map((k) => (isText(k) ? this.textKind(p, k) : this.linkKind(c, p, k)))), messageOf(messages), 'is not of a kind of value allowed here');
    }
    (x.addressPatterns ?? []).forEach((pattern, i) => {
      const ecma = ecmaPattern(pattern);
      const steps = ecma && this.pattern(ecma, `${p.name} address`);
      const is = !steps ? this.missed(p, `that addresses match the pattern ${pattern}`) : p.kind === 'code' ? `concord::matches(v.address(), ${steps})` : link ? `v.address().is_some_and(|a| concord::matches(a, ${steps}))` : YES;
      add(is === YES || p.kind === 'code' || p.kind === 'link' ? is : or(['!v.is_link()', is]), said(x, 'addressPatterns', i), `has an address that does not match the pattern ${pattern}`);
    });
    if (x.strength && x.nodeKind && link) add(`${p.kind === 'link' ? '' : '!v.is_link() || '}v.address().is_some_and(concord::is_web_address)`, said(x, 'nodeKind'), 'has no web address');
    return out;
  }

  /** Whether the value is one of these codes, or a link to one. */
  private among(c: DataClass, p: DataProperty, codes: string[]): string {
    if (p.kind === 'literal' || !codes.length) return NO;
    if (p.kind !== 'code') return `v.address().is_some_and(|a| ${strings(codes).slice(1)}.contains(&a))`;
    const { name, variants } = this.codesOf(c, p);
    const known = codes.filter((x) => variants.has(x));
    if (known.length < codes.length) return `${strings(codes).slice(1)}.contains(&v.address())`;
    return known.length === variants.size ? `!matches!(v, ${name}::Other(_))` : `matches!(v, ${known.map((x) => `${name}::${variants.get(x)}`).join(' | ')})`;
  }

  private linkKind(c: DataClass, p: DataProperty, k: ValueKind): string {
    if (p.kind === 'literal') return NO;
    if (k.in) return this.among(c, p, k.in);
    if (p.kind === 'code') return YES;
    return k.cls ? `v.is(${this.typesOf(k.cls)}) != Some(false)` : p.kind === 'link' ? YES : 'v.is_link()';
  }

  private textKind(p: DataProperty, k: ValueKind): string {
    if (p.kind === 'link' || p.kind === 'code') return NO;
    if (k.any) return p.kind === 'literal' ? YES : '!v.is_link()';
    const own = k.datatype ? writtenAs(k.datatype, this.model.derived.datatypeBases) : k.values!.patterns.includes(WHOLE_NUMBER_PATTERN) ? XSD + 'integer' : k.values!.datatypes[0];
    if (p.kind === 'literal') return primitiveOf(own) === primitiveOf(p.datatype!) ? and([...(k.datatype ? this.datatypeTests(own).map((t) => t.is) : []), ...(k.values ? this.facets(p, p.datatype!, k.values).map((t) => t.is) : [])]) : NO;
    return tagged(own, and([...this.datatypeTests(own), ...(k.values ? this.facets(p, own, k.values) : [])].map((t) => t.is)));
  }

  /** How a value of a datatype is written: `v` is the text, the number, true or false, or the text with its language. */
  private datatypeTests(dt: string): Test[] {
    const says = `is not written as ${/^[aeiou]/i.test(localName(dt)) ? 'an' : 'a'} ${localName(dt)}`;
    const how = held(dt);
    if (how === 'lang') return [{ is: `concord::matches(&v.language, ${this.pattern('^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*$', 'language')})`, says: 'has a language that is not a language tag' }];
    if (how === 'float') return [{ is: 'v.is_finite()', says: 'is not a number that JSON can hold' }];
    if (how === 'bool') return [];
    const schema = datatypeSchema(dt) as { minimum?: number; maximum?: number; pattern?: string };
    if (how !== 'text') return (['min', 'max'] as const).flatMap((side) => (schema[`${side}imum`] === undefined ? [] : [{ is: bound(how, String(BigInt(schema[`${side}imum`]!)), side, true), says }]));
    // `day_exists` asks whether the calendar has the day, where the schema has to say so in its pattern.
    const pattern = dt === XSD + 'dateTime' ? LEXICAL.dateTime : schema.pattern;
    const steps = pattern && this.pattern(pattern, localName(dt));
    return [
      ...(steps ? [{ is: `concord::matches(v, ${steps})`, says }] : []),
      ...(['date', 'dateTime', 'dateTimeStamp'].includes(localName(dt)) ? [{ is: 'concord::day_exists(v)', says: 'is a day that the calendar does not have' }] : []),
      // As the JSON Schema's formats have it.
      ...(dt === XSD + 'date' || dt === XSD + 'dateTimeStamp' ? [{ is: "v.find('-') == Some(4)", says: 'needs a year of four digits' }] : []),
      ...(dt === XSD + 'dateTimeStamp' ? [{ is: '!v.contains("T24")', says: 'needs an hour from 00 to 23' }] : []),
    ];
  }

  private facets(p: DataProperty, dt: string, v: NonNullable<PropShape['values']>): Test[] {
    const how = held(dt);
    const out: Test[] = [];
    if (v.oneOf) return [{ is: or(v.oneOf.map((l) => exact(how, l.value) ?? this.missed(p, `whether it is ${l.value}`))), says: `is not one of ${v.oneOf.slice(0, 20).map((l) => `“${l.value}”`).join(', ')}${v.oneOf.length > 20 ? ' and others' : ''}` }];
    for (const side of ['min', 'max'] as const) {
      const b = v[side];
      if (!b) continue;
      const order = orderOf(dt);
      const is = order === 'number' ? bound(how, b.value, side, b.inclusive) : order ? `concord::when(v, ${rustString(b.value)}).is_some_and(|o| o ${comparison(side, b.inclusive)})` : this.missed(p, `the bound ${b.value}`);
      out.push({ is, says: `has to be ${side === 'min' ? (b.inclusive ? 'at least' : 'more than') : b.inclusive ? 'at most' : 'less than'} ${b.value}` });
    }
    if (how === 'text') {
      if (v.minLength !== undefined) out.push({ is: `v.chars().count() >= ${v.minLength}`, says: `has to be at least ${v.minLength} characters long` });
      if (v.maxLength !== undefined) out.push({ is: `v.chars().count() <= ${v.maxLength}`, says: `has to be at most ${v.maxLength} characters long` });
    }
    for (const pattern of v.patterns) {
      if (pattern === WHOLE_NUMBER_PATTERN && (how === 'whole' || how === 'long')) continue;
      const ecma = how === 'text' ? ecmaPattern(pattern) : undefined;
      const steps = ecma && this.pattern(ecma, p.name);
      out.push({ is: steps ? `concord::matches(v, ${steps})` : this.missed(p, `the pattern ${pattern}`), says: `does not match the pattern ${pattern}` });
    }
    return out;
  }

  /** Exactly this value, or this number however it is written. Undefined when there is no sure way to tell. */
  private literalIs(p: DataProperty, value: string, datatype: string): string | undefined {
    const dt = p.kind === 'literal' ? p.datatype! : datatype;
    if (primitiveOf(dt) !== primitiveOf(datatype)) return NO;
    if (dt !== datatype && orderOf(datatype) !== 'number') return undefined;
    const how = held(dt);
    const is = how === 'text' && orderOf(dt) === 'number' ? `concord::order(v, ${rustString(value)}).is_eq()` : exact(how, value);
    return is === undefined || p.kind === 'literal' ? is : tagged(dt, is);
  }

  private oneValue(p: DataProperty, v: Term): string {
    if (v.termType === 'Literal') {
      const { language, datatype } = v as Literal;
      if (p.kind === 'link' || p.kind === 'code') return NO;
      if (language) return p.kind !== 'literal' ? `v.in_language() == Some((${rustString(v.value)}, ${rustString(language)}))` : p.datatype === LANG ? `v.value == ${rustString(v.value)} && v.language == ${rustString(language)}` : NO;
      return this.literalIs(p, v.value, datatype.value) ?? this.missed(p, `whether one is “${v.value}”`);
    }
    if (p.kind === 'literal') return NO;
    return p.kind === 'code' ? `v.address() == ${rustString(v.value)}` : `v.address() == Some(${rustString(v.value)})`;
  }

  /** An address could be that of a record of any class: `orAddress` counts it. */
  private qualified(p: DataProperty, shape: PropShape['qualified'][number]['shape'], orAddress: boolean): string {
    const link = p.kind === 'link' || p.kind === 'either' || p.kind === 'any';
    if (shape.cls) return link ? `v.is(${this.typesOf(shape.cls)}) ${orAddress ? '!= Some(false)' : '== Some(true)'}` : p.kind === 'code' && orAddress ? YES : NO;
    if (shape.any) return p.kind === 'either' || p.kind === 'any' ? (shape.any === 'link' ? 'v.is_link()' : '!v.is_link()') : (shape.any === 'link') === (p.kind !== 'literal') ? YES : NO;
    if (shape.codes) return p.kind === 'literal' || !shape.codes.length ? NO : p.kind === 'code' ? `${strings(shape.codes).slice(1)}.contains(&v.address())` : `v.address().is_some_and(|a| ${strings(shape.codes).slice(1)}.contains(&a))`;
    if (!shape.datatype) return YES;
    if (p.kind === 'link' || p.kind === 'code') return NO;
    if (p.kind === 'literal') return shape.datatype === p.datatype ? YES : NO;
    return tagged(shape.datatype, and(this.datatypeTests(shape.datatype).map((t) => t.is)));
  }

  /* ------------------------ rules between properties ------------------------ */

  private rules(c: DataClass, fields: Field[]): string[] {
    const by = new Map(fields.map((f) => [f.p.path, f]));
    return c.fields.flatMap(({ rule, text }) => {
      const is = followsLink(rule) ? this.linkedRule(by, rule) : rule.kind === 'compare' ? this.compared(by.get(rule.property)!, by.get(rule.other)!, rule.compare) : this.rule(by, rule);
      if (is === undefined) this.missing.push(`${text}.`);
      return is === undefined || is === YES ? [] : [`concord::check(${is}, ${LEVEL[rule.strength ?? 'must']}, place, ${rustString(messageOf(rule.messages) ?? `${text}.`)}, found);`];
    });
  }

  private linkedRule(by: Map<string, Field>, rule: LinkedRule): string | undefined {
    const [link, other] = [by.get(rule.link)!, rule.kind === 'compare' ? by.get(rule.other)! : undefined];
    const is = rustLinked(this.model, rule, link.p, each(link), other && { p: other.p, values: each(other) });
    this.readsLinked ||= !!is?.includes('linked::');
    return is;
  }

  private rule(by: Map<string, Field>, rule: Exclude<FieldRule, { kind: 'compare' | 'linked' }>): string | undefined {
    if (rule.kind === 'types') {
      // What the record says itself. A class with no rules here has no name in the context, so data gives its address.
      const says = rule.types.map((t) => `concord::states(&self.types, ${rustString(this.model.byIri.get(t)?.name ?? t)})`);
      return rule.is === 'includes' ? and(says) : not(or(says));
    }
    if (rule.kind === 'group') {
      const n = `[${rule.properties.map((x) => given(by.get(x)!)).join(', ')}].iter().filter(|x| **x).count()`;
      return `${n} ${{ atLeastOne: '>= 1', exactlyOne: '== 1', atMostOne: '<= 1' }[rule.count]}`;
    }
    /** As a condition it is enough that one of the values is one of these. As what is asked, all of them have to be, unless the list only has to include one. */
    const test = (t: FieldTest, all: boolean): string | undefined => {
      const f = by.get(t.property)!;
      if (t.is === 'given' || t.is === 'notGiven') return t.is === 'given' ? given(f) : not(given(f));
      const is = this.oneOfValues(f.p, t);
      if (is === undefined) return undefined;
      const some = `${each(f)}.any(|v| ${this.on(f.p, is)})`;
      return t.is === 'excludes' ? not(some) : all ? and([given(f), `${each(f)}.all(|v| ${this.on(f.p, is)})`]) : some;
    };
    const [when, then] = [test(rule.when, false), test(rule.then, rule.then.is === 'oneOf')];
    return when === undefined || then === undefined ? undefined : or([not(when), then]);
  }

  private oneOfValues(p: DataProperty, t: FieldTest): string | undefined {
    if (!t.datatype) return p.kind === 'literal' ? NO : p.kind === 'code' ? `${strings(t.values!).slice(1)}.contains(&v.address())` : `v.address().is_some_and(|a| ${strings(t.values!).slice(1)}.contains(&a))`;
    if (p.kind === 'link' || p.kind === 'code') return NO;
    const each = t.values!.map((v) => this.literalIs(p, v, t.datatype!));
    return each.includes(undefined) ? undefined : or(each as string[]);
  }

  /** One property's values against another's. JSON Schema can't ask this, but SHACL does, in the same way. */
  private compared(a: Field, b: Field, compare: Extract<FieldRule, { kind: 'compare' }>['compare']): string | undefined {
    // Two lists are compared without going through every pair, which would take minutes for two long ones.
    const lists = a.holds === 'list' && b.holds === 'list';
    const pairs = (is: string, how: 'all' | 'any') => `${each(a)}.${how}(|a| ${each(b)}.${how}(|b| ${is}))`;
    const [x, y] = [a.p, b.p];
    if (compare === 'lessThan' || compare === 'lessThanOrEquals') {
      if (x.kind !== 'literal' || y.kind !== 'literal') return undefined;
      const [p, q] = [orderOf(x.datatype), orderOf(y.datatype)];
      const orders = compare === 'lessThan' ? 'is_lt()' : 'is_le()';
      if (lists && p && p === q) {
        const texts = (f: Field) => `self.${f.name}.iter()${held(f.p.datatype!) === 'text' ? '.map(String::as_str)' : '.map(ToString::to_string)'}`;
        const values = p === 'number' && [x, y].some((v) => held(v.datatype!) !== 'text') ? (f: Field) => `self.${f.name}.iter().map(ToString::to_string)` : texts;
        return `concord::all_before(${values(a)}, ${values(b)}, ${p === 'number' ? '|a, b| Some(concord::order(a, b))' : 'concord::when'}, std::cmp::Ordering::${orders.slice(0, -2)})`;
      }
      if (p === 'number' && q === 'number') return pairs(`concord::order(&a.to_string(), &b.to_string()).${orders}`, 'all');
      return p && p === q ? pairs(`concord::when(a, b).is_some_and(|o| o.${orders})`, 'all') : undefined;
    }
    const address = (p: DataProperty) => p.kind === 'link' || p.kind === 'code';
    const as = (p: DataProperty, v: string) => (p.kind === 'code' ? `Some(${v}.address())` : `${v}.address()`);
    const same = address(x) && address(y) ? `${as(x, 'a')}.is_some() && ${as(x, 'a')} == ${as(y, 'b')}` : x.kind === 'literal' && y.kind === 'literal' && x.datatype === y.datatype ? 'a == b' : undefined;
    if (!same) return undefined;
    if (lists) {
      const keys = (f: Field) => `self.${f.name}.iter().map(${f.p.kind === 'literal' ? '|v| serde_json::to_string(v).ok()' : f.p.kind === 'code' ? '|v| Some(v.address().to_owned())' : '|v| v.address().map(str::to_owned)'})`;
      return `${compare === 'disjoint' ? '!concord::share_a_value' : 'concord::same_values'}(${keys(a)}, ${keys(b)})`;
    }
    if (compare === 'disjoint') return `!${pairs(same, 'any')}`;
    return `(${each(a)}.all(|a| ${each(b)}.any(|b| ${same})) && ${each(b)}.all(|b| ${each(a)}.any(|a| ${same})))`;
  }
}

/**
 * How deep Rust has to follow the types to know how a record is dropped, where that can be more than the 128 it follows unless told
 * otherwise. A chain goes through each class with links at most once, in up to four steps: the class, its list, the link and the enum of kinds.
 */
function recursionLimit(model: DataModel): number | undefined {
  const deepest = 4 * model.classes.filter((c) => c.properties.some((p) => p.kind !== 'literal' && p.kind !== 'code')).length + 8;
  return deepest > 128 ? 2 ** Math.ceil(Math.log2(deepest)) : undefined;
}

/* --------------------------------- expressions --------------------------------- */

const LEVEL: Record<'must' | RuleStrength, string> = { must: 'concord::Level::Must', should: 'concord::Level::Should', may: 'concord::Level::May' };
const isText = (k: ValueKind) => k.any === 'text' || k.datatype !== undefined || k.values !== undefined;
const said = (x: PropShape, check: NonNullable<PropShape['said']>[number]['check'], index?: number) => messageOf(x.said?.find((s) => s.check === check && (index === undefined || s.index === index))?.messages);
const each = (f: Field) => (f.holds === 'plain' ? `std::iter::once(&self.${f.name})` : `self.${f.name}.iter()`);
const given = (f: Field) => ({ plain: YES, option: `self.${f.name}.is_some()`, list: `!self.${f.name}.is_empty()` })[f.holds];
const not = (x: string) => (x === YES ? NO : x === NO ? YES : /^![^ ]+$/.test(x) ? x.slice(1) : `!${x}`);

/** What a value of a datatype is held as. A decimal is text, as JSON has only floating point to offer. */
type Held = 'bool' | 'whole' | 'long' | 'float' | 'lang' | 'text';
function held(dt: string): Held {
  const { type } = datatypeSchema(dt) as { type: string };
  return type === 'boolean' ? 'bool' : type === 'integer' ? (dt === XSD + 'unsignedLong' ? 'long' : 'whole') : type === 'number' ? 'float' : type === 'object' ? 'lang' : 'text';
}

const comparison = (side: 'min' | 'max', inclusive: boolean) => (side === 'min' ? (inclusive ? '!= std::cmp::Ordering::Less' : '== std::cmp::Ordering::Greater') : inclusive ? '!= std::cmp::Ordering::Greater' : '== std::cmp::Ordering::Less');

/** A number on the right side of a bound. */
function bound(how: Held, value: string, side: 'min' | 'max', inclusive: boolean): string {
  const op = `${side === 'min' ? '>' : '<'}${inclusive ? '=' : ''}`;
  if (how === 'float') {
    const n = float(value);
    return n === undefined ? YES : `v ${op} ${n}`;
  }
  if (how !== 'text' && /^[+-]?\d+$/.test(value)) {
    const n = BigInt(value.replace(/^\+/, ''));
    const [low, high] = how === 'long' ? [0n, 2n ** 64n - 1n] : [-(2n ** 63n), 2n ** 63n - 1n];
    if (n < low || (n === low && side === 'min' && inclusive)) return side === 'min' ? YES : NO;
    if (n > high || (n === high && side === 'max' && inclusive)) return side === 'max' ? YES : NO;
    return `v ${op} ${n}`;
  }
  return `concord::order(${how === 'text' ? 'v' : '&v.to_string()'}, ${rustString(value)}) ${comparison(side, inclusive)}`;
}

function float(value: string): string | undefined {
  if (/^[+-]?INF$/.test(value)) return value.startsWith('-') ? 'f64::NEG_INFINITY' : 'f64::INFINITY';
  const n = Number(value);
  return value.trim() && Number.isFinite(n) ? `${String(n)}f64` : undefined;
}

/** The value written this way. */
function exact(how: Held, value: string): string | undefined {
  if (how === 'bool') return value === 'true' || value === '1' ? 'v' : '!v';
  if (how === 'float') return float(value) && `v == ${float(value)}`;
  if (how === 'text') return `v == ${rustString(value)}`;
  if (how === 'lang') return undefined;
  return `concord::order(&v.to_string(), ${rustString(value)}).is_eq()`;
}

/** Text, whole numbers, true and false as they are, and other values with their datatype beside them. */
function tagged(dt: string, is: string): string {
  if (is === NO) return NO;
  const plain = { [XSD + 'string']: 'v.text()', [XSD + 'integer']: 'v.whole_number()', [XSD + 'boolean']: 'v.flag()' }[dt];
  if (dt === LANG) return 'v.in_language().is_some()';
  const read = { bool: 'as_bool', whole: 'as_i64', long: 'as_u64', float: 'as_f64', text: 'as_str', lang: 'as_str' }[held(dt)];
  const value = PLAIN.has(dt) && plain ? plain : `v.typed(${rustString(dt)}).and_then(Value::${read})`;
  return is === YES ? `${value}.is_some()` : `${value}.is_some_and(|v| ${is})`;
}
