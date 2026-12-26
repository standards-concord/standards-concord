/**
 * Rule-based semantic-versioning classification of an ontology diff.
 *
 * Principle (after OWL 2 semantics, OBO principle 19 and the gist release policy):
 *  - MAJOR if a consumer who upgrades may get different/fewer answers, new
 *    inconsistencies or broken references;
 *  - MINOR if the change only adds terms, or entailments that involve new terms,
 *    without retracting anything about existing terms;
 *  - PATCH if the logical content is unchanged (annotation/metadata only).
 * The overall level is the maximum over all matching reasons; every matching
 * reason is returned so reviewers see why. The rules compare asserted axioms;
 * entailments.ts then compares what the two versions entail, when the rules
 * found nothing major.
 */
import type { ChangeClassification, ChangeLevel, ClassificationReason, DatatypeFacets, DatatypeView, FieldChange, FieldRule, OntologyDiff, TermChange } from './types.js';
import { isReused, usesOfReused } from './reuse.js';
import { NS, compactIRI, isBuiltinDatatype, isWellKnown } from './ns.js';
import { P, T } from './graph.js';
import type { OntologyGraph } from './graph.js';
import { diffWords } from './diff.js';
import { fieldRuleKey, fieldRuleText, heldRuleKey, mapFieldRule } from './fieldRules.js';
import { objects, readList } from './rdf.js';
import { compare as compareDecimals } from './valuespace.js';

export interface ClassificationRule {
  id: string;
  level: ChangeLevel;
  description: string;
}

export const CLASSIFICATION_RULES: ClassificationRule[] = [
  { id: 'code-list-added', level: 'minor', description: 'A governed code list was added.' },
  { id: 'code-added', level: 'minor', description: 'A code was added to a code list, widening the allowed values.' },
  { id: 'code-listed', level: 'minor', description: 'A code that was in one code list was added to another as well, widening the values allowed there.' },
  { id: 'code-notation-changed', level: 'major', description: 'An existing code notation changed or was removed: stored values may break.' },
  { id: 'code-order-changed', level: 'patch', description: 'The codes of a list were put in another order. The same codes are allowed.' },
  { id: 'code-notation-added', level: 'minor', description: 'A notation was added to a code that had none.' },
  { id: 'code-moved', level: 'major', description: 'A code changed its parent or scheme: rollups may change.' },
  { id: 'code-removed', level: 'major', description: 'A code was removed from a code list.' },
  { id: 'code-list-removed', level: 'major', description: 'A governed code list was removed.' },
  { id: 'code-list-set', level: 'major', description: 'An existing property gained or changed its code list: existing data may fail validation.' },
  { id: 'code-list-cleared', level: 'minor', description: 'A property code list was cleared, loosening its constraints.' },
  // PATCH
  { id: 'no-op', level: 'patch', description: 'No logical or annotation change.' },
  { id: 'annotation-changed', level: 'patch', description: 'Label, alt label, definition, comment, example, editorial note, source or translation changed on an existing term. Definition rewording must keep the same referents (OBO principle 19); a change of meaning needs a new term.' },
  { id: 'metadata-changed', level: 'patch', description: 'Ontology header metadata changed (title, description, contributors, dates, version annotations).' },
  { id: 'rule-message-changed', level: 'patch', description: 'A message that a class\'s rule shows when data breaks it was added, reworded or removed. The same data passes and fails.' },
  { id: 'deprecation-without-replacement', level: 'patch', description: 'Informational: a term was deprecated without dcterms:isReplacedBy; consumers have no migration target.' },
  // MINOR
  { id: 'term-added', level: 'minor', description: 'A new class, property or individual was declared (including its own axioms).' },
  { id: 'term-deprecated', level: 'minor', description: 'A term was marked owl:deprecated; the IRI is kept so existing data still resolves. Final removal comes later as a major change.' },
  { id: 'term-renamed', level: 'minor', description: 'A term was renamed OBO-style: a new IRI was minted and the old IRI deprecated with dcterms:isReplacedBy. Old data still resolves. (Removing the old IRI instead would be term-removed, MAJOR.)' },
  { id: 'term-undeprecated', level: 'minor', description: 'A deprecated term was restored; no existing data becomes invalid.' },
  { id: 'axiom-relates-new-term', level: 'minor', description: 'A logical axiom on an existing term only relates it to a newly added term (e.g. an existing class placed beneath a new intermediate class, or a new inverse). If that changes what the old classes entail (the new class sits under another existing class), the reasoner comparison adds entailment-added.' },
  { id: 'mapping-added', level: 'minor', description: 'A mapping annotation (skos:exactMatch/closeMatch/broadMatch/narrowMatch/relatedMatch, rdfs:seeAlso) was added.' },
  { id: 'domain-range-broadened', level: 'minor', description: 'An object property domain/range was replaced by a superclass of the old one (or removed): existing data stays valid.' },
  { id: 'import-added', level: 'minor', description: 'An owl:imports was added (check with the reasoner that no new unsatisfiable classes appear).' },
  { id: 'individual-assertion-added', level: 'minor', description: 'A type or property assertion was added to an existing individual.' },
  { id: 'advice-changed', level: 'minor', description: 'Advice (a "should" or "may" rule) was added to, removed from or changed on an existing class: it makes no logical claim, and data that breaks it still conforms.' },
  { id: 'address-not-required', level: 'minor', description: 'A must no longer asks for a property\'s values to have a web address: all data that passed still does.' },
  // MAJOR
  { id: 'address-required', level: 'major', description: 'A must on an existing class now asks for a property\'s values to have a web address: existing data with nameless values fails validation.' },
  { id: 'restriction-relaxed', level: 'major', description: 'A rule that was a must is now advice. Like removing the rule, this takes away something that data, code and the reasoner could rely on.' },
  { id: 'advice-made-required', level: 'major', description: 'A rule that was advice is now a must: existing data that didn\'t follow it fails validation.' },
  { id: 'profile-set', level: 'major', description: 'The ontology became a profile: its rules about other vocabularies\' classes are no longer claims about everything in them, only about data that follows the profile, so what followed from them is retracted. Minor if it had no such rules.' },
  { id: 'profile-cleared', level: 'major', description: 'The ontology stopped being a profile: its rules about other vocabularies\' classes became claims about everything in them. Minor if it has no such rules.' },
  { id: 'term-removed', level: 'major', description: 'A declared term was removed: references to its IRI break. Prefer deprecation.' },
  { id: 'reused-term-dropped', level: 'minor', description: 'The ontology no longer declares a class or property of another vocabulary that it said nothing more about. The term itself, and data that uses it, are as before.' },
  { id: 'term-kind-changed', level: 'major', description: 'A term changed kind (e.g. class to property, or object to datatype property).' },
  { id: 'namespace-changed', level: 'major', description: 'The ontology IRI, preferred namespace or preferred prefix changed.' },
  { id: 'superclass-removed', level: 'major', description: 'A named superclass was removed from an existing class: subsumption answers are retracted.' },
  { id: 'superclass-added-existing', level: 'major', description: 'An existing class gained an existing superclass: existing data is reclassified and may become inconsistent. (Configurable: lenientSubsumption reports this as minor.)' },
  { id: 'equivalence-changed', level: 'major', description: 'An equivalent-class axiom (named or logical definition) on an existing class was added or removed.' },
  { id: 'class-expression-changed', level: 'major', description: 'An anonymous superclass expression (e.g. a union) on an existing class changed.' },
  { id: 'disjointness-added', level: 'major', description: 'Disjointness between existing classes was added: existing data may become inconsistent.' },
  { id: 'disjointness-removed', level: 'major', description: 'Disjointness between existing classes was removed: entailments (and data checks) are retracted.' },
  { id: 'restriction-universal-added', level: 'major', description: 'An `only` (owl:allValuesFrom) restriction was added to an existing class.' },
  { id: 'allowed-codes-narrowed', level: 'major', description: 'A rule that lists the codes a class may use for a property no longer allows some it did: existing data may fail validation.' },
  { id: 'allowed-codes-widened', level: 'minor', description: 'A rule that lists the codes a class may use for a property allows more of them than it did (or the whole list): existing data stays valid.' },
  { id: 'restriction-existential-added', level: 'major', description: 'A `some`/`value` restriction was added to an existing class: derived SHACL shapes now require the property, so existing records may fail validation.' },
  { id: 'cardinality-added', level: 'major', description: 'A min/max/exactly cardinality restriction was added to (or tightened on) an existing class.' },
  { id: 'restriction-removed', level: 'major', description: 'A restriction was removed from an existing class: entailments are retracted.' },
  { id: 'field-rule-added', level: 'major', description: 'A rule between the properties of a record (one before another, at least one of several, one needed when another has a value) was added to an existing class: existing data may fail validation.' },
  { id: 'field-rule-removed', level: 'major', description: 'A rule between the properties of a record was removed from an existing class: data can no longer be relied on to follow it.' },
  { id: 'property-characteristic-added', level: 'major', description: 'A property was made functional, inverse-functional, transitive, symmetric, asymmetric, reflexive or irreflexive.' },
  { id: 'order-kept', level: 'major', description: 'The order of a property\'s values now matters, so data has to hold them in one list: existing data that gives them one by one fails validation.' },
  { id: 'order-dropped', level: 'major', description: 'The order of a property\'s values no longer matters, so data gives them one by one: existing data that holds them in a list fails validation, and code that read a list finds none.' },
  { id: 'property-characteristic-removed', level: 'major', description: 'A property characteristic was removed: entailments are retracted.' },
  { id: 'value-kinds-widened', level: 'minor', description: 'A property that takes links or text, or a rule about one, allows more kinds of value than it did: existing data stays valid.' },
  { id: 'value-kinds-narrowed', level: 'major', description: 'A property that takes links or text, or a rule about one, no longer allows some kinds of value it did: existing data may fail validation.' },
  { id: 'domain-range-hint-changed', level: 'minor', description: 'A property that gives its domain or range only as "domain includes" or "range includes" hints (DCMI\'s or schema.org\'s) has other hints: they constrain no data and change no inference, but say how it is meant to be used.' },
  { id: 'domain-narrowed', level: 'major', description: 'A property domain was replaced by a subclass of the old domain (or added where there was none).' },
  { id: 'range-narrowed', level: 'major', description: 'A property range was replaced by a subclass of the old range (or added where there was none).' },
  { id: 'domain-range-replaced', level: 'major', description: 'A property domain/range was replaced by an unrelated class.' },
  { id: 'datatype-range-changed', level: 'major', description: 'The datatype range of an existing datatype property changed.' },
  { id: 'datatype-narrowed', level: 'major', description: 'A datatype the ontology defines allows fewer values than it did (a value was removed, a bound or length tightened, a pattern or facet added): existing data may fail validation.' },
  { id: 'datatype-widened', level: 'minor', description: 'A datatype the ontology defines allows more values than it did (a value was added, a bound or length loosened, a facet removed): existing data stays valid.' },
  { id: 'datatype-changed', level: 'major', description: 'A datatype the ontology defines changed in a way that is neither only wider nor only narrower (its base, or some facets loosened and others tightened).' },
  { id: 'superproperty-changed', level: 'major', description: 'A super-property of an existing property was added or removed.' },
  { id: 'inverse-changed', level: 'major', description: 'owl:inverseOf on an existing property changed.' },
  { id: 'import-removed', level: 'major', description: 'An owl:imports was removed or replaced.' },
  { id: 'individual-assertion-removed', level: 'major', description: 'A type or property assertion was removed from an existing individual.' },
  { id: 'mapping-removed', level: 'major', description: 'A mapping annotation was removed: integrations relying on it break.' },
  { id: 'definition-reworded', level: 'patch', description: 'An existing definition was replaced with a new one. Patch only if it keeps the same referents (OBO principle 19), so governance asks someone other than the author to confirm that, even where patches need no approval.' },
  { id: 'meaning-changed', level: 'major', description: 'The person proposing a definition change said it changes what the term means. OBO principle 19 treats that as a different term, so it is reviewed as a breaking change.' },
  { id: 'entailment-added', level: 'major', description: 'Together, the changes make the reasoner entail something new about classes that already existed: one is now a subclass of (or equivalent to) another, or can have no members, though no single edit says so (for example an existing class placed under a new class that sits under another existing class). Existing data is reclassified. Found by comparing what both versions entail over the earlier version\'s classes (after ecco), only when no other rule already made the change major.' },
  { id: 'entailment-removed', level: 'major', description: 'Something the reasoner entailed about classes that already existed no longer follows: one is no longer a subclass of another, though no single edit removed that axiom. Queries that relied on it get fewer answers. Found by comparing what both versions entail, only when no other rule already made the change major.' },
  { id: 'entailment-unchecked', level: 'patch', description: 'Informational: the reasoner gave no verdict on one of the versions (for example a construct outside OWL 2 DL, or its work budget ran out), so what they entail could not be compared and the level rests on the other rules.' },
  { id: 'label-or-definition-removed', level: 'major', description: 'The label or definition of an existing term was removed (also covers deprecated terms, OBO "M5").' },
];

const RULE = new Map(CLASSIFICATION_RULES.map((r) => [r.id, r]));
const RANK: Record<ChangeLevel, number> = { patch: 0, minor: 1, major: 2 };

export interface ClassifyOptions {
  /** Treat new existing→existing subClassOf links as minor (OBO practice). Default false (major). */
  lenientSubsumption?: boolean;
}

/* ------------------------------------------------------------------------ */
/* Subsumption support                                                       */
/* ------------------------------------------------------------------------ */

// Fragment of the XSD datatype hierarchy used to decide narrowing of data ranges.
const XSD_PARENT: Record<string, string> = {
  integer: 'decimal', nonNegativeInteger: 'integer', positiveInteger: 'nonNegativeInteger', nonPositiveInteger: 'integer',
  negativeInteger: 'nonPositiveInteger', long: 'integer', int: 'long', short: 'int', byte: 'short',
  unsignedLong: 'nonNegativeInteger', unsignedInt: 'unsignedLong', unsignedShort: 'unsignedInt', unsignedByte: 'unsignedShort',
  normalizedString: 'string', token: 'normalizedString', language: 'token', dateTimeStamp: 'dateTime',
};

/** Builds a reflexive-transitive "is subsumed by" test from the named hierarchy of the given graphs. */
export function subsumptionOracle(graphs: (OntologyGraph | undefined)[]): (sub: string, sup: string) => boolean {
  const parents = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (!parents.has(a)) parents.set(a, new Set());
    parents.get(a)!.add(b);
  };
  for (const g of graphs) {
    if (!g) continue;
    for (const q of g.store.getQuads(null, null, null, null)) {
      if (q.subject.termType !== 'NamedNode' || q.object.termType !== 'NamedNode') continue;
      const p = q.predicate.value;
      if (p === P.subClassOf || p === P.subPropertyOf) link(q.subject.value, q.object.value);
      else if (p === P.equivalentClass) {
        link(q.subject.value, q.object.value);
        link(q.object.value, q.subject.value);
      }
    }
    // A named class equivalent to a union is a superclass of each member.
    for (const q of g.store.getQuads(null, null, null, null)) {
      if (q.predicate.value !== P.equivalentClass || q.subject.termType !== 'NamedNode' || q.object.termType !== 'BlankNode') continue;
      for (const head of objects(g.store, q.object, NS.owl + 'unionOf')) {
        for (const m of readList(g.store, head) ?? []) if (m.termType === 'NamedNode') link(m.value, q.subject.value);
      }
    }
  }
  for (const [k, v] of Object.entries(XSD_PARENT)) link(NS.xsd + k, NS.xsd + v);
  const cache = new Map<string, Set<string>>();
  const ancestors = (x: string): Set<string> => {
    const hit = cache.get(x);
    if (hit) return hit;
    const out = new Set<string>([x]);
    const stack = [x];
    while (stack.length) for (const p of parents.get(stack.pop()!) ?? []) if (!out.has(p)) { out.add(p); stack.push(p); }
    cache.set(x, out);
    return out;
  };
  return (sub, sup) =>
    sup === T.Thing || (sup === NS.rdfs + 'Literal' && isBuiltinDatatype(sub)) || ancestors(sub).has(sup);
}

/** Compares two conjunctive sets of classes (rdfs:domain/range semantics = intersection). */
function compareConstraint(oldSet: string[], newSet: string[], sub: (a: string, b: string) => boolean): 'same' | 'broadened' | 'narrowed' | 'replaced' {
  // new is broader iff every new conjunct is implied by some old conjunct
  const broader = newSet.every((n) => oldSet.some((o) => sub(o, n)));
  // new is narrower iff every old conjunct is implied by some new conjunct
  const narrower = oldSet.every((o) => newSet.some((n) => sub(n, o)));
  if (broader && narrower) return 'same';
  if (broader) return 'broadened';
  if (narrower) return 'narrowed';
  return 'replaced';
}

/** Whether every value of kind `a` is one of kind `b` too: owl:Thing is any link here, and never text. */
const kindWithin = (a: string, b: string, sub: (a: string, b: string) => boolean): boolean =>
  a === b || (b === T.Thing ? !isBuiltinDatatype(a) && a !== NS.rdfs + 'Literal' : sub(a, b));

const datatypeOf = (g: OntologyGraph | undefined, iri: string): DatatypeView | undefined => {
  const t = g?.term(iri);
  return t?.kind === 'datatype' ? t : undefined;
};

/** Whether a rule in a diff is advice, and the rule without how strongly it is meant (diff.ts, restrictionString). */
const ADVICE = / \((should|may)\)$/;
const isAdvice = (rule: string) => ADVICE.test(rule);
const bare = (rule: string) => rule.replace(ADVICE, '');

/** An `only` rule in a diff (diff.ts, restrictionString): its property, and the codes it lists or its filler. */
const ONLY = /^only <([^>\s]+)> (?:\{(<[^>\s]+>(?: <[^>\s]+>)*)\}|<([^>\s]+)>)$/;

/**
 * Musts that went from one set of allowed codes to another: a property with one `only` rule before and one after, at
 * least one of which lists its codes. A rule about a whole code list allows the codes in it on that side.
 */
function changedChoices(f: FieldChange, before: OntologyGraph | undefined, after: OntologyGraph | undefined, normalise: (v: string) => string): { rule: [string, string]; property: string; was: string[]; now: string[] }[] {
  const only = (rules: string[]) => rules.flatMap((rule) => {
    const m = ONLY.exec(rule);
    return m ? [{ rule, property: m[1], codes: m[2]?.slice(1, -1).split('> <'), filler: m[3] }] : [];
  });
  const [olds, news] = [only(f.removed), only(f.added)];
  const codesOf = (r: (typeof olds)[number], g: OntologyGraph | undefined) =>
    r.codes ?? g?.store.getSubjects(P.inScheme, null, null).filter((code) => g.store.getObjects(code, P.inScheme, null).some((l) => normalise(l.value) === r.filler)).map((code) => normalise(code.value));
  return news.flatMap((b) => {
    const [a, more] = olds.filter((x) => x.property === b.property);
    if (!a || more || news.some((x) => x !== b && x.property === b.property) || !(a.codes || b.codes)) return [];
    const [was, now] = [codesOf(a, before), codesOf(b, after)];
    return was?.length && now?.length ? [{ rule: [a.rule, b.rule] as [string, string], property: b.property, was: [...new Set(was)], now: [...new Set(now)] }] : [];
  });
}

/** Musts about the kinds of value of a property that takes links or text, where one `only` rule took the place of another: the kinds each allows. */
function changedKinds(f: FieldChange, before: OntologyGraph | undefined, after: OntologyGraph | undefined): { rule: [string, string]; property: string; was: string[]; now: string[] }[] {
  const only = (rules: string[], g: OntologyGraph | undefined) => rules.flatMap((rule) => {
    const m = /^only <([^>\s]+)> (?:any of \{(<[^>\s]+>(?: <[^>\s]+>)*)\}|<([^>\s]+)>)$/.exec(rule);
    return m && g?.kindsOf(m[1]).has('eitherProperty') ? [{ rule, property: m[1], kinds: m[2]?.slice(1, -1).split('> <') ?? [m[3]] }] : [];
  });
  const [olds, news] = [only(f.removed, before), only(f.added, after)];
  return news.flatMap((b) => {
    const [a, more] = olds.filter((x) => x.property === b.property);
    return !a || more || news.some((x) => x !== b && x.property === b.property) ? [] : [{ rule: [a.rule, b.rule] as [string, string], property: b.property, was: a.kinds, now: b.kinds }];
  });
}

/** Whether all that happened to a code's place is that it joined another list, there under a new parent or at the top. */
function onlyListedElsewhere(t: TermChange, after: OntologyGraph | undefined, normalise: (v: string) => string): boolean {
  const change = (field: FieldChange['field']) => {
    const f = t.fields.find((x) => x.field === field);
    const [added, removed] = [(f?.added ?? []).map(normalise), (f?.removed ?? []).map(normalise)];
    return { added: added.filter((x) => !removed.includes(x)), removed: removed.filter((x) => !added.includes(x)) };
  };
  const [lists, tops, parents] = [change('inScheme'), change('topConceptOf'), change('broader')];
  if (!lists.added.length || lists.removed.length || tops.removed.length || parents.removed.length || !tops.added.every((s) => lists.added.includes(s))) return false;
  const code = after?.term(t.iri);
  if (parents.added.length && code?.kind !== 'concept') return false;
  const old = code?.kind === 'concept' ? code.inScheme.filter((s) => !lists.added.includes(s)) : [];
  return parents.added.every((p) => {
    const parent = after?.term(p);
    return parent?.kind === 'concept' && !parent.inScheme.some((s) => old.includes(s));
  });
}

const PLAIN_NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;

/** Whether a datatype's new definition allows more values, fewer, or can't be put in one direction. */
function compareDatatypes(a: DatatypeView | undefined, b: DatatypeView | undefined): 'narrowed' | 'widened' | 'changed' {
  if (!a || !b || a.expressions || b.expressions || !a.base || a.base !== b.base) return 'changed';
  if (a.values && b.values) {
    const lost = a.values.some((v) => !b.values!.includes(v));
    const gained = b.values.some((v) => !a.values!.includes(v));
    return lost && gained ? 'changed' : lost ? 'narrowed' : 'widened';
  }
  if (a.values || b.values) {
    // A list against the whole of its base; against facets, neither is known to hold the other.
    if (a.values && !b.facets) return 'widened';
    if (b.values && !a.facets) return 'narrowed';
    return 'changed';
  }
  const x = a.facets ?? {};
  const y = b.facets ?? {};
  let wider = false;
  let narrower = false;
  const step = (n: number) => (n > 0 ? (narrower = true) : n < 0 ? (wider = true) : undefined);
  // Both ends as one bound each: its value, then whether it leaves that value out.
  for (const [side, sign] of [['min', 1], ['max', -1]] as const) {
    const bound = (f: DatatypeFacets) => [f[`${side}Inclusive`], f[`${side}Exclusive`]] as const;
    const [xi, xe] = bound(x);
    const [yi, ye] = bound(y);
    if (xi === yi && xe === ye) continue;
    if ((xi !== undefined && xe !== undefined) || (yi !== undefined && ye !== undefined)) return 'changed';
    const p = xi ?? xe;
    const q = yi ?? ye;
    // Dates, or numbers written like 1.0E2: which way they moved isn't worked out here.
    if ([p, q].some((v) => v !== undefined && !PLAIN_NUMBER.test(v))) return 'changed';
    if (p === undefined || q === undefined) step(p === undefined ? 1 : -1);
    else step(sign * compareDecimals(q, p) || Number(ye !== undefined) - Number(xe !== undefined));
  }
  step((y.minLength ?? 0) - (x.minLength ?? 0));
  if (x.maxLength !== y.maxLength) step((x.maxLength ?? Infinity) - (y.maxLength ?? Infinity));
  if (x.pattern !== y.pattern) {
    if (x.pattern !== undefined && y.pattern !== undefined) return 'changed';
    step(x.pattern === undefined ? 1 : -1);
  }
  // Facets written differently but meaning the same (90 and 90.0) allow the same values.
  return wider && narrower ? 'changed' : narrower ? 'narrowed' : 'widened';
}

/* ------------------------------------------------------------------------ */
/* Classification                                                            */
/* ------------------------------------------------------------------------ */

/** Kinds whose name in the data isn't one to show people. */
const KIND_NAME: Record<string, string> = { eitherProperty: 'a property that takes links or text' };
/** Concord's own records of when a term changed: never read as facts. */
const RECORDED = new Set([NS.dcterms + 'created', NS.dcterms + 'modified']);
/** Whether anything but the ontology itself and its classes, datatypes and properties has a value for it. */
const usedByIndividual = (g: OntologyGraph | undefined, property: string): boolean =>
  !!g && g.store.getQuads(null, property, null, null).some((q) => q.subject.value !== g.ontologyIRI && ![...g.kindsOf(q.subject.value)].some((k) => k === 'class' || k === 'datatype' || k.endsWith('Property')));

export function classifyChange(diff: OntologyDiff, before?: OntologyGraph, after?: OntologyGraph, opts: ClassifyOptions = {}): ChangeClassification {
  const prefixes = { ...(before?.prefixes ?? {}), ...(after?.prefixes ?? {}) };
  const c = (iri: string) => compactIRI(iri, prefixes);
  const pretty = (v: string) => v.replace(/<([a-z][a-z0-9+.-]*:[^>\s]*)>/gi, (_, iri: string) => c(iri));
  const reasons: ClassificationReason[] = [];
  const seen = new Set<string>();
  const emit = (rule: string, iri: string | undefined, message: string, level?: ChangeLevel) => {
    const key = `${rule}|${iri}|${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    reasons.push({ rule, level: level ?? RULE.get(rule)!.level, iri, message });
  };
  const sub = subsumptionOracle([before, after]);

  const added = new Map<string, TermChange>();
  const removed = new Map<string, TermChange>();
  for (const t of diff.terms) {
    if (t.change === 'added') added.set(t.iri, t);
    if (t.change === 'removed') removed.set(t.iri, t);
  }
  // Rename detection: old IRI deprecated in this change with a replacement that is new in this change.
  const renameMap = new Map<string, string>();
  for (const t of diff.terms) {
    if (t.change !== 'deprecated') continue;
    const rb = t.fields.find((f) => f.field === 'replacedBy')?.added[0];
    if (rb && added.has(rb)) renameMap.set(t.iri, rb);
  }
  const renameTargets = new Set(renameMap.values());
  const normalise = (v: string) => {
    let out = renameMap.get(v) ?? v;
    for (const [o, n] of renameMap) out = out.split(`<${o}>`).join(`<${n}>`).split(`{${c(o)}`).join(`{${c(n)}`);
    return out;
  };
  const isNew = (v: string) => added.has(v.replace(/^<|>$/g, ''));
  // A term that is a class or property and a SKOS concept at once (as an RDFS and SKOS vocabulary's are) is added or
  // removed once, as the class or property, not again as a code.
  const asTerm = new Set(diff.terms.filter((x) => (x.change === 'added' || x.change === 'removed') && !['concept', 'conceptScheme', 'ontology'].includes(x.kind)).map((x) => `${x.change} ${x.iri}`));

  for (const t of diff.terms) {
    if (t.kind === 'concept' && (t.change === 'added' || t.change === 'removed') && asTerm.has(`${t.change} ${t.iri}`)) continue;
    const kind = t.kind === 'concept' ? 'code' : t.kind === 'conceptScheme' ? 'code list' : t.kind === 'eitherProperty' ? 'property' : t.kind;
    const label = t.label ? ` "${t.label}"` : '';
    const name = t.kind === 'ontology' ? 'ontology' : `${c(t.iri)}${label}`;

    if (t.kind === 'ontology') {
      for (const f of t.fields) {
        const key = (s: string) => s.slice(0, s.indexOf(':'));
        const keys = new Set([...f.added, ...f.removed].map(key));
        for (const k of keys) {
          const a = f.added.filter((x) => key(x) === k);
          const r = f.removed.filter((x) => key(x) === k);
          if (k === 'imports') {
            a.forEach((x) => emit('import-added', t.iri, `ontology now imports ${x.slice(9).trim()}`));
            r.forEach((x) => emit('import-removed', t.iri, `ontology no longer imports ${x.slice(9).trim()}`));
          } else if ((k === 'iri' || k === 'preferredNamespace' || k === 'preferredPrefix') && r.length) {
            emit('namespace-changed', t.iri, `${k} changed: ${r.map((x) => x.slice(k.length + 1).trim()).join(', ')} → ${a.map((x) => x.slice(k.length + 1).trim()).join(', ') || '∅'}`);
          } else if (k === 'profile') {
            // Rules that are there on both sides are the ones whose meaning changes.
            const held = [before, after].map((g) => new Set(g?.view().classes.filter((x) => !x.iri.startsWith(g.namespace) && (x.restrictions.some((y) => !y.strength) || x.superClassExpressions || x.fieldRules?.some((y) => !y.strength))).map((x) => x.iri)));
            const moved = [...held[0]].filter((x) => held[1].has(x)).map(c).join(', ');
            const level = moved || !before || !after ? undefined : 'minor';
            if (a.length) emit('profile-set', t.iri, moved ? `the ontology is now a profile: its rules about ${moved} hold only for data that follows it, and are no longer claimed of everything in those classes` : 'the ontology is now a profile: rules about borrowed classes will hold only for data that follows it', level);
            else emit('profile-cleared', t.iri, moved ? `the ontology is no longer a profile: its rules about ${moved} are now claimed of everything in those classes` : 'the ontology is no longer a profile', level);
          } else {
            emit('metadata-changed', t.iri, `ontology ${k} changed`);
          }
        }
      }
      continue;
    }

    // Declaring/undeclaring a standard annotation property (skos:altLabel, dcterms:source...) changes no entailment.
    if (t.kind === 'annotationProperty' && (t.change === 'added' || t.change === 'removed') && isWellKnown(t.iri)) continue;

    if (t.change === 'added') {
      const was = removed.get(t.iri);
      // dcterms:title, declared for the ontology's own header, being reused for data: nothing said about data before.
      // If an individual already uses it, its value becomes a fact, which a domain or a cardinality can turn on.
      const reused = was?.kind === 'annotationProperty' && isWellKnown(t.iri) && (RECORDED.has(t.iri) || !usedByIndividual(t.iri === P.contributor ? after : before, t.iri));
      if (was && !reused) emit('term-kind-changed', t.iri, `${name} changed from ${KIND_NAME[was.kind] ?? was.kind} to ${KIND_NAME[t.kind] ?? t.kind}`);
      else if (!renameTargets.has(t.iri)) emit(t.kind === 'concept' ? 'code-added' : t.kind === 'conceptScheme' ? 'code-list-added' : 'term-added', t.iri, `new ${kind} ${name}`);
      continue;
    }
    if (t.change === 'removed') {
      // One that only the ontology's own description still uses (dcterms:title) has gone from its model all the same.
      const now = added.get(t.iri);
      if (!now || (now.kind === 'annotationProperty' && isWellKnown(t.iri))) {
        const wasDeprecated = t.fields.some((f) => f.field === 'deprecated' && f.removed.includes('true'));
        const bare = before && (t.kind === 'class' || t.kind === 'objectProperty' || t.kind === 'datatypeProperty' || t.kind === 'eitherProperty') && isReused(before, t.iri) && !usesOfReused(before, t.iri).some((u) => u.iri === t.iri || !u.iri);
        if (bare) emit('reused-term-dropped', t.iri, `${name} is no longer reused here; the vocabulary that defines it still has it`);
        else emit(t.kind === 'concept' ? 'code-removed' : t.kind === 'conceptScheme' ? 'code-list-removed' : 'term-removed', t.iri, `${kind} ${name} was removed${wasDeprecated ? ' (it was deprecated; final removal is still breaking)' : ''}`);
      }
      continue;
    }

    const isDeprecation = t.change === 'deprecated';
    if (isDeprecation) {
      const rb = t.fields.find((f) => f.field === 'replacedBy')?.added[0];
      if (renameMap.has(t.iri)) emit('term-renamed', t.iri, `${name} renamed to ${c(renameMap.get(t.iri)!)} (old IRI deprecated, still resolves)`);
      else {
        emit('term-deprecated', t.iri, `${name} deprecated${rb ? `, replaced by ${c(rb)}` : ''}`);
        if (!rb) emit('deprecation-without-replacement', t.iri, `${name} was deprecated without a replacement (dcterms:isReplacedBy)`);
      }
    }
    if (t.change === 'undeprecated') emit('term-undeprecated', t.iri, `${name} is no longer deprecated`);

    for (const raw of t.fields) {
      // Rewrite renamed IRIs so reference updates caused by a rename cancel out.
      const addedV = raw.added.map(normalise);
      const removedV = raw.removed.map(normalise);
      const f: FieldChange = {
        field: raw.field,
        added: addedV.filter((x) => !removedV.includes(x)),
        removed: removedV.filter((x) => !addedV.includes(x)),
      };
      if (!f.added.length && !f.removed.length) continue;
      const list = (xs: string[]) => xs.map(pretty).join(', ');

      switch (f.field) {
        case 'label': case 'definition': case 'comment': case 'altLabels': case 'examples': case 'editorialNote': case 'source':
          if ((f.field === 'label' || f.field === 'definition') && f.removed.length && !f.added.length) {
            emit('label-or-definition-removed', t.iri, `${f.field} of ${name} was removed`);
          } else {
            emit('annotation-changed', t.iri, `${f.field} of ${name} changed${f.field === 'definition' ? ' (reviewer: confirm the referents are unchanged, OBO principle 19)' : ''}`);
            if (f.field === 'definition' && f.removed.length && f.added.length) emit('definition-reworded', t.iri, `the definition of ${name} was replaced; someone other than the author must confirm it means the same`);
          }
          break;
        case 'replacedBy': case 'deprecated':
          if (!isDeprecation && t.change !== 'undeprecated') emit('annotation-changed', t.iri, `${f.field} of ${name} changed`);
          break;
        case 'mappings':
          if (f.added.length) emit('mapping-added', t.iri, `mapping added to ${name}: ${list(f.added)}`);
          if (f.removed.length) emit('mapping-removed', t.iri, `mapping removed from ${name}: ${list(f.removed)}`);
          break;
        case 'metadata':
          emit('metadata-changed', t.iri, `metadata of ${name} changed`);
          break;
      }
      // OBO obsoletion strips logical axioms, but codes retain their notation and hierarchy.
      // Changes to those still break consumers even when the code is deprecated too.
      if (isDeprecation && !['notation', 'broader', 'inScheme', 'topConceptOf'].includes(f.field)) continue;

      switch (f.field) {
        case 'notation':
          emit(f.removed.length ? 'code-notation-changed' : 'code-notation-added', t.iri, `notation of ${name}: ${list(f.removed) || '∅'} → ${list(f.added) || '∅'}`);
          break;
        case 'broader': case 'inScheme': case 'topConceptOf':
          if (onlyListedElsewhere(t, after, normalise)) {
            const lists = t.fields.find((x) => x.field === 'inScheme')!.added;
            emit('code-listed', t.iri, `code ${name} is now also in ${lists.map(c).join(', ')}`);
            break;
          }
          // A move changes both broader and topConceptOf; report one reason per code.
          if (!reasons.some((r) => r.rule === 'code-moved' && r.iri === t.iri)) emit('code-moved', t.iri, `code ${name} moved: ${t.details.filter((d) => /^(broader|inScheme|topConceptOf):/.test(d)).join('; ')}`);
          break;
        case 'codeList':
          // Added properties were handled above. Narrowing an existing one is breaking,
          // regardless of whether the list is also new in this change.
          emit(f.added.length ? 'code-list-set' : 'code-list-cleared', t.iri, `code list of ${name}: ${list(f.removed) || '∅'} → ${list(f.added) || '∅'}`);
          break;
        case 'superClasses':
          for (const r of f.removed) emit('superclass-removed', t.iri, `${name} is no longer a subclass of ${c(r)}`);
          for (const a of f.added) {
            if (isNew(a)) emit('axiom-relates-new-term', t.iri, `${name} placed beneath new class ${c(a)}`);
            else emit('superclass-added-existing', t.iri, `${name} is now a subclass of existing class ${c(a)}`, opts.lenientSubsumption ? 'minor' : undefined);
          }
          break;
        case 'equivalentClasses': case 'equivalentExpressions':
          for (const a of f.added) {
            if (f.field === 'equivalentClasses' && isNew(a)) emit('axiom-relates-new-term', t.iri, `${name} declared equivalent to new class ${c(a)}`);
            else emit('equivalence-changed', t.iri, `${name} is now equivalent to ${pretty(a)}`);
          }
          for (const r of f.removed) emit('equivalence-changed', t.iri, `${name} is no longer equivalent to ${pretty(r)}`);
          break;
        case 'superClassExpressions':
          emit('class-expression-changed', t.iri, `anonymous superclass of ${name} changed: ${[...f.added.map((x) => '+' + x), ...f.removed.map((x) => '−' + x)].join(', ')}`);
          break;
        case 'disjointWith':
          for (const a of f.added) {
            if (isNew(a)) emit('axiom-relates-new-term', t.iri, `${name} declared disjoint with new class ${c(a)}`);
            else emit('disjointness-added', t.iri, `${name} is now disjoint with ${c(a)}`);
          }
          for (const r of f.removed) if (!removed.has(r)) emit('disjointness-removed', t.iri, `${name} is no longer disjoint with ${c(r)}`);
          break;
        case 'restrictions': {
          const compared = new Set<string>();
          for (const { rule, was, now, property } of changedChoices(f, before, after, normalise)) {
            compared.add(rule[0]).add(rule[1]);
            const lost = was.filter((x) => !now.includes(x));
            const gained = now.filter((x) => !was.includes(x));
            const also = gained.length ? `${lost.length ? '; it now' : 'now also'} allows ${gained.map(c).join(', ')}` : '';
            if (lost.length) emit('allowed-codes-narrowed', t.iri, `the rule of ${name} about ${c(property)} no longer allows ${lost.map(c).join(', ')}${also}`);
            else if (gained.length) emit('allowed-codes-widened', t.iri, `the rule of ${name} about ${c(property)} ${also}`);
          }
          const covers = (kinds: string[], kind: string) => kinds.some((k) => kindWithin(kind, k, sub));
          for (const { rule, was, now, property } of changedKinds(f, before, after)) {
            if (rule.some((x) => compared.has(x))) continue;
            compared.add(rule[0]).add(rule[1]);
            const lost = was.some((x) => !covers(now, x));
            emit(lost ? 'value-kinds-narrowed' : 'value-kinds-widened', t.iri, `the kinds of value the rule of ${name} allows for ${c(property)}: ${was.map(c).join(', ')} → ${now.map(c).join(', ')}`);
          }
          for (const a of f.added) {
            if (compared.has(a)) continue;
            const other = f.removed.find((r) => bare(r) === bare(a));
            if (isAdvice(a)) {
              if (other && !isAdvice(other)) emit('restriction-relaxed', t.iri, `a rule of ${name} is now advice: ${pretty(a)}`);
              else emit('advice-changed', t.iri, `advice ${other ? 'changed on' : 'added to'} ${name}: ${pretty(a)}`);
              continue;
            }
            if (other) {
              emit('advice-made-required', t.iri, `advice about ${name} is now a must: ${pretty(a)}`);
              continue;
            }
            const kind = a.split(' ')[0];
            const rule = kind === 'only' ? 'restriction-universal-added' : kind === 'some' || kind === 'value' ? 'restriction-existential-added' : 'cardinality-added';
            emit(rule, t.iri, `restriction added to ${name}: ${pretty(a)}`);
          }
          for (const r of f.removed) if (compared.has(r) || f.added.some((a) => bare(a) === bare(r))) continue;
          else if (isAdvice(r)) emit('advice-changed', t.iri, `advice removed from ${name}: ${pretty(r)}`);
          else emit('restriction-removed', t.iri, `restriction removed from ${name}: ${pretty(r)}`);
          break;
        }
        case 'fieldRules': {
          // Compared as rules, not as text, so that a renamed property or a code kept beside its new name is no change.
          const held = (g: OntologyGraph | undefined) => {
            const view = g?.isClassIri(t.iri) ? g.classView(t.iri) : undefined;
            return (view?.fieldRules ?? []).map((r) => mapFieldRule(r, (iri) => renameMap.get(iri) ?? iri));
          };
          const [was, now] = [held(before), held(after)];
          const [had, has] = [new Set(was.map(heldRuleKey)), new Set(now.map(heldRuleKey))];
          const words = { ...diffWords(...[after, before].filter((g) => g !== undefined)), label: c };
          const strengthOf = (rules: FieldRule[], r: FieldRule) => rules.find((x) => fieldRuleKey(x) === fieldRuleKey(r));
          for (const a of now) {
            if (had.has(heldRuleKey(a))) continue;
            const other = strengthOf(was, a);
            const text = fieldRuleText(a, words);
            if (!a.strength) emit(other ? 'advice-made-required' : 'field-rule-added', t.iri, other ? `advice about ${name} is now a must: ${text}` : `rule added to ${name}: ${text}`);
            else if (other && !other.strength) emit('restriction-relaxed', t.iri, `a rule of ${name} is now advice: ${text}`);
            else emit('advice-changed', t.iri, `advice ${other ? 'changed on' : 'added to'} ${name}: ${text}`);
          }
          for (const r of was) if (!has.has(heldRuleKey(r)) && !strengthOf(now, r)) emit(r.strength ? 'advice-changed' : 'field-rule-removed', t.iri, `${r.strength ? 'advice' : 'rule'} removed from ${name}: ${fieldRuleText(r, words)}`);
          // Without the ontologies there is only the text, which says that something changed.
          if (!before || !after) for (const x of [...f.added, ...f.removed]) emit(f.added.includes(x) ? 'field-rule-added' : 'field-rule-removed', t.iri, `rule ${f.added.includes(x) ? 'added to' : 'removed from'} ${name}: ${pretty(x)}`);
          break;
        }
        case 'ruleMessages':
          emit('rule-message-changed', t.iri, `rule message on ${name}: ${list(f.removed) || '∅'} → ${list(f.added) || '∅'}`);
          break;
        case 'codeOrder':
          emit('code-order-changed', t.iri, `order of ${name}: ${list(f.removed) || 'none'} → ${list(f.added) || 'none'}`);
          break;
        case 'ruleAddresses':
          for (const [values, now] of [[f.added, 'now'], [f.removed, 'no longer']] as const) for (const x of values) {
            const looks = /^(<[^>\s]+>) to (.+)$/.exec(bare(x).trim());
            if (looks) emit(isAdvice(x) ? 'advice-changed' : now === 'now' ? 'address-required' : 'address-not-required', t.iri, `${isAdvice(x) ? 'advice on ' : ''}${name} ${now} asks each web address of ${pretty(looks[1])} to ${looks[2]}`);
            else emit(isAdvice(x) ? 'advice-changed' : now === 'now' ? 'address-required' : 'address-not-required', t.iri, `${isAdvice(x) ? 'advice on ' : ''}${name} ${now} asks for a web address for each value of ${pretty(x)}`);
          }
          break;
        case 'domain': case 'range': {
          const beforeSet = constraintSet(t, f.field, before, 'before', renameMap);
          const afterSet = constraintSet(t, f.field, after, 'after', renameMap);
          // Hints on both sides: another value widens nothing and narrows nothing, so not the OWL verdicts below.
          if (before && after && onlyHints(t.iri, f.field, before) && onlyHints(t.iri, f.field, after)) {
            emit('domain-range-hint-changed', t.iri, `${f.field === 'domain' ? 'meant for' : 'values usually'} of ${name}: ${list(beforeSet) || '∅'} → ${list(afterSet) || '∅'}`);
            break;
          }
          if (t.kind === 'datatypeProperty' && f.field === 'range') {
            emit('datatype-range-changed', t.iri, `range of ${name}: ${list(beforeSet) || '∅'} → ${list(afterSet) || '∅'}`);
            break;
          }
          if (t.kind === 'eitherProperty' && f.field === 'range') {
            // Any one of these, where the range of another property is all of them.
            const lost = beforeSet.some((x) => !afterSet.some((y) => kindWithin(x, y, sub)));
            emit(lost ? 'value-kinds-narrowed' : 'value-kinds-widened', t.iri, `the kinds of value ${name} takes: ${list(beforeSet)} → ${list(afterSet)}`);
            break;
          }
          const verdict = compareConstraint(beforeSet, afterSet, sub);
          const msg = `${f.field} of ${name}: ${list(beforeSet) || '∅ (owl:Thing)'} → ${list(afterSet) || '∅ (owl:Thing)'}`;
          if (verdict === 'broadened') emit('domain-range-broadened', t.iri, msg + ' (broadened)');
          else if (verdict === 'narrowed') emit(f.field === 'domain' ? 'domain-narrowed' : 'range-narrowed', t.iri, msg + ' (narrowed)');
          else if (verdict === 'replaced') emit('domain-range-replaced', t.iri, msg + ' (unrelated)');
          break;
        }
        case 'datatype': {
          const verdict = compareDatatypes(datatypeOf(before, t.iri), datatypeOf(after, t.iri));
          emit(`datatype-${verdict}`, t.iri, `values of ${name}: ${list(f.removed) || '∅'} → ${list(f.added) || '∅'} (${verdict})`);
          break;
        }
        case 'superProperties':
          for (const a of f.added) {
            if (isNew(a)) emit('axiom-relates-new-term', t.iri, `${name} placed beneath new property ${c(a)}`);
            else emit('superproperty-changed', t.iri, `${name} is now a sub-property of ${c(a)}`);
          }
          for (const r of f.removed) emit('superproperty-changed', t.iri, `${name} is no longer a sub-property of ${c(r)}`);
          break;
        case 'inverseOf':
          if (f.added.length && !f.removed.length && f.added.every(isNew)) emit('axiom-relates-new-term', t.iri, `${name} has new inverse ${list(f.added)}`);
          else emit('inverse-changed', t.iri, `inverse of ${name}: ${list(f.removed) || '∅'} → ${list(f.added) || '∅'}`);
          break;
        case 'characteristics':
          for (const a of f.added) emit('property-characteristic-added', t.iri, `${name} is now ${a}`);
          for (const r of f.removed) emit('property-characteristic-removed', t.iri, `${name} is no longer ${r}`);
          break;
        case 'ordered':
          if (f.added.length) emit('order-kept', t.iri, `the values of ${name} are now kept in order, in a list`);
          else emit('order-dropped', t.iri, `the values of ${name} are no longer kept in order`);
          break;
        case 'types': case 'facts':
          if (f.added.length) emit('individual-assertion-added', t.iri, `${f.field} added to ${name}: ${list(f.added)}`);
          if (f.removed.length) emit('individual-assertion-removed', t.iri, `${f.field} removed from ${name}: ${list(f.removed)}`);
          break;
      }
    }
  }

  if (!reasons.length) {
    const triples = diff.addedTriples + diff.removedTriples;
    reasons.push({ rule: 'no-op', level: 'patch', message: triples ? `${triples} triple-level change(s) with no term-level effect` : 'no changes' });
  }
  const level = reasons.reduce<ChangeLevel>((m, r) => (RANK[r.level] > RANK[m] ? r.level : m), 'patch');
  reasons.sort((a, b) => RANK[b.level] - RANK[a.level] || a.rule.localeCompare(b.rule) || (a.iri ?? '').localeCompare(b.iri ?? ''));
  return { level, reasons };
}

/**
 * Whether a property gives no domain (or range) of its own in this graph, so that the diff read its "includes" hints, if
 * any, in its place (diff.ts). On both sides of a change, only the hints changed.
 */
function onlyHints(iri: string, field: 'domain' | 'range', g: OntologyGraph): boolean {
  const v = propertyViewOf(g, iri);
  if (!v) return false;
  return !(field === 'domain' ? v.domain.length || v.domainExpressions?.length : v.range.length || v.rangeExpressions?.length || v.codeList);
}

/** The property view, also for a property that is a SKOS concept too (term() gives the concept's). */
function propertyViewOf(g: OntologyGraph, iri: string) {
  const kinds = g.listedKinds(iri);
  const pk = (['objectProperty', 'datatypeProperty', 'eitherProperty', 'annotationProperty'] as const).find((k) => kinds.has(k));
  return pk ? g.propertyView(iri, pk) : undefined;
}

/**
 * The domain/range set of a property before/after the change. Uses the graph when
 * given; otherwise falls back to the diff's removed/added values (unchanged values unknown).
 */
function constraintSet(t: TermChange, field: 'domain' | 'range', g: OntologyGraph | undefined, side: 'before' | 'after', renameMap: Map<string, string>): string[] {
  const norm = (v: string) => renameMap.get(v) ?? v;
  if (g) {
    const v = propertyViewOf(g, t.iri) ?? g.term(t.iri);
    if (!v || !('domain' in v)) return [];
    const exprs = (field === 'domain' ? v.domainExpressions : v.rangeExpressions) ?? [];
    // As the diff reads them: "includes" stand in for a domain or range the property doesn't give.
    const hints = (field === 'domain' ? v.domainIncludes : v.rangeIncludes) ?? [];
    const own = v[field].length || exprs.length || (field === 'range' && v.codeList) ? v[field] : hints;
    return [...own.map(norm), ...exprs.map((e) => `{${e}}`)].sort();
  }
  const f = t.fields.find((x) => x.field === field);
  return (side === 'before' ? f?.removed ?? [] : f?.added ?? []).map(norm);
}


/**
 * Raises a computed classification to a level a person declared (for example an
 * author saying a definition change alters the term's meaning). It never lowers it.
 */
export function withDeclaredLevel(c: ChangeClassification, declared?: { level: ChangeLevel; rule: string; message: string; iri?: string }): ChangeClassification {
  if (!declared) return c;
  const reasons = [...c.reasons, { rule: declared.rule, level: declared.level, iri: declared.iri, message: declared.message }];
  return { level: RANK[declared.level] > RANK[c.level] ? declared.level : c.level, reasons };
}
