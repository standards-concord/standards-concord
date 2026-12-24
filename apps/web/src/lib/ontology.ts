import type { TermView } from '@concord/shared';
import type { ClassView, PropertyView } from '@concord/core/types';

// Shared with the server, whose release notes say the same things in the same words.
export { describeOp, KIND_LABEL, languageName, makeLabeler, restrictionText, ruleNotes, ruleWords, type Labeler } from '@concord/shared';
export { allTerms } from '@concord/core/terms';

export function isClass(t: TermView): t is ClassView {
  return t.kind === 'class';
}
export function isProperty(t: TermView): t is PropertyView {
  return t.kind === 'objectProperty' || t.kind === 'datatypeProperty' || t.kind === 'eitherProperty' || t.kind === 'annotationProperty';
}
