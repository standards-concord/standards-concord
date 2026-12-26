import { describe, expect, it } from 'vitest';
import { applyChangeOps, OntologyGraph, serialize, XSD } from '../src/index.js';
import { ecmaPattern, LEXICAL } from '../src/jsonPatterns.js';
import { rustString } from '../src/rust.js';
import { rustSteps } from '../src/rustPattern.js';
import { RUST_ANY, RUST_CODES, RUST_SUPPORT } from '../src/rustSupport.js';
import { baseOntology, loadFixture, X } from './helpers.js';
import { awkward, chain, orders, together } from './rustExamples.js';

/**
 * What the Rust types say. Whether they compile, and whether `check()` agrees with the JSON Schema, needs cargo:
 * `pnpm --filter @concord/core rust-proof`. Run it after any change that moves the golden file.
 */

const rust = async (g: OntologyGraph) => serialize(g, 'rust');
/** One item of the file, from the line that has this in it to the next line that is only a closing bracket. */
const item = (file: string, start: string) => {
  const lines = file.split('\n');
  const at = lines.findIndex((l) => l.includes(start));
  expect(at, start).toBeGreaterThanOrEqual(0);
  return lines.slice(at, lines.findIndex((l, i) => i > at && l === '}') + 1).join('\n');
};

describe('the Rust types of an ontology', () => {
  it('are these for a small one', async () => {
    const file = await serialize(baseOntology(), 'rust', { url: 'https://hub.example/def/test/1.0.0' });
    // The parts that every file has are left out, so that the golden file is about this ontology.
    const own = file.replace(RUST_SUPPORT, '').replace(RUST_ANY, '').replace(RUST_CODES, '');
    expect(own.length).toBeLessThan(file.length);
    await expect(own).toMatchFileSnapshot('golden/base.rs');
  });

  it('are the same each time', async () => {
    expect(await rust(orders())).toBe(await rust(orders()));
    const g = await loadFixture();
    expect(await rust(await OntologyGraph.fromTurtle(await g.toTurtle()))).toBe(await rust(g));
  });

  it('hold what has to be there plainly, what may be there as an Option, and several values as a Vec', async () => {
    const struct = item(await rust(orders()), 'pub struct Order {');
    expect(struct).toContain('    #[serde(rename = "reference")]\n    pub reference: String,');
    expect(struct).toContain('    #[serde(rename = "sentAt", default, skip_serializing_if = "Option::is_none")]\n    pub sent_at: Option<String>,');
    expect(struct).toContain('deserialize_with = "concord::one_or_many")]\n    pub tag: Vec<String>,');
    for (const field of ['price: Option<String>', 'rating: Option<i64>', 'serial: Option<u64>', 'share: Option<f64>', 'urgent: Option<bool>', 'greeting: Vec<concord::LangText>', 'status: Option<Status>',
      'near: Vec<concord::Link<Place>>', 'buyer: Option<concord::Link<AnyAgent>>', 'about: Vec<concord::Link<AnyRecord>>', 'venue: Vec<concord::LinkOrText<AnyRecord>>']) expect(struct, field).toContain(`pub ${field},`);
  });

  it('have the codes in their order, and room for one they do not know', async () => {
    const file = await rust(orders());
    expect(file).toContain('    Status, [\n        /// open\n        ///\n        /// An order that is open.\n        Open "https://example.org/test#open",');
    expect([...file.matchAll(/^        (Open|Sent|Returned) "/gm)].map((m) => m[1])).toEqual(['Open', 'Sent', 'Returned']);
    expect(RUST_CODES).toContain('Other(String)');
  });

  it('check each kind of rule, and tell a must from advice', async () => {
    const check = item(await rust(orders()), 'impl concord::Record for GiftOrder {');
    for (const line of [
      'concord::check(concord::order(v, "0.5") != std::cmp::Ordering::Less, concord::Level::Must, &at, "has to be at least 0.5", found);',
      'concord::check(v <= 5, concord::Level::Must,',
      'concord::check(v.chars().count() <= 5, concord::Level::Must,',
      'concord::check((v == "S" || v == "M"), concord::Level::Must,',
      'concord::check(self.tag.len() <= 3, concord::Level::Must, &at, "takes at most 3 values", found);',
      'concord::check(self.tag.len() >= 2, concord::Level::Must, &at, "needs at least 2 values", found);',
      'concord::check(self.note.is_some(), concord::Level::Should, &at, "needs at least 1 value", found);',
      'concord::check(matches!(v, Status::Open | Status::Sent), concord::Level::Must,',
      'concord::check(matches!(v, Status::Open | Status::Sent), concord::Level::May,',
      '"needs the value “4”", found);',
      'v.is(&["Employee"]) == Some(true)).count() <= 1, concord::Level::Must, &at, "takes at most 1 value of the class “employee”", found);',
      'concord::check([self.items.is_some(), self.serial.is_some(), self.weight.is_some()].iter().filter(|x| **x).count() <= 1, concord::Level::Must, place,',
      '"When status is sent, sentAt must be given.", found);',
      'self.placed.iter().all(|a| self.due.iter().all(|b| concord::when(a, b).is_some_and(|o| o.is_le())))',
      '[!self.about.is_empty(), self.urgent.is_some()].iter().filter(|x| **x).count() >= 1, concord::Level::Should, place,',
    ]) expect(check.includes(line), line).toBe(true);
  });

  it('check which values go together in a list, and which types a record states', async () => {
    const file = await rust(together());
    const check = (name: string) => item(file, `impl concord::Record for ${name} {`);
    const refinance = 'self.facet.iter().any(|v| ["https://example.org/test#refinance"].contains(&v.address()))';
    expect(check('Needs')).toContain(`(!${refinance} || self.facet.iter().any(|v| ["https://example.org/test#cashOut", "https://example.org/test#noCashOut"].contains(&v.address())))`);
    expect(check('Bars')).toMatch(/concord::check\(\(!self\.facet\.iter\(\)\.any\(.*\) \|\| !self\.facet\.iter\(\)\.any\(.*\)\), concord::Level::Must, place, "Facet must not include both purchase and refinance\.", found\);/);
    expect(check('Advised')).toContain('concord::check(concord::states(&self.types, "Verifiable"), concord::Level::May, place,');
    // A class that the context has a name for goes by it. A kind of the class has the rule too, and its own message is said.
    for (const name of ['Credential', 'NarrowCredential']) {
      expect(check(name)).toMatch(/concord::check\(concord::states\(&self\.types, "[^"]+"\) && concord::states\(&self\.types, "[^"]+"\), concord::Level::Must, place, "Say that it is “signed”\.", found\);/);
      expect(check(name)).toMatch(/concord::check\(!\(concord::states\(&self\.types, "[^"]+"\) \|\| concord::states\(&self\.types, "[^"]+"\)\), concord::Level::Must, place,/);
      expect(check(name)).toContain('concord::states(&self.types, "Signed")');
    }
  });

  it('compare two long lists without going through every pair', async () => {
    const file = await rust(together());
    expect(file).toContain('concord::check(concord::all_before(self.first0.iter().map(String::as_str), self.second0.iter().map(String::as_str), concord::when, std::cmp::Ordering::is_lt), concord::Level::Must, place,');
    expect(file).toContain('concord::check(!concord::share_a_value(');
    expect(file).toContain('concord::check(concord::same_values(');
  });

  it('ask for a higher limit where records can hold each other in a long chain', async () => {
    // A hundred classes that each link to the next gave thousands of errors: "overflow while adding drop-check rules".
    expect(await rust(chain(100))).toContain('//! #![recursion_limit = "512"]');
    expect(await rust(orders())).not.toContain('recursion_limit');
  });

  it('say what they leave unchecked', async () => {
    const g = applyChangeOps(baseOntology(), [
      { op: 'addDatatype', localName: 'Word', label: 'Word', definition: 'A name.', base: XSD.string, facets: { pattern: '\\w+' } } as never,
      { op: 'addDatatypeProperty', localName: 'word', label: 'word', definition: 'A word.', domain: [X('Place')], range: [X('Word')], functional: true },
    ], { date: '2026-01-01' }).graph;
    const file = await rust(g);
    expect(file).toMatch(/\/\/\/ Not checked by “check”: word: the pattern .*\n#\[derive/);
  });
});

describe('names and text from the ontology', () => {
  it('never clash with Rust’s own words or with each other', async () => {
    const file = await rust(await awkward());
    const structs = [...file.matchAll(/^pub struct (\w+) \{/gm)].map((m) => m[1]);
    expect(new Set(structs).size).toBe(structs.length);
    for (const taken of ['Option', 'String', 'Vec', 'Box', 'Other', 'Value', 'Self']) expect(structs).not.toContain(taken);
    // The names in the data stay as they are.
    expect(file).toMatch(/pub struct Option_\w* \{[\s\S]*?#\[serde\(rename = "type_"\)\]\n {4}pub type_: String,/);
    const fields = [...item(file, 'pub struct Option_').matchAll(/^ {4}pub (\w+):/gm)].map((m) => m[1]);
    expect(new Set(fields).size).toBe(fields.length);
    for (const word of ['self', 'crate', 'type', 'gen']) expect(fields).not.toContain(word);
  });

  it('stay inside their strings and comments', async () => {
    const file = await rust(await awkward());
    expect(file).not.toMatch(/[\u202a-\u202e\u2066-\u2069\r]/);
    // The definition has a line that is a test and a block of code. Each may only be found in a comment, with no example for rustdoc to run.
    for (const l of file.split('\n').filter((x) => x.includes('fn x()') || x.includes('assert!(false)'))) expect(l).toMatch(/^ *(\/\/\/|concord::check\()/);
    expect(file.replace(/^\/\/! ```.*$/gm, '')).not.toMatch(/^ *\/\/[/!] *```/m);
    expect(rustString('a"b\\c\n\u202e\ud800é')).toBe('"a\\"b\\\\c\\u{a}\\u{202e}\\u{fffd}é"');
  });
});

describe('patterns as steps', () => {
  /** Walks the steps as the Rust does. */
  function matches(text: string, steps: string[]): boolean {
    const chars = [...text];
    let now = new Set<number>();
    for (let at = 0; ; at++) {
      const reached = [...now, 0];
      const seen = new Set<number>();
      now = new Set();
      while (reached.length) {
        const i = reached.pop()!;
        if (seen.has(i)) continue;
        seen.add(i);
        const [, op, rest = ''] = /^(\w+)(?:\((.*)\))?$/.exec(steps[i])!;
        if (op === 'Done') return true;
        if (op === 'Go') reached.push(Number(rest));
        else if (op === 'Fork') reached.push(...rest.split(', ').map(Number));
        else if (op === 'Start') at === 0 && reached.push(i + 1);
        else if (op === 'End') at === chars.length && reached.push(i + 1);
        else if (at < chars.length) {
          const c = chars[at].codePointAt(0)!;
          if ([...rest.matchAll(/\((\d+), (\d+)\)/g)].some(([, a, b]) => Number(a) <= c && c <= Number(b)) === (op === 'One')) now.add(i + 1);
        }
      }
      if (at >= chars.length) return false;
    }
  }

  it('find what the pattern finds', () => {
    const patterns = [...Object.values(LEXICAL), ...['^(AB\\-[0-9]{2,3}(\\d|x)?)$', '^(a|bc|)*$', 'b.d', '^https?://[^/\\s]+(/.*)?$', '^([\\d.\\-]+)$', '^(\\S+\\s\\S+)$', '^((?:ab){2,}c?)$', '^([^a-c\\]]{1,2})$', '^(x{0}y{0,2})$', '(a+)+b$'].map((p) => ecmaPattern(p)!)];
    const pieces = ['a', 'b', 'c', 'ab', 'bc', 'd', 'x', 'y', 'AB-', '1', '23', '٣', '-', '.', ' ', '\n', ']', 'https://', '/', '2026-12-24', 'T', '10:00:00', 'Z', '+14:00', 'P', 'PT', '1Y', '2M', '3S', '😀'];
    let n = 1;
    const next = (below: number) => (n = (n * 48271) % 2147483647) % below;
    for (const p of patterns) {
      const [re, steps] = [new RegExp(p, 'u'), rustSteps(p)!];
      expect(steps, p).toBeDefined();
      for (let i = 0; i < 400; i++) {
        const text = Array.from({ length: next(5) }, () => pieces[next(pieces.length)]).join('');
        expect(matches(text, steps), `${p} on ${JSON.stringify(text)}`).toBe(re.test(text));
      }
    }
  });

  it('are not written out for ever: nothing repeated is nothing, and brackets have a depth', () => {
    // This kept the server busy for minutes, and the next ended the whole file with "Maximum call stack size exceeded".
    expect(rustSteps('^((){4000000000}a)$')).toEqual(['Start', 'One(&[(97, 97)])', 'End', 'Done']);
    expect(rustSteps(`${'('.repeat(20_000)}a${')'.repeat(20_000)}`)).toBeUndefined();
  });

  it('are left out where they ask for something the file has no words for', () => {
    for (const p of ['(?=a)', '(?<n>a)', '\\bword', '^([\\p{Alphabetic}])$', '(a)\\1', '(((a{50}){50}){50})']) expect(rustSteps(p), p).toBeUndefined();
  });
});
