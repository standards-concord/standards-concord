/** Rules between fields as SHACL (docs/rules-between-fields.md, "Everywhere else"). */
import type { Store, Term } from 'n3';
import type { ClassView, FieldRule, FieldTest, RuleMessage, RuleStrength } from './types.js';
import type { OntologyGraph } from './graph.js';
import { NS, RDF_TYPE, localName } from './ns.js';
import { blankNode, literal, nn, typedLit, writeList } from './rdf.js';
import { type Comparison, orderOf } from './fieldRules.js';
import { linkedTest } from './linkedRules.js';
import { graphRuleWords, testTerm } from './fieldRuleGraph.js';
import { fieldRuleText } from './fieldRules.js';
import { messageLiteral } from './ruleNotes.js';
import { boundDatatype } from './valuespace.js';

const SH = NS.sh;
const SEVERITY: Record<RuleStrength, string> = { should: SH + 'Warning', may: SH + 'Info' };

/** One rule between fields, ready for its shape. */
export interface FieldShape {
  rule: FieldRule;
  /** The rule in words, for people whose data breaks it when it has no message of its own. */
  text: string;
  /** For how many of several, conditions, and what has to be the same as in a linked record: a node shape of its own. A comparison, and what types a record states, are property shapes of its class's. */
  iri?: string;
}

/** The rules between fields of one class, each with its words and the name of its shape. `taken` holds the names in use. */
export function deriveFieldShapes(g: OntologyGraph, k: ClassView, classShape: string, taken: Set<string>): FieldShape[] {
  const words = graphRuleWords(g);
  const part = (iri: string) => localName(iri).replace(/[^A-Za-z0-9]+/g, '-');
  return (k.fieldRules ?? []).map((rule) => {
    const text = fieldRuleText(rule, words);
    if ((rule.kind === 'compare' && !(rule.link && rule.compare === 'equals')) || rule.kind === 'types' || rule.kind === 'linked') return { rule, text };
    const stem = [classShape, ...(rule.kind === 'group' ? [rule.count, ...rule.properties.map(part)] : rule.kind === 'compare' ? [rule.compare, ...[rule.link!, rule.property, rule.other].map(part)] : ['when', part(rule.when.property), part(rule.then.property)])].join('-');
    let iri = stem;
    for (let n = 2; taken.has(iri); n++) iri = `${stem}-${n}`;
    taken.add(iri);
    return { rule, text, iri };
  });
}

const messagesOf = ({ rule, text }: FieldShape): RuleMessage[] => rule.messages ?? [{ text, language: 'en' }];

export function writeFieldShapes(out: Store, shape: string, targetClass: string, fields: FieldShape[], valuePath: (property: string) => Term = nn): void {
  const add = (s: Term, p: string, o: Term) => out.addQuad(s as never, nn(p), o as never);
  const int = (n: number) => typedLit(String(n), NS.xsd + 'integer');
  const node = (...says: [string, Term][]) => {
    const b = blankNode();
    for (const [p, o] of says) add(b, SH + p, o);
    return b;
  };
  /** From the record over a link to a property of the record there. */
  const path = (link: string, property: string) => writeList(out, [nn(link), nn(property)]);
  const count = (property: string, p: 'minCount' | 'maxCount', n: number) => node(['path', valuePath(property)], [p, int(n)]);
  const given = (p: string) => count(p, 'minCount', 1);
  const notGiven = (p: string) => count(p, 'maxCount', 0);
  /** What makes a value one of these. Numbers are the same however they are written, and yes and no have two spellings each. */
  const isOneOf = (t: FieldTest): [string, Term][] => {
    const numbers = orderOf(t.datatype) === 'number' && t.values!.every((v) => /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(v));
    if (numbers) {
      const same = t.values!.map((v): [string, Term][] => { const n = typedLit(v, boundDatatype(v)); return [['minInclusive', n], ['maxInclusive', n]]; });
      return same.length === 1 ? same[0] : [['or', writeList(out, same.map((x) => node(...x)))]];
    }
    const yes = NS.xsd + 'boolean';
    const spelt = t.datatype === yes ? t.values!.flatMap((v) => (v === 'true' ? ['true', '1'] : v === 'false' ? ['false', '0'] : [v])) : t.values!;
    return [['in', writeList(out, spelt.map((v) => testTerm(t, v)))]];
  };
  const about = (b: Term, f: FieldShape) => {
    if (f.rule.strength) add(b, SH + 'severity', nn(SEVERITY[f.rule.strength]));
    for (const m of messagesOf(f)) add(b, SH + 'message', messageLiteral(m));
    add(b, SH + 'description', literal(f.text, 'en'));
  };
  for (const f of fields) {
    const { rule } = f;
    if (rule.kind === 'compare' && !f.iri) {
      const b = node(['path', rule.link ? path(rule.link, rule.property) : nn(rule.property)], [rule.compare satisfies Comparison, nn(rule.other)]);
      add(nn(shape), SH + 'property', b);
      about(b, f);
      continue;
    }
    if (rule.kind === 'linked') {
      const b = node(['path', path(rule.link, rule.property)], ...isOneOf(linkedTest(rule)));
      add(nn(shape), SH + 'property', b);
      about(b, f);
      continue;
    }
    if (rule.kind === 'types') {
      // The types as the data states them: sh:class would also count those that follow from a subclass.
      const b = node(['path', nn(RDF_TYPE)], ...rule.types.map((t): [string, Term] => (rule.is === 'includes' ? ['hasValue', nn(t)] : ['not', node(['hasValue', nn(t)])])));
      add(nn(shape), SH + 'property', b);
      about(b, f);
      continue;
    }
    const own = nn(f.iri!);
    add(own, RDF_TYPE, nn(SH + 'NodeShape'));
    add(own, SH + 'targetClass', nn(targetClass));
    about(own, f);
    const either = (p: 'or' | 'xone', parts: Term[]) => add(own, SH + p, writeList(out, parts));
    if (rule.kind === 'compare') {
      // sh:equals would fail wherever the linked record isn't in the data, and what can't be seen isn't wrong.
      const there = () => ['path', path(rule.link!, rule.property)] as [string, Term];
      either('or', [node(there(), ['maxCount', int(0)]), node(there(), [rule.compare, nn(rule.other)])]);
      continue;
    }
    if (rule.kind === 'group') {
      const ps = rule.properties;
      if (rule.count !== 'atMostOne') either(rule.count === 'atLeastOne' ? 'or' : 'xone', ps.map(given));
      else if (ps.length === 2) either('or', ps.map(notGiven));
      else either('or', ps.map((p) => node(...ps.filter((x) => x !== p).map((x): [string, Term] => ['property', notGiven(x)]))));
      continue;
    }
    const { when, then } = rule;
    const counted = (t: FieldTest, p: 'qualifiedMinCount' | 'qualifiedMaxCount', n: number) => node(['path', valuePath(t.property)], ['qualifiedValueShape', node(...isOneOf(t))], [p, int(n)]);
    either('or', [
      when.is === 'given' ? notGiven(when.property) : when.is === 'notGiven' ? given(when.property)
        : counted(when, 'qualifiedMaxCount', 0),
      then.is === 'given' ? given(then.property) : then.is === 'notGiven' ? notGiven(then.property)
        : then.is === 'includes' ? counted(then, 'qualifiedMinCount', 1) : then.is === 'excludes' ? counted(then, 'qualifiedMaxCount', 0)
        : node(['path', valuePath(then.property)], ['minCount', int(1)], ...isOneOf(then)),
    ]);
  }
}
