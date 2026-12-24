import type { ChangeOp } from '@concord/shared';

type Text = string | string[] | undefined;
type Values = Record<string, Text>;

/** As the engine compares them (sameAnnotationValue in packages/core): lists have no order, and an absent text is an empty one. */
const norm = (v: Text) => (Array.isArray(v) ? [...new Set(v.map((x) => x.trim()).filter(Boolean))].sort() : v?.trim() ? [v.trim()] : []);
const same = (a: Text, b: Text) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

/**
 * The texts an edit to an existing term was written against (its `expect`) that the draft no longer has, because
 * someone else's change was merged first. The engine refuses such an edit, so nobody's wording is overwritten unseen.
 */
export function movedFields(op: ChangeOp, now: Values): string[] {
  if ((op.op !== 'updateAnnotations' && op.op !== 'updateConcept') || !op.expect) return [];
  return Object.entries(op.expect as Values).filter(([field, value]) => !same(value, now[field])).map(([field]) => field);
}

/** The same edit, made against the draft as it is now: for someone who has just been shown what it says. */
export function writtenAgainst<T extends ChangeOp>(op: T, now: Values, moved: string[]): T {
  if (!moved.length || !('expect' in op) || !op.expect) return op;
  const blank = (field: string) => (Array.isArray((op.expect as Values)[field]) ? [] : '');
  return { ...op, expect: { ...op.expect, ...Object.fromEntries(moved.map((f) => [f, now[f] ?? blank(f)])) } };
}
