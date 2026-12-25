/**
 * Regular expressions for the generated Rust, which has no crate for them. A JavaScript pattern (with the `u` flag, as
 * jsonPatterns.ts writes them) becomes a short list of steps, and the file's own `matches` walks it. That takes time in
 * proportion to the text, however the pattern is written.
 */

type Ranges = [number, number][];
type Node =
  | { is: 'chars'; ranges: Ranges; not: boolean }
  | { is: 'all'; of: Node[] }
  | { is: 'one'; of: Node[] }
  | { is: 'repeat'; of: Node; min: number; max: number }
  | { is: 'start' }
  | { is: 'end' };

/** A longer list than this is a pattern repeated thousands of times. */
const MAX_STEPS = 4000;
const MAX_DEPTH = 100;

/** The zeros of every script's digits: each is followed by its other nine. The five sets of mathematical digits are one run. */
const ZEROS = [
  0x30, 0x660, 0x6f0, 0x7c0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0xde6, 0xe50, 0xed0, 0xf20, 0x1040, 0x1090, 0x17e0, 0x1810, 0x1946,
  0x19d0, 0x1a80, 0x1a90, 0x1b50, 0x1bb0, 0x1c40, 0x1c50, 0xa620, 0xa8d0, 0xa900, 0xa9d0, 0xa9f0, 0xaa50, 0xabf0, 0xff10, 0x104a0, 0x10d30, 0x11066, 0x110f0, 0x11136,
  0x111d0, 0x112f0, 0x11450, 0x114d0, 0x11650, 0x116c0, 0x11730, 0x118e0, 0x11950, 0x11c50, 0x11d50, 0x11da0, 0x11f50, 0x16a60, 0x16ac0, 0x16b50, 0x1d7ce, 0x1d7d8,
  0x1d7e2, 0x1d7ec, 0x1d7f6, 0x1e140, 0x1e2f0, 0x1e4f0, 0x1e950, 0x1fbf0,
];
const DIGITS: Ranges = ZEROS.map((z) => [z, z + 9]);
const SPACES: Ranges = [[9, 13], [32, 32], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff]];
const LAST = 0x10ffff;

function tidy(ranges: Ranges): Ranges {
  const out: Ranges = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
function others(ranges: Ranges): Ranges {
  const out: Ranges = [];
  let from = 0;
  for (const [a, b] of tidy(ranges)) {
    if (a > from) out.push([from, a - 1]);
    from = b + 1;
  }
  if (from <= LAST) out.push([from, LAST]);
  return out;
}

class Unsupported extends Error {}

class Parser {
  private at = 0;
  private depth = 0;
  private readonly chars: string[];
  constructor(pattern: string) {
    this.chars = [...pattern];
  }

  whole(): Node {
    const out = this.either();
    if (this.at < this.chars.length) throw new Unsupported();
    return out;
  }
  private get next(): string | undefined {
    return this.chars[this.at];
  }
  private take(c: string): boolean {
    if (this.next !== c) return false;
    this.at++;
    return true;
  }
  private either(): Node {
    // Brackets inside brackets thousands deep would use up the stack.
    if (++this.depth > MAX_DEPTH) throw new Unsupported();
    const of = [this.sequence()];
    while (this.take('|')) of.push(this.sequence());
    this.depth--;
    return of.length === 1 ? of[0] : { is: 'one', of };
  }
  private sequence(): Node {
    const of: Node[] = [];
    while (this.next !== undefined && this.next !== '|' && this.next !== ')') of.push(this.repeated(this.atom()));
    return of.length === 1 ? of[0] : { is: 'all', of };
  }
  private repeated(node: Node): Node {
    let [min, max] = [1, 1];
    if (this.take('*')) [min, max] = [0, Infinity];
    else if (this.take('+')) [min, max] = [1, Infinity];
    else if (this.take('?')) [min, max] = [0, 1];
    else {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(this.chars.slice(this.at, this.at + 24).join(''));
      if (!m) return node;
      this.at += m[0].length;
      min = Number(m[1]);
      max = m[2] === undefined ? min : m[3] ? Number(m[3]) : Infinity;
    }
    // "As few as possible" finds the same texts.
    this.take('?');
    return { is: 'repeat', of: node, min, max };
  }
  private atom(): Node {
    const c = this.chars[this.at++];
    if (c === '^') return { is: 'start' };
    if (c === '$') return { is: 'end' };
    if (c === '[') return this.set();
    if (c === '.') return { is: 'chars', ranges: [[10, 10], [13, 13], [0x2028, 0x2029]], not: true };
    if (c === '\\') return { is: 'chars', ranges: this.escape(), not: false };
    if (c === '(') {
      if (this.take('?') && !this.take(':')) throw new Unsupported();
      const inside = this.either();
      if (!this.take(')')) throw new Unsupported();
      return inside;
    }
    if ('*+?{}]'.includes(c)) throw new Unsupported();
    const code = c.codePointAt(0)!;
    return { is: 'chars', ranges: [[code, code]], not: false };
  }
  /** What the characters after a backslash stand for. */
  private escape(): Ranges {
    const c = this.chars[this.at++] ?? '';
    const known: Record<string, number> = { n: 10, r: 13, t: 9, f: 12, v: 11 };
    if (c in known) return [[known[c], known[c]]];
    if (c === 's') return SPACES;
    if (c === 'S') return others(SPACES);
    if (c === 'p' || c === 'P') {
      if (this.chars.slice(this.at, this.at + 4).join('') !== '{Nd}') throw new Unsupported();
      this.at += 4;
      return c === 'p' ? DIGITS : others(DIGITS);
    }
    if (!c || /[A-Za-z0-9]/.test(c)) throw new Unsupported();
    const code = c.codePointAt(0)!;
    return [[code, code]];
  }
  private set(): Node {
    const not = this.take('^');
    const ranges: Ranges = [];
    const one = (): Ranges => (this.take('\\') ? this.escape() : [[this.next!.codePointAt(0)!, this.chars[this.at++].codePointAt(0)!]]);
    while (!this.take(']')) {
      if (this.next === undefined) throw new Unsupported();
      const from = one();
      if (this.next === '-' && this.chars[this.at + 1] !== ']') {
        this.at++;
        if (this.next === undefined) throw new Unsupported();
        const to = one();
        if (from.length !== 1 || to.length !== 1 || from[0][0] !== from[0][1] || to[0][0] !== to[0][1] || to[0][0] < from[0][0]) throw new Unsupported();
        ranges.push([from[0][0], to[0][0]]);
      } else ranges.push(...from);
    }
    return { is: 'chars', ranges: tidy(ranges), not };
  }
}

/** The steps of a pattern as Rust, one string for each, or undefined for one with something in it that this doesn't know. */
export function rustSteps(pattern: string): string[] | undefined {
  const steps: string[] = [];
  const push = (s: string) => {
    if (steps.length >= MAX_STEPS) throw new Unsupported();
    return steps.push(s) - 1;
  };
  const write = (n: Node): void => {
    if (n.is === 'start') push('Start');
    else if (n.is === 'end') push('End');
    else if (n.is === 'chars') push(`${n.not ? 'Not' : 'One'}(&[${n.ranges.map(([a, b]) => `(${a}, ${b})`).join(', ')}])`);
    else if (n.is === 'all') n.of.forEach(write);
    else if (n.is === 'one') {
      const ends: number[] = [];
      n.of.forEach((x, i) => {
        const split = i < n.of.length - 1 ? push('') : -1;
        write(x);
        if (split < 0) return;
        ends.push(push(''));
        steps[split] = `Fork(${split + 1}, ${steps.length})`;
      });
      for (const e of ends) steps[e] = `Go(${steps.length})`;
    } else {
      for (let i = 0; i < n.min; i++) {
        const before = steps.length;
        write(n.of);
        // Nothing, however many times, is nothing: "(){4000000000}" would keep the server busy for minutes.
        if (steps.length === before) break;
      }
      if (n.max === Infinity) {
        const split = push('');
        write(n.of);
        push(`Go(${split})`);
        steps[split] = `Fork(${split + 1}, ${steps.length})`;
      } else {
        const splits: number[] = [];
        for (let i = n.min; i < n.max; i++) {
          splits.push(push(''));
          write(n.of);
        }
        for (const s of splits) steps[s] = `Fork(${s + 1}, ${steps.length})`;
      }
    }
  };
  try {
    write(new Parser(pattern).whole());
    push('Done');
    return steps;
  } catch (e) {
    if (e instanceof Unsupported) return undefined;
    throw e;
  }
}
