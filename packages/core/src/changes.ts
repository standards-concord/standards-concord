/**
 * Structured change operations: the only way the platform mutates an ontology.
 *
 * `applyChangeOps` clones the input graph, validates every op against the
 * current state (so later ops can reference terms added by earlier ones) and
 * throws `ChangeOpError` on the first invalid op.
 */
import type { Store, Term } from 'n3';
import { derivesFrom } from './codemodel.js';
import { patternProblem } from './patterns.js';
import { addressPatternProblem } from './addressPatterns.js';
import { compare, valueSpace } from './valuespace.js';
import type { ChangeOp, DatatypeDefinition, FieldRule, IRI, PropertyCharacteristic, Restriction, RuleMessage, TermAnnotations } from './types.js';
import { LICENSE_STATUS_IRI, isLicenseStatus, licenseStatusOf } from './licence.js';
import { TEXT_ANNOTATIONS } from './termRules.js';
import { fieldRuleKey } from './fieldRules.js';
import { contributorIsData, creditProperty, moveCredits } from './credits.js';
import { chosenOrder, clearOrder, dropUnusedPlace, placeLast, setOrder } from './codeOrder.js';
import { sameOrder } from './codeSort.js';
import { isReused, usesOfReused, usesText } from './reuse.js';
import { rehomeRules, removeRuleClass, ruleHolder, setProfile, tidyRuleClasses, undeclareUnused, writeMark } from './profile.js';
import { RULE_DATATYPE, choicesOfDatatype, datatypesOf, isDatatypeValue, isKnownDatatype } from './datatypeChoices.js';
import { ANNOTATED_SOURCE, ANNOTATED_TARGET, RULE_COMPARISONS, RULE_MESSAGE, RULE_NODE_KIND, RULE_NOTE_PROPERTIES, RULE_PATTERN, checkedMessages, messageText, isRuleNote, readRuleNotes, sameMessages, watchAxiomNotes, writeRuleNotes } from './ruleNotes.js';
import { ruleValue } from './ruleValues.js';
import { checkRuleValue, checkTypesOf, checkedFieldRule, dropCodeFromFieldRules, dropComparisonsWith, dropTypeFromFieldRules, fieldRuleMessages, fieldRulesWithCode, findFieldRules, inFieldRule, keepOldCode, placeFieldRule, removeFieldRule, setFieldRuleMessages } from './fieldRuleEdits.js';
import { fieldRuleOf } from './fieldRuleGraph.js';
import {
  ANY_LINK, ANY_TEXT, EITHER_VOCABULARY, allowBeside, codesAllowed, declareEitherVocabulary, disallow, eitherRules, eitherRulesNaming, isEither, isTextKind, removeEitherRule,
  valueKinds, widestKinds, writeEitherNotes, writeEitherRule, RANGE_INCLUDES,
} from './eitherRules.js';
import { followsLink } from './linkedRules.js';
import { ORDERED, isOrderedProperty, markOrdered, orderProblems } from './orderedLists.js';
import { KIND_WORDS, fromEither, setValueKinds, toEither } from './propertyKind.js';
import { NS, RDF_TYPE, STANDARD_PREFIXES, expandIRI, isBuiltinDatatype, isSafeNamespace, isSafePrefix, isValidLocalName, isWellKnown, today } from './ns.js';
import {
  blankNode, canonical, defaultGraph, langLit, literal, nn, objects, readList, removeAxiom, removeBlankSubtree, subjects, typedLit, writeList,
  RDF_FIRST, RDF_REST, hasType } from './rdf.js';
import {
  CHARACTERISTIC_TYPES, CODE_ORDER, DATATYPE_FACETS, OntologyGraph, PROFILE, type RuleClass, type TermStyle, P, T, DOMAIN_HINTS, RANGE_HINTS, declareSkos, declareAnnotationProperties, looksLikeIRI, restrictionKey,
} from './graph.js';

export class ChangeOpError extends Error {
  opIndex: number;
  constructor(message: string, opIndex: number) {
    super(`op #${opIndex}: ${message}`);
    this.name = 'ChangeOpError';
    this.opIndex = opIndex;
  }
}

export interface ChangeContext {
  author?: string;
  date?: string;
  source?: string;
  /**
   * The record that caused the change (a change request, a fork), stamped as
   * dcterms:provenance on each term an edit creates. Unlike `source` it is
   * kept apart from the dcterms:source annotations people ask for, so content
   * comparisons can ignore it without losing those.
   */
  provenance?: string;
}

export interface ApplyResult {
  graph: OntologyGraph;
  warnings: string[];
  touched: string[];
}

/** What the header says with the profile mark's value, as an address or as text. */
const marksOf = (g: OntologyGraph) => g.store.getQuads(nn(g.ontologyIRI), null, null, null).filter((q) => q.object.value === PROFILE.o);

function failRuleClass(r: RuleClass): never {
  return fail(`<${r.iri}> only holds rules about <${r.target}>; change the rules of <${r.target}>, or link to that class, instead`);
}

const FIELD_RULE_OPS = new Set<ChangeOp['op']>(['addFieldRule', 'removeFieldRule', 'updateFieldRule']);

/** `after` sees what each edit touched, and the graph as it left it (replay.ts). */
export function applyChangeOps(graph: OntologyGraph, ops: ChangeOp[], ctx: ChangeContext = {}, after?: (i: number, touched: string[], graph: OntologyGraph) => void): ApplyResult {
  const g = graph.clone();
  const warnings: string[] = [];
  const all = new Set<string>();
  const tidyAxiomNotes = watchAxiomNotes(g.store);
  // The vocabulary's style, from the graph as the request found it, so one request never writes two styles.
  let style: TermStyle | undefined;
  const styleOf = () => (style ??= graph.termStyle());
  ops.forEach((op, i) => {
    const touched = new Set<string>();
    try {
      // A new rule leaves the codes of those before it as they are; any other edit may change them.
      g.choices = op.op === 'addRestriction' ? g.choices ?? new Map() : undefined;
      // Nor does an edit to one rule between properties change another.
      g.fieldRuleKeys = FIELD_RULE_OPS.has(op.op) ? g.fieldRuleKeys ?? new Map() : undefined;
      const before = aboutRecorded(g);
      const wasProfile = g.isProfile;
      // A recorded property that data uses too (ALSO_DATA) can go back to being only a record.
      const undone = op.op === 'stopReusingTerm' ? expandIRI(op.iri, g.prefixes) : undefined;
      const wasData = (iri: string) => iri === undone && iri in ALSO_DATA;
      const marks = new Set(marksOf(g).map((q) => q.predicate.value));
      const ruleClasses = new Map(g.ruleClasses().map((r) => [r.iri, r]));
      const noteProperties = [...new Set([...RULE_NOTE_PROPERTIES, RULE_DATATYPE, CODE_ORDER, ORDERED, ...EITHER_VOCABULARY])].filter((p) => g.store.countQuads(null, nn(p), null, null));
      const lists = orderProblems(g.store);
      applyOne(g, op, ctx, warnings, touched, styleOf);
      for (const [p, problems] of orderProblems(g.store)) for (const [k, problem] of problems) if (!lists.get(p)?.has(k)) fail(problem);
      for (const t of touched) if (ruleClasses.has(t)) failRuleClass(ruleClasses.get(t)!);
      tidyRuleClasses(g, ruleClasses.keys());
      tidyAxiomNotes();
      if (g.store.countQuads(null, nn(RANGE_INCLUDES), null, null)) {
        declareEitherVocabulary(g.store);
        g.prefixes.dcam ??= RANGE_INCLUDES.replace(/[^/]+$/, '');
      }
      for (const p of noteProperties) undeclareUnused(g, p);
      // Only setProfile unmarks a profile: an edit that declares, removes or renames the mark's property leaves it marked.
      if (op.op === 'renameTerm' && wasProfile) for (const q of marksOf(g)) if (!marks.has(q.predicate.value)) g.store.removeQuad(q);
      if (op.op === 'setProfile' ? g.isProfile : wasProfile) writeMark(g);
      // A link to a rule class (a source, a mapping, a fact) would make it an ordinary class, and switch its rules off.
      for (const r of ruleClasses.values()) if (g.isClassIri(r.iri)) {
        const now = g.ruleClassOf(r.iri);
        if (!now || now.strength !== r.strength) failRuleClass(r);
      }
      // Whatever an edit names or builds (a new term, a rename's destination, every class in a
      // disjointness), it may not end up changing the recorded provenance properties.
      const data = (iri: string) => !!ALSO_DATA[iri]?.some((kind) => g.kindsOf(iri).has(kind));
      for (const t of touched) if (!data(t) && !wasData(t)) notRecorded(t);
      // And whatever route it takes (a mapping, a class's own axioms, a rewritten list), it may not
      // add or remove a statement about them; only their declaration as annotation properties.
      // One that data records too (ALSO_DATA) can also be reused, and restricted like any other property.
      const after = aboutRecorded(g);
      const allowed = (k: string) => {
        const [s, p, o] = k.split(' ');
        return DECLARATIONS.has(k) || ((p === ON_PROPERTY || p === NS.sh + 'path' || RULE_COMPARISONS.includes(p)) && data(o)) || wasData(s) || (op.op === 'reuseTerm' && data(s) && s === expandIRI(op.iri, g.prefixes));
      };
      for (const k of after) if (!before.has(k) && !allowed(k)) notRecorded(k.split(' ').find((t) => ENGINE_RECORDED.has(t))!);
      for (const k of before) if (!after.has(k) && !allowed(k)) notRecorded(k.split(' ').find((t) => ENGINE_RECORDED.has(t))!);
      for (const t of touched) all.add(t);
    } catch (e) {
      if (e instanceof ChangeOpError) throw e;
      throw new ChangeOpError((e as Error).message, i);
    }
    after?.(i, [...touched].sort(), g);
  });
  g.choices = g.fieldRuleKeys = undefined;
  return { graph: g, warnings, touched: [...all].sort() };
}

class OpFail extends Error {}
const fail = (msg: string): never => {
  throw new OpFail(msg);
};

/**
 * Provenance the engine records itself when terms change (ChangeContext). It
 * isn't part of what a term means, so comparisons ignore it; edits may not
 * set or replace it, or a hand-written value would be ignored too, and a
 * recorded one could be forged.
 */
const ENGINE_RECORDED = new Set([P.provenance, P.created, P.contributor, NS.dcterms + 'modified']);
/**
 * The recorded properties that people's data also carries (when a note was made or changed, and by whom), so an
 * ontology may say how its records use them, and as what kind of property. OWL lets a property be an annotation or a data property, not both, so reusing one replaces
 * its declaration; what Concord records on terms is left out of the reasoner's reading
 * (reasoner.ts), where it would be data about whichever terms are individuals.
 * Credits have a property of their own then (credits.ts).
 */
const ALSO_DATA: Record<string, ('objectProperty' | 'datatypeProperty' | 'eitherProperty')[]> = { [P.created]: ['datatypeProperty'], [NS.dcterms + 'modified']: ['datatypeProperty'], [P.contributor]: ['objectProperty', 'datatypeProperty', 'eitherProperty'] };
/** The recorded dates, which can only hold a value. */
const isRecordDate = (iri: string) => !!ALSO_DATA[iri] && !ALSO_DATA[iri].includes('objectProperty');
const ON_PROPERTY = NS.owl + 'onProperty';
const DECLARATIONS = new Set([...ENGINE_RECORDED].map((p) => `${p} ${RDF_TYPE} ${T.AnnotationProperty}`));
/**
 * Every statement with a recorded property as its subject or object, as
 * "s p o" keys (blank nodes by label, so a rewritten list counts as changed).
 * Statements that merely use one as their predicate (the records) don't count.
 */
function aboutRecorded(g: OntologyGraph): Set<string> {
  const keys = new Set<string>();
  const key = (q: { subject: Term; predicate: Term; object: Term }) => `${q.subject.value} ${q.predicate.value} ${q.object.termType === 'Literal' ? JSON.stringify(q.object.value) : q.object.value}`;
  for (const iri of ENGINE_RECORDED) {
    for (const q of g.store.getQuads(nn(iri) as any, null, null, null)) keys.add(key(q));
    for (const q of g.store.getQuads(null, null, nn(iri) as any, null)) keys.add(key(q));
  }
  return keys;
}
const notRecorded = (pred: string) => {
  if (ENGINE_RECORDED.has(pred)) fail(`<${pred}> is recorded by Concord when a term changes and can't be changed by an edit; use dcterms:source or a note for provenance you want to state${pred in ALSO_DATA ? `, or reuse it as ${ALSO_DATA[pred].length > 1 ? 'a property' : 'a datatype property'} to say how your data uses it` : ''}`);
  return pred;
};

const ANNOTATION_FIELDS: Record<keyof Omit<TermAnnotations, 'mappings'>, string> = {
  label: P.label,
  definition: P.definition,
  comment: P.comment,
  altLabels: P.altLabel,
  examples: P.example,
  editorialNote: P.editorialNote,
  source: P.source,
};

/**
 * Compares two values of an annotation field the way an editor sees them:
 * whitespace-trimmed, with empty strings and missing values equal, and lists
 * compared as sets (RDF gives them no order).
 */
export function sameAnnotationValue(a: string | string[] | undefined, b: string | string[] | undefined): boolean {
  const norm = (v: string | string[] | undefined) =>
    Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim()).filter(Boolean))].sort() : v === undefined || v === null ? '' : String(v).trim();
  const x = norm(a);
  const y = norm(b);
  if (Array.isArray(x) || Array.isArray(y)) {
    const xs = Array.isArray(x) ? x : x ? [x] : [];
    const ys = Array.isArray(y) ? y : y ? [y] : [];
    return xs.length === ys.length && xs.every((v, i) => v === ys[i]);
  }
  return x === y;
}

/**
 * Give a well-known vocabulary its usual prefix when the ontology first uses it. A prefix that means something keeps
 * its meaning: stored edits, open change requests and SPARQL tests are written with it. schema: is
 * https://schema.org/ from the start, so the http addresses are sdo:, W3C's prefix for schema.org.
 */
function nameVocabulary(g: OntologyGraph, iri: string): void {
  if (Object.values(g.prefixes).some((ns) => ns && iri.startsWith(ns))) return;
  const found = [...Object.entries(STANDARD_PREFIXES), ['sdo', 'http://schema.org/'] as const].find(([, ns]) => iri.startsWith(ns));
  if (found && g.prefixes[found[0]] === undefined) g.prefixes[found[0]] = found[1];
}

function applyOne(g: OntologyGraph, op: ChangeOp, ctx: ChangeContext, warnings: string[], touched: Set<string>, styleOf: () => TermStyle): void {
  const s = g.store;
  const ex = (i: IRI) => expandIRI(i, g.prefixes);
  // No edit may add, change, rename, deprecate or remove the recorded provenance properties
  // themselves (removing dcterms:provenance as a term would erase every record).
  if ('iri' in op && typeof op.iri === 'string' && !(op.op === 'stopReusingTerm' && ex(op.iri) in ALSO_DATA) && !(op.op === 'reuseTerm' && op.kind !== 'class' && ALSO_DATA[ex(op.iri)]?.includes(op.kind))) notRecorded(ex(op.iri));
  // (The ontology header's created, contributors and modified are ordinary metadata people edit:
  // forks compare them field by field, and refuse only the fields they stamp themselves.)
  const notRuleClass = (iri: IRI) => {
    const r = g.ruleClassOf(iri);
    if (r) fail(`<${iri}> only holds rules about <${r.target}>; use <${r.target}> instead`);
  };
  const known = (iri: IRI) => g.isDeclared(iri) || isWellKnown(iri) || isBuiltinDatatype(iri) || inImports(g, iri);
  const requireKnown = (iri: IRI, what: string) => {
    notRuleClass(iri);
    if (!known(iri)) fail(`unknown ${what} <${iri}>: declare it first (or use a well-known vocabulary term)`);
    return iri;
  };
  const requireTerm = (iri: IRI) => {
    if (!g.isDeclared(iri)) fail(`term <${iri}> does not exist in this ontology`);
    return iri;
  };
  const requireClass = (iri: IRI) => {
    notRuleClass(iri);
    if (!g.isClassIri(iri) && !(isWellKnown(iri) && !isBuiltinDatatype(iri)) && !inImports(g, iri)) fail(`<${iri}> is not a declared class`);
    return iri;
  };
  const add = (subj: Term | string, p: string, o: Term) => s.addQuad((typeof subj === 'string' ? nn(subj) : subj) as any, nn(p), o as any);
  const removeAll = (subj: string, p: string, filter: (t: Term) => boolean = () => true) => {
    for (const o of objects(s, subj, p)) {
      if (!filter(o)) continue;
      s.removeQuad(nn(subj), nn(p), o as any, defaultGraph());
      removeBlankSubtree(s, o);
    }
  };
  const date = ctx.date ?? today();
  const usedAnnotations = new Set<string>();
  const annotate = (iri: string, set: TermAnnotations) => {
    for (const [field, defaultPred] of Object.entries(ANNOTATION_FIELDS) as [keyof typeof ANNOTATION_FIELDS, string][]) {
      const pred = field === 'label' && (g.kindsOf(iri).has('concept') || g.kindsOf(iri).has('conceptScheme')) ? P.prefLabel : defaultPred;
      const v = set[field];
      if (v === undefined) continue;
      // Replace English/untagged values; keep other-language translations.
      removeAll(iri, pred, (t) => t.termType !== 'Literal' || !('language' in t) || !(t as any).language || (t as any).language.startsWith('en'));
      const values = Array.isArray(v) ? v : [v];
      for (const val of values) {
        if (val === '' || val === null) continue;
        if (field === 'source') add(iri, pred, looksLikeIRI(val) ? nn(val) : literal(val));
        else add(iri, pred, langLit(val.trim()));
        usedAnnotations.add(pred);
      }
    }
    if (set.mappings) {
      for (const [p, targets] of Object.entries(set.mappings)) {
        const pred = notRecorded(ex(p));
        removeAll(iri, pred);
        for (const t of targets) add(iri, pred, nn(ex(t)));
        usedAnnotations.add(pred);
      }
    }
  };
  const setOrdered = (iri: string, ordered: boolean) => {
    if (ordered) for (const k of g.view().classes) for (const r of k.fieldRules ?? []) if (r.kind === 'compare' && (r.property === iri || r.other === iri)) {
      fail(`a rule of <${k.iri}> compares <${iri}> with another property, which can't be done with a list: remove that rule first`);
    } else if (followsLink(r) && [r.link, r.property].includes(iri)) fail(`a rule of <${k.iri}> uses <${iri}> to look at a linked record, which can't be done with a list: remove that rule first`);
    markOrdered(s, iri, ordered);
    if (!ordered) return;
    usedAnnotations.add(ORDERED);
    g.prefixes.linkml ??= ORDERED.replace(/[^/]+$/, '');
  };
  // A vocabulary written in RDFS and SKOS gets new classes and properties in its own style (see addClass).
  const skosStyle = () => styleOf().kind === 'rdfs-skos';
  // skos:broader only to a parent that is itself a concept: to anything else (schema:Thing, a class that isn't one) it is
  // a lint error.
  const broaderTo = (iri: string, parent: string) => {
    if (hasType(s, parent, T.Concept)) add(iri, P.broader, nn(parent));
  };
  // A new term goes in its parents' concept scheme when they share exactly one, as the vocabulary's own terms are.
  const inParentsScheme = (iri: string, parents: string[]) => {
    const schemes = [...new Set(parents.filter((p) => hasType(s, p, T.Concept)).flatMap((p) => objects(s, p, P.inScheme).map((t) => t.value)))];
    if (schemes.length === 1) add(iri, P.inScheme, nn(schemes[0]));
  };
  const newTerm = (localName: string, kind: 'class' | 'property' | 'individual', type: string, fields: TermAnnotations & { label: string; definition?: string }, alsoTypes: string[] = []) => {
    if (!isValidLocalName(localName, kind)) {
      fail(`invalid local name "${localName}": ${kind === 'class' ? 'classes use UpperCamelCase' : kind === 'property' ? 'properties use lowerCamelCase' : 'individuals use letters, digits and hyphens'} with no spaces or underscores`);
    }
    if (!g.namespace) fail('ontology has no namespace (no owl:Ontology header)');
    const iri = notRecorded(g.namespace + localName);
    if (s.countQuads(nn(iri), null, null, null) > 0) fail(`term <${iri}> already exists`);
    if (!fields.label?.trim()) fail('label is required');
    if (kind !== 'individual' && !fields.definition?.trim()) fail('definition is required');
    const clash = findLabel(g, fields.label);
    if (clash) warnings.push(`label "${fields.label}" is already used by <${clash}>`);
    add(iri, RDF_TYPE, nn(type));
    for (const t of alsoTypes) add(iri, RDF_TYPE, nn(t));
    if (type === T.Concept || type === T.ConceptScheme) add(iri, RDF_TYPE, nn(T.NamedIndividual));
    annotate(iri, fields);
    if (g.ontologyIRI) add(iri, P.isDefinedBy, nn(g.ontologyIRI));
    add(iri, P.created, typedLit(date, NS.xsd + 'date'));
    if (ctx.author) add(iri, creditProperty(g), looksLikeIRI(ctx.author) ? nn(ctx.author) : literal(ctx.author));
    if (ctx.source && !(fields.source ?? []).includes(ctx.source)) add(iri, P.source, looksLikeIRI(ctx.source) ? nn(ctx.source) : literal(ctx.source));
    usedAnnotations.add(P.created).add(P.definition);
    if (ctx.author) usedAnnotations.add(creditProperty(g));
    if (ctx.provenance) add(iri, P.provenance, literal(ctx.provenance));
    if (ctx.source || fields.source?.length) usedAnnotations.add(P.source);
    if (ctx.provenance) usedAnnotations.add(P.provenance);
    touched.add(iri);
    return iri;
  };

  const requireScheme = (iri: string) => {
    if (g.term(iri)?.kind !== 'conceptScheme') fail(`<${iri}> is not a code list (skos:ConceptScheme)`);
    return iri;
  };
  const requireCode = (iri: string) => {
    const t = g.term(iri);
    if (t?.kind !== 'concept') return fail(`<${iri}> is not a code (skos:Concept)`);
    return t;
  };
  const checkNotation = (scheme: string[], notation: string | undefined, except?: string) => {
    if (!notation?.trim()) return;
    if (scheme.some((list) => subjects(s, P.inScheme, list).some((c) => c.value !== except && objects(s, c.value, RDF_TYPE).some((t) => t.value === T.Concept) && objects(s, c.value, P.notation).some((n) => n.value === notation.trim())))) fail(`notation "${notation.trim()}" is already used in this code list`);
  };
  const checkBroader = (iri: string, schemes: string[], broader: string) => {
    const parent = requireCode(broader);
    if (!parent.inScheme.some((i) => schemes.includes(i))) fail('broader code must be in the same scheme');
    const seen = new Set<string>();
    const todo = [broader];
    while (todo.length) {
      const next = todo.pop()!;
      if (next === iri) fail('moving this code would create a broader cycle');
      if (seen.has(next)) continue;
      seen.add(next);
      const t = g.term(next);
      if (t?.kind === 'concept') todo.push(...t.broader);
    }
  };
  /** In each of these lists, a code is at the top exactly when none of its parents is in the list. */
  const settleTop = (iri: string, schemes: string[]) => {
    const parents = objects(s, iri, P.broader);
    for (const scheme of schemes) {
      if (parents.some((p) => s.countQuads(p as any, nn(P.inScheme), nn(scheme), null))) s.removeQuad(nn(iri), nn(P.topConceptOf), nn(scheme), defaultGraph());
      else add(iri, P.topConceptOf, nn(scheme));
    }
  };
  /** In a list with an order of its own, a new code goes last. */
  const goesLast = (iri: string, scheme: string) => {
    if (placeLast(g, scheme, iri)) usedAnnotations.add(CODE_ORDER);
  };
  /** The lists that two codes are both in. */
  const sharedLists = (a: string, b: string) => objects(s, a, P.inScheme).map((t) => t.value).filter((i) => s.countQuads(nn(b), nn(P.inScheme), nn(i), null));
  const newRestriction = (given: Restriction): Restriction => {
    const r = normaliseRestriction(g, given, ex, requireKnown);
    const text = TEXT_ANNOTATIONS.has(r.property);
    if (!text && isBuiltinTerm(r.property) && !g.kindsOf(r.property).has('objectProperty') && !g.kindsOf(r.property).has('datatypeProperty')) {
      fail(`<${r.property}> is part of OWL, RDF or XML Schema, so a class can't have a rule about it (only about rdfs:label and rdfs:comment)`);
    }
    if (text && r.oneOf) fail(`<${r.property}> holds text, so its values can't be codes`);
    if (text && (r.filler ? r.kind === 'value' || !isDatatype(g, r.filler) : r.kind === 'value' && r.literal === undefined)) fail(`<${r.property}> holds text, so its values need a datatype`);
    if (r.kind === 'value' && r.literal !== undefined && !text) checkRuleValue(g, r);
    listOnly(r);
    const datatypes = datatypesIn(g, r);
    if (datatypes.length) {
      if (r.kind !== 'only') fail('only an "only" restriction can list datatypes');
      if (datatypes.length < r.oneOf!.length) fail('a rule can list codes or datatypes, not both: give each a rule of its own');
      const slip = datatypes.find((d) => !isKnownDatatype(s, d));
      if (slip) fail(`<${slip}> is not a datatype that exists`);
      // On a property that takes links or text, they are plain values of a check on data.
      if (isEither(s, r.property)) return r;
      const kinds = g.kindsOf(RULE_DATATYPE);
      if (kinds.has('objectProperty') || kinds.has('datatypeProperty')) fail(`Concord keeps the datatypes a rule lists with <${RULE_DATATYPE}>, which this ontology uses as a property of its data`);
      return r;
    }
    for (const code of r.oneOf ?? []) {
      const kinds = g.kindsOf(code);
      if (!kinds.has('concept') && !kinds.has('individual') && !isPropertyValue(g, code)) fail(`<${code}> is not a code in this ontology, so a rule can't allow it: add it to a code list first`);
    }
    return r;
  };
  /** Writes a checked rule, with its message and address setting, on the class or the rule class it belongs on. */
  const addRule = (cls: string, r: Restriction) => {
    // Checks on data, and no claim, so they need no rule class to keep them from being one.
    if (isEither(s, r.property)) return void writeEitherRule(s, cls, r);
    const holder = ruleHolder(g, cls, r.strength);
    const node = writeRestriction(g, r);
    add(holder, P.subClassOf, node);
    setNotes(holder, node, { ...r, datatypes: datatypesIn(g, r) });
  };
  const setNotes = (holder: string, node: Term, notes: Pick<Restriction, 'messages' | 'nodeKind' | 'addressPattern'> & { datatypes?: string[] }) => {
    writeRuleNotes(s, holder, node, notes);
    if (notes.messages?.length) usedAnnotations.add(RULE_MESSAGE);
    if (notes.nodeKind) usedAnnotations.add(RULE_NODE_KIND);
    if (notes.addressPattern !== undefined) usedAnnotations.add(RULE_PATTERN);
    if (notes.datatypes?.length) usedAnnotations.add(RULE_DATATYPE);
  };
  const newFieldRule = (given: FieldRule): FieldRule => checkedFieldRule(g, given, ex, { known: (iri) => { requireKnown(iri, 'property'); }, warnings });
  const listOnly = (r: Restriction) => {
    if (r.filler && r.kind !== 'only' && r.kind !== 'value' && isEither(s, r.property) && g.term(r.filler)?.kind === 'conceptScheme') fail(`<${r.filler}> is a code list, so it needs an "only" restriction`);
  };
  const setCodeList = (property: string, scheme: string | null, onClass?: string) => {
    const either = isEither(s, property);
    if (!either && !g.listedKinds(property).has('objectProperty')) fail(`<${property}> is not an object property`);
    if (either && onClass === undefined) fail(`<${property}> takes links or text, so its code list is set on each class that uses it (onClass)`);
    if (scheme !== null) requireScheme(scheme);
    if (onClass !== undefined) {
      requireClass(onClass);
      if (either) {
        const old = eitherRules(s, onClass).filter(({ rule }) => rule.property === property && rule.kind === 'only' && !rule.strength && rule.filler && g.term(rule.filler)?.kind === 'conceptScheme');
        if (scheme === null && !old.length) fail(`<${onClass}> has no code list for <${property}>`);
        for (const { node } of old) removeEitherRule(s, onClass, node);
        if (scheme !== null) writeEitherRule(s, onClass, { property, kind: 'only', filler: scheme });
        touched.add(onClass);
        return;
      }
      const lists = g.ruleNodes(onClass).filter(({ node, strength }) => {
        const r = strength ? undefined : g.restrictionOf(node);
        return r?.kind === 'only' && r.property === property && (g.term(r.filler ?? '')?.kind === 'conceptScheme' || !!listNamedBy(g, node));
      });
      if (scheme === null && !lists.length) fail(`<${onClass}> has no code list for <${property}>`);
      // Made before the old list goes, so that a rule class emptied by that keeps its name.
      const holder = scheme === null ? undefined : ruleHolder(g, onClass);
      const said = lists.flatMap(({ holder: old, node }) => readRuleNotes(s, old, node).messages ?? []);
      if (said.length) warnings.push(`the message of <${onClass}>'s old code list rule for <${property}> went with it: ${said.map(messageText).join(', ')}`);
      for (const { holder: old, node } of lists) {
        s.removeQuad(nn(old), nn(P.subClassOf), node as any, defaultGraph());
        removeBlankSubtree(s, node);
      }
      // Rules of the classes above it hold here too.
      const above = new Set<string>([onClass]);
      for (const c of above) for (const o of objects(s, c, P.subClassOf)) if (o.termType === 'NamedNode') above.add(o.value);
      if (scheme !== null) for (const c of above) for (const { node, strength } of g.ruleNodes(c)) {
        const r = strength ? undefined : g.restrictionOf(node);
        if (r?.kind !== 'only' || r.property !== property || !r.filler || r.filler === scheme || r.filler === T.Thing) continue;
        if (g.term(r.filler)?.kind !== 'conceptScheme') warnings.push(`<${c}> already says the values of <${property}> are of the class <${r.filler}>, so data has to say that of each code as well. Remove that restriction if the list is enough`);
        else warnings.push(`<${property}> takes its values from <${r.filler}> on <${c}>, which <${onClass}> is a kind of, so on <${onClass}> only codes in both lists are allowed`);
      }
      const everywhere = g.term(property);
      const outer = everywhere && 'codeList' in everywhere ? everywhere.codeList : undefined;
      if (scheme !== null && outer && outer !== scheme) warnings.push(`<${property}> already takes its values from <${outer}> everywhere, so on <${onClass}> only codes in both lists are allowed`);
      if (holder && scheme !== null) add(holder, P.subClassOf, writeRestriction(g, { property, kind: 'only', filler: scheme }));
      touched.add(onClass);
      return;
    }
    if (scheme !== null && !property.startsWith(g.namespace)) warnings.push(`<${property}> belongs to another vocabulary, so its code list applies to every use of it. Set it on a class (onClass) instead`);
    removeAll(property, P.range);
    if (scheme !== null) {
      add(property, P.range, codeListClass(g, scheme));
    }
    touched.add(property);
  };

  /** The kinds of value a property can have, both links and text among them. */
  const checkedKinds = (given: IRI[]): IRI[] => {
    if (!Array.isArray(given) || given.length > MAX_KINDS) fail(`range lists the kinds of value, at most ${MAX_KINDS}`);
    const kinds = widestKinds(s, given.map(ex).map((k) => requireKnown(k, 'range')));
    for (const k of kinds) if (!isTextKind(s, k) && k !== ANY_LINK) (g.term(k)?.kind === 'conceptScheme' ? fail(`<${k}> is a code list, so allow it with a rule on each class instead`) : requireClass(k));
    if (!kinds.some((k) => isTextKind(s, k)) || kinds.every((k) => isTextKind(s, k))) fail('a property that takes links or text needs both in its range: a class (or owl:Thing for a link to anything) and a datatype (or rdfs:Literal for any text, number or date)');
    return kinds;
  };

  switch (op.op) {
    case 'addConceptScheme': {
      declareSkos(s);
      newTerm(op.localName, 'class', T.ConceptScheme, op);
      break;
    }
    case 'addConcept': {
      const scheme = requireScheme(ex(op.scheme));
      if (!op.definition?.trim()) fail('definition is required');
      checkNotation([scheme], op.notation);
      const broader = op.broader ? ex(op.broader) : undefined;
      if (broader) checkBroader(g.namespace + op.localName, [scheme], broader);
      declareSkos(s);
      const iri = newTerm(op.localName, 'individual', T.Concept, op);
      add(iri, P.inScheme, nn(scheme));
      add(iri, broader ? P.broader : P.topConceptOf, nn(broader ?? scheme));
      if (op.notation?.trim()) add(iri, P.notation, literal(op.notation.trim()));
      goesLast(iri, scheme);
      break;
    }
    case 'reuseConcept': {
      const iri = ex(op.iri);
      // Real parsers decide: one malformed address would make every published file unreadable to them.
      if (!looksLikeIRI(iri) || !isSafeNamespace(iri)) fail(`<${iri.slice(0, 200)}> is not an absolute http(s) or urn IRI`);
      if (iri.startsWith(g.namespace)) fail(`<${iri}> is in this ontology's own namespace; add it as a new code instead`);
      if ([NS.owl, NS.rdf, NS.rdfs, NS.xsd, NS.skos].some((n) => iri.startsWith(n))) fail(`<${iri}> is part of a language this ontology is written in, so it can't be a code`);
      if (g.isDeclared(iri)) fail(`<${iri}> is already declared in this ontology${isPropertyValue(g, iri) ? '. It is a property: a rule on a class can list properties as the values it allows, without a code list' : ''}`);
      const scheme = requireScheme(ex(op.scheme));
      if (!op.label?.trim()) fail('label is required');
      checkNotation([scheme], op.notation);
      const broader = op.broader ? ex(op.broader) : undefined;
      if (broader) checkBroader(iri, [scheme], broader);
      declareSkos(s);
      const clash = findLabel(g, op.label);
      if (clash) warnings.push(`label "${op.label}" is already used by <${clash}>`);
      add(iri, RDF_TYPE, nn(T.Concept));
      add(iri, RDF_TYPE, nn(T.NamedIndividual));
      nameVocabulary(g, iri);
      annotate(iri, { label: op.label, definition: op.definition });
      add(iri, P.inScheme, nn(scheme));
      add(iri, broader ? P.broader : P.topConceptOf, nn(broader ?? scheme));
      if (op.notation?.trim()) add(iri, P.notation, literal(op.notation.trim()));
      goesLast(iri, scheme);
      touched.add(iri);
      break;
    }
    case 'updateConcept': {
      const iri = requireTerm(notRecorded(ex(op.iri)));
      const current = g.term(iri);
      if (current?.kind !== 'concept' && current?.kind !== 'conceptScheme') fail(`<${iri}> is not a code or code list`);
      const term = current!;
      for (const field of Object.keys(op.set)) {
        if (!['label', 'definition', 'notation', 'altLabels', 'examples', 'editorialNote'].includes(field)) fail(`cannot update unknown field "${field}"`);
        if (term.kind === 'conceptScheme' && (field === 'notation' || field === 'examples')) fail(`code lists have no ${field}`);
      }
      for (const [field, value] of Object.entries(op.expect ?? {})) {
        if (!['label', 'definition', 'notation', 'altLabels', 'examples', 'editorialNote'].includes(field)) fail(`cannot check unknown field "${field}"`);
        if (!sameAnnotationValue(value, (term as unknown as Record<string, string | string[] | undefined>)[field])) fail(`the ${field} of <${iri}> has changed since this edit was proposed; revise the edit against the current value`);
      }
      if (op.set.label !== undefined && !op.set.label.trim()) fail('label cannot be empty');
      if (op.set.notation !== undefined) {
        checkNotation(requireCode(iri).inScheme, op.set.notation, iri);
        removeAll(iri, P.notation);
        if (op.set.notation.trim()) add(iri, P.notation, literal(op.set.notation.trim()));
      }
      annotate(iri, op.set);
      declareSkos(s);
      touched.add(iri);
      break;
    }
    case 'moveConcept': {
      const iri = requireTerm(notRecorded(ex(op.iri)));
      const code = requireCode(iri);
      const scheme = op.scheme === undefined ? undefined : ex(op.scheme);
      if (scheme !== undefined && !code.inScheme.includes(scheme)) fail(`<${iri}> is not in the code list <${scheme}>`);
      const parents = scheme === undefined ? code.broader : code.broader.filter((b) => sharedLists(iri, b).includes(scheme));
      if (op.expect && (parents[0] ?? null) !== (op.expect.broader === null ? null : ex(op.expect.broader))) {
        fail(`the parent of <${iri}> has changed since this edit was proposed; revise the edit against the current parent`);
      }
      if (!code.inScheme.length) fail('code has no scheme');
      const broader = op.broader === null ? null : ex(op.broader);
      if (broader) checkBroader(iri, scheme === undefined ? code.inScheme : [scheme], broader);
      // A parent in another of its lists stays: the move is only in the lists that the new parent is in.
      const moved = broader ? sharedLists(iri, broader) : scheme === undefined ? code.inScheme : [scheme];
      removeAll(iri, P.broader, (b) => {
        const lists = sharedLists(iri, b.value);
        return !lists.length || lists.some((i) => moved.includes(i));
      });
      if (broader) add(iri, P.broader, nn(broader));
      settleTop(iri, code.inScheme);
      declareSkos(s);
      touched.add(iri);
      break;
    }
    case 'addConceptToScheme': {
      const iri = requireTerm(notRecorded(ex(op.iri)));
      const code = requireCode(iri);
      const scheme = requireScheme(ex(op.scheme));
      if (code.inScheme.includes(scheme)) fail(`<${iri}> is already in the code list <${scheme}>`);
      for (const n of objects(s, iri, P.notation)) checkNotation([scheme], n.value, iri);
      const broader = op.broader ? ex(op.broader) : undefined;
      if (broader) checkBroader(iri, [scheme], broader);
      declareSkos(s);
      add(iri, P.inScheme, nn(scheme));
      goesLast(iri, scheme);
      if (broader) add(iri, P.broader, nn(broader));
      // Codes under it that were in this list already now sit under it there.
      for (const c of [iri, ...code.narrower.filter((n) => sharedLists(iri, n).includes(scheme))]) {
        settleTop(c, [scheme]);
        touched.add(c);
      }
      break;
    }
    case 'setCodeOrder': {
      const scheme = requireScheme(requireTerm(ex(op.scheme)));
      const now = chosenOrder(g, scheme);
      if (op.expect !== undefined && (op.expect === null ? now : !now || !sameOrder(op.expect.map(ex), now))) fail(`the order of the code list <${scheme}> has changed since this edit was proposed; look at it again`);
      if (op.order === null) for (const list of clearOrder(g, scheme)) (touched.add(list), warnings.push(`the code list <${list}> has no order of its own now either, as it shares its codes with <${scheme}>`));
      else {
        if (!Array.isArray(op.order) || op.order.some((c) => typeof c !== 'string')) fail('order must be a list of codes, or null for none');
        const { late, followed } = setOrder(g, scheme, op.order.map(ex));
        if (late.length) warnings.push(`the order leaves out ${late.map((c) => `<${c}>`).join(', ')}, so ${late.length === 1 ? 'it goes' : 'they go'} last`);
        for (const list of followed) (touched.add(list), warnings.push(`the code list <${list}> is in this order now too, as all its codes are in <${scheme}>'s order`));
        usedAnnotations.add(CODE_ORDER);
      }
      touched.add(scheme);
      break;
    }
    case 'removeConceptFromScheme': {
      const iri = requireTerm(notRecorded(ex(op.iri)));
      const code = requireCode(iri);
      const scheme = ex(op.scheme);
      if (!code.inScheme.includes(scheme)) fail(`<${iri}> is not in the code list <${scheme}>`);
      if (code.inScheme.length === 1) fail(`<${iri}> is in no other code list, so it can't be taken out of this one: deprecate it instead`);
      const narrower = code.narrower.filter((n) => sharedLists(iri, n).includes(scheme));
      for (const p of [P.inScheme, P.topConceptOf]) s.removeQuad(nn(iri), nn(p), nn(scheme), defaultGraph());
      dropUnusedPlace(g, iri);
      s.removeQuad(nn(scheme), nn(NS.skos + 'hasTopConcept'), nn(iri), defaultGraph());
      // A parent or a narrower code that it no longer shares any list with is let go.
      removeAll(iri, P.broader, (b) => !sharedLists(iri, b.value).length);
      settleTop(iri, code.inScheme.filter((i) => i !== scheme));
      for (const n of narrower) {
        if (!sharedLists(iri, n).length) s.removeQuad(nn(n), nn(P.broader), nn(iri), defaultGraph());
        settleTop(n, [scheme]);
        touched.add(n);
        warnings.push(`<${n}> was under <${iri}>, so it is now higher up in <${scheme}>`);
      }
      declareSkos(s);
      touched.add(iri);
      break;
    }
    case 'deprecateConcept': {
      const iri = requireTerm(notRecorded(ex(op.iri)));
      const code = requireCode(iri);
      if (!op.reason?.trim()) fail('a deprecation reason is required');
      const replacement = op.replacedBy ? ex(op.replacedBy) : undefined;
      if (replacement) {
        if (replacement === iri) fail('a code cannot be replaced by itself');
        const other = requireCode(replacement);
        if (!code.inScheme.length || !code.inScheme.every((i) => other.inScheme.includes(i))) fail('replacement code must be in the same scheme');
      }
      deprecate(g, iri, op.reason, replacement);
      declareSkos(s);
      usedAnnotations.add(P.historyNote);
      if (replacement) usedAnnotations.add(P.replacedBy);
      touched.add(iri);
      break;
    }
    case 'setCodeList': {
      setCodeList(ex(op.property), op.scheme === null ? null : ex(op.scheme), op.onClass === undefined ? undefined : ex(op.onClass));
      break;
    }
    case 'addClass': {
      const supers = (op.subClassOf ?? []).map(ex).map(notRecorded).map(requireClass);
      const eqs = (op.equivalentTo ?? []).map(ex).map(notRecorded).map(requireClass);
      const disj = (op.disjointWith ?? []).map(ex).map(notRecorded).map(requireClass);
      const restrictions = (op.restrictions ?? []).map(newRestriction);
      const fieldRules = (op.fieldRules ?? []).map(newFieldRule);
      if (new Set(fieldRules.map(fieldRuleKey)).size !== fieldRules.length) fail('the same rule between properties is there twice');
      // In an RDFS and SKOS vocabulary such as DPV: rdfs:Class and skos:Concept (so the label is a skos:prefLabel), and each
      // parent given by skos:broader as well as rdfs:subClassOf, as its own terms are.
      const skos = skosStyle();
      const iri = newTerm(op.localName, 'class', skos ? T.RdfsClass : T.Class, op, skos ? [T.Concept] : []);
      for (const sc of supers) {
        add(iri, P.subClassOf, nn(sc));
        if (skos) broaderTo(iri, sc);
      }
      if (skos) inParentsScheme(iri, supers);
      for (const e of eqs) add(iri, P.equivalentClass, nn(e));
      for (const d of disj) add(iri, P.disjointWith, nn(d));
      for (const r of restrictions) addRule(iri, r);
      for (const r of fieldRules) {
        checkTypesOf(g, iri, r);
        placeFieldRule(g, iri, r);
      }
      break;
    }
    case 'addObjectProperty':
    case 'addDatatypeProperty': {
      const isObj = op.op === 'addObjectProperty';
      const domain = (op.domain ?? []).map(ex).map(requireClass);
      const range = (op.range ?? []).map(ex).map((r) => requireKnown(r, 'range'));
      for (const r of range) {
        const dt = isDatatype(g, r);
        if (isObj && dt) fail(`object property range <${r}> is a datatype; use addDatatypeProperty`);
        if (!isObj && !dt) fail(`datatype property range <${r}> must be an XSD/RDF datatype`);
      }
      const supers = (op.subPropertyOf ?? []).map(ex).map((p) => requireKnown(p, 'super-property'));
      const inverse = isObj && op.inverseOf ? requireKnown(ex(op.inverseOf), 'inverse property') : undefined;
      for (const other of [...supers, ...(inverse ? [inverse] : [])]) if (isEither(s, other)) fail(`<${other}> takes links or text, so it can't be a super-property or an inverse`);
      const characteristics = isObj ? (op.characteristics ?? []) : op.functional ? (['functional'] as PropertyCharacteristic[]) : [];
      // In an RDFS and SKOS vocabulary: rdf:Property and skos:Concept, with domains and ranges given the way its own
      // properties give them (DPV uses only dcam: and schema: domainIncludes and rangeIncludes, never rdfs:domain). It keeps
      // its OWL type too: the reasoner can't read a functional property, an inverse, a code list or a rule on one without
      // it, and nothing else would say whether it takes links or values.
      const skos = skosStyle();
      const owlType = isObj ? T.ObjectProperty : T.DatatypeProperty;
      const iri = newTerm(op.localName, 'property', skos ? T.RdfProperty : owlType, op, skos ? [owlType, T.Concept] : []);
      for (const d of domain) for (const p of skos ? styleOf().domainBy : [P.domain]) add(iri, p, nn(d));
      for (const r of range) for (const p of skos ? styleOf().rangeBy : [P.range]) add(iri, p, nn(r));
      for (const sp of supers) {
        add(iri, P.subPropertyOf, nn(sp));
        if (skos) broaderTo(iri, sp);
      }
      if (skos) inParentsScheme(iri, supers);
      if (inverse) add(iri, P.inverseOf, nn(inverse));
      for (const c of characteristics) add(iri, RDF_TYPE, nn(characteristicType(c)));
      if (op.ordered) setOrdered(iri, true);
      if (!domain.length) warnings.push(`<${iri}> has no domain`);
      if (isObj && op.codeList) {
        if (range.length) fail('codeList replaces range; specify only codeList');
        setCodeList(iri, ex(op.codeList));
      }
      if (!range.length && !(isObj && op.codeList)) warnings.push(`<${iri}> has no range`);
      break;
    }
    case 'addEitherProperty': {
      const domain = (op.domain ?? []).map(ex).map(requireClass);
      const range = checkedKinds(op.range);
      const iri = newTerm(op.localName, 'property', T.AnnotationProperty, op);
      for (const d of domain) add(iri, P.domain, nn(d));
      setValueKinds(g, iri, range);
      if (op.ordered) setOrdered(iri, true);
      if (!domain.length) warnings.push(`<${iri}> has no domain`);
      break;
    }
    case 'setPropertyKind': {
      const iri = requireTerm(ex(op.iri));
      const words = KIND_WORDS[op.kind];
      if (!words) fail(`unknown property kind "${String(op.kind)}": use eitherProperty, objectProperty or datatypeProperty`);
      const kinds = g.kindsOf(iri);
      const now = (['eitherProperty', 'objectProperty', 'datatypeProperty'] as const).filter((k) => kinds.has(k));
      if (!now.length) fail(`<${iri}> is not an object or datatype property`);
      if (now.length === 1 && now[0] === op.kind) fail(`<${iri}> is already ${words}`);
      if (isRecordDate(iri)) fail(`<${iri}> always holds a date, which Concord records too, so it can't take links`);
      const change = { g, iri, warnings, fail, addRule: (cls: string, r: Restriction) => { addRule(cls, r); touched.add(cls); } };
      if (op.kind === 'eitherProperty') toEither({ ...change, range: op.range && checkedKinds(op.range) });
      else {
        if (now[0] !== 'eitherProperty') fail(`to make <${iri}> ${words}, make it take links or text first, or add a property of its own`);
        const text = op.kind === 'datatypeProperty';
        const range = op.range?.map(ex).map((r) => requireKnown(r, 'range'));
        for (const r of range ?? []) if (isTextKind(s, r) !== text) fail(`${words} can't have the range <${r}>`);
        fromEither({ ...change, to: op.kind, range });
      }
      touched.add(iri);
      break;
    }
    case 'addDatatype': {
      const node = writeDatatype(g, checkedDatatype(op, ex));
      const iri = newTerm(op.localName, 'class', T.Datatype, op);
      add(iri, P.equivalentClass, node);
      break;
    }
    case 'setDatatype': {
      const iri = requireTerm(ex(op.iri));
      if (g.term(iri)?.kind !== 'datatype') fail(`<${iri}> is not a datatype this ontology defines`);
      const definition = checkedDatatype(op, ex);
      removeAll(iri, P.equivalentClass);
      add(iri, P.equivalentClass, writeDatatype(g, definition));
      touched.add(iri);
      break;
    }
    case 'reuseTerm': {
      const iri = ex(op.iri);
      const type = { class: T.Class, objectProperty: T.ObjectProperty, datatypeProperty: T.DatatypeProperty, eitherProperty: T.AnnotationProperty }[op.kind];
      if (op.range !== undefined && op.kind !== 'eitherProperty') fail('only a property that takes links or text is reused with a range');
      if (!type) fail(`cannot reuse a ${op.kind}; reuse a class, an object property, a datatype property or a property that takes links or text (eitherProperty)`);
      // Real parsers decide: one malformed address would make every published file unreadable to them.
      if (!looksLikeIRI(iri) || !isSafeNamespace(iri)) fail(`<${iri.slice(0, 200)}> is not an absolute http(s) or urn IRI`);
      if (iri.startsWith(g.namespace)) fail(`<${iri}> is in this ontology's own namespace; add it as a new term instead`);
      if (TEXT_ANNOTATIONS.has(iri)) fail(`<${iri}> is built into RDF Schema and needs no declaration; give a class a rule about it directly`);
      if (isBuiltinTerm(iri)) fail(`<${iri}> is part of OWL, RDF or XML Schema and needs no declaration`);
      if (iri === P.contributor && op.kind !== 'eitherProperty' && !contributorIsData(g)) moveCredits(g, op.kind === 'objectProperty' ? 'links' : 'text');
      const kinds = g.kindsOf(iri);
      if (iri === RULE_DATATYPE && s.getSubjects(nn(iri), null, null).some((a) => isRuleNote(s, a as Term))) fail(`Concord keeps the datatypes that a rule here lists with <${iri}>, so its data can't use it`);
      if (iri === RANGE_INCLUDES && op.kind !== 'eitherProperty') fail(`Concord says with <${iri}> what properties that take links or text can hold, so data can't use it as ${KIND_WORDS[op.kind as 'objectProperty'] ?? 'a class'}`);
      if (op.kind === 'eitherProperty' && isRecordDate(iri)) fail(`<${iri}> holds a date: reuse it as a datatype property`);
      if (kinds.size === 1 && kinds.has('annotationProperty') && op.kind === 'eitherProperty' && !iri.startsWith(NS.skos)) {
        // An annotation property already, so whatever the ontology's own description says with it stays right.
      } else if (kinds.size === 1 && kinds.has('annotationProperty') && op.kind !== 'class' && !iri.startsWith(NS.skos)) {
        // Declared because the ontology's own header or terms use it (dcterms:title): fine for data too, if the values so far fit.
        // The profile mark is rewritten to fit.
        const wrong = op.kind === 'datatypeProperty' ? 'NamedNode' : 'Literal';
        if (s.getQuads(null, nn(iri), null, null).some((q) => q.object.termType === wrong && !(iri === PROFILE.p && q.object.value === PROFILE.o))) fail(`this ontology already uses <${iri}> with ${wrong === 'Literal' ? 'text' : 'links'} in its own description, so its data can't use it as ${op.kind === 'datatypeProperty' ? 'a datatype property' : 'an object property'}`);
        // Annotation properties can't be beside a data property in one hierarchy (OWL 2 DL).
        if (s.getQuads(nn(iri), nn(P.subPropertyOf), null, null).length || s.getQuads(null, nn(P.subPropertyOf), nn(iri), null).length) fail(`<${iri}> is a sub-property or super-property of another annotation property here, so its data can't use it`);
        removeAll(iri, RDF_TYPE);
      } else if (g.isDeclared(iri)) fail(`<${iri}> is already declared in this ontology`);
      if (!op.label?.trim()) fail('label is required');
      const clash = findLabel(g, op.label);
      if (clash) warnings.push(`label "${op.label}" is already used by <${clash}>`);
      add(iri, RDF_TYPE, nn(type));
      if (op.kind === 'eitherProperty') setValueKinds(g, iri, checkedKinds(op.range ?? [ANY_LINK, NS.xsd + 'string']));
      nameVocabulary(g, iri);
      annotate(iri, { label: op.label, comment: op.comment });
      touched.add(iri);
      break;
    }
    case 'stopReusingTerm': {
      const iri = requireTerm(ex(op.iri));
      if (iri.startsWith(g.namespace)) fail(`<${iri}> is this ontology's own term; deprecate it instead`);
      if (g.kindsOf(iri).has('concept')) fail(`<${iri}> is a code in a list; deprecate it instead, as data may use it`);
      if (!isReused(g, iri)) fail(`<${iri}> is not a class or property that this ontology reuses from another vocabulary`);
      const moved = contributorIsData(g);
      const uses = usesOfReused(g, iri);
      if (uses.length) fail(`<${iri}> is still used here: ${usesText(uses, iri)}. Change those first`);
      for (const q of s.getQuads(nn(iri), null, null, null)) {
        s.removeQuad(q);
        removeBlankSubtree(s, q.object as Term);
      }
      if (iri === P.contributor && moved) moveCredits(g, undefined);
      // The ontology's own description may use it still (dcterms:title), as it did before it was reused.
      if (s.countQuads(null, nn(iri), null, null)) usedAnnotations.add(iri);
      touched.add(iri);
      break;
    }
    case 'addIndividual': {
      const types = op.types.map(ex).map(requireClass);
      if (!types.length) fail('an individual needs at least one type');
      const facts = Object.entries(op.facts ?? {}).map(([p, vals]) => [notRecorded(requireKnown(ex(p), 'property')), vals] as const);
      const iri = newTerm(op.localName, 'individual', T.NamedIndividual, op);
      for (const t of types) add(iri, RDF_TYPE, nn(t));
      for (const [p, vals] of facts) for (const v of vals) add(iri, p, factValue(g, p, v, ex, requireKnown));
      break;
    }
    case 'updateAnnotations': {
      const iri = requireTerm(ex(op.iri));
      if (op.expect) {
        const current = (g.term(iri) ?? {}) as TermAnnotations;
        for (const field of Object.keys(op.expect) as (keyof typeof ANNOTATION_FIELDS)[]) {
          if (!(field in ANNOTATION_FIELDS)) fail(`cannot check unknown field "${field}"`);
          if (!sameAnnotationValue(op.expect[field], current[field])) {
            fail(`the ${field} of <${iri}> has changed since this edit was proposed; revise the edit against the current value`);
          }
        }
      }
      if (op.set.label !== undefined && !op.set.label.trim()) fail('label cannot be empty');
      if (op.set.label) {
        const clash = findLabel(g, op.set.label, iri);
        if (clash) warnings.push(`label "${op.set.label}" is already used by <${clash}>`);
      }
      annotate(iri, op.set);
      touched.add(iri);
      break;
    }
    case 'setSuperClasses': {
      const iri = requireTerm(ex(op.iri));
      if (!g.isClassIri(iri)) fail(`<${iri}> is not a class`);
      // Retaining an asserted parent must not require declaring its external vocabulary.
      const asserted = new Set(objects(s, iri, P.subClassOf).filter((t) => t.termType === 'NamedNode').map((t) => t.value));
      const supers = op.superClasses.map(ex).map((parent) => asserted.has(parent) ? parent : requireClass(parent));
      if (supers.includes(iri)) fail('a class cannot be its own superclass');
      // A class that is also a concept keeps skos:broader in step with its parents (when it had them both, as an RDFS and
      // SKOS vocabulary's terms do), so a parent it left isn't still its broader concept.
      // (Or that had no parent, in such a vocabulary.)
      const keepBroader = hasType(s, iri, T.Concept) && ([...asserted].some((p) => s.countQuads(nn(iri), nn(P.broader), nn(p), null)) || (!asserted.size && skosStyle()));
      if (keepBroader) for (const p of asserted) if (!supers.includes(p)) s.removeQuad(nn(iri), nn(P.broader), nn(p), defaultGraph());
      removeAll(iri, P.subClassOf, (t) => t.termType === 'NamedNode');
      for (const sc of supers) {
        add(iri, P.subClassOf, nn(sc));
        if (keepBroader) broaderTo(iri, sc);
      }
      if (keepBroader && !asserted.size && !objects(s, iri, P.inScheme).length) inParentsScheme(iri, supers);
      touched.add(iri);
      break;
    }
    case 'setDomainRange': {
      const iri = requireTerm(ex(op.iri));
      // listedKinds: an rdf:Property whose kind nothing settles yet can be given the range that settles it.
      const kinds = g.listedKinds(iri);
      const either = kinds.has('eitherProperty');
      if (!either && !kinds.has('objectProperty') && !kinds.has('datatypeProperty')) fail(`<${iri}> is not an object or datatype property`);
      // A property that gives its domain or range only by "includes" (dcam:, schema:) keeps doing so, and the old values
      // go whichever way they were given, so a changed domain isn't left beside the one it replaces.
      // One that gives neither is given them as the vocabulary gives its own (termStyle), so one rdfs:domain doesn't turn
      // the style of every later property.
      const by = (rdfs: string, hints: string[], styled: string[]) => {
        const own = hints.filter((p) => s.countQuads(nn(iri), nn(p), null, null));
        const hasRdfs = s.countQuads(nn(iri), nn(rdfs), null, null) > 0;
        return { all: [rdfs, ...hints], write: own.length && !hasRdfs ? own : hasRdfs ? [rdfs] : styled };
      };
      if (op.domain) {
        const domain = op.domain.map(ex).map(requireClass);
        const { all, write } = by(P.domain, DOMAIN_HINTS, skosStyle() ? styleOf().domainBy : [P.domain]);
        for (const p of all) removeAll(iri, p);
        for (const d of domain) for (const p of write) add(iri, p, nn(d));
      }
      if (op.range && either) setValueKinds(g, iri, checkedKinds(op.range));
      else if (op.range) {
        const range = op.range.map(ex).map((r) => requireKnown(r, 'range'));
        // Checked against the kind the graph settles (kindsOf), so an unsettled rdf:Property may take either kind of range.
        const settled = g.kindsOf(iri);
        for (const r of range) {
          const dt = isDatatype(g, r);
          if (settled.has('objectProperty') && dt) fail(`object property range <${r}> is a datatype`);
          if (settled.has('datatypeProperty') && !dt) fail(`datatype property range <${r}> must be a datatype`);
        }
        const { all, write } = by(P.range, RANGE_HINTS.slice(1), skosStyle() ? styleOf().rangeBy : [P.range]);
        for (const p of all) removeAll(iri, p);
        for (const r of range) for (const p of write) add(iri, p, nn(r));
      }
      touched.add(iri);
      break;
    }
    case 'addRestriction': {
      const iri = requireTerm(ex(op.classIri));
      if (!g.isClassIri(iri)) fail(`<${iri}> is not a class`);
      const r = newRestriction(op.restriction);
      if (isEither(s, r.property)) notRuleClass(iri);
      const strengths = findRestrictions(g, iri, r).map((x) => x.strength);
      if (strengths.includes(r.strength)) fail(`the class already has this restriction${r.messages || r.nodeKind ? '; use updateRestriction to change its message or address setting' : ''}`);
      if (strengths.length) fail(`the class already has this restriction as ${strengths[0] ? `advice ("${strengths[0]}")` : 'a must'}; remove that one first`);
      for (const { code, by } of unusableCodes(g, iri, r)) warnings.push(`<${code}> still isn't allowed for <${r.property}> on <${iri}>, because it isn't in ${by.list ? `the code list <${by.list}>` : `the codes another rule on <${by.cls}> allows`}`);
      addRule(iri, r);
      touched.add(iri);
      break;
    }
    case 'updateRestriction': {
      const iri = requireTerm(ex(op.classIri));
      const r = normaliseRestriction(g, ruleOnly(op.restriction), ex, (iri) => iri);
      const found = findRestriction(g, iri, r);
      if (!found) return void fail('restriction not found on class');
      const { messages, nodeKind, addressPattern } = op.set ?? {};
      if (messages === undefined && nodeKind === undefined && addressPattern === undefined) fail('set needs messages or nodeKind, or addressPattern');
      if (nodeKind === null && typeof addressPattern === 'string') fail('a pattern is about the web address of each value, so it needs nodeKind "iri"');
      const now = readRuleNotes(s, found.holder, found.node);
      if (op.expect?.messages && !sameMessages(op.expect.messages, now.messages ?? [])) fail(`the rule's message has changed since this edit was proposed`);
      if (op.expect?.addressPattern !== undefined && op.expect.addressPattern !== (now.addressPattern ?? null)) fail(`how the rule wants addresses to look has changed since this edit was proposed`);
      const next = {
        messages: messages === undefined ? now.messages : checkedMessages(messages),
        // Asking how an address looks asks for one, and a rule that stops asking for one no longer says how it looks.
        nodeKind: addressPattern ? ('iri' as const) : nodeKind === undefined ? now.nodeKind : nodeKind ?? undefined,
        addressPattern: nodeKind === null || addressPattern === null ? undefined : addressPattern ?? now.addressPattern,
      };
      if (nodeKind) checkAddress(g, { ...r, nodeKind });
      if (addressPattern !== undefined && addressPattern !== null) checkAddress(g, { ...r, nodeKind: 'iri', addressPattern });
      if (found.either) writeEitherNotes(s, found.node, { kind: r.kind, filler: r.filler, ...next });
      else setNotes(found.holder, found.node, next);
      touched.add(iri);
      break;
    }
    case 'removeRestriction': {
      const iri = requireTerm(ex(op.classIri));
      const r = normaliseRestriction(g, ruleOnly(op.restriction), ex, (iri) => iri);
      const found = findRestriction(g, iri, r);
      if (!found) return void fail('restriction not found on class');
      if (found.either) removeEitherRule(s, found.holder, found.node);
      else {
        s.removeQuad(nn(found.holder), nn(P.subClassOf), found.node as any, defaultGraph());
        removeBlankSubtree(s, found.node);
      }
      touched.add(iri);
      break;
    }
    case 'addFieldRule': {
      const iri = requireTerm(ex(op.classIri));
      notRuleClass(iri);
      if (!g.isClassIri(iri)) fail(`<${iri}> is not a class`);
      const r = newFieldRule(op.rule);
      const there = findFieldRules(g, iri, r)[0];
      if (there) fail(there.strength === r.strength ? 'the class already has this rule; use updateFieldRule to change its message' : `the class already has this rule as ${there.strength ? `advice ("${there.strength}")` : 'a must'}; remove that one first`);
      checkTypesOf(g, iri, r);
      placeFieldRule(g, iri, r);
      touched.add(iri);
      break;
    }
    case 'updateFieldRule':
    case 'removeFieldRule': {
      const iri = requireTerm(ex(op.classIri));
      if (!op.rule || typeof op.rule !== 'object') return void fail('rule is required');
      const found = findFieldRules(g, iri, checkedFieldRule(g, { ...op.rule, messages: undefined }, ex)).find((x) => x.strength === op.rule.strength);
      if (!found) return void fail('there is no such rule on the class');
      if (op.op === 'removeFieldRule') {
        removeFieldRule(g, found.holder, found.node);
      } else {
        if (op.set?.messages === undefined) return void fail('set needs messages');
        const now = fieldRuleMessages(g, found.holder, found.node);
        if (op.expect?.messages && !sameMessages(op.expect.messages, now)) fail(`the rule's message has changed since this edit was proposed`);
        setFieldRuleMessages(g, found.holder, found.node, checkedMessages(op.set.messages));
      }
      touched.add(iri);
      break;
    }
    case 'addDisjointness': {
      const classes = [...new Set(op.classes.map(ex).map(notRecorded))].map(requireClass);
      if (classes.length < 2) fail('disjointness needs at least two distinct classes');
      if (classes.length === 2) add(classes[0], P.disjointWith, nn(classes[1]));
      else {
        const ax = blankNode();
        add(ax, RDF_TYPE, nn(T.AllDisjointClasses));
        add(ax, P.members, writeList(s, classes.map(nn)));
      }
      classes.forEach((c) => touched.add(c));
      break;
    }
    case 'removeDisjointness': {
      const classes = [...new Set(op.classes.map(ex).map(notRecorded))];
      if (classes.length < 2) fail('need at least two classes');
      let removed = 0;
      const inSet = new Set(classes);
      for (const a of classes) {
        for (const b of classes) {
          if (a !== b && s.countQuads(nn(a), nn(P.disjointWith), nn(b), null)) {
            s.removeQuad(nn(a), nn(P.disjointWith), nn(b), defaultGraph());
            removed++;
          }
        }
      }
      for (const ax of subjects(s, RDF_TYPE, T.AllDisjointClasses)) {
        const members = objects(s, ax, P.members).flatMap((h) => readList(s, h) ?? []).map((t) => t.value);
        const hit = members.filter((m) => inSet.has(m));
        if (hit.length < 2) continue;
        // Rewriting the axiom restates every member, so none of them may be a recorded property.
        members.forEach(notRecorded);
        // Drop the axiom and re-assert the pairs that are not being removed.
        for (const q of s.getQuads(ax, null, null, null)) {
          s.removeQuad(q);
          removeBlankSubtree(s, q.object as Term);
        }
        const keep = members.filter((m) => !inSet.has(m));
        if (keep.length >= 2) {
          const nax = blankNode();
          add(nax, RDF_TYPE, nn(T.AllDisjointClasses));
          add(nax, P.members, writeList(s, keep.map(nn)));
        } else if (keep.length === 1) {
          // nothing extra: pairs with the single kept member are handled below
        }
        for (const k of keep) for (const h of hit) add(k, P.disjointWith, nn(h));
        removed++;
      }
      if (!removed) fail('no disjointness axiom between these classes was found');
      classes.forEach((c) => touched.add(c));
      break;
    }
    case 'setCharacteristics': {
      const iri = requireTerm(ex(op.iri));
      const kinds = g.listedKinds(iri);
      if (kinds.has('eitherProperty')) fail(`<${iri}> takes links or text, so nothing can be said of it as a whole. For at most one value, give the classes that use it an "at most 1" rule`);
      if (kinds.has('datatypeProperty') && op.characteristics.some((c) => c !== 'functional')) {
        fail('datatype properties can only be functional');
      }
      if (!kinds.has('objectProperty') && !kinds.has('datatypeProperty')) fail(`<${iri}> is not a property`);
      for (const t of Object.values(CHARACTERISTIC_TYPES)) s.removeQuad(nn(iri), nn(RDF_TYPE), nn(t), defaultGraph());
      // Characteristic types (other than Functional) imply ObjectProperty; keep the explicit declaration.
      for (const c of op.characteristics) add(iri, RDF_TYPE, nn(characteristicType(c)));
      touched.add(iri);
      break;
    }
    case 'setOrdered': {
      const iri = requireTerm(ex(op.iri));
      const kinds = g.kindsOf(iri);
      if (typeof op.ordered !== 'boolean') fail('ordered is required: true if the order of the values matters, or false');
      if (!kinds.has('objectProperty') && !kinds.has('datatypeProperty') && !kinds.has('eitherProperty')) fail(`<${iri}> is not an object or datatype property, or one that takes links or text`);
      if (isOrderedProperty(s, iri) === op.ordered) fail(`the values of <${iri}> are ${op.ordered ? 'already' : 'not'} kept in order`);
      setOrdered(iri, op.ordered);
      touched.add(iri);
      break;
    }
    case 'deprecateTerm': {
      const iri = requireTerm(ex(op.iri));
      if (!op.reason?.trim()) fail('a deprecation reason is required');
      const replacement = op.replacedBy ? requireKnown(ex(op.replacedBy), 'replacement') : undefined;
      if (replacement === iri) fail('a term cannot be replaced by itself');
      deprecate(g, iri, op.reason, replacement);
      usedAnnotations.add(P.historyNote);
      if (replacement) usedAnnotations.add(P.replacedBy);
      touched.add(iri);
      break;
    }
    case 'removeTerm': {
      const iri = requireTerm(ex(op.iri));
      if (g.kindsOf(iri).has('conceptScheme') && subjects(s, P.inScheme, iri).length) fail('cannot remove a code list that still has codes');
      const textKind = isTextKind(s, iri);
      if (g.kindsOf(iri).has('concept') && subjects(s, P.broader, iri).length) fail('cannot remove a code that has narrower codes');
      // A rule that allows this code among others goes on allowing the others.
      for (const owner of dropFromChoices(g, iri)) {
        warnings.push(`removing <${iri}> also took it out of the ${g.kindsOf(iri).has('datatype') ? 'datatypes' : 'codes'} a rule on <${owner}> allows`);
        touched.add(owner);
      }
      for (const owner of dropTypeFromFieldRules(g, iri)) {
        warnings.push(`removing <${iri}> also took it out of the types a rule on <${owner}> names`);
        touched.add(owner);
      }
      for (const owner of dropCodeFromFieldRules(g, iri)) {
        warnings.push(`removing <${iri}> also took it out of the values a rule on <${owner}> names`);
        touched.add(owner);
      }
      const compared = dropComparisonsWith(g, iri);
      const taking = subjects(s, RANGE_INCLUDES, iri).filter((p) => p.termType === 'NamedNode' && isEither(s, p.value)).map((p) => p.value);
      const n = removeTerm(g, iri);
      n.axioms += compared;
      for (const p of taking) if (!isEither(s, p)) {
        add(p, RANGE_INCLUDES, nn(textKind ? ANY_TEXT : ANY_LINK));
        warnings.push(`<${p}> now takes ${textKind ? 'any text, number or date' : 'a link to anything'}, as <${iri}> was the only kind of ${textKind ? 'text' : 'link'} it named`);
      }
      if (n.axioms) warnings.push(`removing <${iri}> also removed ${n.axioms} axiom(s) that referenced it`);
      warnings.push(`<${iri}> was removed outright: this is a breaking (major) change; prefer deprecateTerm`);
      touched.add(iri);
      break;
    }
    case 'renameTerm': {
      const iri = requireTerm(ex(op.iri));
      const kinds = g.kindsOf(iri);
      const kind = kinds.has('class') || kinds.has('conceptScheme') || kinds.has('datatype') ? 'class' : kinds.has('concept') || kinds.has('individual') && kinds.size === 1 ? 'individual' : 'property';
      if (!isValidLocalName(op.newLocalName, kind)) fail(`invalid local name "${op.newLocalName}" for a ${kind}`);
      const newIri = notRecorded(g.namespace + op.newLocalName);
      if (newIri === iri) fail('new name is the same as the old one');
      if (s.countQuads(nn(newIri), null, null, null) > 0) fail(`term <${newIri}> already exists`);
      renameTerm(g, iri, newIri, date);
      usedAnnotations.add(P.historyNote).add(P.replacedBy);
      touched.add(iri).add(newIri);
      break;
    }
    case 'setMetadata': {
      const o = g.ontologyIRI;
      if (!o) fail('ontology has no owl:Ontology header');
      setMetadata(g, op.set);
      touched.add(o);
      break;
    }
    case 'setProfile': {
      const o = g.ontologyIRI;
      if (!o) fail('ontology has no owl:Ontology header');
      if (typeof op.profile !== 'boolean') fail('profile must be true or false');
      if (op.profile === g.isProfile) fail(op.profile ? 'the ontology is already a profile' : 'the ontology is not a profile');
      for (const t of [o, ...setProfile(g, op.profile)]) touched.add(t);
      break;
    }
    case 'addImport': {
      const o = g.ontologyIRI;
      if (!o) fail('ontology has no owl:Ontology header');
      const target = ex(op.iri);
      if (!looksLikeIRI(target)) fail(`import <${target}> is not an absolute IRI`);
      if (s.countQuads(nn(o), nn(NS.owl + 'imports'), nn(target), null)) fail('already imported');
      add(o, NS.owl + 'imports', nn(target));
      touched.add(o);
      break;
    }
    default:
      fail(`unknown op ${(op as { op: string }).op}`);
  }
  declareAnnotationProperties(s, [...usedAnnotations]);
}

/* ------------------------------------------------------------------------ */
/* Helpers (exported for reuse by stampRelease/fromLinkML)                   */
/* ------------------------------------------------------------------------ */

function inImports(g: OntologyGraph, iri: string): boolean {
  return g.metadata().imports.some((imp) => iri.startsWith(imp));
}

/** How many kinds of value a property, or a rule about one, can name. */
const MAX_KINDS = 20;

const isBuiltinTerm = (iri: string) => [NS.owl, NS.rdf, NS.rdfs, NS.xsd].some((n) => iri.startsWith(n));

export function isDatatype(g: OntologyGraph, iri: string): boolean {
  return isBuiltinDatatype(iri) || objects(g.store, iri, RDF_TYPE).some((t) => t.value === T.Datatype);
}

function characteristicType(c: PropertyCharacteristic): string {
  const t = CHARACTERISTIC_TYPES[c];
  if (!t) fail(`unknown characteristic "${c}"`);
  return t;
}

function findLabel(g: OntologyGraph, label: string, except?: string): string | undefined {
  const want = label.trim().toLowerCase();
  for (const q of [P.label, P.prefLabel].flatMap((p) => g.store.getQuads(null, nn(p), null, null))) {
    if (q.subject.termType === 'NamedNode' && q.subject.value !== except && q.object.value.trim().toLowerCase() === want) {
      if (!objects(g.store, q.subject.value, P.deprecated).some((t) => t.value === 'true')) return q.subject.value;
    }
  }
  return undefined;
}

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;

/** Checks a datatype definition and returns it with full IRIs; the server also gets these from outside, so nothing is assumed. */
function checkedDatatype(d: DatatypeDefinition, ex: (i: string) => string): DatatypeDefinition {
  const base = ex(d.base ?? '');
  if (!isBuiltinDatatype(base)) fail(`a datatype is based on a built-in one such as xsd:string or xsd:decimal, not <${base}>`);
  const root = valueSpace(base, new Map()).root;
  const text = root === NS.xsd + 'string' || root === NS.xsd + 'anyURI';
  const numeric = [NS.xsd + 'decimal', NS.xsd + 'double', NS.xsd + 'float'].includes(root ?? '');
  // A byte of 1000 is no byte at all: the reasoner would call the whole ontology inconsistent.
  const inBuiltinRange = (values: (string | undefined)[]) => {
    const { min, max } = valueSpace(base, new Map());
    for (const v of values) if (v !== undefined && ((min && compare(v, min.value) < 0) || (max && compare(v, max.value) > 0))) fail(`${v} is outside what <${base}> can hold`);
  };
  const facets = Object.entries(d.facets ?? {}).filter(([, v]) => v !== undefined && v !== '');
  if (d.values !== undefined) {
    if (facets.length) fail('list the values or set facets, not both');
    if (!Array.isArray(d.values) || !d.values.length || d.values.some((v) => typeof v !== 'string' || !v)) fail('list at least one value, and no empty ones');
    if (d.values.length > 1000) fail('a datatype can list at most 1,000 values; use a code list for more');
    if (new Set(d.values).size !== d.values.length) fail('the same value is listed twice');
    if (!text && !numeric) fail(`values can be listed for text and numbers, not for <${base}>`);
    if (numeric && d.values.some((v) => !NUMBER.test(v))) fail('every value of a number datatype must be a plain number such as 4 or 0.5');
    if (derivesFrom(base, NS.xsd + 'integer') && d.values.some((v) => !/^[+-]?\d+$/.test(v))) fail('every value of a whole-number datatype must be a whole number');
    if (numeric) inBuiltinRange(d.values);
    return { base, values: [...d.values] };
  }
  if (!facets.length) fail('say which values the datatype allows: list them, or set at least one bound, length or pattern');
  for (const [name, v] of facets) {
    if (!DATATYPE_FACETS.has(name)) fail(`unknown facet "${name}"`);
    if (name === 'pattern') {
      if (!text) fail('a pattern needs a text datatype');
      if (typeof v !== 'string' || v.length > 500) fail('the pattern must be text of at most 500 characters');
      const problem = patternProblem(v as string);
      if (problem) fail(problem);
    } else if (name.endsWith('Length')) {
      if (!text) fail(`${name} needs a text datatype`);
      if (!Number.isSafeInteger(v) || (v as number) < 0) fail(`${name} must be a whole number, 0 or more`);
    } else {
      if (!numeric) fail(`${name} needs a number datatype`);
      if (typeof v !== 'string' || !NUMBER.test(v)) fail(`${name} must be a plain number such as -90 or 0.5, written as text`);
      if (derivesFrom(base, NS.xsd + 'integer') && !/^[+-]?\d+$/.test(v as string)) fail(`${name} must be a whole number, because the datatype is`);
    }
  }
  const f = Object.fromEntries(facets) as NonNullable<DatatypeDefinition['facets']>;
  for (const side of ['min', 'max'] as const) if (f[`${side}Inclusive`] !== undefined && f[`${side}Exclusive`] !== undefined) fail(`set ${side}Inclusive or ${side}Exclusive, not both`);
  if (numeric) {
    const [min, max] = [f.minInclusive ?? f.minExclusive, f.maxInclusive ?? f.maxExclusive];
    const order = min !== undefined && max !== undefined ? compare(min, max) : -1;
    if (order > 0 || (order === 0 && (f.minExclusive !== undefined || f.maxExclusive !== undefined))) fail('no number is within those bounds');
    inBuiltinRange([f.minInclusive, f.maxInclusive]);
  }
  if ((f.minLength ?? 0) > (f.maxLength ?? Infinity)) fail('no text has those lengths: minLength is more than maxLength');
  return { base, facets: f };
}

/** Writes a checked definition as an OWL data range: DataOneOf, or DatatypeRestriction. */
export function writeDatatype(g: OntologyGraph, d: DatatypeDefinition): Term {
  const s = g.store;
  const node = blankNode();
  const lit = (v: string) => (d.base === NS.xsd + 'string' ? literal(v) : typedLit(v, d.base));
  s.addQuad(node, nn(RDF_TYPE), nn(T.Datatype));
  if (d.values) {
    s.addQuad(node, nn(NS.owl + 'oneOf'), writeList(s, d.values.map(lit)) as any);
    return node;
  }
  s.addQuad(node, nn(NS.owl + 'onDatatype'), nn(d.base));
  const facets = Object.entries(d.facets ?? {}).map(([name, v]) => {
    const b = blankNode();
    // Lengths are non-negative integers and patterns are strings; bounds are values of the base itself.
    s.addQuad(b, nn(NS.xsd + name), (name === 'pattern' ? literal(String(v)) : name.endsWith('Length') ? typedLit(String(v), NS.xsd + 'nonNegativeInteger') : lit(String(v))) as any);
    return b;
  });
  s.addQuad(node, nn(NS.owl + 'withRestrictions'), writeList(s, facets) as any);
  return node;
}

/** A rule without what is said about it, which plays no part in finding it. */
const ruleOnly = ({ messages: _m, nodeKind: _n, addressPattern: _p, ...r }: Restriction): Restriction => r;

/** Whether an address is that of a property here, so that a rule can list it as a value: OWL 2 DL lets a property and an individual share a name. */
const isPropertyValue = (g: OntologyGraph, iri: string) => [...g.kindsOf(iri)].some((k) => k.endsWith('Property')) && !isBuiltinTerm(iri);

/** Only something the data links to can have a web address. */
function checkAddress(g: OntologyGraph, r: Restriction): void {
  if (r.nodeKind !== 'iri') fail(`unknown nodeKind "${String(r.nodeKind)}": use "iri", or leave it out`);
  const kinds = g.kindsOf(r.property);
  const text = TEXT_ANNOTATIONS.has(r.property) || (kinds.has('datatypeProperty') && !kinds.has('objectProperty'));
  if (text || r.literal !== undefined || (r.filler && isDatatype(g, r.filler)) || r.anyOf?.every((k) => isTextKind(g.store, k))) fail(`<${r.property}> holds plain values here, so they can't be asked to have a web address`);
  if (r.addressPattern === undefined) return;
  if (kinds.has('eitherProperty')) fail(`<${r.property}> takes links or text, so a rule can't say how its web addresses look: the text would be held to it too`);
  const problem = typeof r.addressPattern === 'string' ? addressPatternProblem(r.addressPattern) : 'The pattern must be text.';
  if (problem) fail(`can't use the pattern for web addresses. ${problem}`);
}

function normaliseRestriction(
  g: OntologyGraph, r: Restriction, ex: (i: string) => string, requireKnown: (iri: string, what: string) => string,
): Restriction {
  const out: Restriction = { property: ex(r.property), kind: r.kind };
  requireKnown(out.property, 'restriction property');
  if (!['some', 'only', 'min', 'max', 'exactly', 'value'].includes(r.kind)) fail(`unknown restriction kind "${r.kind}"`);
  if (r.filler) out.filler = requireKnown(ex(r.filler), 'restriction filler');
  if (r.oneOf !== undefined) {
    if (r.kind === 'value') fail('a "value" restriction names one value (filler), not a list of codes (oneOf)');
    if (r.kind !== 'only' && isEither(g.store, out.property)) fail(`<${out.property}> takes links or text, so only an "only" restriction can list codes for it (oneOf)`);
    if (out.filler || r.literal !== undefined) fail('give the codes a restriction allows (oneOf) or a filler, not both');
    if (!Array.isArray(r.oneOf) || !r.oneOf.length || r.oneOf.some((c) => typeof c !== 'string' || !c.trim())) fail('list at least one code that the restriction allows, and no empty ones');
    if (r.oneOf.length > 1000) fail('a restriction can list at most 1,000 codes; use a code list of its own for more');
    out.oneOf = [...new Set(r.oneOf.map((c) => ex(c.trim())))].sort();
  }
  const either = isEither(g.store, out.property);
  if (r.anyOf !== undefined) {
    if (!either) fail(`only a property that takes links or text can allow several kinds of value (anyOf), and <${out.property}> doesn't`);
    if (r.kind !== 'only') fail('only an "only" restriction can list the kinds of value it allows (anyOf)');
    if (out.filler || out.oneOf || r.literal !== undefined) fail('give the kinds of value a restriction allows (anyOf), or a filler or codes, not both');
    if (!Array.isArray(r.anyOf) || !r.anyOf.length || r.anyOf.length > MAX_KINDS || r.anyOf.some((k) => typeof k !== 'string' || !k.trim())) fail(`list the kinds of value that the restriction allows, at most ${MAX_KINDS}`);
    const kinds = widestKinds(g.store, r.anyOf.map((k) => requireKnown(ex(k.trim()), 'restriction filler')));
    // One kind is the same as naming it on its own.
    if (kinds.length > 1) out.anyOf = kinds;
    else out.filler = kinds[0];
  }
  if ((r.datatype !== undefined || r.language !== undefined) && r.literal === undefined) fail('a datatype or a language goes with a literal');
  if (r.literal !== undefined) Object.assign(out, { literal: r.literal, ...(r.datatype && { datatype: ex(r.datatype) }), ...(r.language && { language: r.language }) });
  if (r.strength !== undefined) {
    if (r.strength !== 'should' && r.strength !== 'may') fail(`unknown strength "${String(r.strength)}": leave it out for a must, or use "should" or "may" for advice`);
    out.strength = r.strength;
  }
  if (['min', 'max', 'exactly'].includes(r.kind)) {
    if (r.cardinality === undefined || !Number.isInteger(r.cardinality) || r.cardinality < 0) {
      fail(`${r.kind} restriction needs a non-negative integer cardinality`);
    }
    out.cardinality = r.cardinality;
  }
  if ((r.kind === 'some' || r.kind === 'only') && !out.filler && !out.oneOf && !out.anyOf) fail(`${r.kind} restriction needs a filler`);
  if (r.kind === 'value' && !out.filler && out.literal === undefined) fail('value restriction needs a filler IRI or literal');
  if (either && out.kind === 'some') Object.assign(out, { kind: 'min', cardinality: 1 });
  const kinds = g.kindsOf(out.property);
  if (out.oneOf && kinds.has('datatypeProperty')) fail(`datatype property <${out.property}> holds text, numbers or dates, so its values can't be codes`);
  if (out.filler && kinds.has('datatypeProperty') && !isDatatype(g, out.filler) && r.kind !== 'value') {
    fail(`datatype property <${out.property}> needs a datatype filler`);
  }
  if (out.filler && kinds.has('objectProperty') && isDatatype(g, out.filler)) {
    fail(`object property <${out.property}> cannot have a datatype filler`);
  }
  const messages = r.messages && checkedMessages(r.messages);
  if (messages?.length) out.messages = messages;
  if (r.nodeKind || r.addressPattern !== undefined) {
    out.nodeKind = r.nodeKind ?? 'iri';
    if (r.addressPattern !== undefined) out.addressPattern = r.addressPattern;
    checkAddress(g, out);
  }
  return out;
}

/** The class of all codes in a list. */
function codeListClass(g: OntologyGraph, scheme: string): Term {
  const s = g.store;
  declareSkos(s);
  const node = blankNode();
  s.addQuad(node, nn(RDF_TYPE), nn(T.Class));
  s.addQuad(node, nn(NS.owl + 'intersectionOf'), writeList(s, [nn(T.Concept), writeRestriction(g, { property: P.inScheme, kind: 'value', filler: scheme })]) as any);
  return node;
}

/** The class of exactly these codes. */
function choiceClass(s: Store, codes: string[]): Term {
  const node = blankNode();
  s.addQuad(node, nn(RDF_TYPE), nn(T.Class));
  s.addQuad(node, nn(NS.owl + 'oneOf'), writeList(s, codes.map(nn)) as any);
  return node;
}

/** Whether a rule says of a property's values that they are, or how many are, among these. */
const isRuleChoice = (s: Store, set: Term) => ['allValuesFrom', 'someValuesFrom', 'onClass'].some((p) => subjects(s, NS.owl + p, set).length > 0);

/** Every place a rule lists this code among those it allows: the RDF list cell, the list's owl:oneOf class and the class the rule is about. */
function choicesNaming(g: OntologyGraph, code: string): { cell: Term; set: Term; owner?: string }[] {
  const s = g.store;
  return subjects(s, RDF_FIRST, code).flatMap((cell) => {
    let head = cell;
    for (const seen = new Set([cell.value]); ; seen.add(head.value)) {
      const before = subjects(s, RDF_REST, head)[0];
      if (!before || seen.has(before.value)) break;
      head = before;
    }
    const set = subjects(s, NS.owl + 'oneOf', head)[0];
    if (!set || !isRuleChoice(s, set) || inFieldRule(g, set)) return [];
    let at: Term | undefined = set;
    for (const seen = new Set<string>(); at?.termType === 'BlankNode' && !seen.has(at.value); ) {
      seen.add(at.value);
      at = s.getQuads(null, null, at as any, null)[0]?.subject as Term | undefined;
    }
    const holder = at?.termType === 'NamedNode' ? at.value : undefined;
    return [{ cell, set, owner: holder && (g.ruleClassOf(holder)?.target ?? holder) }];
  });
}

/** Takes a code out of every rule that lists it. Refuses where it is the only one: without it the rule would allow nothing, and without the rule, everything. */
function dropFromChoices(g: OntologyGraph, code: string): string[] {
  const s = g.store;
  const named = choicesNaming(g, code);
  const listing = choicesOfDatatype(s, code).map((x) => ({ ...x, owner: x.holder && (g.ruleClassOf(x.holder)?.target ?? x.holder) }));
  for (const { rule, owner } of listing) if (datatypesOf(s, rule).length === 1) fail(`<${code}> is the only datatype a rule${owner ? ` on <${owner}>` : ''} allows: change or remove that rule first`);
  for (const { note } of listing) s.removeQuad(note as any, nn(RULE_DATATYPE), nn(code), defaultGraph());
  for (const { set, owner } of named) {
    const others = (readList(s, objects(s, set, NS.owl + 'oneOf')[0]) ?? []).filter((t) => t.value !== code);
    if (!others.length) fail(`<${code}> is the only code a rule${owner ? ` on <${owner}>` : ''} allows: change or remove that rule first`);
  }
  for (const { cell } of named) {
    const rest = objects(s, cell, RDF_REST)[0];
    for (const q of s.getQuads(null, null, cell as any, null)) {
      s.removeQuad(q);
      s.addQuad(q.subject, q.predicate, rest as any);
    }
    s.removeQuads(s.getQuads(cell as any, null, null, null));
  }
  const either = eitherRulesNaming(s, code);
  for (const { set, cls } of either) if (codesAllowed(s, set) < 2) fail(`<${code}> is the only code a rule on <${cls}> allows: change or remove that rule first`);
  for (const { set, member } of either) disallow(s, set, member);
  return [...new Set([...[...named, ...listing].flatMap((n) => n.owner ?? []), ...either.map((n) => n.cls)])];
}

/**
 * The codes a rule lists that its class can't use for that property anyway, because a must says otherwise: the
 * property's code list, or the list or codes of another rule on the class or a broader one.
 */
export function unusableCodes(g: OntologyGraph, cls: string, rule: Restriction): { code: string; by: { list?: string; cls: string } }[] {
  if (!rule.oneOf) return [];
  const s = g.store;
  const inList = (code: string, list: string) => s.countQuads(nn(code), nn(P.inScheme), nn(list), null) > 0;
  const limits: { list?: string; codes?: Set<string>; cls: string }[] = [];
  const property = g.kindsOf(rule.property).has('objectProperty') ? g.propertyView(rule.property, 'objectProperty').codeList : undefined;
  if (property) limits.push({ list: property, cls });
  const above = new Set([cls]);
  for (const c of above) for (const o of objects(s, c, P.subClassOf)) if (o.termType === 'NamedNode') above.add(o.value);
  for (const c of above) for (const { node, strength, either } of [...g.ruleNodes(c).map((n) => ({ ...n, either: undefined })), ...(isEither(s, rule.property) ? eitherRules(s, c).map((x) => ({ node: x.node, strength: x.rule.strength, either: x.rule })) : [])]) {
    const r = strength ? undefined : either ? (either.property === rule.property ? either : undefined) : g.restrictionOf(node, rule.property);
    if (r?.kind !== 'only' || (c === cls && restrictionKey(r) === restrictionKey(rule))) continue;
    if (r.oneOf) limits.push({ codes: new Set(r.oneOf), cls: c });
    else if (r.filler && g.kindsOf(r.filler).has('conceptScheme')) limits.push({ list: r.filler, cls: c });
  }
  // Another vocabulary's list whose codes aren't here can't say which codes it holds (as for the shapes).
  const known = limits.filter((l) => !l.list || l.list.startsWith(g.namespace) || subjects(s, P.inScheme, l.list).length);
  return rule.oneOf.flatMap((code) => {
    const by = known.find((l) => (l.list ? !inList(code, l.list) : !l.codes!.has(code)));
    return by ? [{ code, by: { list: by.list, cls: by.cls } }] : [];
  });
}

/** The datatypes among the values a rule lists. They go in its annotation (`writeRuleNotes`): OWL has no individual for a datatype. */
const datatypesIn = (g: OntologyGraph, r: Restriction) => (r.oneOf ?? []).filter((x) => isDatatypeValue(g.store, x));

/** Writes an owl:Restriction blank node (qualified cardinalities when a filler is given). */
export function writeRestriction(g: OntologyGraph, r: Restriction): Term {
  const s = g.store;
  const b = blankNode();
  const add = (p: string, o: Term) => s.addQuad(b, nn(NS.owl + p), o as any);
  s.addQuad(b, nn(RDF_TYPE), nn(T.Restriction));
  add('onProperty', nn(r.property));
  const card = () => typedLit(String(r.cardinality), NS.xsd + 'nonNegativeInteger');
  const dataFiller = r.filler !== undefined && isDatatype(g, r.filler);
  /** What a rule counts: things of a class, or codes. */
  const counted = () => (r.oneOf ? choiceClass(s, r.oneOf) : g.term(r.filler!)?.kind === 'conceptScheme' ? codeListClass(g, r.filler!) : nn(r.filler!));
  const qual = (unq: string, q: string) => {
    if (r.oneOf || (r.filler && r.filler !== T.Thing && r.filler !== NS.rdfs + 'Literal')) {
      add(q, card());
      add(dataFiller ? 'onDataRange' : 'onClass', counted());
    } else add(unq, card());
  };
  switch (r.kind) {
    case 'some': add('someValuesFrom', counted()); break;
    case 'only': add('allValuesFrom', r.oneOf ? (datatypesIn(g, r).length ? nn(T.Thing) : choiceClass(s, r.oneOf)) : g.term(r.filler!)?.kind === 'conceptScheme' ? codeListClass(g, r.filler!) : nn(r.filler!)); break;
    case 'value': add('hasValue', ruleValue(r)); break;
    case 'min': qual('minCardinality', 'minQualifiedCardinality'); break;
    case 'max': qual('maxCardinality', 'maxQualifiedCardinality'); break;
    case 'exactly': qual('cardinality', 'qualifiedCardinality'); break;
  }
  return b;
}

/** The code list an "only" restriction names, also one this ontology doesn't declare (restrictionOf gives that as an expression). */
function listNamedBy(g: OntologyGraph, node: Term): string | undefined {
  const values = objects(g.store, node, NS.owl + 'allValuesFrom')[0];
  return values?.termType === 'BlankNode' ? g.codeListOf(values) : undefined;
}

function findRestriction(g: OntologyGraph, cls: string, r: Restriction): ReturnType<typeof findRestrictions>[number] | undefined {
  return findRestrictions(g, cls, r).find((x) => x.strength === r.strength);
}

/** The class's rules that say the same as `r`, however strictly they are meant. */
function findRestrictions(g: OntologyGraph, cls: string, { strength: _, ...r }: Restriction): (ReturnType<OntologyGraph['ruleNodes']>[number] & { either?: true })[] {
  const want = restrictionKey(r);
  if (isEither(g.store, r.property)) return eitherRules(g.store, cls).flatMap(({ node, rule: { strength, ...rule } }) => (restrictionKey(rule) === want ? [{ holder: cls, node, either: true as const, ...(strength && { strength }) }] : []));
  return g.ruleNodes(cls).filter(({ holder, node }) => {
    const read = g.restrictionOf(node, r.property);
    // A comparison is held on a rule that claims nothing, which isn't one of its own.
    if (!read || fieldRuleOf(g.store, holder, node)) return false;
    const list = read.fillerExpression ? listNamedBy(g, node) : undefined;
    const have = list ? { ...read, filler: list, fillerExpression: undefined } : read;
    // Unqualified "min 1" equals "min 1 owl:Thing".
    const norm = (x: Restriction) => restrictionKey(x.filler === T.Thing ? { ...x, filler: undefined } : x);
    return norm(have) === want || norm(have) === norm(r);
  });
}

function factValue(g: OntologyGraph, p: string, v: string, ex: (i: string) => string, requireKnown: (iri: string, what: string) => string): Term {
  const kinds = g.kindsOf(p);
  if (kinds.has('objectProperty')) return nn(requireKnown(ex(v), 'individual'));
  if (kinds.has('datatypeProperty')) {
    const range = objects(g.store, p, P.range).find((t) => t.termType === 'NamedNode' && isDatatype(g, t.value));
    return range && range.value !== NS.xsd + 'string' && range.value !== NS.rdfs + 'Literal' ? typedLit(v, range.value) : literal(v);
  }
  if (looksLikeIRI(v)) return nn(v);
  // v:Leeds, where the property may as well hold the words "v:Leeds": a link if there is such a thing here.
  if (kinds.has('eitherProperty') && g.isDeclared(ex(v))) return nn(ex(v));
  return literal(v);
}

export function deprecate(g: OntologyGraph, iri: string, reason: string, replacedBy?: string): void {
  const s = g.store;
  for (const o of objects(s, iri, P.deprecated)) s.removeQuad(nn(iri), nn(P.deprecated), o as any, defaultGraph());
  s.addQuad(nn(iri), nn(P.deprecated), typedLit('true', NS.xsd + 'boolean'));
  s.addQuad(nn(iri), nn(P.historyNote), langLit(reason.trim()));
  if (replacedBy) {
    for (const o of objects(s, iri, P.replacedBy)) s.removeQuad(nn(iri), nn(P.replacedBy), o as any, defaultGraph());
    s.addQuad(nn(iri), nn(P.replacedBy), nn(replacedBy));
  }
}

/**
 * Removes every triple about `iri` and every axiom that mentions it. Blank-node
 * structures (restrictions, lists, AllDisjointClasses) containing it are removed whole.
 */
export function removeTerm(g: OntologyGraph, iri: string): { axioms: number } {
  const s = g.store;
  for (const r of g.ruleClasses(iri)) removeRuleClass(g, r.iri);
  for (const q of s.getQuads(nn(iri), null, null, null)) {
    s.removeQuad(q);
    removeBlankSubtree(s, q.object as Term);
  }
  let axioms = 0;
  const refs = [...s.getQuads(null, null, nn(iri), null), ...s.getQuads(null, nn(iri), null, null)];
  for (const q of refs) {
    if (!s.has(q)) continue;
    const node = q.subject as Term;
    // An annotation of an axiom goes with its axiom (`tidyAxiomNotes`); one that only mentions the term loses the mention.
    if (node.termType === 'BlankNode' && s.countQuads(node as any, nn(ANNOTATED_TARGET), null, null)) {
      s.removeQuad(q);
      if (![ANNOTATED_SOURCE, ANNOTATED_TARGET].includes(q.predicate.value)) axioms++;
      continue;
    }
    if (node.termType === 'NamedNode') {
      s.removeQuad(q);
      removeBlankSubtree(s, q.object as Term);
      axioms++;
      continue;
    }
    removeAxiom(s, node);
    axioms++;
  }
  return { axioms };
}

/** OBO-style rename: new IRI gets the term's axioms, references are rewritten, old IRI is deprecated. */
function renameTerm(g: OntologyGraph, oldIri: string, newIri: string, date: string): void {
  const s = g.store;
  const keepOnOld = new Set<string>([RDF_TYPE, P.label, P.prefLabel, P.definition, P.isDefinedBy, P.inScheme, P.topConceptOf, RANGE_INCLUDES, CODE_ORDER, ORDERED]);
  for (const q of s.getQuads(nn(oldIri), null, null, null)) {
    s.addQuad(nn(newIri), q.predicate as any, q.object as any);
    if (!keepOnOld.has(q.predicate.value)) s.removeQuad(q);
  }
  // A rule that lists a code keeps the old name beside the new one, as its code lists do: data with either is still allowed.
  const choices = choicesNaming(g, oldIri);
  const conditions = fieldRulesWithCode(g, oldIri);
  const besides = new Set(eitherRulesNaming(s, oldIri).map(({ set, member }) => (allowBeside(s, set, newIri), member.value)));
  const listing = choicesOfDatatype(s, oldIri);
  // Rewrite references (as object and as predicate) everywhere except the old term's own triples.
  for (const q of s.getQuads(null, null, nn(oldIri), null)) {
    if (q.subject.value === oldIri || besides.has(q.subject.value)) continue;
    s.removeQuad(q);
    s.addQuad(q.subject as any, q.predicate as any, nn(newIri));
  }
  for (const q of s.getQuads(null, nn(oldIri), null, null)) {
    s.removeQuad(q);
    s.addQuad(q.subject as any, nn(newIri), q.object as any);
  }
  for (const { note } of listing) s.addQuad(note as any, nn(RULE_DATATYPE), nn(oldIri));
  for (const { cell } of choices) {
    const next = blankNode();
    for (const q of s.getQuads(cell as any, nn(RDF_REST), null, null)) {
      s.removeQuad(q);
      s.addQuad(next, q.predicate, q.object);
    }
    s.addQuad(cell as any, nn(RDF_REST), next);
    s.addQuad(next, nn(RDF_FIRST), nn(oldIri));
  }
  keepOldCode(g, conditions, oldIri, newIri);
  if (g.isClassIri(newIri)) rehomeRules(g, newIri);
  // The new term is created today; drop any copied created/historyNote/deprecation from the old one.
  for (const p of [P.created, P.deprecated, P.replacedBy, P.historyNote]) {
    for (const o of objects(s, newIri, p)) s.removeQuad(nn(newIri), nn(p), o as any, defaultGraph());
  }
  s.addQuad(nn(newIri), nn(P.created), typedLit(date, NS.xsd + 'date'));
  const labelPred = g.kindsOf(oldIri).has('concept') || g.kindsOf(oldIri).has('conceptScheme') ? P.prefLabel : P.label;
  const labelOld = objects(s, oldIri, labelPred)[0]?.value;
  // Obsolete term labels are prefixed (OBO convention), which also avoids a duplicate-label clash.
  for (const o of objects(s, oldIri, labelPred)) {
    s.removeQuad(nn(oldIri), nn(labelPred), o as any, defaultGraph());
    s.addQuad(nn(oldIri), nn(labelPred), literal(`obsolete ${o.value}`, (o as any).language || undefined));
  }
  deprecate(g, oldIri, `Renamed to <${newIri}>${labelOld ? ` ("${labelOld}")` : ''} on ${date}; the term's axioms moved to the new IRI.`, newIri);
}

const METADATA_PREDICATES: Record<string, { p: string; kind: 'iri' | 'lang' | 'string' | 'date' | 'iriOrString' | 'anyURI' }> = {
  versionIRI: { p: NS.owl + 'versionIRI', kind: 'iri' },
  versionInfo: { p: NS.owl + 'versionInfo', kind: 'string' },
  priorVersion: { p: NS.owl + 'priorVersion', kind: 'iri' },
  backwardCompatibleWith: { p: NS.owl + 'backwardCompatibleWith', kind: 'iri' },
  incompatibleWith: { p: NS.owl + 'incompatibleWith', kind: 'iri' },
  title: { p: NS.dcterms + 'title', kind: 'lang' },
  description: { p: NS.dcterms + 'description', kind: 'lang' },
  license: { p: NS.dcterms + 'license', kind: 'iriOrString' },
  creators: { p: NS.dcterms + 'creator', kind: 'iriOrString' },
  contributors: { p: NS.dcterms + 'contributor', kind: 'iriOrString' },
  publisher: { p: NS.dcterms + 'publisher', kind: 'iriOrString' },
  created: { p: NS.dcterms + 'created', kind: 'date' },
  modified: { p: NS.dcterms + 'modified', kind: 'date' },
  issued: { p: NS.dcterms + 'issued', kind: 'date' },
  preferredPrefix: { p: NS.vann + 'preferredNamespacePrefix', kind: 'string' },
  preferredNamespace: { p: NS.vann + 'preferredNamespaceUri', kind: 'anyURI' },
};

/**
 * A valid xsd:date (2026-11-04) or xsd:dateTime (2026-11-04T10:00:00, with
 * optional fractional seconds and time zone): the lexical forms we store, with
 * real calendar values (no 31 February, no 25:00, no +15:00 offset).
 */
const XSD_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?)?(Z|([+-])(\d{2}):(\d{2}))?$/;
export function isXsdDateOrDateTime(v: string): boolean {
  const m = XSD_DATE.exec(v);
  if (!m) return false;
  const [, y, mo, d, h, mi, sec, tz, , th, tm] = m;
  const year = Number(y), month = Number(mo), day = Number(d);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day > days) return false;
  // 24:00:00 is XSD's end-of-day notation (the first instant of the next day).
  const midnight = h === '24' && mi === '00' && sec === '00' && !/\.\d*[1-9]/.test(v);
  if (h !== undefined && !midnight && (Number(h) > 23 || Number(mi) > 59 || Number(sec) > 59)) return false;
  if (tz && tz !== 'Z' && (Number(tm) > 59 || Number(th) * 60 + Number(tm) > 14 * 60)) return false;
  return true;
}

function clearLicenseStatus(g: OntologyGraph): void {
  const said = ['license', 'rights'].flatMap((p) => g.store.getQuads(nn(g.ontologyIRI), nn(NS.dcterms + p), null, null)).filter((q) => licenseStatusOf(q.object.value));
  g.store.removeQuads(said);
  if (said.length) undeclareUnused(g, NS.dcterms + 'rights');
}

/** Says that the ontology has no licence, or that nobody knows it, in place of any it named; '' stops saying so. */
function setLicenseStatus(g: OntologyGraph, status: string): void {
  if (status && !isLicenseStatus(status)) fail(`unknown licenseStatus "${status.slice(0, 40)}": use "none" if the ontology states no licence, or "unknown"`);
  clearLicenseStatus(g);
  if (!isLicenseStatus(status)) return;
  for (const p of [NS.dcterms + 'license', NS.dc + 'rights']) for (const q of g.store.getQuads(nn(g.ontologyIRI), nn(p), null, null)) g.store.removeQuad(q);
  if (g.metadata().license !== undefined) fail('the ontology’s header has a rights statement (dcterms:rights), which says what may be done with it');
  g.store.addQuad(nn(g.ontologyIRI), nn(NS.dcterms + 'rights'), nn(LICENSE_STATUS_IRI[status]));
  declareAnnotationProperties(g.store, [NS.dcterms + 'rights']);
}

export function setMetadata(g: OntologyGraph, set: Record<string, unknown>): void {
  const s = g.store;
  const o = g.ontologyIRI;
  const used: string[] = [];
  // The prefix and namespace are written into every serialisation's prefix
  // declarations and JSON-LD context, so they are checked before anything is
  // changed. An empty one is refused too: these fields are never cleared.
  for (const [field, value] of Object.entries(set)) {
    if (value === undefined || (field !== 'preferredPrefix' && field !== 'preferredNamespace')) continue;
    const vs = (Array.isArray(value) ? value : [value]).map(String);
    if (vs.length !== 1) fail(`${field} takes exactly one value`);
    for (const v of vs) {
      if (field === 'preferredPrefix' && !isSafePrefix(v)) fail(`preferredPrefix must be a prefix name such as vol (starting with a letter; letters, digits, _, - and inner dots), not "${v.slice(0, 40)}"`);
      if (field === 'preferredNamespace' && !isSafeNamespace(v)) fail(`preferredNamespace must be an absolute IRI such as https://w3id.org/concord/vol#, not "${v.slice(0, 60)}"`);
    }
  }
  if (set.licenseStatus && set.license) fail('give a licence, or say that there is none or that it isn’t known, not both');
  for (const [field, value] of Object.entries(set)) {
    if (field === 'licenseStatus') {
      if (value !== undefined) setLicenseStatus(g, String(value ?? ''));
      continue;
    }
    const found = METADATA_PREDICATES[field];
    if (!found) fail(`unknown metadata field "${field}"`);
    const spec = field === 'contributors' ? { ...found, p: creditProperty(g) } : found;
    if (value === undefined) continue;
    const given = (Array.isArray(value) ? value : [value]).map(String);
    // The header reads contributors from both Dublin Core properties, so new ones replace both.
    for (const p of field === 'contributors' ? [P.contributor, NS.dc + 'contributor'] : [spec.p]) for (const q of s.getQuads(nn(o), nn(p), null, null)) {
      s.removeQuad(q);
      removeBlankSubtree(s, q.object as Term);
    }
    const values = given.filter((v) => v !== '');
    if (field === 'license' && values.length) clearLicenseStatus(g);
    for (const v of values) {
      let term: Term;
      switch (spec.kind) {
        case 'iri': term = nn(v); break;
        case 'lang': term = langLit(v); break;
        case 'string': term = literal(v); break;
        case 'anyURI': term = typedLit(v, NS.xsd + 'anyURI'); break;
        case 'date':
          if (!isXsdDateOrDateTime(v)) fail(`${field} must be an ISO date such as 2026-11-04 (or a date-time with seconds, 2026-11-04T10:00:00Z), not "${v.slice(0, 40)}"`);
          term = typedLit(v, v.includes('T') ? NS.xsd + 'dateTime' : NS.xsd + 'date');
          break;
        default: term = looksLikeIRI(v) ? nn(v) : literal(v);
      }
      s.addQuad(nn(o), nn(spec.p), term as any);
    }
    if (!spec.p.startsWith(NS.owl)) used.push(spec.p);
  }
  declareAnnotationProperties(s, used);
}

export { canonical, RDF_FIRST, RDF_REST };
