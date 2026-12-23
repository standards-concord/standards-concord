/**
 * Which datatype patterns Concord takes. A pattern has to mean the same in XML Schema (which defines the facet),
 * in the generated SHACL, and in the engine that checks data. One the engine can't compile checks nothing, silently,
 * so someone writing it is told; one already in an ontology file is passed on unless it plainly can't run. No imports: the web app's form uses this too.
 */

/** The engine's size limit in the units `size` counts, a little under where it was measured to give up. */
const MAX_SIZE = 5000;

/** Roughly how big the pattern gets once its counted repeats are written out. */
function size(p: string): number {
  let i = 0;
  // Unicode classes compile to many more states than a character does; measured, with some room.
  const atomClass = (escape: string) => (/[wWpP]/.test(escape) ? 14 : /[dDsS]/.test(escape) ? 5 : 1);
  const sequence = (): number => {
    let total = 0;
    while (i < p.length && p[i] !== ')') {
      let atom = 1;
      const c = p[i++];
      if (c === '\\') {
        atom = atomClass(p[i++] ?? '');
        if (p[i] === '{' && /[pPu]/.test(p[i - 1])) i = p.indexOf('}', i) + 1 || p.length;
      } else if (c === '[') {
        for (; i < p.length && p[i] !== ']'; i++) if (p[i] === '\\') atom = Math.max(atom, atomClass(p[++i] ?? ''));
        i++;
      } else if (c === '(') {
        atom = sequence();
        i++;
      }
      const repeat = /^\{(\d+)(,(\d*))?\}/.exec(p.slice(i));
      if (repeat) {
        i += repeat[0].length;
        atom *= Math.max(1, Number(repeat[3] || repeat[1]));
      }
      total += atom;
    }
    return total;
  };
  let all = 0;
  while (i < p.length) {
    all += sequence();
    i++;
  }
  return all;
}

/** Outside character classes and escapes: what the pattern asks for that isn't an ordinary character. */
function bare(p: string): string {
  return p.replace(/\\[^]/g, (e) => (/[0-9bBku]/.test(e[1]) ? e : '  ')).replace(/\[[^\]]*(?:\]|$)/g, (c) => ' '.repeat(c.length));
}

/**
 * Whether a pattern from an ontology file asks for something XML Schema patterns don't have and the engine that
 * checks data can't run. Anything else is passed on: XML Schema's own escapes (\\-, \\i, \\c) aren't JavaScript's.
 */
export function patternUnrunnable(p: string): string | undefined {
  const b = bare(p);
  if (/\(\?(?!:)/.test(b)) return 'Patterns can’t look ahead or behind, or name groups: leave out (?…).';
  if (/\\[1-9k]/.test(b)) return 'Patterns can’t refer back to a group (\\1).';
}

/** Character classes the engine reads differently from XML Schema and JavaScript, or can't read. */
function classProblem(p: string): string | undefined {
  // Escapes go first, so what is left inside a class is what is written there bare.
  const plain = p.replace(/\\[^]/g, (e) => (e === '\\b' ? '\\b' : '__'));
  for (let i = plain.indexOf('['); i >= 0; ) {
    const end = plain.indexOf(']', i);
    const inside = plain.slice(i + 1, end < 0 ? undefined : end).replace(/^\^/, '');
    if (!inside) return 'A character class can’t be empty ([]).';
    if (inside.includes('[')) return 'Write \\[ for a square bracket inside a character class.';
    if (inside.includes('\\b')) return 'Patterns can’t use \\b.';
    const twice = /&&|--|~~/.exec(inside);
    if (twice) return `Inside a character class, write \\${twice[0][0]} once instead of ${twice[0]}.`;
    if (end < 0) return;
    i = plain.indexOf('[', end);
  }
}

/** Why a pattern someone wrote can't be used, in words for them. */
export function patternProblem(p: string): string | undefined {
  if (p.length > 500) return 'The pattern must be at most 500 characters.';
  // Control characters: written into the pattern they are easily lost, and a line break would split what quotes it.
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(p)) return 'The pattern has a line break or another control character in it. Write \\n or \\t instead.';
  const unrunnable = patternUnrunnable(p) ?? classProblem(p);
  if (unrunnable) return unrunnable;
  try {
    // \- is ordinary in XML Schema; JavaScript takes it only inside a class.
    new RegExp(`^(?:${p.replace(/\\[^]/g, (e) => (e === '\\-' ? '\\x2d' : e))})$`, 'u');
  } catch {
    return 'The pattern isn’t a valid regular expression.';
  }
  if (size(p) > MAX_SIZE) return 'The pattern repeats too much to check. Use smaller counts, or the longest length instead.';
  const b = bare(p);
  if (/[$^]/.test(b)) return 'A pattern always matches the whole value, so leave out ^ and $. For the characters themselves, write \\^ and \\$.';
  if (/\\[bB]/.test(b)) return 'Patterns can’t use word boundaries (\\b).';
  if (/\\(0|ud[89a-f])/i.test(p.replace(/\\\\/g, ''))) return 'Write the character itself instead of \\0 or a \\ud… pair.';
}
