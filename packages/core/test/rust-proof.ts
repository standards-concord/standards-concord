/**
 * Proof that the Rust types do what docs/rust.md says, for developers: `pnpm --filter @concord/core rust-proof`.
 *
 * It writes the types of the example ontologies, compiles them with the local cargo and warnings as errors, and gives
 * random records, good and bad, to both the Rust `check()` and the version's JSON Schema in ajv. The two have to agree
 * on every one, and a good record has to come out of Rust as it went in. Where only a rule that JSON Schema can't ask
 * finds something, the SHACL shapes decide. It needs cargo and crates.io, so CI does not run it.
 *
 *   RECORDS=2000 (random ones for each ontology, after one record for each value to try of each property) SEED=1 KEEP=<directory to work in> EDITION=2024 SHOW=1 (what Rust found, and how often)
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { NS, OntologyGraph, serialize } from '../src/index.js';
import { type DataClass, type DataModel, type DataProperty, dataModel } from '../src/dataModel.js';
import { ecmaPattern } from '../src/jsonPatterns.js';
import { rustSteps } from '../src/rustPattern.js';
import { followsLink } from '../src/linkedRules.js';
import { baseOntology, fixtureText, loadFixture } from './helpers.js';
import { checksOf, type Json } from './jsonData.js';
import { awkward, chain, linked, inOrder, orders, together } from './rustExamples.js';

const RECORDS = Number(process.env.RECORDS ?? 1500);
let seed = Number(process.env.SEED ?? 1);
const next = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(xs: T[]): T => xs[Math.floor(next() * xs.length)];
const AT = 'https://example.org/data/';

/** A text that a pattern is likely to match: a walk through its steps. */
function textFor(pattern: string): string {
  const steps = rustSteps(ecmaPattern(pattern) ?? '') ?? [];
  let out = '';
  for (let i = 0, n = 0; i < steps.length && n < 200; n++) {
    const [, op, rest] = /^(\w+)(?:\((.*)\))?$/.exec(steps[i])!;
    if (op === 'Go') i = Number(rest);
    else if (op === 'Fork') i = Number(rest.split(', ')[next() < 0.5 ? 0 : 1]);
    else {
      if (op === 'One') {
        const [, a, b] = pick([...rest.matchAll(/\((\d+), (\d+)\)/g)]).map(Number);
        // Half of a surrogate pair is no character, and Rust has no text with one in it.
        const code = a + Math.floor(next() * (b - a + 1));
        out += String.fromCodePoint(code >= 0xd800 && code <= 0xdfff ? a : code);
      } else if (op === 'Not') out += pick(['a', 'Z', '7', 'é', ' ']);
      i++;
    }
  }
  return out;
}

const TEXTS = ['a', 'b', 'S', 'M', 'Hi', 'Hello', 'Hello again', '', ' ', 'x\n', '\u{1f600}\u{1f600}', 'AB-123', 'AB-12', 'https://example.org/', 'AB-123\u0663'];
const NUMBERS = [0, 1, 2, 4, 5, 6, -1, 1.5, 0.1, 5e-324, 3e15, 9007199254740991, 1234567.891];
const DATES = ['2026-12-24', '2026-12-25', '2024-02-29', '2025-02-29', '2026-13-01', '2025-02-29T10:00:00', '2025-04-31T10:00:00Z', '12026-01-01', '-0044-03-15', '0999-01-01', '2026-12-24T10:00:00', '2026-12-24T10:00:00.25Z', '2026-12-24T24:00:00Z', '2026-12-24T10:00:00+14:00', '9223372036854775807-01-01', '9223372036854775807-01-01T10:00:00', '99999999999999999996-02-29T10:00:00', '10:00:00', '10:00:00.5Z', '2026', '--12', 'P1Y', 'PT1.5S', 'P1YT', '1Y'];
const DECIMALS = ['0.49', '0.5', '00.50', '99.99', '100.0', '100', '-1', '.5', '5.', '4', '4.0', '1e3', '12345678901234567890.12345678901234567890'];
const ADDRESSES = [`${AT}a`, `${AT}b`, '_:c', 'not an address', 'urn:x', ''];

/** Values that a property could be given, good and bad. */
function candidates(model: DataModel, c: DataClass, p: DataProperty): unknown[] {
  const links = (deep = true): unknown[] => [
    ...ADDRESSES.slice(0, 5),
    ...(deep ? model.classes.flatMap((k): unknown[] => [{ '@id': `${AT}${k.name}`, '@type': k.name }, { '@type': [k.name] }, small(k)]) : []),
    { '@id': `${AT}d` }, { '@id': `${AT}e`, '@type': 'https://example.org/other#Kind' }, { '@id': `${AT}f`, '@type': 'Nonsense' }, { nonsense: 1 },
  ];
  const small = (k: DataClass) => ({ '@id': `${AT}${k.name}2`, '@type': k.name, ...Object.fromEntries(k.properties.filter((q) => q.min > 0 && q.kind === 'literal').map((q) => [q.name, q.many ? ['Hello', 'Hi'].slice(0, q.min) : 'Hello'])) });
  const codes = p.checks.flatMap((x) => [...(x.in ?? []), ...(x.anyOf ?? []).flatMap((a) => a.of.flatMap((k) => k.in ?? [])), ...x.qualified.flatMap((q) => q.shape.codes ?? [])]);
  const wanted = p.checks.flatMap((x) => (x.hasValues ?? []).map((v) => v.value));
  const values = p.checks.flatMap((x) => [...(x.values ? [x.values] : []), ...(x.anyOf ?? []).flatMap((a) => a.of.flatMap((k) => k.values ?? []))]);
  const near = values.flatMap((v) => [v.min?.value, v.max?.value]).filter((x) => x !== undefined);
  const patterned = values.flatMap((v) => v.patterns).flatMap((x) => [textFor(x), textFor(x), textFor(x), textFor(x)]);
  const plain = [...TEXTS, ...DATES, ...DECIMALS, ...NUMBERS, ...near, ...near.map(Number), ...near.map((x) => Number(x) + 1), ...values.flatMap((v) => (v.oneOf ?? []).map((l) => l.value)), ...patterned, ...wanted, ...wanted.map(Number).filter(Number.isFinite), true, false, 'en', 'aGVsbG8='];
  const tagged = [{ '@value': 'Hello', '@language': 'en' }, { '@value': 'Hello', '@language': 'not a language' }, { '@value': 'Hello', extra: 1 }, { '@value': '2026-12-24', '@type': `${NS.xsd}date` }, { '@value': 'soon', '@type': `${NS.xsd}date` }, { '@value': '4.0', '@type': `${NS.xsd}decimal` }];
  if (p.kind === 'code') return [...codes, ...codes, ...ADDRESSES, 4, { '@id': codes[0] }];
  // Records with values for what a rule reads of a linked one, one at a time and two together.
  const read = c.fields.flatMap(({ rule }) => (followsLink(rule) && rule.link === p.path ? [rule.property] : []));
  const nested = model.classes.flatMap((k) => k.properties.filter((q) => read.includes(q.path)).flatMap((q) => {
    const some: unknown[] = q.kind === 'literal' ? [...['a', 'b', 'Hello', '2026-12-24', '2024-02-29', '2026-12-24T10:00:00', '2026-12-24T10:00:00.25Z', '0.49', '0.5', '4.0', '5'], 0, 1, 4, 5, true, false] : q.kind === 'code' ? ['https://example.org/test#good', 'https://example.org/test#poor'] : [`${AT}a`, `${AT}b`, { '@id': `${AT}a`, '@type': 'Agent' }];
    return [...some.map((v) => [v]), ...some.map((v) => [v, pick(some)])].map((v, i) => ({ '@id': `${AT}${k.name}${i}`, '@type': k.name, [q.name]: q.many ? v : v[0] }));
  }));
  if (p.kind === 'link') return [...links(), ...links(), ...nested, ...nested, ...codes, 4];
  if (p.kind === 'literal') return [...plain, ...tagged];
  return [...plain, ...tagged, ...links(), ...codes.map((x) => ({ '@id': x }))].filter((x) => x !== '');
}

interface Case { doc: Json; sent: Json; good: boolean }

/** The document with nothing in it that means the same as leaving it out, or as writing it shorter. */
function tidy(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(tidy);
  if (typeof x === 'number') return x + 0;
  if (!x || typeof x !== 'object') return x;
  return Object.fromEntries(Object.entries(x).filter(([, v]) => !(Array.isArray(v) && !v.length)).map(([k, v]): [string, unknown] => [k, k === '@type' && Array.isArray(v) && v.length === 1 ? v[0] : tidy(v)]).sort(([a], [b]) => (a < b ? -1 : 1)));
}

async function cases(graph: OntologyGraph): Promise<Case[]> {
  const model = dataModel(graph);
  if (!model.classes.length) return [];
  const schema = JSON.parse(await serialize(graph, 'jsonschema')) as Json;
  const ajv = new Ajv2020({ strict: false });
  addFormats.default(ajv);
  ajv.addSchema(schema, 'all');
  const whole = ajv.getSchema('all')!;
  const pools = new Map<string, { good: unknown[]; bad: unknown[] }>();
  const poolOf = (c: DataClass, p: DataProperty) => {
    const key = `${c.name}/${p.name}`;
    if (!pools.has(key)) {
      const passes = ajv.compile({ $ref: `all#/$defs/${c.name}/properties/${p.name}${p.many ? '/items' : ''}` });
      let all: unknown[] = candidates(model, c, p);
      let good: unknown[] = [];
      try {
        good = all.filter((v) => passes(v));
      } catch {
        good = all;
      }
      all = all.filter((v) => !good.includes(v));
      pools.set(key, { good, bad: all });
    }
    return pools.get(key)!;
  };
  const nameOf = (iri: string) => model.byIri.get(iri)?.name ?? iri;
  /** The types that a record gives: the class, those that a rule about types asks for or (now and then) forbids, and others. */
  const typesFor = (c: DataClass, most: number): unknown => {
    const rules = c.fields.flatMap(({ rule }) => (rule.kind === 'types' ? [rule] : []));
    const stated = (is: 'includes' | 'excludes') => rules.filter((r) => r.is === is).flatMap((r) => r.types.map(nameOf));
    const all = [c.name, ...stated('includes').filter(() => !most || next() < 0.8), ...stated('excludes').filter(() => most && next() < 0.2), ...(most && next() < 0.05 ? [pick(model.classes).name] : [])].filter((x, i, a) => a.indexOf(x) === i);
    return all.length > 1 || next() < 0.05 ? all : c.name;
  };
  const random = (c: DataClass, most = 0.06): Case => {
    const doc: Json = { ...(next() < 0.9 && { '@id': `${AT}${Math.floor(next() * 1e6)}` }), '@type': typesFor(c, most) };
    const spoil = next() < 0.5 ? most : 0;
    const sent: Json = {};
    const full = next();
    for (const p of c.properties) {
      const { good, bad } = poolOf(c, p);
      const one = () => (next() < spoil && bad.length ? pick(bad) : good.length ? pick(good) : undefined);
      const needed = p.min > 0 || p.checks.some((x) => !x.strength && (x.hasValues || x.qualified.some((q) => q.min)));
      if (!(needed ? next() >= spoil : next() < full)) continue;
      if (!p.many) {
        const v = one();
        if (v !== undefined) doc[p.name] = v;
        continue;
      }
      const wanted = Math.max(p.min, needed ? 1 : 0) + Math.floor(next() * 3) - (next() < spoil ? 1 : 0);
      const list = Array.from({ length: Math.min(wanted, (p.max ?? 9) + (next() < spoil ? 1 : 0)) }, one).filter((v) => v !== undefined);
      if (list.length || next() < 0.5) doc[p.name] = list;
      // One value on its own is read as a list of one, which the schema has no word for.
      if (list.length === 1 && !Array.isArray(doc['@type']) && next() < 0.3) sent[p.name] = list[0];
    }
    if (most && next() < 0.1) doc[pick(['https://example.org/other#x', 'nonsense', c.properties[0]?.path ?? 'x', '@context'])] = pick(['a', 4, ['b']]);
    return { doc, sent: { ...doc, ...sent }, good: whole(doc) as boolean };
  };
  // Every value of every property in turn, in a record with nothing else wrong, so that no other mistake hides what is said of it.
  const sweep = model.classes.flatMap((c) => c.properties.flatMap((p): Case[] => {
    const { good, bad } = poolOf(c, p);
    return [...good, ...bad].flatMap((v): Case[] => {
      let rest: Case | undefined;
      for (let i = 0; i < 40 && !rest?.good; i++) rest = random(c, 0);
      if (!rest?.good) return [];
      const others = p.many ? [[v], ...(good.length ? [[pick(good), v], [v, pick(good), pick(good), pick(good)]] : [])] : [v];
      return others.map((x) => {
        const doc = { ...rest.doc, [p.name]: x };
        return { doc, sent: doc, good: whole(doc) as boolean };
      });
    });
  }));
  return [...sweep, ...Array.from({ length: RECORDS }, () => random(pick(model.classes)))];
}

const examples: [string, OntologyGraph][] = [
  ['volunteering', await loadFixture()],
  ...(await Promise.all(['music', 'photos', 'money'].map(async (n): Promise<[string, OntologyGraph]> => [n, await OntologyGraph.fromTurtle(fixtureText(`profiles/${n}.ttl`))]))),
  ['base', baseOntology()], ['orders', orders()], ['together', together()], ['linked', linked()], ['ordered', inOrder()], ['awkward', await awkward()], ['chain', chain(100)],
  ['empty', OntologyGraph.empty({ iri: 'https://example.org/empty', namespace: 'https://example.org/empty#', prefix: 'e', title: 'Empty', description: 'Nothing.', creators: ['A'] })],
];

const dir = process.env.KEEP ?? mkdtempSync(path.join(tmpdir(), 'concord-rust-'));
mkdirSync(path.join(dir, 'src'), { recursive: true });
writeFileSync(path.join(dir, 'Cargo.toml'), `[package]\nname = "proof"\nversion = "0.0.0"\nedition = "${process.env.EDITION ?? '2021'}"\n\n[dependencies]\nserde = { version = "1", features = ["derive"] }\nserde_json = { version = "1", features = ["float_roundtrip"] }\n`);
const files = await Promise.all(examples.map(async ([name, graph]): Promise<[string, string]> => [name, await serialize(graph, 'rust', { url: `https://hub.example/def/${name}/1.0.0` })]));
for (const [name, file] of files) writeFileSync(path.join(dir, 'src', `${name}.rs`), file);
/** The line that the files ask for at the start of the crate. */
const limit = Math.max(128, ...files.map(([, f]) => Number(/recursion_limit = "(\d+)"/.exec(f)?.[1] ?? 0)));
writeFileSync(path.join(dir, 'src', 'lib.rs'), `#![recursion_limit = "${limit}"]\n` + examples.map(([n]) => `pub mod ${n};\n`).join(''));
writeFileSync(path.join(dir, 'src', 'main.rs'), `#![recursion_limit = "${limit}"]
use proof::*;
use std::io::{BufRead, Write};

macro_rules! run {
    ($name:ident, $record:ident, $doc:expr) => {
        match serde_json::from_str::<$name::$record>($doc) {
            Err(e) => serde_json::json!({ "error": e.to_string() }),
            Ok(r) => {
                let problems: Vec<_> = r.check().iter().map(|p| p.to_string()).collect();
                serde_json::json!({ "problems": problems, "out": serde_json::to_string(&r).unwrap() })
            }
        }
    };
}

fn main() {
    let mut out = std::io::BufWriter::new(std::io::stdout());
    for line in std::io::stdin().lock().lines() {
        let line = line.unwrap();
        let (name, doc) = line.split_once(' ').unwrap();
        let said = match name {
${examples.map(([n]) => `            "${n}" => run!(${n}, ${n === 'awkward' ? 'AnyRecord_' : 'AnyRecord'}, doc),`).join('\n')}
            _ => unreachable!(),
        };
        writeln!(out, "{said}").unwrap();
    }
}
`);
const cargo = (args: string[], input?: string) => {
  const run = spawnSync('cargo', args, { cwd: dir, input, encoding: 'utf8', maxBuffer: 2 ** 30, env: { ...process.env, RUSTFLAGS: '-D warnings' }, stdio: ['pipe', 'pipe', input === undefined ? 'inherit' : 'pipe'] });
  if (run.status !== 0) throw new Error(`cargo ${args.join(' ')} failed in ${dir}\n${run.stderr ?? ''}`);
  return run.stdout;
};
cargo(['build', '--quiet']);
// Nothing in a definition may turn into an example that rustdoc would run.
if (!/running 0 tests/.test(cargo(['test', '--doc']))) throw new Error('A definition became a test');
console.log(`Compiled ${examples.length} files in ${dir}`);

let wrong = 0;
for (const [name, graph] of examples) {
  const all = await cases(graph);
  if (!all.length) continue;
  const answers = cargo(['run', '--quiet'], all.map((x) => `${name} ${JSON.stringify(x.sent)}\n`).join('')).trim().split('\n').map((l) => JSON.parse(l) as { error?: string; problems?: string[]; out?: string });
  const stricter: { doc: Json; said: string }[] = [];
  const report = (what: string, x: Case, a: unknown) => {
    if (wrong++ < 12) console.log(`${name}: ${what}\n  ${JSON.stringify(x.doc)}\n  ${JSON.stringify(a).slice(0, 600)}`);
  };
  all.forEach((x, i) => {
    const a = answers[i];
    const musts = a.error ? [a.error] : a.problems!.filter((p) => p.startsWith('must'));
    if (!x.good && !musts.length) report('the schema refuses it and Rust does not', x, a);
    if (x.good && musts.length) stricter.push({ doc: { ...Object.fromEntries(Object.entries(x.doc).filter(([k]) => k !== '@context')), '@id': `${AT}case${i}` }, said: musts.join('; ') });
    if (a.out && !isDeepStrictEqual(tidy(JSON.parse(a.out)), tidy(x.doc))) report('it came out of Rust different', x, a);
  });
  // The schema takes these and Rust does not: right only if the shapes don't take them either.
  const shapes = stricter.length ? await checksOf(graph) : undefined;
  for (const s of stricter) if (!(await shapes!.shacl(s.doc)).length) report('Rust refuses it, and neither the schema nor the shapes do', { doc: s.doc, sent: s.doc, good: true }, s.said);
  // JSON Schema can't compare two properties, so the shapes say whether Rust missed a pair.
  if (dataModel(graph).classes.some((c) => c.fields.some((f) => f.rule.kind === 'compare'))) {
    const comparing = new Set(dataModel(graph).classes.filter((c) => c.fields.some((f) => f.rule.kind === 'compare' && !f.rule.strength)).map((c) => c.name));
    // The SHACL engine can't put a year of 19 digits in order with any other, for a comparison of any kind. Rust can.
    const passed = all.filter((x, i) => x.good && !/\d{19}-\d\d-/.test(JSON.stringify(x.doc)) && comparing.has(String(x.doc['@type'])) && answers[i].problems && !answers[i].problems!.some((p) => p.startsWith('must'))).filter((_, i, xs) => i % Math.ceil(xs.length / 200) === 0);
    const checks = await checksOf(graph);
    for (const x of passed) {
      const missed = (await checks.shacl(Object.fromEntries(Object.entries(x.doc).filter(([k]) => k !== '@context')))).filter((r) => / (LessThan|LessThanOrEquals|Equals|Disjoint)$|^\W*Or$/.test(r));
      if (missed.length) report('the shapes compare two properties and refuse it, and Rust does not', x, missed);
    }
    console.log(`${name}: the shapes agree on ${passed.length} records whose properties are compared`);
  }
  if (process.env.SHOW) {
    const kinds = new Map<string, number>();
    for (const a of answers) for (const p of a.problems ?? [a.error!]) kinds.set(p.replace(/\/\S*/, '/…'), (kinds.get(p.replace(/\/\S*/, '/…')) ?? 0) + 1);
    console.log([...kinds].sort((a, b) => b[1] - a[1]).map(([k, n]) => `  ${n} × ${k}`).join('\n'));
    for (const x of stricter.slice(0, 4)) console.log('  only the shapes and Rust:', x.said, JSON.stringify(x.doc));
  }
  console.log(`${name}: ${all.length} records, ${all.filter((x) => x.good).length} good by the schema, ${stricter.length} of them refused by Rust for a rule that only the shapes check too`);
}
// Records inside records that each have three types are checked once for each type, not three times as often at each level.
let nested: Json | string = `${AT}x`;
for (let i = 0; i < 40; i++) nested = { '@id': `${AT}${i}`, '@type': ['Needs', 'Bars', 'Words'], friend: nested };
const started = Date.now();
cargo(['run', '--quiet'], `together ${JSON.stringify(nested)}\n`);
if (Date.now() - started > 20_000) throw new Error('A record with others inside it takes too long to check');

if (wrong) {
  console.error(`${wrong} disagreements`);
  process.exit(1);
}
