/**
 * Ontology diff: a term-level diff over the view projection plus a
 * blank-node-insensitive triple-level diff (restrictions and other anonymous
 * structures are compared by canonical form, not by blank node id).
 */
import type { Store, Term } from 'n3';
import type {
  ClassView, DatatypeView, FieldChange, IndividualView, OntologyDiff, OntologyMetadata, PropertyView, Restriction, RuleStrength, TermChange, TermView,
} from './types.js';
import { compactIRI } from './ns.js';
import { addressPatternText } from './addressPatterns.js';
import { canonical, objects } from './rdf.js';
import { creditProperty } from './credits.js';
import { storeRevision } from './storeRevision.js';
import { sameOrder } from './codeSort.js';
import { CODE_ORDER, P, PROFILE, RULES_FOR, RULE_SEVERITY } from './graph.js';
import { RULE_DATATYPE } from './datatypeChoices.js';
import { ANNOTATED_SOURCE, RULE_NOTE_PROPERTIES, isRuleNote, messageText } from './ruleNotes.js';
import { EITHER_VOCABULARY } from './eitherRules.js';
import { ORDERED } from './orderedLists.js';
import type { OntologyGraph } from './graph.js';
import { type FieldRuleWords, fieldRuleText, orderCodes } from './fieldRules.js';
import { graphRuleWords } from './fieldRuleGraph.js';

/** Stable string for a restriction, using full IRIs (also used by classification). */
export function restrictionString(r: Restriction): string {
  const filler = r.filler ? `<${r.filler}>` : r.oneOf ? `{${[...r.oneOf].sort().map((c) => `<${c}>`).join(' ')}}` : r.anyOf ? `any of {${r.anyOf.map((k) => `<${k}>`).join(' ')}}` : r.fillerExpression ? `{${r.fillerExpression}}` : '';
  return [r.kind, `<${r.property}>`, r.cardinality ?? '', filler, r.literal !== undefined ? `${JSON.stringify(r.literal)}${r.language ? `@${r.language}` : r.datatype ? `^^<${r.datatype}>` : ''}` : '', r.strength ? `(${r.strength})` : '']
    .filter((x) => x !== '').join(' ');
}

/** What a datatype allows, one readable statement each ("base <xsd:double>", "maxInclusive 90", "value \"home\""). */
export function datatypeFacts(t: DatatypeView): string[] {
  return [
    ...(t.base ? [`base <${t.base}>`] : []),
    ...(t.values ?? []).map((v) => `value ${JSON.stringify(v)}`),
    ...Object.entries(t.facets ?? {}).map(([k, v]) => `${k} ${v}`),
    ...(t.expressions ?? []).map((e) => `{${e}}`),
  ];
}

/** The words for rules between fields in a diff: full addresses, and one reading for both sides, so that only a changed rule differs. */
export const diffWords = (...graphs: OntologyGraph[]): FieldRuleWords => ({ label: (iri) => `<${iri}>`, isTime: (p) => graphs.map((g) => graphRuleWords(g).isTime(p)).find((x) => x !== undefined) });

type FieldName = FieldChange['field'];

/** `words` says which properties hold dates, for rules between fields. */
function fieldValues(t: TermView, words: FieldRuleWords): Partial<Record<FieldName, string[]>> {
  const one = (v?: string) => (v === undefined ? [] : [v]);
  const base: Partial<Record<FieldName, string[]>> = {
    label: one(t.label),
    definition: one(t.definition),
    comment: one(t.comment),
    altLabels: t.altLabels ?? [],
    examples: t.examples ?? [],
    editorialNote: one(t.editorialNote),
    source: t.source ?? [],
    mappings: Object.entries(t.mappings ?? {}).flatMap(([p, vs]) => vs.map((v) => `<${p}> <${v}>`)),
    deprecated: t.deprecated ? ['true'] : [],
    replacedBy: one(t.replacedBy),
  };
  if (t.kind === 'class') {
    const c = t as ClassView;
    // The order of a code list isn't part of what a rule says.
    const between = (c.fieldRules ?? []).map((r) => orderCodes(r, (codes) => [...codes].sort()));
    Object.assign(base, {
      superClasses: c.superClasses,
      equivalentClasses: c.equivalentClasses,
      disjointWith: c.disjointWith,
      restrictions: c.restrictions.map(restrictionString),
      fieldRules: between.map((r) => fieldRuleText(r, words)),
      ruleMessages: [...c.restrictions.map((r) => ({ of: restrictionString(r), r })), ...between.map((r) => ({ of: fieldRuleText(r, words), r }))]
        .flatMap(({ of, r }) => (r.messages ?? []).map((m) => `${of}: ${messageText(m)}`)),
      // Asked of the property's values, whichever of the class's rules says it.
      ruleAddresses: c.restrictions.filter((r) => r.nodeKind).flatMap((r) => ['', ...(r.addressPattern !== undefined ? [` to ${addressPatternText(r.addressPattern)}`] : [])].map((asked) => `<${r.property}>${asked}${r.strength ? ` (${r.strength})` : ''}`)),
      superClassExpressions: c.superClassExpressions ?? [],
      equivalentExpressions: c.equivalentExpressions ?? [],
    });
  } else if (t.kind === 'individual') {
    const i = t as IndividualView;
    Object.assign(base, {
      types: i.types,
      facts: Object.entries(i.facts).flatMap(([p, vs]) => vs.map((v) => `<${p}> ${JSON.stringify(v)}`)),
    });
  } else if (t.kind === 'concept') {
    Object.assign(base, { notation: one(t.notation), inScheme: t.inScheme, broader: t.broader, topConceptOf: t.topConceptOf });
  } else if (t.kind === 'datatype') {
    Object.assign(base, { datatype: datatypeFacts(t) });
  } else if (t.kind !== 'conceptScheme') {
    const p = t as PropertyView;
    Object.assign(base, {
      codeList: one(p.codeList),
      // A property that gives them only as "domain includes" and "range includes" (DPV's) is versioned by those.
      domain: [...(p.domain.length || p.domainExpressions ? p.domain : p.domainIncludes ?? []), ...(p.domainExpressions ?? []).map((e) => `{${e}}`)],
      range: [...(p.range.length || p.rangeExpressions || p.codeList ? p.range : p.rangeIncludes ?? []), ...(p.rangeExpressions ?? []).map((e) => `{${e}}`)],
      superProperties: p.superProperties,
      inverseOf: one(p.inverseOf),
      characteristics: p.characteristics,
      ordered: p.ordered ? ['yes'] : [],
    });
  }
  return base;
}

function allTerms(g: OntologyGraph): Map<string, TermView> {
  const v = g.view();
  const m = new Map<string, TermView>();
  const credit = creditProperty(g);
  for (const t of [...v.classes, ...v.objectProperties, ...v.datatypeProperties, ...(v.eitherProperties ?? []), ...v.annotationProperties, ...(v.datatypes ?? []), ...v.individuals, ...v.concepts, ...v.conceptSchemes]) {
    // Declared by Concord along with rule classes and the profile mark: not a change anyone made.
    if (t.kind === 'annotationProperty' && !t.label && [RULES_FOR, RULE_SEVERITY, ...RULE_NOTE_PROPERTIES, RULE_DATATYPE, CODE_ORDER, ORDERED, PROFILE.p, ...EITHER_VOCABULARY, ...(credit === P.contributor ? [] : [credit])].includes(t.iri)) continue;
    m.set(`${t.kind} ${t.iri}`, t);
  }
  return m;
}

/** Human-readable rendering of a field value: compacts IRIs inside the string. */
function pretty(v: string, prefixes: Record<string, string>): string {
  if (/^[a-z][a-z0-9+.-]*:[^\s]*$/i.test(v) && !v.startsWith('<')) return compactIRI(v, prefixes);
  return v.replace(/<([a-z][a-z0-9+.-]*:[^>\s]*)>/gi, (_, iri: string) => compactIRI(iri, prefixes));
}

function compareFields(before: TermView | undefined, after: TermView | undefined, words: FieldRuleWords): FieldChange[] {
  const a = before ? fieldValues(before, words) : {};
  const b = after ? fieldValues(after, words) : {};
  if (before && after && 'codeList' in after && after.codeList) { delete a.range; delete b.range; }
  // Clearing to no range loosens; replacing a list with an ordinary range must
  // still classify that new constraint (it may narrow the data).
  else if (before && after && 'codeList' in before && before.codeList) delete a.range;
  const out: FieldChange[] = [];
  const names = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<FieldName>;
  for (const f of names) {
    const av = new Set(a[f] ?? []);
    const bv = new Set(b[f] ?? []);
    const added = [...bv].filter((x) => !av.has(x)).sort();
    const removed = [...av].filter((x) => !bv.has(x)).sort();
    if (added.length || removed.length) out.push({ field: f, added, removed });
  }
  if (before?.kind === 'conceptScheme' && after?.kind === 'conceptScheme') {
    // Codes that came or went are changes of their own: this is about the order of the rest.
    const [was, now] = [before.codeOrder, after.codeOrder];
    const line = (codes?: string[]) => (codes ? [codes.map((c) => `<${c}>`).join(', ')] : []);
    if (!was !== !now || (was && now && !sameOrder(was, now))) out.push({ field: 'codeOrder', added: line(now), removed: line(was) });
  }
  return out.sort((x, y) => x.field.localeCompare(y.field));
}

function describe(fields: FieldChange[], prefixes: Record<string, string>): string[] {
  return fields.map((f) => {
    const p = (xs: string[]) => xs.map((x) => pretty(x, prefixes));
    if (f.added.length <= 1 && f.removed.length <= 1 && (f.added.length || f.removed.length)) {
      const from = f.removed.length ? p(f.removed)[0] : '∅';
      const to = f.added.length ? p(f.added)[0] : '∅';
      return `${f.field}: ${from} → ${to}`;
    }
    return `${f.field}: ${[...p(f.added).map((x) => `+${x}`), ...p(f.removed).map((x) => `−${x}`)].join(', ')}`;
  });
}

const METADATA_FIELDS: (keyof OntologyMetadata)[] = [
  'iri', 'versionIRI', 'versionInfo', 'priorVersion', 'backwardCompatibleWith', 'incompatibleWith', 'title',
  'description', 'license', 'licenseStatus', 'creators', 'contributors', 'publisher', 'created', 'modified', 'issued',
  'preferredPrefix', 'preferredNamespace', 'profile', 'imports',
];

function metadataChange(before: OntologyGraph, after: OntologyGraph): TermChange | undefined {
  const a = before.metadata();
  const b = after.metadata();
  const fields: FieldChange[] = [];
  const details: string[] = [];
  const values = (v: OntologyMetadata[keyof OntologyMetadata]) => (v === undefined ? [] : [v].flat().map(String));
  for (const k of METADATA_FIELDS) {
    const av = values(a[k]);
    const bv = values(b[k]);
    const added = bv.filter((x) => !av.includes(x)).map((x) => `${k}: ${x}`);
    const removed = av.filter((x) => !bv.includes(x)).map((x) => `${k}: ${x}`);
    if (added.length || removed.length) {
      fields.push({ field: 'metadata', added, removed });
      details.push(`${k}: ${av.join(', ') || '∅'} → ${bv.join(', ') || '∅'}`);
    }
  }
  if (!fields.length) return undefined;
  return { iri: b.iri || a.iri, label: b.title ?? a.title, kind: 'ontology', change: 'modified', details, fields };
}

/** Blank-node-insensitive triple lines: named-subject triples plus root blank structures. */
export function canonicalTriples(store: Store): Set<string> {
  const lines = new Set<string>();
  const referenced = new Set<string>();
  for (const q of store.getQuads(null, null, null, null)) if (q.object.termType === 'BlankNode') referenced.add(q.object.value);
  for (const q of store.getQuads(null, null, null, null)) {
    if (q.subject.termType === 'NamedNode') {
      lines.add(`<${q.subject.value}> <${q.predicate.value}> ${canonical(store, q.object as Term)} .`);
    } else if (q.subject.termType === 'BlankNode' && !referenced.has(q.subject.value)) {
      lines.add(`${canonical(store, q.subject as Term)} .`);
    }
  }
  return lines;
}

/** Rules about a term that are held on its rule classes (docs/profiles.md): what each says, and how it is meant. */
export function heldRules(g: OntologyGraph, iri: string): { line: string; strength?: RuleStrength }[] {
  return g.ruleNodes(iri).filter((n) => n.holder !== iri).map((n) => ({ line: `<${P.subClassOf}> ${canonical(g.store, n.node)}`, strength: n.strength }));
}

/** Provenance the change engine stamps on edited terms; not part of what a term means. dcterms:source is an annotation people ask for, so it is compared. */
const PROVENANCE = new Set(['http://purl.org/dc/terms/created', 'http://purl.org/dc/terms/modified', 'http://purl.org/dc/terms/contributor', 'http://purl.org/dc/terms/provenance']);

const axiomIndexes = new WeakMap<Store, { revision: number; about: Map<string, string[]> }>();

/** The anonymous axioms that mention each term, in canonical form. Kept until the graph changes, as comparing two graphs asks for one term after another. */
function anonymousAxioms(g: OntologyGraph): Map<string, string[]> {
  const store = g.store;
  const revision = storeRevision(store);
  const known = axiomIndexes.get(store);
  if (known?.revision === revision) return known.about;
  const about = new Map<string, string[]>();
  const add = (iri: string, line: string) => { const lines = about.get(iri); if (lines) lines.push(line); else about.set(iri, [line]); };
  const quads = store.getQuads(null, null, null, null);
  const referenced = new Set<string>();
  for (const q of quads) if (q.object.termType === 'BlankNode') referenced.add(q.object.value);
  const done = new Set<string>();
  for (const q of quads) {
    if (q.subject.termType !== 'BlankNode' || referenced.has(q.subject.value) || done.has(q.subject.value)) continue;
    done.add(q.subject.value);
    const line = canonical(store, q.subject as Term);
    if (isRuleNote(store, q.subject as Term)) {
      // What a rule's annotation says is the class's, not every term's that the rule mentions.
      const source = objects(store, q.subject as Term, ANNOTATED_SOURCE)[0]?.value ?? '';
      const held = g.ruleClassOf(source);
      const owner = held?.target ?? source;
      add(owner, (held?.strength ? `(${held.strength}) ` : '') + line.replaceAll(`<${source}>`, `<${owner}>`));
    } else for (const iri of new Set([...line.matchAll(/<([^<>]*)>/g)].map((m) => m[1]))) add(iri, line);
  }
  axiomIndexes.set(store, { revision, about });
  return about;
}

/**
 * Everything a graph says about one term, as a stable string: its own
 * triples (blank-node structures such as restrictions in canonical form) and
 * any anonymous axioms that mention it (e.g. owl:AllDisjointClasses), minus
 * provenance. Two graphs agree on a term exactly when these strings are equal,
 * whoever made the edit and when. An absent term gives ''.
 */
export function termDescription(g: OntologyGraph, iri: string): string {
  const store = g.store;
  const lines: string[] = [];
  const credit = creditProperty(g);
  for (const q of store.getQuads(iri, null, null, null)) {
    // A code's place is its lists' to say.
    if (PROVENANCE.has(q.predicate.value) || q.predicate.value === credit || (q.predicate.value === CODE_ORDER && g.kindsOf(iri).has('concept'))) continue;
    lines.push(`<${q.predicate.value}> ${canonical(store, q.object as Term)}`);
  }
  const codeOrder = g.kindsOf(iri).has('conceptScheme') && g.conceptSchemeView(iri).codeOrder;
  if (codeOrder) lines.push(`order ${codeOrder.join(' ')}`);
  // A profile's rules read as they would in any ontology: whether it is a profile is said once, in its header.
  for (const r of heldRules(g, iri)) lines.push(r.strength ? `(${r.strength}) ${r.line}` : r.line);
  lines.push(...(anonymousAxioms(g).get(iri) ?? []));
  return [...new Set(lines)].sort().join('\n');
}

export function diffOntologies(before: OntologyGraph, after: OntologyGraph): OntologyDiff {
  const prefixes = { ...before.prefixes, ...after.prefixes };
  const a = allTerms(before);
  const b = allTerms(after);
  const words = diffWords(after, before);
  const terms: TermChange[] = [];
  const meta = metadataChange(before, after);
  if (meta) terms.push(meta);

  for (const key of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const tb = a.get(key);
    const ta = b.get(key);
    const t = (ta ?? tb)!;
    const fields = compareFields(tb, ta, words);
    let change: TermChange['change'];
    if (!tb) change = 'added';
    else if (!ta) change = 'removed';
    else if (!tb.deprecated && ta.deprecated) change = 'deprecated';
    else if (tb.deprecated && !ta.deprecated) change = 'undeprecated';
    else if (fields.length) change = 'modified';
    else continue;
    const kind = t.kind === 'concept' ? 'code' : t.kind === 'conceptScheme' ? 'code list' : t.kind === 'eitherProperty' ? 'property that takes links or text' : t.kind;
    const details = change === 'added' ? [`added ${kind}`] : change === 'removed' ? [`removed ${kind}`] : describe(fields, prefixes);
    terms.push({ iri: t.iri, label: ta?.label ?? tb?.label, kind: t.kind, change, details, fields });
  }

  const ta = canonicalTriples(before.store);
  const tb = canonicalTriples(after.store);
  const addedNTriples = [...tb].filter((x) => !ta.has(x)).sort();
  const removedNTriples = [...ta].filter((x) => !tb.has(x)).sort();
  return { terms, addedTriples: addedNTriples.length, removedTriples: removedNTriples.length, addedNTriples, removedNTriples };
}
