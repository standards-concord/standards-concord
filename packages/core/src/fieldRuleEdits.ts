/** What change operations do with rules between fields (docs/rules-between-fields.md): check them, find them, and keep them right when a term they name goes. */
import type { Term } from 'n3';
import type { FieldRule, FieldTest, RuleStrength } from './types.js';
import { type OntologyGraph, declareAnnotationProperties } from './graph.js';
import { ruleHolder } from './profile.js';
import { NS, isBuiltinDatatype } from './ns.js';
import { TEXT_ANNOTATIONS } from './termRules.js';
import { defaultGraph, nn, objects, removeBlankSubtree, subjects } from './rdf.js';
import { ANNOTATED_SOURCE, ANNOTATED_TARGET, RULE_COMPARISONS, RULE_MESSAGE, checkedMessages, writeRuleNotes } from './ruleNotes.js';
import { COMPARISONS, GROUP_COUNTS, MAX_GROUP, MAX_TEST_VALUE, MAX_TEST_VALUES, comparisonProblem, fieldRuleCodes, fieldRuleKey, mapFieldRule, normaliseFieldRule, valueProblem } from './fieldRules.js';
import { fieldRuleOf, holdsLiterals, replaceRuleNode, valueDatatype, writeComparison, writeFieldRule } from './fieldRuleGraph.js';
import { isXsdDateOrDateTime } from './changes.js';

const SUBCLASS = NS.rdfs + 'subClassOf';
const fail = (message: string): never => { throw new Error(message); };
const TESTS = ['given', 'notGiven', 'oneOf'];

/** Why no data can be checked against a comparison, if that is so. */
export function fieldRuleProblem(g: OntologyGraph, rule: FieldRule): string | undefined {
  if (rule.kind !== 'compare') return undefined;
  const about = (iri: string) => ({ iri, link: !holdsLiterals(g.store, iri), datatype: TEXT_ANNOTATIONS.has(iri) ? NS.xsd + 'string' : valueDatatype(g, iri) });
  return comparisonProblem(rule.compare, about(rule.property), about(rule.other));
}

/** The codes a condition names that aren't in the list its property takes its codes from, so that no valid data has them. */
export function strayCodes(g: OntologyGraph, test: FieldTest): { list: string; codes: string[] } | undefined {
  if (!test.values || test.datatype || !g.kindsOf(test.property).has('objectProperty')) return undefined;
  const list = g.propertyView(test.property, 'objectProperty').codeList;
  const codes = list ? test.values.filter((v) => !g.store.countQuads(nn(v), nn(NS.skos + 'inScheme'), nn(list), null)) : [];
  return list && codes.length ? { list, codes } : undefined;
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
      if (!kinds.has('objectProperty') && !kinds.has('datatypeProperty')) fail(`<${iri}> is not an object or datatype property of this ontology, so a rule between properties can't name it: reuse it first`);
    }
    return iri;
  };
  const test = (t: FieldTest, what: string): FieldTest => {
    if (!t || typeof t !== 'object') fail(`"${what}" is required`);
    if (!TESTS.includes(t.is)) fail(`"${what}" needs is: ${TESTS.join(', ')}`);
    const p = property(t.property, `the property of "${what}"`);
    if (t.is !== 'oneOf') {
      if (t.values?.length) fail(`only a test with is: "oneOf" has values`);
      return { property: p, is: t.is };
    }
    if (!Array.isArray(t.values) || !t.values.length || t.values.some((v) => typeof v !== 'string' || !v.trim())) fail(`list at least one value for <${p}>, and no empty ones`);
    if (t.values!.length > MAX_TEST_VALUES) fail(`a rule can list at most ${MAX_TEST_VALUES} values for a property`);
    if (!holdsLiterals(g.store, p) && !(t.datatype && !g.kindsOf(p).has('objectProperty'))) {
      const values = t.values!.map((v) => ex(v.trim()));
      if (adding) {
        for (const v of values) {
          const kinds = g.kindsOf(v);
          if (!kinds.has('concept') && !kinds.has('individual')) fail(`<${v}> is not a code in this ontology, so a rule can't name it: add it to a code list first`);
        }
        const stray = strayCodes(g, { property: p, is: 'oneOf', values });
        for (const v of stray?.codes ?? []) adding.warnings.push(`<${v}> isn't in <${stray!.list}>, the code list of <${p}>, so no valid data has it`);
      }
      return { property: p, is: 'oneOf', values };
    }
    if (adding && TEXT_ANNOTATIONS.has(p)) fail(`<${p}> holds text in any language, so a rule can't be about its value: only about whether it is given`);
    const known = valueDatatype(g, p);
    const asked = t.datatype === undefined ? undefined : ex(text(t.datatype, 'datatype'));
    if (asked && !isBuiltinDatatype(asked)) fail(`<${asked}> is not a built-in datatype such as xsd:string or xsd:integer`);
    const datatype = known ?? asked ?? NS.xsd + 'string';
    if (adding && !known && !asked) adding.warnings.push(`<${p}> has no datatype here, so the rule compares its values as plain text`);
    // Text is taken as it is, spaces and all; any other value can't have them.
    const values = datatype === NS.xsd + 'string' ? t.values! : t.values!.map((v) => v.trim());
    if (adding) for (const v of values) {
      const problem = v.length > MAX_TEST_VALUE ? `is longer than ${MAX_TEST_VALUE} characters` : /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(v) ? 'has control characters in it'
        : ['date', 'dateTime'].some((d) => datatype === NS.xsd + d && (!isXsdDateOrDateTime(v) || v.includes('T') !== (d === 'dateTime'))) ? `isn't a ${datatype.endsWith('date') ? 'date such as 2026-11-04' : 'date and time such as 2026-11-04T10:00:00'}`
          : valueProblem(v, datatype);
      if (problem) fail(`the value ${JSON.stringify(v.slice(0, 80))} of <${p}> ${problem}`);
      for (const r of objects(g.store, p, NS.rdfs + 'range')) {
        const d = r.termType === 'NamedNode' ? g.term(r.value) : undefined;
        if (d?.kind === 'datatype' && d.values && !d.values.includes(v)) fail(`${JSON.stringify(v.slice(0, 80))} is not one of the values <${r.value}> allows`);
      }
    }
    return { property: p, is: 'oneOf', values, datatype };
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
      if (a === b) fail('a comparison needs two different properties');
      const problem = adding && fieldRuleProblem(g, { kind: 'compare', property: a, compare: given.compare, other: b });
      if (problem) fail(problem);
      return { kind: 'compare', property: a, compare: given.compare, other: b, ...rest() };
    }
    if (given.kind === 'group') {
      if (!GROUP_COUNTS.includes(given.count)) fail(`unknown count "${String(given.count)}": use ${GROUP_COUNTS.join(', ')}`);
      if (!Array.isArray(given.properties)) fail('properties must be a list');
      const properties = [...new Set(given.properties.map((p) => property(p)))];
      if (properties.length < 2) fail('name at least two different properties');
      if (properties.length > MAX_GROUP) fail(`a rule can be about at most ${MAX_GROUP} properties`);
      return { kind: 'group', count: given.count, properties, ...rest() };
    }
    if (given.kind !== 'condition') return fail(`unknown kind of rule "${String((given as { kind?: unknown }).kind)}": use compare, group or condition`);
    const [when, then] = [test(given.when, 'when'), test(given.then, 'then')];
    if (when.property === then.property) fail('the two parts of a condition have to be about different properties');
    return { kind: 'condition', when, then, ...rest() };
  };
  return normaliseFieldRule(checked());
}

/** Writes a checked rule, with its messages, on the class or the rule class it belongs on. */
export function placeFieldRule(g: OntologyGraph, cls: string, rule: FieldRule): void {
  const holder = ruleHolder(g, cls, rule.strength);
  const node = writeFieldRule(g.store, rule);
  g.store.addQuad(nn(holder), nn(SUBCLASS), node as never);
  const compared = writeComparison(g.store, holder, node, rule);
  if (rule.messages?.length) writeRuleNotes(g.store, holder, node, { messages: rule.messages });
  declareAnnotationProperties(g.store, [...(compared ? [compared] : []), ...(rule.messages?.length ? [RULE_MESSAGE] : [])]);
}

/** Where a class's rules that say the same as this one are, however strictly they are meant. */
export function findFieldRules(g: OntologyGraph, cls: string, rule: FieldRule): { holder: string; node: Term; strength?: RuleStrength }[] {
  const want = fieldRuleKey(rule);
  return g.ruleNodes(cls).filter(({ holder, node }) => {
    const have = fieldRuleOf(g.store, holder, node);
    return !!have && fieldRuleKey(have) === want;
  });
}

/** The superclass axiom that an anonymous node is part of. */
function axiomOf(g: OntologyGraph, inside: Term): { holder: string; node: Term } | undefined {
  let node = inside;
  for (const seen = new Set<string>(); node.termType === 'BlankNode' && !seen.has(node.value); ) {
    seen.add(node.value);
    const up = g.store.getQuads(null, null, node as never, null).find((q) => q.predicate.value !== ANNOTATED_TARGET);
    if (!up) return undefined;
    if (up.subject.termType === 'NamedNode') return up.predicate.value === SUBCLASS ? { holder: up.subject.value, node } : undefined;
    node = up.subject as Term;
  }
  return undefined;
}

/** Whether an anonymous node is part of a rule between fields. */
export function inFieldRule(g: OntologyGraph, node: Term): boolean {
  const at = axiomOf(g, node);
  return !!at && !!fieldRuleOf(g.store, at.holder, at.node);
}

type Held = { holder: string; node: Term; rule: FieldRule };
/** The conditions that name a code. */
export function fieldRulesWithCode(g: OntologyGraph, code: string): Held[] {
  const found = new Map<string, Held>();
  for (const q of g.store.getQuads(null, null, nn(code), null)) {
    const at = q.subject.termType === 'BlankNode' ? axiomOf(g, q.subject as Term) : undefined;
    const rule = at && fieldRuleOf(g.store, at.holder, at.node);
    if (rule && fieldRuleCodes(rule).includes(code)) found.set(at.node.value, { ...at, rule });
  }
  return [...found.values()];
}

function rewrite(g: OntologyGraph, { holder, node, rule }: Held, values: (values: string[]) => string[]): void {
  const test = (t: FieldTest): FieldTest => (t.values && !t.datatype ? { ...t, values: values(t.values) } : t);
  if (rule.kind !== 'condition') return;
  replaceRuleNode(g.store, holder, node, writeFieldRule(g.store, normaliseFieldRule({ ...rule, when: test(rule.when), then: test(rule.then) })));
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
    if (rule.kind === 'condition' && [rule.when, rule.then].some((t) => !t.datatype && t.values?.length === 1 && t.values[0] === code)) fail(`<${code}> is the only value a rule on <${ownerOf(g, h.holder)}> names: change or remove that rule first`);
  }
  for (const h of held) rewrite(g, h, (values) => values.filter((v) => v !== code));
  return owners;
}

/** After a code's rename, lets the conditions that named it name both, as data may still have the old one. */
export function keepOldCode(g: OntologyGraph, held: Held[], oldIri: string, newIri: string): void {
  for (const h of held) rewrite(g, { ...h, rule: mapFieldRule(h.rule, (i) => (i === oldIri ? newIri : i)) }, (values) => (values.includes(newIri) ? [...values, oldIri] : values));
}

/** Removes the comparisons with a property that is going away. Returns how many. */
export function dropComparisonsWith(g: OntologyGraph, property: string): number {
  const s = g.store;
  let n = 0;
  for (const p of RULE_COMPARISONS) for (const a of subjects(s, p, property)) {
    const [node] = objects(s, a, ANNOTATED_TARGET);
    const holder = objects(s, a, ANNOTATED_SOURCE)[0]?.value;
    if (!node || !holder || fieldRuleOf(s, holder, node)?.kind !== 'compare') continue;
    s.removeQuad(nn(holder), nn(SUBCLASS), node as never, defaultGraph());
    removeBlankSubtree(s, node);
    n++;
  }
  return n;
}
