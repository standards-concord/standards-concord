import type { ChangeOp, OntologyView, TermView } from '@concord/shared';
import { addressPatternText } from '@concord/core/address-patterns';
import { type FieldRuleWords, fieldRuleText, fieldRuleWords } from '@concord/core/field-rules';
import type { FieldRule, Restriction, RuleMessage, ClassView, PropertyView } from '@concord/core/types';
import { compactIri, datatypeName, localName } from './format';
import { choiceWords } from './valueKinds';
import { allTerms, datatypeText } from '@concord/core/terms';
import { expandIRI } from '@concord/core/names';
import { TEXT_ANNOTATIONS } from '@concord/core/term-rules';

export type Labeler = ((iri: string) => string) & {
  /** Whether a property holds dates or times, where the labeller knows its ontology. */
  isTime?: FieldRuleWords['isTime'];
};

/** The words for a rule between properties. */
export const ruleWords = (label: Labeler): FieldRuleWords => ({
  // As the shapes say it: “label”, not “rdfs:label”.
  label: (iri) => (TEXT_ANNOTATIONS.has(expandIRI(iri, {})) ? localName(iri) : label(iri)), isTime: label.isTime ?? (() => undefined),
});

/** Build an IRI -> label resolver from an OntologyView (falls back to CURIE/local name). */
export function makeLabeler(view?: OntologyView, extra: Record<string, string> = {}): Labeler {
  const map = new Map<string, string>();
  if (view) {
    for (const t of allTerms(view)) if (t.label) map.set(t.iri, t.label);
  }
  for (const [k, v] of Object.entries(extra)) map.set(k, v);
  const name = (iri: string) => {
    if (!iri) return '';
    const known = map.get(iri);
    if (known) return known;
    // Agents often write v:start for the whole address.
    const full = expandIRI(iri, view?.prefixes ?? {});
    const l = map.get(full) ?? datatypeName(full);
    if (l) return l;
    const c = compactIri(iri, view?.prefixes);
    return c === iri ? localName(iri) : c;
  };
  const isTime = view && fieldRuleWords(view, name).isTime;
  return Object.assign(name, isTime && { isTime: (iri: string) => isTime(expandIRI(iri, view.prefixes)) });
}

export { allTerms };

export const KIND_LABEL: Record<TermView['kind'], string> = {
  class: 'Class',
  objectProperty: 'Object property',
  datatypeProperty: 'Datatype property',
  annotationProperty: 'Annotation property',
  eitherProperty: 'Link or text',
  datatype: 'Datatype',
  individual: 'Individual', conceptScheme: 'Code list', concept: 'Code',
};

/** Manchester-ish rendering of a restriction, e.g. "hasRole some Role". */
export function restrictionText(r: Restriction, label: Labeler): string {
  if (r.strength) return `${restrictionText({ ...r, strength: undefined }, label)} (advice: ${r.strength})`;
  const p = label(r.property);
  const f = r.filler ? label(r.filler) : r.oneOf ? `one of ${r.oneOf.map(label).join(', ')}` : r.anyOf ? choiceWords(r.anyOf, label) : r.literal !== undefined ? JSON.stringify(r.literal) : 'Thing';
  switch (r.kind) {
    case 'some':
    case 'only':
      return `${p} ${r.kind} ${f}`;
    case 'value':
      return `${p} value ${r.literal !== undefined ? JSON.stringify(r.literal) : f}`;
    case 'min':
    case 'max':
    case 'exactly':
      return `${p} ${r.kind} ${r.cardinality ?? 0}${r.filler ? ` ${f}` : r.oneOf ? ` of ${r.oneOf.map(label).join(', ')}` : ''}`;
    default:
      return `${p} ${r.kind} ${f}`;
  }
}

/** What a rule tells people, and what it asks of its values' names, one line each. */
export function ruleNotes({ messages, nodeKind, addressPattern, anyOf }: { messages?: RuleMessage[]; nodeKind?: 'iri' | null; addressPattern?: string | null; anyOf?: string[] }, either = !!anyOf): string[] {
  return [
    ...(addressPattern ? [`Each web address must ${addressPatternText(addressPattern)}`] : nodeKind ? [either ? 'Each link must have a web address' : 'Each value must have a web address'] : []),
    ...(messages ?? []).map((m) => `Message${m.language && m.language !== 'en' ? ` in ${languageName(m.language)}` : ''}: “${m.text}”`),
  ];
}

/** A language tag as people know it: "cy" is Welsh. */
export function languageName(tag: string): string {
  try {
    return new Intl.DisplayNames('en', { type: 'language' }).of(tag) ?? tag;
  } catch {
    return tag;
  }
}

/** Human-readable card content for each structured change operation. */
export function describeOp(op: ChangeOp, label: Labeler): { verb: string; tone: 'add' | 'remove' | 'modify' | 'deprecate'; title: string; lines: string[] } {
  const list = (xs?: string[]) => (xs ?? []).map(label).join(', ');
  const between = (r: FieldRule) => fieldRuleText(r, ruleWords(label));
  switch (op.op) {
    case 'addConceptScheme':
      return { verb: 'Create code list', tone: 'add', title: op.label, lines: [op.definition] };
    case 'addConcept':
      return { verb: 'Add code', tone: 'add', title: op.label, lines: [`In “${label(op.scheme)}”${op.broader ? `, under “${label(op.broader)}”` : ', at the top level'}`, ...(op.notation ? [`Code: ${op.notation}`] : []), op.definition] };
    case 'reuseConcept':
      return { verb: 'Add code', tone: 'add', title: op.label, lines: [`In “${label(op.scheme)}”${op.broader ? `, under “${label(op.broader)}”` : ', at the top level'}`, `${op.iri}, defined by another vocabulary`, ...(op.notation ? [`Code: ${op.notation}`] : []), ...(op.definition ? [op.definition] : [])] };
    case 'moveConcept':
      return { verb: 'Move code', tone: 'modify', title: label(op.iri), lines: [`${op.broader ? `Now under “${label(op.broader)}”` : 'Now at the top level'}${op.scheme ? ` in “${label(op.scheme)}”` : ''}`] };
    case 'addConceptToScheme':
      return { verb: 'Add code', tone: 'add', title: label(op.iri), lines: [`Also in “${label(op.scheme)}”${op.broader ? `, under “${label(op.broader)}”` : ''}`] };
    case 'removeConceptFromScheme':
      return { verb: 'Take out code', tone: 'remove', title: label(op.iri), lines: [`No longer in “${label(op.scheme)}”; it stays in its other lists`] };
    case 'setCodeOrder':
      return op.order
        ? { verb: 'Order codes', tone: 'modify', title: label(op.scheme), lines: [`Now in this order: ${op.order.slice(0, 20).map(label).join(', ')}${op.order.length > 20 ? ` and ${op.order.length - 20} more` : ''}`] }
        : { verb: 'Stop ordering codes', tone: 'modify', title: label(op.scheme), lines: ['Its codes are no longer in an order its editors chose'] };
    case 'setCodeList':
      return op.scheme
        ? { verb: 'Use code list', tone: 'modify', title: label(op.scheme), lines: [`For the values of “${label(op.property)}”${op.onClass ? ` on “${label(op.onClass)}”` : ''}`] }
        : { verb: 'Stop using a code list for', tone: 'modify', title: label(op.property), lines: [`Its values are no longer limited to a list${op.onClass ? ` on “${label(op.onClass)}”` : ''}`] };
    case 'addClass': {
      const lines: string[] = [];
      if (op.definition) lines.push(`“${op.definition}”`);
      if (op.subClassOf?.length) lines.push(`Subclass of ${list(op.subClassOf)}`);
      if (op.equivalentTo?.length) lines.push(`Equivalent to ${list(op.equivalentTo)}`);
      if (op.disjointWith?.length) lines.push(`Disjoint with ${list(op.disjointWith)}`);
      for (const r of op.restrictions ?? []) lines.push(`Restriction: ${restrictionText(r, label)}`, ...ruleNotes(r));
      for (const r of op.fieldRules ?? []) lines.push(`Rule: ${between(r)}`, ...ruleNotes(r));
      return { verb: 'Add class', tone: 'add', title: op.label || op.localName, lines };
    }
    case 'addObjectProperty':
    case 'addDatatypeProperty':
    case 'addEitherProperty': {
      const lines: string[] = [];
      if (op.definition) lines.push(`“${op.definition}”`);
      if (op.domain?.length) lines.push(`Domain: ${list(op.domain)}`);
      if (op.range?.length) lines.push(op.op === 'addEitherProperty' ? `Its values: ${choiceWords(op.range, label)}` : `Range: ${list(op.range)}`);
      if (op.op !== 'addEitherProperty' && op.subPropertyOf?.length) lines.push(`Sub-property of ${list(op.subPropertyOf)}`);
      if (op.op === 'addObjectProperty') {
        if (op.codeList) lines.push(`Code list: ${label(op.codeList)}`);
        if (op.inverseOf) lines.push(`Inverse of ${label(op.inverseOf)}`);
        if (op.characteristics?.length) lines.push(`Characteristics: ${op.characteristics.join(', ')}`);
      } else if (op.op === 'addDatatypeProperty' && op.functional) lines.push('Functional');
      return { verb: op.op === 'addObjectProperty' ? 'Add object property' : op.op === 'addEitherProperty' ? 'Add property that takes links or text' : 'Add datatype property', tone: 'add', title: op.label || op.localName, lines };
    }
    case 'setPropertyKind':
      return {
        verb: 'Change the kind of', tone: 'modify', title: label(op.iri),
        lines: [{ eitherProperty: 'Its values can now be links or text', objectProperty: 'Its values are now always links', datatypeProperty: 'Its values are now always text, numbers or dates' }[op.kind], ...(op.range?.length ? [`Its values: ${choiceWords(op.range, label)}`] : [])],
      };
    case 'addDatatype':
      return { verb: 'Add datatype', tone: 'add', title: op.label || op.localName, lines: [...(op.definition ? [`“${op.definition}”`] : []), `Allows: ${datatypeText(op, label)}`] };
    case 'setDatatype':
      return { verb: 'Change what is allowed by', tone: 'modify', title: label(op.iri), lines: [`Now allows: ${datatypeText(op, label)}`] };
    case 'reuseTerm':
      return { verb: `Reuse ${op.kind === 'eitherProperty' ? 'property that takes links or text' : KIND_LABEL[op.kind].toLowerCase()}`, tone: 'add', title: op.label, lines: [`${op.iri}, defined by another vocabulary`, ...('range' in op && op.range?.length ? [`Its values: ${choiceWords(op.range, label)}`] : []), ...(op.comment ? [op.comment] : [])] };
    case 'stopReusingTerm':
      return { verb: 'Stop reusing', tone: 'remove', title: label(op.iri), lines: ['Nothing here uses it. The vocabulary that defines it still has it.'] };
    case 'addIndividual': {
      const lines = [`Instance of ${list(op.types)}`];
      if (op.definition) lines.unshift(`“${op.definition}”`);
      for (const [p, vs] of Object.entries(op.facts ?? {})) lines.push(`${label(p)}: ${vs.map((v) => (v.startsWith('http') ? label(v) : v)).join(', ')}`);
      return { verb: 'Add individual', tone: 'add', title: op.label || op.localName, lines };
    }
    case 'updateConcept':
      return { verb: 'Edit', tone: 'modify', title: label(op.iri), lines: Object.entries(op.set).map(([k, v]) => `${({ label: 'Label', definition: 'Definition', notation: 'Code', altLabels: 'Also known as', examples: 'Examples', editorialNote: 'Editorial note' } as Record<string, string>)[k] ?? k}: ${Array.isArray(v) ? v.join('; ') : v || '—'}`) };
    case 'updateAnnotations': {
      const lines = Object.entries(op.set)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join('; ') : String(v)}`);
      return { verb: 'Update annotations on', tone: 'modify', title: label(op.iri), lines };
    }
    case 'setSuperClasses':
      return { verb: 'Change superclasses of', tone: 'modify', title: label(op.iri), lines: [op.superClasses.length ? `Now a subclass of ${list(op.superClasses)}` : 'No longer a subclass of anything (top-level)'] };
    case 'setDomainRange': {
      const lines: string[] = [];
      if (op.domain) lines.push(`Domain: ${list(op.domain) || '(none)'}`);
      if (op.range) lines.push(`Range: ${list(op.range) || '(none)'}`);
      return { verb: 'Change domain/range of', tone: 'modify', title: label(op.iri), lines };
    }
    case 'addRestriction':
      return { verb: 'Add restriction to', tone: 'add', title: label(op.classIri), lines: [restrictionText(op.restriction, label), ...ruleNotes(op.restriction)] };
    case 'removeRestriction':
      return { verb: 'Remove restriction from', tone: 'remove', title: label(op.classIri), lines: [restrictionText(op.restriction, label)] };
    case 'updateRestriction': {
      const { messages, nodeKind, addressPattern } = op.set ?? {};
      return {
        verb: 'Change a rule of', tone: 'modify', title: label(op.classIri),
        lines: [restrictionText(op.restriction, label), ...ruleNotes({ messages, nodeKind, addressPattern }), ...(messages && !messages.length ? ['No message of its own'] : []), ...(nodeKind === null ? ['Values no longer need a web address'] : addressPattern === null ? ['Web addresses no longer have to look a certain way'] : [])],
      };
    }
    case 'addFieldRule':
      return { verb: 'Add rule to', tone: 'add', title: label(op.classIri), lines: [between(op.rule), ...ruleNotes(op.rule)] };
    case 'removeFieldRule':
      return { verb: 'Remove rule from', tone: 'remove', title: label(op.classIri), lines: [between(op.rule)] };
    case 'updateFieldRule':
      return { verb: 'Change a rule of', tone: 'modify', title: label(op.classIri), lines: [between(op.rule), ...(op.set?.messages?.length ? ruleNotes(op.set) : ['No message of its own'])] };
    case 'addDisjointness':
      return { verb: 'Declare disjoint', tone: 'add', title: list(op.classes), lines: ['Nothing can be an instance of more than one of these'] };
    case 'removeDisjointness':
      return { verb: 'Remove disjointness', tone: 'remove', title: list(op.classes), lines: [] };
    case 'setCharacteristics':
      return { verb: 'Set characteristics of', tone: 'modify', title: label(op.iri), lines: [op.characteristics.length ? op.characteristics.join(', ') : '(none)'] };
    case 'deprecateConcept':
      return { verb: 'Deprecate code', tone: 'deprecate', title: label(op.iri), lines: [op.reason, ...(op.replacedBy ? [`Replaced by ${label(op.replacedBy)}`] : [])] };
    case 'deprecateTerm':
      return { verb: 'Deprecate', tone: 'deprecate', title: label(op.iri), lines: [op.reason, ...(op.replacedBy ? [`Replaced by ${label(op.replacedBy)}`] : [])] };
    case 'removeTerm':
      return { verb: 'Remove term', tone: 'remove', title: label(op.iri), lines: ['Breaking: data using this term will no longer validate'] };
    case 'renameTerm':
      return { verb: 'Rename', tone: 'modify', title: label(op.iri), lines: [`New local name: ${op.newLocalName}`] };
    case 'setMetadata':
      return {
        verb: 'Update ontology metadata',
        tone: 'modify',
        title: '',
        lines: Object.entries(op.set).map(([k, v]) => k === 'license' ? `Licence: ${String(v)}` : k === 'licenseStatus' ? `Licence: ${v === 'none' ? 'none stated' : v ? 'not known' : '—'}` : `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`),
      };
    case 'setProfile':
      return op.profile
        ? { verb: 'Make the ontology a profile', tone: 'modify', title: '', lines: ['Rules about other vocabularies’ classes will hold only for data that follows it'] }
        : { verb: 'Stop the ontology being a profile', tone: 'modify', title: '', lines: ['Rules about other vocabularies’ classes will be claimed of everything in those classes'] };
    case 'addImport':
      return { verb: 'Import', tone: 'add', title: op.iri, lines: [] };
    default: {
      const o = op as { op: string };
      return { verb: o.op, tone: 'modify', title: '', lines: [JSON.stringify(op)] };
    }
  }
}

export function isClass(t: TermView): t is ClassView {
  return t.kind === 'class';
}
export function isProperty(t: TermView): t is PropertyView {
  return t.kind === 'objectProperty' || t.kind === 'datatypeProperty' || t.kind === 'eitherProperty' || t.kind === 'annotationProperty';
}
