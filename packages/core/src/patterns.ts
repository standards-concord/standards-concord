/**
 * Which datatype patterns Concord takes. A pattern has to mean the same in XML Schema (which defines the facet),
 * in the generated SHACL, and in the engine that checks data. One the engine can't compile checks nothing, silently,
 * so it is refused when it is written. No imports: the web app's form uses this too.
 */

/** The engine's size limit in the units `size` counts, a little under where it was measured to give up. */
const MAX_SIZE = 5000;
/** Unicode classes compile to many more states than a character does. */
const CLASS_SIZE = 25;

/** Roughly how big the pattern gets once its counted repeats are written out. */
function size(p: string): number {
  let i = 0;
  const atomClass = (escape: string) => (/[wWpP]/.test(escape) ? CLASS_SIZE : 1);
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
  return p.replace(/\\[^]/g, (e) => (/[1-9bBk]/.test(e[1]) ? e : '  ')).replace(/\[[^\]]*\]/g, (c) => ' '.repeat(c.length));
}

/** Whether the engine that checks data can't run the pattern. */
export function patternUnrunnable(p: string): string | undefined {
  try {
    new RegExp(`^(?:${p})$`, 'u');
  } catch {
    return 'The pattern isn’t a valid regular expression.';
  }
  const b = bare(p);
  if (/\(\?(?!:)/.test(b)) return 'Patterns can’t look ahead or behind, or name groups: leave out (?…).';
  if (/\\[1-9k]/.test(b)) return 'Patterns can’t refer back to a group (\\1).';
  if (size(p) > MAX_SIZE) return 'The pattern repeats too much to check. Use smaller counts, or the longest length instead.';
}

/** Why a pattern someone wrote can't be used, in words for them. */
export function patternProblem(p: string): string | undefined {
  // Control characters: written into the pattern they are easily lost, and a line break would split what quotes it.
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(p)) return 'The pattern has a line break or another control character in it. Write \\n or \\t instead.';
  const unrunnable = patternUnrunnable(p);
  if (unrunnable) return unrunnable;
  const b = bare(p);
  if (/[$^]/.test(b)) return 'A pattern always matches the whole value, so leave out ^ and $. For the characters themselves, write \\^ and \\$.';
  if (/\\[bB]/.test(b)) return 'Patterns can’t use word boundaries (\\b).';
}
