import type { OntologyView } from '@concord/shared';
import type { TranscriptLine } from '@concord/shared';

/** A term the call board can show under "Now discussing". */
export interface BoardTerm {
  iri: string;
  label: string;
  kind: 'class' | 'property' | 'code';
  definition?: string;
}

/** The terms people could be talking about: classes, properties and codes with a name, longest names first. */
export function boardTerms(view?: OntologyView): (BoardTerm & { names: string[] })[] {
  if (!view) return [];
  const out: (BoardTerm & { names: string[] })[] = [];
  const add = (kind: BoardTerm['kind'], t: { iri: string; label?: string; altLabels?: string[]; definition?: string; comment?: string; deprecated?: boolean }) => {
    if (!t.label || t.deprecated) return;
    const names = [t.label, ...(t.altLabels ?? [])].map((n) => n.trim()).filter((n) => n.length >= 3);
    if (names.length) out.push({ iri: t.iri, label: t.label, kind, definition: t.definition ?? t.comment, names });
  };
  for (const c of view.classes) add('class', c);
  for (const p of [...view.objectProperties, ...view.datatypeProperties, ...(view.eitherProperties ?? [])]) add('property', p);
  for (const c of view.concepts) add('code', c);
  return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The term most recently said in the call: the newest of the last `lookBack` lines that names a term, and in it the
 * name said last (a longer name wins over one inside it, so "volunteering activity" beats "activity"). A name
 * matches as whole words, ignoring case, also with a plural "s" or "es".
 */
export function nowDiscussing(lines: TranscriptLine[], terms: (BoardTerm & { names: string[] })[], lookBack = 6): BoardTerm | undefined {
  if (!terms.length) return undefined;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - lookBack); i--) {
    const text = lines[i]!.text;
    let best: { term: BoardTerm & { names: string[] }; end: number; length: number } | undefined;
    for (const term of terms) {
      for (const name of term.names) {
        const re = new RegExp(`(?<![\\p{L}\\p{N}])${escape(name)}(?:e?s)?(?![\\p{L}\\p{N}])`, 'giu');
        for (const m of text.matchAll(re)) {
          const end = m.index + m[0].length;
          if (!best || end > best.end || (end === best.end && name.length > best.length)) best = { term, end, length: name.length };
        }
      }
    }
    if (best) {
      const { names: _names, ...term } = best.term;
      return term;
    }
  }
  return undefined;
}
