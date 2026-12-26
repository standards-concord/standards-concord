import type { OntologyView, TranscriptLine } from '@concord/shared';

/** A term the call board can show under "Now discussing". */
export interface BoardTerm {
  iri: string;
  label: string;
  kind: 'class' | 'property' | 'code';
  definition?: string;
}

/** One name of a term, ready to look for: a cheap first test, then the whole-word pattern. */
interface Name {
  /** Lower-cased text the line must contain before the pattern is tried (the first word, without a final "y"). */
  key: string;
  re: RegExp;
  words: number;
}
export type BoardCandidate = BoardTerm & { names: Name[] };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const norm = (s: string) => s.normalize('NFC').toLowerCase();

/**
 * A name as a pattern: whole words, any case, words joined by spaces or hyphens, and a plural on the last word
 * ("sessions", "boxes", "opportunities").
 */
function compile(name: string): Name | undefined {
  const words = norm(name).split(/[\s-]+/).filter(Boolean);
  if (!words.length || words.join(' ').length < 3) return undefined;
  const last = words.at(-1)!;
  const yToIes = /[^aeiou]y$/.test(last);
  const tail = yToIes ? `${escape(last.slice(0, -1))}(?:y|ies)` : `${escape(last)}(?:e?s)?`;
  const body = [...words.slice(0, -1).map(escape), tail].join('[\\s-]+');
  const first = words.length === 1 && yToIes ? last.slice(0, -1) : words[0]!;
  return { key: first, re: new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'giu'), words: words.length };
}

/** The terms people could be talking about: classes, properties and codes with a name, each name compiled once. */
export function boardTerms(view?: OntologyView): BoardCandidate[] {
  if (!view) return [];
  const out: BoardCandidate[] = [];
  const add = (kind: BoardTerm['kind'], t: { iri: string; label?: string; altLabels?: string[]; definition?: string; comment?: string; deprecated?: boolean }) => {
    if (!t.label || t.deprecated) return;
    const names = [t.label, ...(t.altLabels ?? [])].map(compile).filter((n): n is Name => !!n);
    if (names.length) out.push({ iri: t.iri, label: t.label, kind, definition: t.definition ?? t.comment, names });
  };
  for (const c of view.classes) add('class', c);
  for (const p of [...view.objectProperties, ...view.datatypeProperties, ...(view.eitherProperties ?? [])]) add('property', p);
  for (const c of view.concepts) add('code', c);
  return out;
}

/**
 * How much a mention says about what is being discussed. A one-word property ("title", "person") is often just an
 * everyday word, so a class, a code or a longer name is preferred to it.
 */
const weight = (term: BoardTerm, name: Name) => (term.kind === 'property' && name.words === 1 ? 0 : 1);

/**
 * The term most recently talked about: in the newest of the last `lookBack` lines that names a term, the name said
 * last (a longer name wins over one inside it, so "volunteering activity" beats "activity"). A line that names only
 * one-word properties counts only if no earlier line in reach names something more telling.
 */
export function nowDiscussing(lines: TranscriptLine[], terms: BoardCandidate[], lookBack = 6): BoardTerm | undefined {
  if (!terms.length) return undefined;
  let weak: BoardCandidate | undefined;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - lookBack); i--) {
    const text = lines[i]!.text.normalize('NFC');
    const lower = text.toLowerCase();
    let best: { term: BoardCandidate; w: number; end: number; length: number } | undefined;
    for (const term of terms) {
      for (const name of term.names) {
        if (!lower.includes(name.key)) continue;
        name.re.lastIndex = 0;
        for (const m of text.matchAll(name.re)) {
          const w = weight(term, name);
          const end = m.index + m[0].length;
          if (!best || w > best.w || (w === best.w && (end > best.end || (end === best.end && m[0].length > best.length)))) best = { term, w, end, length: m[0].length };
        }
      }
    }
    if (best?.w) return strip(best.term);
    if (best && !weak) weak = best.term;
  }
  return weak && strip(weak);
}

const strip = ({ names: _names, ...term }: BoardCandidate): BoardTerm => term;
