/**
 * How the web address of a link has to look (docs/rules-about-values.md). A rule keeps it as a SHACL pattern, which is found
 * anywhere in the address unless `^` and `$` tie it to the start and the end. Most rules only say how an address
 * starts, so people write and read those as plain text. No RDF here: the web app's form uses this too.
 */
import { patternProblem } from './patterns.js';

/** How many different starts one rule can allow, and how long each can be. */
export const MAX_STARTS = 10;
export const MAX_START = 200;

const escape = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

/** The pattern for addresses that start with one of these. */
export const startsWithPattern = (starts: string[]): string => (starts.length === 1 ? `^${escape(starts[0])}` : `^(${starts.map(escape).join('|')})`);

/** What a pattern of plain characters matches. A character followed by `?` may be left out, as in `https?`. */
function plainText(p: string): string[] | undefined {
  let out = [''];
  for (let i = 0; i < p.length; i++) {
    let c = p[i];
    if (c === '\\') {
      c = p[++i] ?? '';
      if (!c || /[A-Za-z0-9]/.test(c)) return undefined;
    } else if (/[\^$.*+?()[\]{}|]/.test(c)) return undefined;
    if (p[i + 1] === '?') {
      i++;
      out = out.flatMap((x) => [x, x + c]);
      if (out.length > MAX_STARTS) return undefined;
    } else out = out.map((x) => x + c);
  }
  return out;
}

/** The starts that a pattern allows, when that is all it says. */
export function startsOf(pattern: string): string[] | undefined {
  if (!pattern.startsWith('^')) return undefined;
  const rest = pattern.slice(1);
  const group = /^\((?:\?:)?((?:[^()\\]|\\.)*)\)$/.exec(rest);
  const parts = group ? group[1].match(/(?:[^|\\]|\\.)+/g) ?? [] : [rest];
  // An empty choice, as in (a|), allows anything.
  if (group && parts.join('|') !== group[1]) return undefined;
  const starts = parts.map(plainText);
  if (!starts.length || starts.some((s) => !s?.every(Boolean))) return undefined;
  const all = [...new Set(starts.flat() as string[])];
  return all.length <= MAX_STARTS ? all : undefined;
}

/** What the pattern asks, after "each address must" or "should": start with “https://”. */
export function addressPatternText(pattern: string): string {
  const starts = startsOf(pattern);
  return starts ? `start with ${starts.map((s) => `“${s}”`).join(' or ')}` : `match the pattern ${pattern}`;
}

/** Why a start of an address can't be used. */
export function startProblem(start: string): string | undefined {
  if (!start.trim()) return 'Write how the address starts, such as https://';
  if (start.length > MAX_START) return `The start of an address can have at most ${MAX_START} characters.`;
  // What an address can't hold would let no value through.
  if (/[\s<>"{}|\\^`\u0000-\u001f]/.test(start)) return 'An address can’t have spaces, quotes or any of < > { } | \\ ^ ` in it.';
  // Without its https://, "example.org" would let no value through. "http" is for http:// and https:// alike.
  if (!/^([A-Za-z][A-Za-z0-9+.-]*:|https?$)/.test(start)) return 'Give the very beginning of the address, such as https:// or https://example.org/';
}

/** Why a pattern for an address can't be used, in words for the person who wrote it. */
export function addressPatternProblem(pattern: string): string | undefined {
  if (!pattern.trim()) return 'Write a pattern.';
  const inner = pattern.replace(/^\^/, '').replace(/((?:^|[^\\])(?:\\\\)*)\$$/, '$1');
  const bare = inner.replace(/\\[^]/g, '').replace(/\[[^\]]*\]/g, '');
  if (/[$^]/.test(bare)) return 'Use ^ only at the very start of the pattern, and $ only at the very end.';
  const alone = /^\^/.test(pattern) || inner !== pattern;
  // ^a|b$ ties one choice to the start and the other to the end, which nobody means.
  if (alone && topLevelChoice(inner)) return 'Put the choices in brackets, as in ^(https://a.example/|https://b.example/).';
  return patternProblem(inner);
}

function topLevelChoice(p: string): boolean {
  let depth = 0;
  for (const c of p.replace(/\\[^]/g, '').replace(/\[[^\]]*\]/g, '')) {
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === '|' && !depth) return true;
  }
  return false;
}
