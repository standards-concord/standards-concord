/**
 * Each edit of a change request in plain words, for the change request page and for release notes, so both say the same.
 */
import { addressPatternText } from '@concord/core/address-patterns';
import { type FieldRuleWords, fieldRuleText, fieldRuleWords } from '@concord/core/field-rules';
import { expandIRI } from '@concord/core/names';
import { TEXT_ANNOTATIONS } from '@concord/core/term-rules';
import { allTerms, datatypeText } from '@concord/core/terms';
import type { ChangeOp, ClassificationReason, FieldRule, OntologyView, PropertyView, Restriction, RuleMessage, TermView } from '@concord/core/types';

export function localName(iri: string): string {
  const m = iri.match(/[#/:]([^#/:]+)$/);
  return m ? m[1] : iri;
}

export function compactIri(iri: string, prefixes: Record<string, string> = {}): string {
  let best: [string, string] | undefined;
  for (const [p, ns] of Object.entries(prefixes)) {
    if (ns && iri.startsWith(ns) && (!best || ns.length > best[1].length)) best = [p, ns];
  }
  if (best) return `${best[0]}:${iri.slice(best[1].length)}`;
  const common: Record<string, string> = {
    'http://www.w3.org/2001/XMLSchema#': 'xsd',
    'http://www.w3.org/2002/07/owl#': 'owl',
    'http://www.w3.org/2000/01/rdf-schema#': 'rdfs',
    'http://www.w3.org/1999/02/22-rdf-syntax-ns#': 'rdf',
    'http://www.w3.org/2004/02/skos/core#': 'skos',
    'http://purl.org/dc/terms/': 'dcterms',
  };
  for (const [ns, p] of Object.entries(common)) if (iri.startsWith(ns)) return `${p}:${iri.slice(ns.length)}`;
  return iri;
}

const XSD_NS = 'http://www.w3.org/2001/XMLSchema#';
const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDFS_NS = 'http://www.w3.org/2000/01/rdf-schema#';

/**
 * Plain names for the datatypes people meet most, one per type so no constraint is lost (int is
 * "Integer (32-bit)", not "Integer"); anything else is spelled out from its local name.
 */
export const DATATYPE_NAMES: Readonly<Record<string, string>> = {
  [`${XSD_NS}string`]: 'String',
  [`${XSD_NS}boolean`]: 'Boolean',
  [`${XSD_NS}integer`]: 'Integer',
  [`${XSD_NS}int`]: 'Integer (32-bit)',
  [`${XSD_NS}long`]: 'Integer (64-bit)',
  [`${XSD_NS}short`]: 'Integer (16-bit)',
  [`${XSD_NS}byte`]: 'Integer (8-bit)',
  [`${XSD_NS}nonNegativeInteger`]: 'Non-negative integer',
  [`${XSD_NS}nonPositiveInteger`]: 'Non-positive integer',
  [`${XSD_NS}decimal`]: 'Decimal',
  [`${XSD_NS}double`]: 'Double',
  [`${XSD_NS}float`]: 'Float',
  [`${XSD_NS}date`]: 'Date',
  [`${XSD_NS}dateTime`]: 'Date and time',
  [`${XSD_NS}dateTimeStamp`]: 'Date and time with time zone',
  [`${XSD_NS}time`]: 'Time',
  [`${XSD_NS}duration`]: 'Duration',
  [`${XSD_NS}dayTimeDuration`]: 'Duration in days and time',
  [`${XSD_NS}yearMonthDuration`]: 'Duration in years and months',
  [`${XSD_NS}gYear`]: 'Year',
  [`${XSD_NS}gYearMonth`]: 'Year and month',
  [`${XSD_NS}gMonth`]: 'Month',
  [`${XSD_NS}gMonthDay`]: 'Month and day',
  [`${XSD_NS}gDay`]: 'Day of the month',
  [`${XSD_NS}anyURI`]: 'URI reference',
  [`${XSD_NS}language`]: 'Language tag',
  [`${RDF_NS}langString`]: 'Text with a language',
  [`${RDF_NS}HTML`]: 'HTML',
  [`${RDF_NS}XMLLiteral`]: 'XML',
  [`${RDF_NS}JSON`]: 'JSON',
  [`${RDF_NS}PlainLiteral`]: 'Text',
  [`${RDFS_NS}Literal`]: 'Any literal',
};

/**
 * A well-known datatype's plain name ("Boolean" for xsd:boolean), or undefined for any other IRI.
 * Unlisted XSD types are spelled out from their local name ("unsignedByte" → "Unsigned byte").
 */
export function datatypeName(iri: string): string | undefined {
  const known = DATATYPE_NAMES[iri];
  if (known) return known;
  if (!iri.startsWith(XSD_NS)) return undefined;
  const local = iri.slice(XSD_NS.length).replace(/([a-z])([A-Z])/g, (_, a: string, b: string) => `${a} ${b.toLowerCase()}`);
  return local ? local[0].toUpperCase() + local.slice(1) : undefined;
}

/** What the values of a “Link or text” property can be (docs/either-properties.md). */
export const ANY_LINK = 'http://www.w3.org/2002/07/owl#Thing';
export const ANY_TEXT = 'http://www.w3.org/2000/01/rdf-schema#Literal';

/** Properties that take links or text. The view leaves the list out when there are none. */
export const eitherProperties = (view?: OntologyView): PropertyView[] => view?.eitherProperties ?? [];

/** Whether a kind is text, a number or a date. The others are links. */
export const isTextKind = (iri: string, view?: OntologyView) => iri === ANY_TEXT || !!datatypeName(iri) || !!view?.datatypes?.some((d) => d.iri === iri);

export const kindWords = (iri: string, label: (iri: string) => string): string => (iri === ANY_LINK ? 'a link to anything' : iri === ANY_TEXT ? 'any text, number or date' : (datatypeName(iri) ?? label(iri)));

/** “Place or String”: a value is of any one of these. */
export const choiceWords = (kinds: string[], label: (iri: string) => string): string => {
  // Links first, as people think of them, whatever order their addresses put them in.
  const words = [...kinds].sort((a, b) => Number(isTextKind(a)) - Number(isTextKind(b))).map((k) => kindWords(k, label));
  return words.length > 1 ? `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}` : (words[0] ?? '');
};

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

const DETAIL_LABEL: Record<string, string> = {
  title: 'Title', description: 'Description', license: 'Licence', creators: 'Creators', contributors: 'Contributors', publisher: 'Publisher',
};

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
      if (op.ordered) lines.push('The order of its values matters');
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
    case 'setOrdered':
      return { verb: op.ordered ? 'Keep in order the values of' : 'Stop keeping in order the values of', tone: 'modify', title: label(op.iri), lines: [op.ordered ? 'The order of its values matters. Data gives them in one list.' : 'The order of its values no longer matters. Data gives each value by itself.'] };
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
        verb: 'Change the ontology’s details',
        tone: 'modify',
        title: '',
        lines: Object.entries(op.set).map(([k, v]) => (k === 'licenseStatus' ? `Licence: ${v === 'none' ? 'none stated' : v ? 'not known' : '—'}` : `${DETAIL_LABEL[k] ?? k}: ${(Array.isArray(v) ? v.join(', ') : String(v ?? '')) || 'none'}`)),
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
