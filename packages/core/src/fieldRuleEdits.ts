/** What change operations do with rules between fields (docs/rules-between-fields.md): check them, find them, and keep them right when a term they name goes. */
import type { Term } from 'n3';
import type { FieldRule, FieldTest, Restriction, RuleMessage, RuleStrength } from './types.js';
import { type OntologyGraph, declareAnnotationProperties } from './graph.js';
import { ruleHolder } from './profile.js';
import { NS, isBuiltinDatatype } from './ns.js';
import { TEXT_ANNOTATIONS } from './termRules.js';
import { defaultGraph, nn, objects, removeBlankSubtree, subjects } from './rdf.js';
import { ANNOTATED_SOURCE, ANNOTATED_TARGET, RULE_COMPARISONS, RULE_MESSAGE, checkedMessages, readRuleNotes, writeRuleNotes } from './ruleNotes.js';
import { COMPARISONS, GROUP_COUNTS, MAX_GROUP, MAX_TEST_VALUE, MAX_TEST_VALUES, MAX_TYPES, comparisonProblem, fieldRuleCodes, fieldRuleKey, fieldRuleProperties, fieldRuleTypes, mapFieldRule, namesValues, normaliseFieldRule, valueProblem, valuesInBoth } from './fieldRules.js';
import { linkedTest } from './linkedRules.js';
import { PATH, builtInOf, fieldRuleOf, holdsLiterals, replaceRuleNode, ruleSentence, valueDatatype, writeComparison, writeFieldRule } from './fieldRuleGraph.js';
import { ANY_TEXT, HAS_FIELD_RULE, declareEitherVocabulary, isEither, isTextKind, valueKinds } from './eitherRules.js';
import { eitherFieldRules, isDataCheck, readEitherFieldRule, removeEitherFieldRule, setEitherFieldMessages, writeEitherFieldRule } from './eitherFieldRules.js';
import { isXsdDateOrDateTime } from './changes.js';
import { isOrderedProperty } from './orderedLists.js';
import { tidyValue } from './ruleValues.js';

const SUBCLASS = NS.rdfs + 'subClassOf';
const fail = (message: string): never => { throw new Error(message); };
const TESTS = { when: ['given', 'notGiven', 'oneOf'], then: ['given', 'notGiven', 'oneOf', 'includes', 'excludes'] };

/** Why a rule can't follow this property to another record, if that is so. */
export const holdsLinks = (g: OntologyGraph, link: string): string | undefined =>
  isOrderedProperty(g.store, link) ? `the values of <${link}> are kept in order, in a list, so a rule can’t follow it to another record`
    : g.kindsOf(link).has('objectProperty') ? undefined : `<${link}> ${isEither(g.store, link) ? 'can hold text as well as links' : 'doesn’t link to other records'}, so a rule can’t follow it to one`;

/** Why no data can be checked against a comparison, if that is so. */
export function fieldRuleProblem(g: OntologyGraph, rule: FieldRule): string | undefined {
  if (rule.kind === 'linked') return holdsLinks(g, rule.link) ?? (isOrderedProperty(g.store, rule.property) ? `the values of <${rule.property}> are kept in order, in a list, so a rule can’t ask a linked record for a value of it: put the rule on the linked record’s own class` : undefined);
  if (rule.kind !== 'compare') return undefined;
  if (rule.link && holdsLinks(g, rule.link)) return holdsLinks(g, rule.link);
  const list = [rule.property, rule.other].find((p) => isOrderedProperty(g.store, p));
  if (list) return `the values of <${list}> are kept in order, in a list, which can't be compared with the value of another property`;
  const about = (iri: string) => ({ iri, link: !holdsLiterals(g.store, iri), either: isEither(g.store, iri), datatype: TEXT_ANNOTATIONS.has(iri) ? NS.xsd + 'string' : valueDatatype(g, iri) });
  return comparisonProblem(rule.compare, about(rule.property), about(rule.other));
}

/** The codes a condition names that aren't in the list its property takes its codes from, so that no valid data has them. */
export function strayCodes(g: OntologyGraph, test: FieldTest): { list: string; codes: string[] } | undefined {
  if (!test.values || test.datatype || !g.kindsOf(test.property).has('objectProperty')) return undefined;
  const list = g.propertyView(test.property, 'objectProperty').codeList;
  const codes = list ? test.values.filter((v) => !g.store.countQuads(nn(v), nn(NS.skos + 'inScheme'), nn(list), null)) : [];
  return list && codes.length ? { list, codes } : undefined;
}

/** Refuses a value that the property can't have. */
export function checkValue(g: OntologyGraph, p: string, v: string, datatype: string): void {
  const problem = v.length > MAX_TEST_VALUE ? `is longer than ${MAX_TEST_VALUE} characters` : /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(v) ? 'has control characters in it'
    : ['date', 'dateTime'].some((d) => datatype === NS.xsd + d && (!isXsdDateOrDateTime(v) || v.includes('T') !== (d === 'dateTime'))) ? `isn't a ${datatype.endsWith('date') ? 'date such as 2026-11-04' : 'date and time such as 2026-11-04T10:00:00'}`
      : valueProblem(v, datatype);
  if (problem) fail(`the value ${JSON.stringify(v.slice(0, 80))} of <${p}> ${problem}`);
  for (const r of objects(g.store, p, NS.rdfs + 'range')) {
    const d = r.termType === 'NamedNode' ? g.term(r.value) : undefined;
    if (d?.kind === 'datatype' && d.values && !d.values.includes(v)) fail(`${JSON.stringify(v.slice(0, 80))} is not one of the values <${r.value}> allows`);
  }
}

/** Gives a rule's value ("has the value 4") the datatype it has on its property, and refuses one the property can't have. */
export function checkRuleValue(g: OntologyGraph, r: Restriction): void {
  const p = r.property;
  if (g.kindsOf(p).has('objectProperty') && !g.kindsOf(p).has('datatypeProperty')) fail(`<${p}> links to things, so the value a rule asks for is an address (filler), not text`);
  if (r.language !== undefined) {
    const known = valueDatatype(g, p);
    if (r.datatype || (known && known !== NS.rdf + 'langString')) fail(`give a language only for a property that holds text in a language, without a datatype`);
    if (!/^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*$/.test(r.language)) fail(`"${r.language}" is not a language tag such as "en"`);
    return;
  }
  if (r.datatype && !isBuiltinDatatype(r.datatype)) fail(`<${r.datatype}> is not a built-in datatype such as xsd:string or xsd:integer`);
  const holds = isEither(g.store, p) ? valueKinds(g.store, p).filter((k) => isTextKind(g.store, k)).map((k) => (k === ANY_TEXT ? k : builtInOf(g, k))) : [];
  // Of several datatypes, it is text if the property can hold text.
  const known = holds.length ? (holds.length === 1 && holds[0] !== ANY_TEXT ? holds[0] : undefined) : valueDatatype(g, p);
  if (holds.length && r.datatype && !holds.some((k) => k === ANY_TEXT || k === r.datatype)) fail(`<${p}> can't hold a value of the datatype <${r.datatype}>`);
  const datatype = known ?? r.datatype ?? (holds.includes(ANY_TEXT) ? undefined : holds.find((k) => k === NS.xsd + 'string') ?? holds[0]) ?? NS.xsd + 'string';
  if (datatype === NS.rdf + 'langString') fail(`<${p}> holds text in a language, so give the value's language as well`);
  const value = datatype === NS.xsd + 'string' ? r.literal! : r.literal!.trim();
  checkValue(g, p, value, datatype);
  r.literal = tidyValue(value, datatype);
  delete r.datatype;
  if (datatype !== NS.xsd + 'string') r.datatype = datatype;
}

/**
 * A rule from outside, with full addresses, in the form it is written in. A rule to add is checked in full; one that is
 * only looked for may name what the ontology no longer has.
 */
export function checkedFieldRule(g: OntologyGraph, given: FieldRule, ex: (iri: string) => string, adding?: { known: (iri: string) => void; warnings: string[] }): FieldRule {
  if (!given || typeof given !== 'object') fail('a rule between properties is needed');
  const text = (v: unknown, what: string): string => (typeof v === 'string' && v.trim() ? v.trim() : fail(`${what} is required`));
  const property = (v: unknown, what = 'property') => {
    const iri = ex(text(v, what));
    if (adding && !TEXT_ANNOTATIONS.has(iri)) {
      adding.known(iri);
      const kinds = g.kindsOf(iri);
      if (!kinds.has('objectProperty') && !kinds.has('datatypeProperty') && !kinds.has('eitherProperty')) fail(`<${iri}> is not an object or datatype property, or one that takes links or text, of this ontology, so a rule between properties can't name it: reuse it first`);
    }
    return iri;
  };
  const test = (t: FieldTest, what: 'when' | 'then'): FieldTest => {
    if (!t || typeof t !== 'object') fail(`"${what}" is required`);
    if (!TESTS[what].includes(t.is)) fail(`"${what}" needs is: ${TESTS[what].join(', ')}`);
    const p = property(t.property, `the property of "${what}"`);
    if (!namesValues(t)) {
      if (t.values?.length) fail(`only a test with is: "oneOf", "includes" or "excludes" has values`);
      return { property: p, is: t.is };
    }
    if (!Array.isArray(t.values) || !t.values.length || t.values.some((v) => typeof v !== 'string' || !v.trim())) fail(`list at least one value for <${p}>, and no empty ones`);
    if (adding && t.values!.length > MAX_TEST_VALUES) fail(`a rule can list at most ${MAX_TEST_VALUES} values for a property`);
    if (!holdsLiterals(g.store, p) && !(t.datatype && !g.kindsOf(p).has('objectProperty'))) {
      const values = t.values!.map((v) => ex(v.trim()));
      if (adding) {
        for (const v of values) {
          const kinds = g.kindsOf(v);
          if (!kinds.has('concept') && !kinds.has('individual')) fail(`<${v}> is not a code in this ontology, so a rule can't name it: add it to a code list first${isEither(g.store, p) ? ', or give a datatype such as xsd:string if it is text' : ''}`);
        }
        const stray = strayCodes(g, { property: p, is: 'oneOf', values });
        for (const v of stray?.codes ?? []) adding.warnings.push(`<${v}> isn't in <${stray!.list}>, the code list of <${p}>, so no valid data has it`);
      }
      return { property: p, is: t.is, values };
    }
    if (adding && TEXT_ANNOTATIONS.has(p)) fail(`<${p}> holds text in any language, so a rule can't be about its value: only about whether it is given`);
    const either = isEither(g.store, p);
    const known = valueDatatype(g, p);
    const asked = t.datatype === undefined ? undefined : ex(text(t.datatype, 'datatype'));
    if (asked && !isBuiltinDatatype(asked)) fail(`<${asked}> is not a built-in datatype such as xsd:string or xsd:integer`);
    const datatype = known ?? asked ?? NS.xsd + 'string';
    if (adding && !known && !asked) adding.warnings.push(`<${p}> has no datatype here, so the rule compares its values as plain text`);
    if (adding && either) {
      const holds = valueKinds(g.store, p).filter((k) => isTextKind(g.store, k));
      if (!holds.some((k) => k === ANY_TEXT || builtInOf(g, k) === datatype)) fail(`<${p}> can't hold a value of the datatype <${datatype}>: use one it can hold (${holds.map((k) => `<${k}>`).join(', ')})`);
    }
    // Text is taken as it is, spaces and all; any other value can't have them.
    const values = datatype === NS.xsd + 'string' ? t.values! : t.values!.map((v) => v.trim());
    if (adding) for (const v of values) checkValue(g, p, v, datatype);
    return { property: p, is: t.is, values, datatype };
  };
  const rest = () => {
    if (given.strength !== undefined && given.strength !== 'should' && given.strength !== 'may') fail(`unknown strength "${String(given.strength)}": leave it out for a must, or use "should" or "may" for advice`);
    const messages = given.messages && checkedMessages(given.messages);
    return { ...(given.strength && { strength: given.strength }), ...(messages?.length && { messages }) };
  };
  const checked = (): FieldRule => {
    if (given.kind === 'compare') {
      if (!COMPARISONS.includes(given.compare)) fail(`unknown comparison "${String(given.compare)}": use ${COMPARISONS.join(', ')}`);
      const [a, b] = [property(given.property), property(given.other, 'the other property')];
      const link = given.link === undefined ? undefined : property(given.link, 'the property that links to the other record');
      if (a === b && !link) fail('a comparison needs two different properties');
      const rule: FieldRule = { kind: 'compare', property: a, compare: given.compare, other: b, ...(link && { link }) };
      const problem = adding && fieldRuleProblem(g, rule);
      if (problem) fail(problem);
      return { ...rule, ...rest() };
    }
    if (given.kind === 'linked') {
      const link = property(given.link, 'the property that links to the other record');
      const asked = test({ property: text(given.property, 'the property of the linked record'), is: 'oneOf', values: given.values, ...(given.datatype !== undefined && { datatype: given.datatype }) }, 'when');
      if (adding && isEither(g.store, asked.property)) fail(`<${asked.property}> takes links or text, so a rule can’t ask a linked record for a value of it: put the rule on the linked record’s own class`);
      const rule: FieldRule = { kind: 'linked', link, property: asked.property, values: asked.values!, ...(asked.datatype && { datatype: asked.datatype }) };
      const problem = adding && fieldRuleProblem(g, rule);
      if (problem) fail(problem);
      return { ...rule, ...rest() };
    }
    if (given.kind === 'group') {
      if (!GROUP_COUNTS.includes(given.count)) fail(`unknown count "${String(given.count)}": use ${GROUP_COUNTS.join(', ')}`);
      if (!Array.isArray(given.properties)) fail('properties must be a list');
      const properties = [...new Set(given.properties.map((p) => property(p)))];
      if (properties.length < 2) fail('name at least two different properties');
      if (adding && properties.length > MAX_GROUP) fail(`a rule can be about at most ${MAX_GROUP} properties`);
      return { kind: 'group', count: given.count, properties, ...rest() };
    }
    if (given.kind === 'types') {
      if (given.is !== 'includes' && given.is !== 'excludes') fail(`"${String((given as { is?: unknown }).is)}" isn't something to ask of a record's types: use includes or excludes`);
      if (!Array.isArray(given.types) || !given.types.length) fail('name at least one type');
      const types = [...new Set(given.types.map((t) => ex(text(t, 'a type'))))];
      if (adding && types.length > MAX_TYPES) fail(`a rule can name at most ${MAX_TYPES} types`);
      if (adding) for (const t of types) if (!g.isClassIri(t)) fail(`<${t}> is not a class of this ontology, so a rule can't ask for it as a type: add it, or reuse it from its vocabulary, first`);
      return { kind: 'types', is: given.is, types, ...rest() };
    }
    if (given.kind !== 'condition') return fail(`unknown kind of rule "${String((given as { kind?: unknown }).kind)}": use compare, group, condition, types or linked`);
    const [when, then] = [test(given.when, 'when'), test(given.then, 'then')];
    if (when.property === then.property) {
      const p = when.property;
      if (when.is !== 'oneOf' || (then.is !== 'includes' && then.is !== 'excludes')) fail('the two parts of a condition have to be about different properties, unless the first is "oneOf" and the second is "includes" or "excludes"');
      const [both] = valuesInBoth(when, then);
      if (both !== undefined) fail(`${JSON.stringify(both.slice(0, 80))} is in both parts of the condition about <${p}>: name different values in each`);
      if (adding && g.store.countQuads(nn(p), nn(NS.rdf + 'type'), nn(NS.owl + 'FunctionalProperty'), null)) adding.warnings.push(`<${p}> holds at most one value, so it never has values from both parts of the rule`);
    }
    return { kind: 'condition', when, then, ...rest() };
  };
  return normaliseFieldRule(checked());
}

/** Refuses a new rule about types that no record of this class could follow. */
export function checkTypesOf(g: OntologyGraph, cls: string, rule: FieldRule): void {
  if (rule.kind !== 'types') return;
  if (rule.is === 'excludes' && rule.types.includes(cls)) fail(`a record of <${cls}> states that type, so a rule can't forbid it`);
  const apart = rule.is === 'includes' && rule.types.find((t) => g.classView(cls).disjointWith.includes(t) || g.classView(t).disjointWith.includes(cls));
  if (apart) fail(`nothing is both a <${cls}> and a <${apart}>, as the two are said to be disjoint, so a record can't state both`);
  // Advice refuses no data, so only two musts leave a class that no record can be in.
  if (rule.strength) return;
  for (const held of g.classView(cls).fieldRules ?? []) {
    const both = held.kind === 'types' && !held.strength && held.is !== rule.is ? held.types.find((t) => rule.types.includes(t)) : undefined;
    if (both) fail(`a rule of <${cls}> already ${rule.is === 'includes' ? 'forbids' : 'asks for'} the type <${both}>, so no record could follow both: remove that one first`);
  }
}

/** Writes a checked rule, with its messages, on the class or the rule class it belongs on. */
export function placeFieldRule(g: OntologyGraph, cls: string, rule: FieldRule): void {
  if (isDataCheck(g.store, rule)) {
    writeEitherFieldRule(g.store, cls, rule);
    return declareEitherVocabulary(g.store);
  }
  const holder = ruleHolder(g, cls, rule.strength);
  const node = writeFieldRule(g.store, rule);
  g.store.addQuad(nn(holder), nn(SUBCLASS), node as never);
  const compared = writeComparison(g.store, holder, node, rule);
  if (rule.messages?.length) writeRuleNotes(g.store, holder, node, { messages: rule.messages });
  declareAnnotationProperties(g.store, [...compared, ...(rule.messages?.length ? [RULE_MESSAGE] : [])]);
}

/** Where a class's rules that say the same as this one are, however strictly they are meant. */
export function findFieldRules(g: OntologyGraph, cls: string, rule: FieldRule): { holder: string; node: Term; strength?: RuleStrength }[] {
  const want = fieldRuleKey(rule);
  const known = g.fieldRuleKeys;
  const said = (node: Term, read: () => FieldRule | undefined) => {
    if (known?.has(node.value)) return known.get(node.value);
    const rule = read();
    const says = rule && { key: fieldRuleKey(rule), strength: rule.strength };
    known?.set(node.value, says);
    return says;
  };
  return [
    ...g.ruleNodes(cls).filter(({ holder, node }) => said(node, () => fieldRuleOf(g.store, holder, node))?.key === want),
    // Checks on data hold how strictly they are meant themselves.
    ...objects(g.store, cls, HAS_FIELD_RULE).flatMap((node) => {
      const says = node.termType === 'BlankNode' ? said(node, () => readEitherFieldRule(g.store, node)) : undefined;
      return says?.key === want ? [{ holder: cls, node, ...(says.strength && { strength: says.strength }) }] : [];
    }),
  ];
}

const isCheckNode = (g: OntologyGraph, holder: string, node: Term) => g.store.countQuads(nn(holder), nn(HAS_FIELD_RULE), node as never, null) > 0;

/** Takes a rule off its class. */
export function removeFieldRule(g: OntologyGraph, holder: string, node: Term): void {
  if (isCheckNode(g, holder, node)) return removeEitherFieldRule(g.store, holder, node);
  g.store.removeQuad(nn(holder), nn(SUBCLASS), node as never, defaultGraph());
  removeBlankSubtree(g.store, node);
}

export function fieldRuleMessages(g: OntologyGraph, holder: string, node: Term): RuleMessage[] {
  return (isCheckNode(g, holder, node) ? eitherFieldRules(g.store, holder).find((x) => x.node.equals(node))?.rule.messages : readRuleNotes(g.store, holder, node).messages) ?? [];
}

export function setFieldRuleMessages(g: OntologyGraph, holder: string, node: Term, messages: RuleMessage[]): void {
  if (isCheckNode(g, holder, node)) return setEitherFieldMessages(g.store, node, messages);
  writeRuleNotes(g.store, holder, node, { messages });
  if (messages.length) declareAnnotationProperties(g.store, [RULE_MESSAGE]);
}

/** Takes off every rule between fields that names a property, to be put where they belong once the property has changed its kind. */
export function liftFieldRules(g: OntologyGraph, property: string): { cls: string; rule: FieldRule }[] {
  const out: { cls: string; rule: FieldRule }[] = [];
  const lift = (cls: string, holder: string, node: Term, rule: FieldRule) => {
    if (!fieldRuleProperties(rule).includes(property)) return;
    out.push({ cls, rule });
    removeFieldRule(g, holder, node);
  };
  for (const q of g.store.getQuads(null, nn(SUBCLASS), null, null)) {
    const rule = q.subject.termType === 'NamedNode' && fieldRuleOf(g.store, q.subject.value, q.object as Term);
    if (!rule) continue;
    const [holder, node] = [q.subject.value, q.object as Term];
    const held = g.ruleClassOf(holder);
    const { messages } = readRuleNotes(g.store, holder, node);
    lift(held?.target ?? holder, holder, node, { ...rule, ...(held?.strength && { strength: held.strength }), ...(messages && { messages }) });
  }
  for (const { cls, node, rule } of eitherFieldRules(g.store)) lift(cls, cls, node, rule);
  return out;
}

/** Puts them back. Refused where the property can no longer have what a rule asks of it. */
export function putBackFieldRules(g: OntologyGraph, property: string, lifted: { cls: string; rule: FieldRule }[], refuse: (message: string) => never): void {
  for (const { cls, rule } of lifted) {
    let checked = rule;
    try {
      checked = checkedFieldRule(g, rule, (i) => i, { known: () => undefined, warnings: [] });
    } catch (err) {
      refuse(`a rule on <${cls}> (“${ruleSentence(g, rule)}”) can't be about what <${property}> would then hold, as ${(err as Error).message}. Change or remove that rule first`);
    }
    placeFieldRule(g, cls, checked);
  }
}

/** The superclass axiom that an anonymous node is part of. */
function axiomOf(g: OntologyGraph, inside: Term): { holder: string; node: Term } | undefined {
  let node = inside;
  for (const seen = new Set<string>(); node.termType === 'BlankNode' && !seen.has(node.value); ) {
    seen.add(node.value);
    const up = g.store.getQuads(null, null, node as never, null).find((q) => q.predicate.value !== ANNOTATED_TARGET);
    if (!up) return undefined;
    if (up.subject.termType === 'NamedNode') return [SUBCLASS, HAS_FIELD_RULE].includes(up.predicate.value) ? { holder: up.subject.value, node } : undefined;
    node = up.subject as Term;
  }
  return undefined;
}

/** Whether an anonymous node is part of a rule between fields. */
const ruleAt = (g: OntologyGraph, at: { holder: string; node: Term }) =>
  fieldRuleOf(g.store, at.holder, at.node) ?? eitherFieldRules(g.store, at.holder).find((x) => x.node.equals(at.node))?.rule;
export function inFieldRule(g: OntologyGraph, node: Term): boolean {
  const at = axiomOf(g, node);
  return !!at && !!ruleAt(g, at);
}

type Held = { holder: string; node: Term; rule: FieldRule };
/** The conditions that name a code. */
export function fieldRulesWithCode(g: OntologyGraph, code: string): Held[] {
  const found = new Map<string, Held>();
  for (const q of g.store.getQuads(null, null, nn(code), null)) {
    const at = q.subject.termType === 'BlankNode' ? axiomOf(g, q.subject as Term) : undefined;
    const rule = at && ruleAt(g, at);
    if (rule && fieldRuleCodes(rule).includes(code)) found.set(at.node.value, { ...at, rule });
  }
  return [...found.values()];
}

function rewrite(g: OntologyGraph, { holder, node, rule }: Held, values: (values: string[]) => string[]): void {
  const test = (t: FieldTest): FieldTest => (t.values && !t.datatype ? { ...t, values: values(t.values) } : t);
  if (rule.kind !== 'condition' && rule.kind !== 'linked') return;
  const next = normaliseFieldRule(rule.kind === 'linked' ? { ...rule, ...(!rule.datatype && { values: values(rule.values) }) } : { ...rule, when: test(rule.when), then: test(rule.then) });
  if (isCheckNode(g, holder, node)) {
    removeEitherFieldRule(g.store, holder, node);
    writeEitherFieldRule(g.store, holder, next);
    return;
  }
  replaceRuleNode(g.store, holder, node, writeFieldRule(g.store, next));
  g.store.removeQuad(nn(holder), nn(SUBCLASS), node as never, defaultGraph());
  removeBlankSubtree(g.store, node);
}

const ownerOf = (g: OntologyGraph, holder: string) => g.ruleClassOf(holder)?.target ?? holder;

/** Takes a code that is going away out of the conditions that name it, and returns their classes. Refused where a condition has no other value. */
export function dropCodeFromFieldRules(g: OntologyGraph, code: string): string[] {
  const held = fieldRulesWithCode(g, code);
  const owners = [...new Set(held.map((h) => ownerOf(g, h.holder)))];
  for (const h of held) {
    const { rule } = h;
    if ((rule.kind === 'condition' ? [rule.when, rule.then] : rule.kind === 'linked' ? [linkedTest(rule)] : []).some((t) => !t.datatype && t.values?.length === 1 && t.values[0] === code)) fail(`<${code}> is the only value a rule on <${ownerOf(g, h.holder)}> names: change or remove that rule first`);
  }
  for (const h of held) rewrite(g, h, (values) => values.filter((v) => v !== code));
  return owners;
}

/** Takes a class that is going away out of the rules about what types a record states, and returns the classes that have them. Refused where a rule names no other. */
export function dropTypeFromFieldRules(g: OntologyGraph, type: string): string[] {
  const held = eitherFieldRules(g.store).filter((h) => h.cls !== type && fieldRuleTypes(h.rule).includes(type));
  for (const { cls, rule } of held) if (fieldRuleTypes(rule).length === 1) fail(`<${type}> is the only type a rule on <${cls}> names: change or remove that rule first`);
  for (const { cls, node, rule } of held) {
    if (rule.kind !== 'types') continue;
    removeEitherFieldRule(g.store, cls, node);
    writeEitherFieldRule(g.store, cls, { ...rule, types: rule.types.filter((t) => t !== type) });
  }
  return [...new Set(held.map((h) => h.cls))];
}

/** After a code's rename, lets the conditions that named it name both, as data may still have the old one. */
export function keepOldCode(g: OntologyGraph, held: Held[], oldIri: string, newIri: string): void {
  for (const h of held) rewrite(g, { ...h, rule: mapFieldRule(h.rule, (i) => (i === oldIri ? newIri : i)) }, (values) => (values.includes(newIri) ? [...values, oldIri] : values));
}

/** Removes the comparisons with a property that is going away. Returns how many. */
export function dropComparisonsWith(g: OntologyGraph, property: string): number {
  const s = g.store;
  let n = 0;
  for (const p of [...RULE_COMPARISONS, PATH]) for (const a of subjects(s, p, property)) {
    const [node] = objects(s, a, ANNOTATED_TARGET);
    const holder = objects(s, a, ANNOTATED_SOURCE)[0]?.value;
    if (!node || !holder || fieldRuleOf(s, holder, node)?.kind !== 'compare') continue;
    s.removeQuad(nn(holder), nn(SUBCLASS), node as never, defaultGraph());
    removeBlankSubtree(s, node);
    n++;
  }
  return n;
}
