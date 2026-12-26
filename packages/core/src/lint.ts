/**
 * Ontology lint: naming, annotation, structural and header checks with stable
 * codes, each citing the best practice it comes from (OBO principles, ROBOT
 * report checks, OOPS! pitfalls, FAIR vocabulary best practice). Every code, its severity and its
 * source are documented in docs/lint-rules.md (a test keeps the two in step).
 */
import { typeRuleClashes } from './typeRuleClashes.js';
import type { Term } from 'n3';
import type { ClassView, Issue, IssueSeverity, TermView } from './types.js';
import { NS, OWL2_DATATYPES, RDF_TYPE, compactIRI, isBuiltinDatatype, isValidLocalName, isWellKnown, localName } from './ns.js';
import { RANGE_INCLUDES } from './eitherRules.js';
import { CHARACTERISTIC_TYPES, P, T, MAPPING_PROPERTIES } from './graph.js';
import type { OntologyGraph } from './graph.js';
import { fieldRuleProblem, strayCodes } from './fieldRuleEdits.js';
import { graphRuleWords } from './fieldRuleGraph.js';
import { fieldRuleText, fieldRuleTypes } from './fieldRules.js';
import { linkedTest } from './linkedRules.js';
import { unusableCodes } from './changes.js';
import { RDF_FIRST, RDF_REST, hasType, nn, objects, readList } from './rdf.js';
import { deriveShapes } from './shacl.js';
import { orderProblems } from './orderedLists.js';
import { ANNOTATED_TARGET } from './ruleNotes.js';

/** Vocabularies with domainIncludes and rangeIncludes: DCMI's (dcam:) and schema.org's. */
const INCLUDES_NAMESPACES = ['http://purl.org/dc/dcam/', NS.schema, 'http://schema.org/'];

/** The kinds that make a SKOS concept a taxonomy term (as in DPV) rather than a code in a governed list. */
const TAXONOMY_KINDS = 'class objectProperty datatypeProperty annotationProperty'.split(' ') as TermView['kind'][];

export const LINT_REFERENCES = {
  label: 'OBO principle 12 (naming conventions); ROBOT report missing_label; OOPS! P08 (missing annotations)',
  multipleLabels: 'ROBOT report multiple_labels (ERROR)',
  definition: 'OBO principle 6 (textual definitions); ROBOT report missing_definition; OOPS! P08',
  multipleDefinitions: 'ROBOT report multiple_definitions',
  naming: 'OOPS! P22 (using different naming conventions); FAIR vocabulary best practice (Garijo & Poveda-Villalón)',
  undeclared: 'OWL 2 DL declarations; ROBOT validate-profile',
  domainRange: 'OOPS! P11 (missing domain or range in properties)',
  multipleDomainRange: 'OOPS! P19 (defining multiple domains or ranges: interpreted as intersection)',
  datatypeRange: 'OWL 2 DL typing constraints; OOPS! P35 (untyped property)',
  deprecated: 'OBO principle 19 (stability of term meaning: obsoletion); ROBOT report misused_obsolete_label / deprecated_*_reference',
  replacedBy: 'ROBOT report misused_replaced_by',
  cycle: 'OOPS! P06 (including cycles in a class hierarchy)',
  labelCollision: 'ROBOT report duplicate_label (ERROR); OBO principle 12',
  punning: 'OWL 2 punning; OOPS! P31-style ambiguity',
  genus: 'Seppälä, Ruttenberg & Smith (2017) definition guidelines: genus–differentia; OBO principle 6',
  circular: 'OOPS! P24 (using recursive definitions); Seppälä et al. (2017): avoid circularity',
  superclass: 'Kendall & McGuinness (2019): place every class in the hierarchy',
  header: 'FAIR vocabulary best practice (Garijo & Poveda-Villalón 2020); ROBOT report missing_ontology_*; OOPS! P41 (no license)',
  whitespace: 'ROBOT report label_whitespace / annotation_whitespace',
  equivalentPair: 'ROBOT report equivalent_pair',
  builtin: 'ROBOT report illegal_use_of_built_in_vocabulary',
  disjointness: 'OOPS! P10 (missing disjointness)',
  manySubclasses: 'Kendall & McGuinness (2019): keep hierarchies navigable',
  owl2Datatype: 'OWL 2 Structural Specification §4 (datatype maps); ROBOT validate-profile --profile DL',
  skosLabel: 'SKOS Reference §5 (Lexical Labels; integrity condition S14)',
  skosScheme: 'SKOS Reference §4 (Concept Schemes)',
  shOrder: 'SHACL §2.3.2.2 (sh:order)',
  skosBroader: 'SKOS Reference §8 (Semantic Relations)',
  skosNotation: 'SKOS Reference §6 (Notations)',
  skosDefinition: 'SKOS Reference §7 (Documentation Properties)',
  profile: 'W3C Profiles Vocabulary (prof:Profile): a profile constrains the use of other vocabularies, it does not redefine them',
  typesStated: 'SHACL §2.1.3.2 (Class-based Targets): a record is checked by the shapes of the broader classes of its type too',
  comparison: 'SHACL §4.5 (Property Pair Constraint Components): values with no order between them never satisfy a comparison',
  shapes: 'SHACL §2.1.5 (Declaring Messages for a Shape, sh:message): a shape has the messages people are shown',
  lists: 'OWL 2 Structural Specification §2.4 (reserved vocabulary: rdf:List, rdf:first and rdf:rest are not for an ontology\'s own data)',
  propertyKind: 'OWL 2 DL: an IRI cannot be both an object and a datatype property',
} as const;

const AXIOM_PREDICATES = [
  P.subClassOf, P.equivalentClass, P.disjointWith, P.domain, P.range, P.subPropertyOf, P.inverseOf,
  NS.owl + 'onProperty', NS.owl + 'someValuesFrom', NS.owl + 'allValuesFrom', NS.owl + 'onClass', NS.owl + 'onDataRange',
  NS.owl + 'hasValue', NS.owl + 'complementOf', NS.owl + 'propertyDisjointWith', NS.owl + 'equivalentProperty',
];
const LIST_AXIOMS = [NS.owl + 'unionOf', NS.owl + 'intersectionOf', NS.owl + 'members', NS.owl + 'oneOf', NS.owl + 'propertyChainAxiom'];

/** What a statement about a borrowed term is called, for the axioms a profile can't keep to its own data. */
const BORROWED_CLAIMS = new Map<string, string>([
  [P.subClassOf, 'a superclass'], [P.equivalentClass, 'an equivalent class'], [P.disjointWith, 'a disjoint class'],
  [P.domain, 'a domain'], [P.range, 'a range'], [P.subPropertyOf, 'a super-property'], [P.inverseOf, 'an inverse'],
  ...Object.values(CHARACTERISTIC_TYPES).map((t): [string, string] => [t, 'a characteristic']),
]);

export interface LintOptions {
  strict?: boolean;
}

export function lint(graph: OntologyGraph, opts: LintOptions = {}): Issue[] {
  const strict = opts.strict ?? false;
  const issues: Issue[] = [];
  const s = graph.store;
  const ns = graph.namespace;
  const v = graph.view();
  const c = (iri: string) => compactIRI(iri, graph.prefixes);
  const push = (severity: IssueSeverity, code: string, message: string, iri: string | undefined, reference: string, terms?: string[]) =>
    issues.push({ severity, code, message, ...(iri ? { iri } : {}), ...(terms ? { terms } : {}), reference });
  const sev = (strictLevel: IssueSeverity, lenient: IssueSeverity) => (strict ? strictLevel : lenient);

  const local = (t: TermView) => !!ns && t.iri.startsWith(ns);
  const classes = v.classes;
  const props = [...v.objectProperties, ...v.datatypeProperties, ...(v.eitherProperties ?? [])];
  const datatypes = v.datatypes ?? [];
  const coreTerms: TermView[] = [...classes, ...props, ...datatypes].filter(local);
  const deprecated = new Set([...classes, ...props, ...datatypes, ...v.individuals, ...v.annotationProperties, ...v.concepts, ...v.conceptSchemes].filter((t) => t.deprecated).map((t) => t.iri));
  const labelOf = (iri: string) => graph.term(iri)?.label;

  /* --- annotations ------------------------------------------------------ */
  for (const t of coreTerms) {
    // A term that is also a SKOS concept (the RDFS and SKOS style of vocabularies such as DPV) may be named by its
    // skos:prefLabel alone.
    const rdfsLabels = objects(s, t.iri, P.label);
    const labels = rdfsLabels.length || !hasType(s, t.iri, NS.skos + 'Concept') ? rdfsLabels : objects(s, t.iri, P.prefLabel);
    const en = labels.filter((l) => l.termType === 'Literal' && ((l as any).language === 'en' || (l as any).language === ''));
    if (!labels.length) push(sev('error', 'warning'), 'missing-label', `${c(t.iri)} has no rdfs:label${hasType(s, t.iri, NS.skos + 'Concept') ? ' or skos:prefLabel' : ''}`, t.iri, LINT_REFERENCES.label);
    else if (en.length > 1 || new Set(labels.map((l: any) => l.language)).size < labels.length) {
      push('error', 'multiple-labels', `${c(t.iri)} has ${labels.length} ${labels === rdfsLabels ? 'rdfs:label' : 'skos:prefLabel'} values; use exactly one per language (put synonyms in skos:altLabel)`, t.iri, LINT_REFERENCES.multipleLabels);
    } else if (strict && !labels.some((l: any) => l.language?.startsWith('en'))) {
      push('warning', 'label-not-english', `${c(t.iri)} has no @en label`, t.iri, LINT_REFERENCES.label);
    }
    const defs = [...objects(s, t.iri, P.definition), ...objects(s, t.iri, P.iaoDefinition)];
    if (!t.deprecated) {
      if (!defs.length) push(sev('error', 'warning'), 'missing-definition', `${c(t.iri)} has no skos:definition`, t.iri, LINT_REFERENCES.definition);
      else if (defs.filter((d: any) => !d.language || d.language.startsWith('en')).length > 1) {
        push(sev('error', 'warning'), 'multiple-definitions', `${c(t.iri)} has more than one definition`, t.iri, LINT_REFERENCES.multipleDefinitions);
      }
    }
    for (const p of [P.label, P.definition, P.altLabel, P.comment]) {
      for (const o of objects(s, t.iri, p)) {
        if (o.termType === 'Literal' && (o.value !== o.value.trim() || /\s{2,}/.test(o.value))) {
          push('warning', 'annotation-whitespace', `${c(p)} of ${c(t.iri)} has leading/trailing or repeated whitespace`, t.iri, LINT_REFERENCES.whitespace);
        }
      }
    }
  }

  /* --- messages of rules ------------------------------------------------- */
  // Only worth deriving the shapes for when a rule has a message.
  if (classes.some((k) => k.restrictions.some((r) => r.messages))) for (const { classIri, rule } of deriveShapes(graph).unshown) {
    push('info', 'rule-message-unused', `nobody will see the message on the rule "${c(rule.property)} ${[rule.kind, rule.cardinality, rule.filler && c(rule.filler)].filter((x) => x !== undefined).join(' ')}" of ${c(classIri)}: data is checked against a stricter rule about ${c(rule.property)}, or against nothing. Put the message on the stricter rule`, classIri, LINT_REFERENCES.shapes);
  }

  /* --- governed SKOS code lists ----------------------------------------- */
  const concepts = new Map(v.concepts.map((t) => [t.iri, t]));
  const schemes = new Set(v.conceptSchemes.map((t) => t.iri));
  const notations = new Map<string, string>();
  for (const t of [...v.concepts, ...v.conceptSchemes]) {
    const labels = objects(s, t.iri, P.prefLabel).filter((l) => l.termType === 'Literal');
    if (!labels.length && t.kind === 'concept') push('error', 'code-missing-pref-label', `${c(t.iri)} has no skos:prefLabel`, t.iri, LINT_REFERENCES.skosLabel);
    const languages = labels.map((l) => ((l as any).language ?? '').toLowerCase());
    if (new Set(languages).size !== languages.length) push('warning', 'skos-multiple-pref-labels', `${c(t.iri)} has more than one skos:prefLabel in the same language`, t.iri, LINT_REFERENCES.skosLabel);
    if (!t.definition) push('warning', 'code-missing-definition', `${c(t.iri)} has no definition`, t.iri, LINT_REFERENCES.skosDefinition);
    if (t.kind === 'conceptScheme') {
      const codes = v.concepts.filter((code) => code.inScheme.includes(t.iri));
      const unplaced = codes.filter((code) => code.order === undefined);
      if (unplaced.length && unplaced.length < codes.length && codes.every((code) => code.inScheme.length === 1)) push('info', 'code-order-incomplete', `some codes of ${c(t.iri)} have a place in its order (sh:order), but ${unplaced.slice(0, 5).map((code) => c(code.iri)).join(', ')}${unplaced.length > 5 ? ` and ${unplaced.length - 5} more` : ''} ${unplaced.length === 1 ? 'has' : 'have'} none, so the order isn't used`, t.iri, LINT_REFERENCES.shOrder);
      const named = new Map<string, string[]>();
      for (const code of codes) if (!code.deprecated && code.label) named.set(code.label.trim().toLowerCase(), [...(named.get(code.label.trim().toLowerCase()) ?? []), code.iri]);
      for (const [label, iris] of named) if (iris.length > 1) push('warning', 'code-duplicate-label', `label "${label}" is used by ${iris.map(c).join(', ')} in ${c(t.iri)}, so people can't tell them apart`, iris[0], LINT_REFERENCES.skosLabel);
      if (!codes.length) push('warning', 'code-list-empty', `${c(t.iri)} has no codes`, t.iri, LINT_REFERENCES.skosScheme);
      continue;
    }
    // A class or property that is also a concept is a term of a taxonomy (as in DPV), not a code in a governed list:
    // SKOS asks no concept to be in a scheme, so leaving one out is only worth a word, and its broader terms may be in
    // other lists, as SKOS allows.
    // listedKinds: an rdf:Property is a property whether or not its range settles which kind.
    const termKinds = graph.listedKinds(t.iri);
    const taxonomyTerm = TAXONOMY_KINDS.some((k) => termKinds.has(k));
    if (!t.inScheme.length) {
      if (taxonomyTerm) push('warning', 'code-missing-scheme', `${c(t.iri)} is in no concept scheme`, t.iri, LINT_REFERENCES.skosScheme);
      else push('error', 'code-missing-scheme', `${c(t.iri)} is in no code list`, t.iri, LINT_REFERENCES.skosScheme);
    }
    for (const scheme of t.inScheme) {
      if (!schemes.has(scheme)) push('error', 'code-invalid-scheme', `${c(t.iri)} names a code list that is not a scheme: ${c(scheme)}`, t.iri, LINT_REFERENCES.skosScheme);
      for (const notation of objects(s, t.iri, P.notation)) {
        const key = `${scheme}|${notation.value}`;
        if (notations.has(key) && notations.get(key) !== t.iri) push('error', 'code-duplicate-notation', `notation “${notation.value}” is duplicated in ${c(scheme)}`, t.iri, LINT_REFERENCES.skosNotation);
        notations.set(key, t.iri);
      }
    }
    for (const parent of t.broader) {
      const p = concepts.get(parent);
      if (!p || (!taxonomyTerm && t.inScheme.length > 0 && !p.inScheme.some((i) => t.inScheme.includes(i)))) push('error', 'code-invalid-broader', `${c(t.iri)} has a broader value that is not a code in the same scheme: ${c(parent)}`, t.iri, LINT_REFERENCES.skosBroader);
    }
  }
  for (const cycle of findCycles(new Map(v.concepts.map((t) => [t.iri, t.broader])))) push('error', 'code-broader-cycle', `broader cycle: ${[...cycle, cycle[0]].map(c).join(' → ')}`, cycle[0], LINT_REFERENCES.skosBroader);
  graph.choices = new Map();
  try {
    for (const k of classes) for (const r of k.restrictions) for (const { code, by } of unusableCodes(graph, k.iri, r)) {
      push('warning', 'rule-code-not-allowed', `a rule on ${c(k.iri)} allows ${c(code)} for ${c(r.property)}, but it isn't in ${by.list ? `the code list ${c(by.list)}, which those values have to come from` : `the codes that another rule on ${c(by.cls)} allows`}, so it can never be used`, k.iri, LINT_REFERENCES.skosScheme);
    }
  } finally {
    graph.choices = undefined;
  }
  for (const k of classes) for (const r of k.fieldRules ?? []) {
    const text = fieldRuleText(r, graphRuleWords(graph, c));
    const problem = fieldRuleProblem(graph, r);
    if (problem) push('error', 'rule-cannot-compare', `no data can follow the rule “${text}” of ${c(k.iri)}: ${problem.replace(/<([^>]+)>/g, (_, iri) => c(iri))}`, k.iri, LINT_REFERENCES.comparison);
    for (const t of r.kind === 'condition' ? [r.when, r.then] : r.kind === 'linked' ? [linkedTest(r)] : []) {
      const stray = strayCodes(graph, t);
      for (const code of stray?.codes ?? []) push('warning', 'rule-code-not-allowed', `the rule “${text}” of ${c(k.iri)} names ${c(code)}, but it isn't in the code list ${c(stray!.list)}, which the values of ${c(t.property)} have to come from, so it can never be used`, k.iri, LINT_REFERENCES.skosScheme);
    }
  }
  for (const x of typeRuleClashes(classes)) {
    push('error', 'rule-types-contradict', `no record of ${c(x.cls)} can follow all its rules: ${x.asks === x.cls ? 'its own rule' : `the rule of ${c(x.asks)}`} asks that a record states the type ${c(x.type)}, and ${x.forbids === x.cls ? 'its own rule' : `the rule of ${c(x.forbids)}`} forbids it`, x.cls, LINT_REFERENCES.typesStated);
  }
  for (const p of v.objectProperties) if (p.codeList && !schemes.has(p.codeList)) push('error', 'property-invalid-code-list', `${c(p.iri)} names a code list that is not a scheme: ${c(p.codeList)}`, p.iri, LINT_REFERENCES.skosScheme);

  /* --- values kept in order ------------------------------------------------ */
  for (const [p, problems] of orderProblems(s)) for (const problem of problems.values()) push('error', 'ordered-values-conflict', `${problem.replace(/<([^>]+)>/g, (_, iri) => c(iri))}. Remove that, or say that the order of its values doesn't matter`, p, LINT_REFERENCES.lists);

  /* --- naming ------------------------------------------------------------ */
  for (const t of classes.filter(local)) {
    if (!isValidLocalName(localName(t.iri), 'class')) {
      push(sev('error', 'warning'), 'naming-class-case', `class ${c(t.iri)} should be UpperCamelCase without spaces or underscores`, t.iri, LINT_REFERENCES.naming);
    }
  }
  for (const t of datatypes.filter(local)) {
    // Many vocabularies write datatypes as XML Schema does (xsd:dateTime), so either style passes.
    if (!isValidLocalName(localName(t.iri), 'class') && !isValidLocalName(localName(t.iri), 'property')) {
      push(sev('error', 'warning'), 'naming-datatype', `datatype ${c(t.iri)} should be letters and digits only`, t.iri, LINT_REFERENCES.naming);
    }
  }
  for (const t of props.filter(local)) {
    if (!isValidLocalName(localName(t.iri), 'property')) {
      push(sev('error', 'warning'), 'naming-property-case', `property ${c(t.iri)} should be lowerCamelCase without spaces or underscores`, t.iri, LINT_REFERENCES.naming);
    }
  }

  /* --- undeclared terms ---------------------------------------------------- */
  const imports = v.metadata.imports;
  const okRef = (iri: string) =>
    graph.isDeclared(iri) || isWellKnown(iri) || isBuiltinDatatype(iri) || imports.some((i) => iri.startsWith(i)) || iri === graph.ontologyIRI;
  const reported = new Set<string>();
  const reportUndeclared = (iri: string, where: string) => {
    if (okRef(iri) || reported.has(iri)) return;
    reported.add(iri);
    push('error', 'undeclared-term', `${c(iri)} is used in ${where} but is not declared (and is not in an imported or well-known vocabulary)`, iri, LINT_REFERENCES.undeclared);
  };
  for (const q of s.getQuads(null, null, null, null)) {
    const p = q.predicate.value;
    if (AXIOM_PREDICATES.includes(p) && q.object.termType === 'NamedNode') reportUndeclared(q.object.value, `an axiom (${c(p)}) on ${q.subject.termType === 'NamedNode' ? c(q.subject.value) : 'an anonymous expression'}`);
    if (LIST_AXIOMS.includes(p)) for (const m of readList(s, q.object as Term) ?? []) if (m.termType === 'NamedNode') reportUndeclared(m.value, `a ${c(p)} list`);
    if (p === RDF_TYPE && q.object.termType === 'NamedNode' && q.subject.termType === 'NamedNode') reportUndeclared(q.object.value, `the type of ${c(q.subject.value)}`);
    if (!okRef(p) && p !== RDF_FIRST && p !== RDF_REST) reportUndeclared(p, `a triple about ${q.subject.termType === 'NamedNode' ? c(q.subject.value) : 'an anonymous node'}`);
  }

  // The other property of a comparison, or a type a record has to state, is named in an annotation, which the triples above don't show as a use.
  for (const k of classes) for (const r of k.fieldRules ?? []) for (const iri of r.kind === 'compare' ? [r.other] : fieldRuleTypes(r)) reportUndeclared(iri, `a rule of ${c(k.iri)}`);

  /* --- property domain/range ------------------------------------------- */
  for (const p of props) {
    if (p.deprecated) continue;
    const isLocal = local(p);
    // DCMI's and schema.org's domainIncludes and rangeIncludes say what a property is used with without OWL's
    // entailments, as vocabularies written in RDFS and SKOS (DPV) mean them to.
    const includes = (name: 'domainIncludes' | 'rangeIncludes') => INCLUDES_NAMESPACES.some((ns) => objects(s, p.iri, ns + name).length > 0);
    const hasDom = p.domain.length || p.domainExpressions?.length || includes('domainIncludes');
    const hasRng = p.codeList || p.range.length || p.rangeExpressions?.length || includes('rangeIncludes');
    if (isLocal && !hasDom) push('warning', 'missing-domain', `${c(p.iri)} has no rdfs:domain`, p.iri, LINT_REFERENCES.domainRange);
    if (isLocal && !hasRng) push('warning', 'missing-range', `${c(p.iri)} has no rdfs:range`, p.iri, LINT_REFERENCES.domainRange);
    if (p.kind === 'eitherProperty') {
      // Its range lists kinds of which a value has any one, and a union can't be its domain.
      if (p.domain.length > 1) push('warning', 'multiple-domains', `${c(p.iri)} has several rdfs:domain axioms, which say that whatever has it is in all of those classes at once. If any one is meant, leave the domain out and give each class a rule`, p.iri, LINT_REFERENCES.multipleDomainRange);
      continue;
    }
    if (p.domain.length + (p.domainExpressions?.length ?? 0) > 1) {
      push('warning', 'multiple-domains', `${c(p.iri)} has several rdfs:domain axioms; their intersection is the domain. Use a union if either is meant`, p.iri, LINT_REFERENCES.multipleDomainRange);
    }
    if (p.range.length + (p.rangeExpressions?.length ?? 0) > 1) {
      push('warning', 'multiple-ranges', `${c(p.iri)} has several rdfs:range axioms; their intersection is the range`, p.iri, LINT_REFERENCES.multipleDomainRange);
    }
    // A property typed only rdf:Property whose hints disagree is listed as an object property as a guess: don't fault the guess.
    const settled = graph.kindsOf(p.iri).has(p.kind);
    for (const r of settled ? p.range : []) {
      const dt = isBuiltinDatatype(r) || objects(s, r, RDF_TYPE).some((t) => t.value === T.Datatype);
      if (p.kind === 'datatypeProperty' && !dt) {
        push('error', 'datatype-range-is-class', `datatype property ${c(p.iri)} has range ${c(r)}, which is not a datatype`, p.iri, LINT_REFERENCES.datatypeRange);
      }
      if (p.kind === 'objectProperty' && dt) {
        push('error', 'object-range-is-datatype', `object property ${c(p.iri)} has datatype range ${c(r)}; make it a datatype property`, p.iri, LINT_REFERENCES.datatypeRange);
      }
      if (p.kind === 'datatypeProperty' && isBuiltinDatatype(r) && !OWL2_DATATYPES.has(r)) {
        push(sev('warning', 'info'), 'datatype-not-owl2', `range ${c(r)} of ${c(p.iri)} is not in the OWL 2 datatype map, so OWL 2 DL reasoners cannot check its values (Concord reasons with it as rdfs:Literal). Prefer ${r === NS.xsd + 'date' ? 'xsd:dateTime' : 'an OWL 2 datatype'}`, p.iri, LINT_REFERENCES.owl2Datatype);
      }
      if (p.kind === 'objectProperty' && !dt && graph.isDeclared(r) && !graph.isClassIri(r)) {
        push('warning', 'range-not-class', `range ${c(r)} of ${c(p.iri)} is not declared as a class`, p.iri, LINT_REFERENCES.datatypeRange);
      }
    }
  }
  const objIris = new Set(v.objectProperties.map((p) => p.iri));
  for (const p of v.datatypeProperties) {
    if (objIris.has(p.iri)) push('error', 'property-kind-conflict', `${c(p.iri)} is declared as both an object and a datatype property, and OWL allows only one. If its values can be links in one place and text in another, make it a property that takes links or text`, p.iri, LINT_REFERENCES.propertyKind);
  }

  /* --- deprecation ------------------------------------------------------- */
  for (const iri of deprecated) {
    const reason = objects(s, iri, P.historyNote).length || objects(s, iri, P.comment).length || objects(s, iri, NS.obo + 'IAO_0000231').length;
    if (!reason) push('warning', 'deprecated-without-reason', `${c(iri)} is deprecated without a reason (skos:historyNote or rdfs:comment)`, iri, LINT_REFERENCES.deprecated);
    const rb = graph.term(iri)?.replacedBy;
    if (!rb) push('info', 'deprecated-without-replacement', `${c(iri)} is deprecated without dcterms:isReplacedBy`, iri, LINT_REFERENCES.deprecated);
    else if (deprecated.has(rb)) push('warning', 'misused-replaced-by', `${c(iri)} is replaced by ${c(rb)}, which is itself deprecated`, iri, LINT_REFERENCES.replacedBy);
  }
  for (const t of [...classes, ...props, ...datatypes, ...v.individuals, ...v.concepts, ...v.conceptSchemes]) {
    if (!t.deprecated && t.replacedBy) push('warning', 'misused-replaced-by', `${c(t.iri)} has dcterms:isReplacedBy but is not deprecated`, t.iri, LINT_REFERENCES.replacedBy);
  }
  if (deprecated.size) {
    const usedIn = new Map<string, Set<string>>();
    const note = (dep: string, by: string) => {
      if (!usedIn.has(dep)) usedIn.set(dep, new Set());
      usedIn.get(dep)!.add(by);
    };
    for (const q of s.getQuads(null, null, null, null)) {
      const root = rootSubject(graph, q.subject as Term);
      const subj = root && (graph.ruleClassOf(root)?.target ?? root);
      if (!subj || deprecated.has(subj)) continue;
      const p = q.predicate.value;
      if (p === P.replacedBy || p === P.iaoReplacedBy || MAPPING_PROPERTIES.includes(p)) continue;
      if (deprecated.has(p)) note(p, subj);
      if (q.object.termType === 'NamedNode' && deprecated.has(q.object.value) && (AXIOM_PREDICATES.includes(p) || p === RDF_TYPE || EITHER_USES.has(p))) note(q.object.value, subj);
      // The codes a rule lists keep their retired ones, as a code list does, so that data already written stays valid.
      if (p === NS.owl + 'oneOf' && ['allValuesFrom', 'someValuesFrom', 'onClass'].some((x) => s.countQuads(null, nn(NS.owl + x), q.subject, null))) continue;
      if (LIST_AXIOMS.includes(p)) for (const m of readList(s, q.object as Term) ?? []) if (deprecated.has(m.value)) note(m.value, subj);
    }
    for (const [dep, users] of usedIn) {
      push('warning', 'deprecated-term-used', `deprecated ${c(dep)} is still used by ${[...users].map(c).join(', ')}`, dep, LINT_REFERENCES.deprecated);
    }
  }

  /* --- hierarchy ----------------------------------------------------------- */
  const parents = new Map<string, string[]>(classes.map((k) => [k.iri, k.superClasses]));
  const cycles = findCycles(parents);
  for (const cyc of cycles) {
    push(sev('error', 'warning'), 'subclass-cycle', `rdfs:subClassOf cycle: ${[...cyc, cyc[0]].map(c).join(' ⊑ ')} (makes these classes equivalent)`, cyc[0], LINT_REFERENCES.cycle);
  }
  for (const k of classes) {
    for (const e of k.equivalentClasses) {
      if (k.iri < e && local(k)) push('warning', 'equivalent-pair', `${c(k.iri)} and ${c(e)} are asserted equivalent named classes; consider merging (one deprecated, replaced by the other)`, k.iri, LINT_REFERENCES.equivalentPair);
    }
  }
  const children = new Map<string, string[]>();
  for (const k of classes) for (const sc of k.superClasses) children.set(sc, [...(children.get(sc) ?? []), k.iri]);
  for (const [parent, kids] of children) {
    if (kids.length > 7) push('info', 'many-direct-subclasses', `${c(parent)} has ${kids.length} direct subclasses; consider intermediate groupings`, parent, LINT_REFERENCES.manySubclasses);
  }

  /* --- definitions: genus–differentia, circularity ---------------------- */
  for (const k of classes.filter(local)) {
    if (k.deprecated || !k.definition) continue;
    const def = k.definition.toLowerCase();
    const genusIris = [...k.superClasses, ...namedConjuncts(graph, k)];
    const genusLabels = genusIris.map((g) => labelOf(g) ?? splitCamel(localName(g))).filter(Boolean).map((l) => l!.toLowerCase());
    if (k.label && new RegExp(`^(an?|the)\\s+${escapeRe(k.label.toLowerCase())}\\b`).test(def)) {
      push('warning', 'definition-circular', `the definition of ${c(k.iri)} starts with its own label ("${k.label}")`, k.iri, LINT_REFERENCES.circular);
    }
    if (k.label && def.replace(/[.\s]+$/, '') === k.label.toLowerCase()) {
      push('warning', 'definition-restates-label', `the definition of ${c(k.iri)} only restates its label`, k.iri, LINT_REFERENCES.genus);
    }
    if (!genusLabels.length) {
      // A term placed in the hierarchy with skos:broader (RDFS and SKOS vocabularies, such as DPV) isn't top-level.
      if (strict && !k.broader?.length) push('info', 'missing-superclass', `${c(k.iri)} has no named superclass; confirm it is meant to be a top-level class`, k.iri, LINT_REFERENCES.superclass);
    } else if (!genusLabels.some((l) => def.includes(l) || def.includes(pluralise(l)))) {
      push('warning', 'definition-not-genus-differentia', `the definition of ${c(k.iri)} does not mention its superclass (${genusLabels.map((l) => `"${l}"`).join(', ')}); use "A <genus> that <differentia>"`, k.iri, LINT_REFERENCES.genus);
    }
  }

  /* --- labels ----------------------------------------------------------- */
  const byLabel = new Map<string, string[]>();
  for (const t of [...classes, ...props, ...datatypes, ...v.individuals]) {
    if (t.deprecated || !t.label) continue;
    const key = t.label.trim().toLowerCase();
    byLabel.set(key, [...(byLabel.get(key) ?? []), t.iri]);
  }
  for (const [label, iris] of byLabel) {
    const uniq = [...new Set(iris)];
    if (uniq.length > 1) push('error', 'label-collision', `label "${label}" is used by ${uniq.map(c).join(', ')}`, uniq[0], LINT_REFERENCES.labelCollision, uniq);
  }

  /* --- punning ------------------------------------------------------------ */
  const classSet = new Set(classes.map((k) => k.iri));
  const propSet = new Set(props.map((p) => p.iri));
  for (const i of v.individuals) {
    if (classSet.has(i.iri) || propSet.has(i.iri)) {
      push('warning', 'punning', `${c(i.iri)} is used both as an individual and as a ${classSet.has(i.iri) ? 'class' : 'property'}`, i.iri, LINT_REFERENCES.punning);
    }
  }
  for (const k of classes) {
    if (propSet.has(k.iri)) push('warning', 'punning', `${c(k.iri)} is declared both as a class and as a property`, k.iri, LINT_REFERENCES.punning);
  }

  /* --- built-in vocabulary misuse ---------------------------------------- */
  for (const q of s.getQuads(null, null, null, null)) {
    const subj = q.subject.value;
    if (q.subject.termType !== 'NamedNode') continue;
    if ([NS.owl, NS.rdf, NS.rdfs, NS.xsd].some((n) => subj.startsWith(n)) && AXIOM_PREDICATES.includes(q.predicate.value)) {
      push('error', 'illegal-builtin-use', `axioms about built-in term ${c(subj)} are not allowed (${c(q.predicate.value)})`, subj, LINT_REFERENCES.builtin);
    }
  }

  /* --- profiles ------------------------------------------------------------ */
  if (graph.isProfile) {
    const says = new Map<string, Set<string>>();
    for (const q of s.getQuads(null, null, null, null)) {
      const p = q.predicate.value;
      const claim = BORROWED_CLAIMS.get(p) ?? (p === RDF_TYPE ? BORROWED_CLAIMS.get(q.object.value) : undefined);
      if (!claim || q.subject.termType !== 'NamedNode' || q.subject.value.startsWith(ns)) continue;
      says.set(q.subject.value, (says.get(q.subject.value) ?? new Set()).add(claim));
    }
    for (const [iri, claims] of says) {
      push('warning', 'profile-claim', `this is a profile, but it still states ${[...claims].join(' and ')} of ${c(iri)}, which holds for everyone's data. Keep it only if the vocabulary ${c(iri)} comes from says the same; otherwise put a rule on the class that uses it`, iri, LINT_REFERENCES.profile);
    }
  }

  /* --- missing disjointness (info) ---------------------------------------- */
  if (strict) {
    const siblingsOf = new Map<string, string[]>();
    // From the class views themselves: a term that is also a SKOS concept (DPV's terms are both) has a concept view
    // under graph.term(), with no disjointWith, and the check threw on it.
    const disjointOf = new Map(classes.map((k) => [k.iri, k.disjointWith]));
    for (const k of classes.filter(local)) {
      const key = k.superClasses.length ? k.superClasses.join(' ') : '(top)';
      siblingsOf.set(key, [...(siblingsOf.get(key) ?? []), k.iri]);
    }
    for (const [parent, sibs] of siblingsOf) {
      if (sibs.length < 2) continue;
      const anyDisjoint = sibs.some((a) => (disjointOf.get(a) ?? []).some((d) => sibs.includes(d)));
      if (!anyDisjoint) {
        push('info', 'missing-disjointness', `sibling classes ${sibs.map(c).join(', ')}${parent === '(top)' ? ' (top level)' : ` under ${parent.split(' ').map(c).join(', ')}`} have no disjointness axioms`, sibs[0], LINT_REFERENCES.disjointness);
      }
    }
  }

  /* --- ontology header ---------------------------------------------------- */
  const m = v.metadata;
  const header: [keyof typeof m, string, string, IssueSeverity][] = [
    ['title', 'title', 'dcterms:title', 'error'],
    ['description', 'description', 'dcterms:description', 'error'],
    ['license', 'license', 'dcterms:license', 'error'],
    ['creators', 'creator', 'dcterms:creator', 'warning'],
    ['versionIRI', 'versionIRI', 'owl:versionIRI', 'warning'],
    ['versionInfo', 'versionInfo', 'owl:versionInfo', 'warning'],
    ['preferredPrefix', 'prefix', 'vann:preferredNamespacePrefix', 'warning'],
    ['preferredNamespace', 'namespace', 'vann:preferredNamespaceUri', 'warning'],
  ];
  if (!graph.ontologyIRI) {
    push('error', 'header-missing-ontology', 'no owl:Ontology header', undefined, LINT_REFERENCES.header);
  } else {
    for (const [field, code, prop, strictSev] of header) {
      const val = m[field];
      if (field === 'license' && m.licenseStatus) {
        push('warning', 'header-license-not-stated', `${m.licenseStatus === 'none' ? 'the ontology states no licence' : 'the ontology’s licence isn’t known'}, so nobody else can be sure that they may copy, change or build on it. Add one once whoever owns the ontology has agreed to it`, graph.ontologyIRI, LINT_REFERENCES.header);
        continue;
      }
      if (val === undefined || (Array.isArray(val) && !val.length)) {
        push(sev(strictSev, 'warning'), `header-missing-${code}`, `ontology header has no ${prop}`, graph.ontologyIRI, LINT_REFERENCES.header);
      }
    }
  }

  const rank: Record<IssueSeverity, number> = { error: 0, warning: 1, info: 2 };
  return issues.sort((a, b) => rank[a.severity] - rank[b.severity] || a.code.localeCompare(b.code) || (a.iri ?? '').localeCompare(b.iri ?? ''));
}

/* ------------------------------------------------------------------------ */

/** Where a property that takes links or text, or a rule about one, names the terms it uses. */
const EITHER_USES = new Set([RANGE_INCLUDES, NS.sh + 'path', NS.sh + 'class', NS.sh + 'datatype']);

/** The named subject an (possibly nested blank) node belongs to. */
function rootSubject(graph: OntologyGraph, t: Term, depth = 0): string | undefined {
  if (t.termType === 'NamedNode') return t.value;
  if (depth > 20) return undefined;
  const parent = graph.store.getQuads(null, null, t, null).find((q) => q.predicate.value !== ANNOTATED_TARGET);
  return parent ? rootSubject(graph, parent.subject as Term, depth + 1) : undefined;
}

/** Named classes in owl:intersectionOf of an equivalent-class definition (the logical genus). */
function namedConjuncts(graph: OntologyGraph, k: ClassView): string[] {
  const out: string[] = [];
  for (const e of objects(graph.store, k.iri, P.equivalentClass)) {
    if (e.termType !== 'BlankNode') continue;
    for (const head of objects(graph.store, e, NS.owl + 'intersectionOf')) {
      for (const m of readList(graph.store, head) ?? []) if (m.termType === 'NamedNode') out.push(m.value);
    }
  }
  return out;
}

function findCycles(parents: Map<string, string[]>): string[][] {
  const cycles: string[][] = [];
  const seenKey = new Set<string>();
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const dfs = (n: string) => {
    state.set(n, 1);
    stack.push(n);
    for (const p of parents.get(n) ?? []) {
      if (state.get(p) === 1) {
        const cyc = stack.slice(stack.indexOf(p));
        const key = [...cyc].sort().join(' ');
        if (!seenKey.has(key)) {
          seenKey.add(key);
          // rotate so the smallest IRI comes first (deterministic)
          const i = cyc.indexOf([...cyc].sort()[0]);
          cycles.push([...cyc.slice(i), ...cyc.slice(0, i)]);
        }
      } else if (!state.get(p)) dfs(p);
    }
    stack.pop();
    state.set(n, 2);
  };
  for (const n of [...parents.keys()].sort()) if (!state.get(n)) dfs(n);
  return cycles;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const splitCamel = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
const pluralise = (s: string) => (s.endsWith('y') ? s.slice(0, -1) + 'ies' : s + 's');

