/**
 * LinkML export/import.
 *
 * Mapping (OWL → LinkML):
 *  - owl:Class → class (class_uri; is_a = first named superclass in the ontology,
 *    other superclasses as an annotation; external superclasses as broad_mappings)
 *  - skos:definition → description; rdfs:label → title; skos:altLabel → aliases
 *  - object/datatype properties → slots (slot_uri, range = class name or LinkML type,
 *    domain, inverse, is_a); properties whose domain includes a class are listed in its `slots`
 *  - `some` / min ≥ 1 / exactly ≥ 1 restrictions → slot_usage required: true;
 *    max 1 / exactly 1 / functional → multivalued: false; `only` → slot_usage range
 *  - a must with a message of its own, or that asks for a web address → also in full in the `owl_rules` annotation;
 *  - advice → `recommended: true` where it says a value should be there, and in full in the `owl_advice` annotation;
 *    a profile → the schema's `owl_profile` annotation; no licence, or one nobody knows → `owl_license_status`
 *  - `only` with a set of codes → slot_usage enum_range, an enum of just those codes
 *  - classes equivalent to owl:oneOf → enums
 *  - datatypes listing their values → enums; datatypes with bounds, lengths or a pattern → types
 *    (what LinkML has no slot for goes in the `owl_facets` annotation, so importing gives the same datatype)
 *  - a property that takes links or text → `any_of` its kinds (a link to anything is `uriorcurie`), and its kinds in the
 *    `owl_either` annotation; the rules about it are in full in `owl_rules`
 *  - owl:deprecated → deprecated (history note text)
 */
import { fieldRuleCodes, fieldRuleProperties, ownFieldProperties, fieldRuleTypes, orderOf } from './fieldRules.js';
import { checkedFieldRule, findFieldRules, placeFieldRule } from './fieldRuleEdits.js';
import { graphRuleWords, valueDatatype } from './fieldRuleGraph.js';
import { fieldRulesNote, linkmlRules } from './fieldRuleLinkml.js';
import YAML from 'yaml';
import type { Term } from 'n3';
import type { ChangeOp, ClassView, DatatypeDefinition, DatatypeFacets, DatatypeView, FieldRule, PropertyView, Restriction } from './types.js';
import { TEXT_ANNOTATIONS } from './termRules.js';
import { derives } from './xsdTypes.js';
import { NS, RDF_TYPE, compactIRI, expandIRI, humanize, isBuiltinDatatype, localName } from './ns.js';
import { blankNode, langLit, literal, nn, objects, readList, removeAxiom, typedLit, writeList } from './rdf.js';
import { inCodeOrder, isOrdered } from './codeSort.js';
import { ORDERED, markOrdered, orderProblems, orderedProperties } from './orderedLists.js';
import { DATATYPE_FACETS, OntologyGraph, P, T, declareAnnotationProperties } from './graph.js';
import { isLicenseStatus } from './licence.js';
import { applyChangeOps, setMetadata, writeDatatype, writeRestriction } from './changes.js';
import { ANY_LINK, ANY_TEXT, declareEitherVocabulary, writeEitherRule } from './eitherRules.js';
import { setValueKinds } from './propertyKind.js';
import { setProfile } from './profile.js';

const XSD_TO_LINKML: Record<string, string> = {
  string: 'string', normalizedString: 'string', token: 'string', language: 'string',
  integer: 'integer', int: 'integer', long: 'integer', short: 'integer', byte: 'integer',
  nonNegativeInteger: 'integer', positiveInteger: 'integer', nonPositiveInteger: 'integer', negativeInteger: 'integer',
  unsignedInt: 'integer', unsignedLong: 'integer', unsignedShort: 'integer', unsignedByte: 'integer',
  decimal: 'decimal', boolean: 'boolean', date: 'date', dateTime: 'datetime', dateTimeStamp: 'datetime', time: 'time',
  anyURI: 'uri', float: 'float', double: 'double',
};
const LINKML_TO_XSD: Record<string, string> = {
  string: 'string', integer: 'integer', decimal: 'decimal', boolean: 'boolean', date: 'date', datetime: 'dateTime',
  time: 'time', uri: 'anyURI', uriorcurie: 'anyURI', float: 'float', double: 'double', ncname: 'string',
};
const MIN_VALUE: Record<string, number> = { nonNegativeInteger: 0, positiveInteger: 1, unsignedInt: 0, unsignedLong: 0, unsignedShort: 0, unsignedByte: 0 };
const MAPPING_KEYS: Record<string, string> = {
  [NS.skos + 'exactMatch']: 'exact_mappings', [NS.skos + 'closeMatch']: 'close_mappings', [NS.skos + 'broadMatch']: 'broad_mappings',
  [NS.skos + 'narrowMatch']: 'narrow_mappings', [NS.skos + 'relatedMatch']: 'related_mappings', [NS.rdfs + 'seeAlso']: 'see_also',
};

type Obj = Record<string, unknown>;

function builtinRange(iri: string): { range: string; minimum_value?: number } {
  const ln = iri.startsWith(NS.xsd) ? iri.slice(NS.xsd.length) : 'string';
  return { range: XSD_TO_LINKML[ln] ?? 'string', ...(MIN_VALUE[ln] !== undefined ? { minimum_value: MIN_VALUE[ln] } : {}) };
}

export function toLinkML(graph: OntologyGraph): string {
  const v = graph.view();
  const m = v.metadata;
  const ns = graph.namespace;
  const s = graph.store;
  const usedPrefixes = new Set<string>();
  const curie = (iri: string) => {
    const c = compactIRI(iri, graph.prefixes);
    if (c !== iri) usedPrefixes.add(c.slice(0, c.indexOf(':')));
    return c;
  };
  const isLocal = (iri: string) => !!ns && iri.startsWith(ns);
  const pref = m.preferredPrefix ?? (Object.entries(graph.prefixes).find(([, n]) => n === ns)?.[0] || 'ont');

  const localClasses = v.classes.filter((k) => isLocal(k.iri) || k.restrictions.length || k.fieldRules);
  const knownClass = new Set(localClasses.map((k) => k.iri));
  /** Element names. This ontology's terms keep theirs; another vocabulary's term takes its prefix when the name is taken. */
  const naming = (style: (local: string) => string) => {
    const given = new Map<string, string>();
    const taken = new Set<string>();
    return (iri: string): string => {
      const known = given.get(iri);
      if (known) return known;
      const base = style(localName(iri));
      const prefix = compactIRI(iri, graph.prefixes).match(/^([A-Za-z][\w-]*):/)?.[1];
      let n = base;
      if (taken.has(n) && !isLocal(iri) && prefix) n = style(`${prefix}-${localName(iri)}`).replace(/-/g, '_');
      for (let i = 2; taken.has(n); i++) n = `${base}_${i}`;
      taken.add(n);
      given.set(iri, n);
      return n;
    };
  };
  const name = naming((s) => s);
  for (const t of [...v.classes, ...v.conceptSchemes, ...(v.datatypes ?? [])]) if (isLocal(t.iri)) name(t.iri);
  // LinkML convention: slots are snake_case; slot_uri keeps the OWL IRI.
  const slotName = naming(snakeCase);
  const allProps = [...v.objectProperties, ...v.datatypeProperties, ...(v.eitherProperties ?? [])];
  for (const p of allProps) if (isLocal(p.iri)) slotName(p.iri);

  // Enumerations: classes defined as owl:oneOf.
  const schemes = new Set(v.conceptSchemes.filter((t) => isLocal(t.iri)).map((t) => t.iri));
  const enumMembers = new Map<string, string[]>();
  for (const k of v.classes) {
    for (const e of objects(s, k.iri, P.equivalentClass)) {
      const head = e.termType === 'BlankNode' ? objects(s, e, NS.owl + 'oneOf')[0] : undefined;
      if (head) enumMembers.set(k.iri, (readList(s, head) ?? []).map((t) => t.value));
    }
  }

  // External classes referenced as ranges get stub classes so the schema stays closed.
  const stubs = new Map<string, Obj>();
  const localDatatypes = new Map((v.datatypes ?? []).filter((d) => isLocal(d.iri) && d.base).map((d) => [d.iri, d]));
  const rangeOf = (iri: string): { range?: string; minimum_value?: number } => {
    if (isBuiltinDatatype(iri)) return builtinRange(iri);
    if (knownClass.has(iri) || localDatatypes.has(iri)) return { range: name(iri) };
    if (!stubs.has(iri)) stubs.set(iri, { class_uri: curie(iri), description: `External class ${curie(iri)} (referenced, not defined here).` });
    return { range: name(iri) };
  };

  const props = allProps.filter((p) => isLocal(p.iri));
  // Properties and classes of other vocabularies come in where a restriction uses them, or the restriction would be lost.
  const restricted = new Set([...v.classes].flatMap((k) => [...k.restrictions.flatMap((r) => [r.property, ...(r.oneOf ?? [])]), ...(k.fieldRules ?? []).flatMap(fieldRuleProperties)]));
  props.push(...allProps.filter((p) => !isLocal(p.iri) && restricted.has(p.iri)));
  // rdfs:label and rdfs:comment are never declared, but a rule about them needs a slot.
  const declared = new Set(props.map((p) => p.iri));
  for (const iri of TEXT_ANNOTATIONS) if (restricted.has(iri) && !declared.has(iri)) props.push({ iri, kind: 'datatypeProperty', domain: [], range: [NS.xsd + 'string'], superProperties: [], characteristics: [] });
  const propByIri = new Map(props.map((p) => [p.iri, p]));
  const domainOf = (p: PropertyView): string[] => {
    const out = [...p.domain];
    for (const d of objects(s, p.iri, P.domain)) {
      if (d.termType !== 'BlankNode') continue;
      for (const head of objects(s, d, NS.owl + 'unionOf')) for (const mm of readList(s, head) ?? []) out.push(mm.value);
    }
    return out;
  };

  /** One kind of value as LinkML has it: a class, an enum of codes or a type. A link to anything is an address, and any text a string. */
  const kindRange = (iri: string): Obj => ({ range: iri === ANY_LINK ? 'uriorcurie' : iri === ANY_TEXT ? 'string' : schemes.has(iri) ? name(iri) : graph.term(iri)?.kind === 'conceptScheme' ? 'uriorcurie' : rangeOf(iri).range });
  const kindRanges = (kinds: string[]): Obj => {
    const each = [...new Map(kinds.map(kindRange).map((x) => [x.range, x])).values()];
    return each.length === 1 ? each[0] : { any_of: each };
  };

  const mappingsOf = (t: { mappings?: Record<string, string[]> }): Obj => {
    const out: Obj = {};
    for (const [p, vals] of Object.entries(t.mappings ?? {})) if (MAPPING_KEYS[p]) out[MAPPING_KEYS[p]] = vals.map(curie);
    return out;
  };
  const common = (t: ClassView | PropertyView | DatatypeView): Obj => clean({
    title: t.label,
    description: t.definition,
    aliases: t.altLabels?.length ? t.altLabels : undefined,
    comments: t.comment ? [t.comment] : undefined,
    examples: t.examples?.length ? t.examples.map((e) => ({ value: e })) : undefined,
    deprecated: t.deprecated ? (objects(s, t.iri, P.historyNote)[0]?.value ?? 'deprecated') : undefined,
    deprecated_element_has_exact_replacement: t.replacedBy ? curie(t.replacedBy) : undefined,
    ...mappingsOf(t),
  });

  /** Codes as LinkML permissible values, keyed by notation or name. */
  const codes = new Map(v.concepts.map((code) => [code.iri, code]));
  const permissible = (iris: string[]): Obj => {
    const out: Obj = {};
    const placed = iris.map((iri) => ({ iri, order: codes.get(iri)?.order }));
    const ordered = isOrdered(placed);
    for (const { iri, order } of inCodeOrder(placed)) {
      const code = codes.get(iri);
      const base = code?.notation ?? name(iri);
      let key = base;
      for (let suffix = 2; key in out; suffix++) key = `${base}-${suffix}`;
      out[key] = clean({ meaning: iri, description: code ? code.definition : graph.term(iri)?.label, rank: ordered && Number.isInteger(order) ? order : undefined });
    }
    return out;
  };

  const words = graphRuleWords(graph);
  const classes: Obj = {};
  for (const k of localClasses) {
    if (enumMembers.has(k.iri)) continue;
    const local = k.superClasses.filter((sc) => knownClass.has(sc) && !enumMembers.has(sc));
    const external = k.superClasses.filter((sc) => !knownClass.has(sc));
    const slots = new Set<string>();
    for (const p of props) if (domainOf(p).includes(k.iri)) slots.add(slotName(p.iri));
    const usage: Record<string, Obj> = {};
    /** Whether a rule counts codes, among whatever else the property has. */
    const counts = (r: Restriction) => r.kind !== 'only' && r.kind !== 'value' && (!!r.oneOf || graph.term(r.filler ?? '')?.kind === 'conceptScheme');
    for (const r of k.restrictions) {
      const p = propByIri.get(r.property);
      if (!p) continue;
      const sn = slotName(p.iri);
      slots.add(sn);
      const u = (usage[sn] ??= {});
      const n = r.cardinality ?? 0;
      if (r.strength) {
        if (r.strength === 'should' && (r.kind === 'some' || ((r.kind === 'min' || r.kind === 'exactly') && n >= 1))) u.recommended = true;
        continue;
      }
      if (r.kind === 'some' || ((r.kind === 'min' || r.kind === 'exactly') && n >= 1)) u.required = true;
      // How many there can be of one kind, among others, is only said in full.
      if ((r.kind === 'max' || r.kind === 'exactly') && n <= 1 && !p.ordered && !(p.kind === 'eitherProperty' && r.filler) && !counts(r)) u.multivalued = false;
      if (counts(r)) {
        // LinkML can say that one of the values is such a code. How many are is only in the rule in full.
        if (r.kind === 'some' || (r.kind !== 'max' && n >= 1)) {
          const one = { has_member: r.oneOf ? { enum_range: { permissible_values: permissible(r.oneOf) } } : kindRange(r.filler!) };
          if (u.has_member) u.all_of = [...((u.all_of as Obj[] | undefined) ?? []), one];
          else Object.assign(u, one);
        }
        continue;
      }
      if (p.kind === 'eitherProperty') {
        if (r.kind === 'only' && !r.oneOf) {
          const only = kindRanges(r.anyOf ?? [r.filler!]);
          if (u.range || u.any_of) u.all_of = [...((u.all_of as Obj[] | undefined) ?? []), only];
          else Object.assign(u, only);
        }
      } else if (r.kind === 'only' && r.filler && (schemes.has(r.filler) || graph.term(r.filler)?.kind !== 'conceptScheme') && !(r.nodeKind && r.filler === T.Thing)) u.range = schemes.has(r.filler) ? name(r.filler) : rangeOf(r.filler).range;
      if (p.kind !== 'eitherProperty' && (r.kind === 'some' || r.kind === 'min' || r.kind === 'exactly') && r.filler && r.filler !== p.range[0] && !isBuiltinDatatype(r.filler)) {
        u.range = rangeOf(r.filler).range;
      }
      if (r.oneOf) {
        const only = { enum_range: { permissible_values: permissible(r.oneOf) } };
        // Every rule holds: a second set of codes narrows the first.
        if (u.enum_range) u.all_of = [...((u.all_of as Obj[] | undefined) ?? []), only];
        else Object.assign(u, only);
      }
      if (r.kind === 'value') {
        const whole = r.datatype && derives(r.datatype, NS.xsd + 'integer') && Number.isSafeInteger(Number(r.literal));
        Object.assign(u, whole ? { equals_number: Number(r.literal) } : { equals_string: r.literal ?? curie(r.filler!) });
      }
    }
    const annotations: Obj = {};
    const advice = k.restrictions.filter((r) => r.strength && (r.oneOf || !r.fillerExpression));
    const inFull = (rules: Restriction[]) => JSON.stringify(rules.map(({ fillerExpression: _, ...r }) => ({ ...r, property: curie(r.property), ...(r.oneOf && { oneOf: r.oneOf.map(curie) }), ...(r.anyOf && { anyOf: r.anyOf.map(curie) }), ...(r.filler && { filler: curie(r.filler) }) })));
    if (advice.length) annotations.owl_advice = inFull(advice);
    const noted = k.restrictions.filter((r) => !r.strength && (r.oneOf || !r.fillerExpression) && (r.messages || r.nodeKind || r.kind === 'value' || k.restrictions.some((x) => !x.strength && x.property === r.property && counts(x)) || propByIri.get(r.property)?.kind === 'eitherProperty' || propByIri.get(r.property)?.ordered));
    if (noted.length) annotations.owl_rules = inFull(noted);
    for (const p of (k.fieldRules ?? []).flatMap(ownFieldProperties)) if (propByIri.has(p)) slots.add(slotName(p));
    for (const t of (k.fieldRules ?? []).flatMap(fieldRuleTypes)) rangeOf(t);
    if (k.fieldRules) annotations.owl_field_rules = fieldRulesNote(k.fieldRules, curie);
    const rules = linkmlRules(k.fieldRules ?? [], {
      slot: slotName,
      many: (p) => { const has = propByIri.get(p); return (has?.kind === 'objectProperty' || has?.kind === 'eitherProperty' || !!has?.ordered) && !has.characteristics.includes('functional') && usage[slotName(p)]?.multivalued !== false; },
      code: (iri) => codes.get(iri)?.notation ?? name(iri),
    }, words);
    if (local.length > 1) annotations.additional_superclasses = local.slice(1).map(curie).join(' ');
    if (k.superClassExpressions?.length || k.equivalentExpressions?.length) {
      annotations.owl_axioms = [...(k.equivalentExpressions ?? []).map((e) => `EquivalentTo: ${e}`), ...(k.superClassExpressions ?? []).map((e) => `SubClassOf: ${e}`)].join('; ');
    }
    if (k.disjointWith.length) annotations.disjoint_with = k.disjointWith.map(curie).join(' ');
    const external_m = external.length ? { broad_mappings: [...((mappingsOf(k).broad_mappings as string[]) ?? []), ...external.map(curie)] } : {};
    classes[name(k.iri)] = clean({
      class_uri: curie(k.iri),
      ...common(k),
      ...external_m,
      is_a: local[0] ? name(local[0]) : undefined,
      slots: slots.size ? [...slots].sort() : undefined,
      slot_usage: Object.keys(usage).length ? sortObj(usage) : undefined,
      rules: rules.length ? rules : undefined,
      annotations: Object.keys(annotations).length ? annotations : undefined,
    });
  }

  const slots: Obj = {};
  for (const p of props) {
    const functional = p.characteristics.includes('functional');
    const range = p.codeList ? (schemes.has(p.codeList) ? { range: name(p.codeList) } : {}) : p.range.length === 1 ? rangeOf(p.range[0]) : {};
    const anyOf = (p.rangeExpressions ?? []).length || p.range.length > 1
      ? (() => {
          const members: string[] = [];
          for (const r of objects(s, p.iri, P.range)) {
            if (r.termType === 'NamedNode') members.push(r.value);
            else for (const head of objects(s, r, NS.owl + 'unionOf')) for (const mm of readList(s, head) ?? []) members.push(mm.value);
          }
          return members.length ? members.map((mm) => ({ range: rangeOf(mm).range })) : undefined;
        })()
      : undefined;
    const dom = domainOf(p).filter((d) => knownClass.has(d));
    slots[slotName(p.iri)] = clean({
      slot_uri: curie(p.iri),
      ...common(p),
      ...(p.kind === 'eitherProperty' ? kindRanges(p.range) : { ...range, any_of: anyOf }),
      domain: dom.length === 1 ? name(dom[0]) : undefined,
      multivalued: functional ? false : p.kind === 'objectProperty' || p.kind === 'eitherProperty' || p.ordered ? true : undefined,
      list_elements_ordered: p.ordered,
      inverse: p.inverseOf && propByIri.has(p.inverseOf) ? slotName(p.inverseOf) : undefined,
      is_a: p.superProperties.find((sp) => propByIri.has(sp)) ? slotName(p.superProperties.find((sp) => propByIri.has(sp))!) : undefined,
      annotations: p.kind === 'eitherProperty' ? { owl_either: p.range.map(curie).join(' '), ...(dom.length !== 1 && { owl_domain: p.domain.map(curie).join(' ') }) } : undefined,
    });
  }

  const enums: Obj = {};
  for (const scheme of v.conceptSchemes.filter((t) => isLocal(t.iri))) {
    enums[name(scheme.iri)] = clean({
      enum_uri: curie(scheme.iri), description: scheme.definition,
      permissible_values: permissible(v.concepts.filter((c) => c.inScheme.includes(scheme.iri)).map((c) => c.iri)),
    });
  }
  for (const [iri, members] of enumMembers) {
    const k = v.classes.find((c) => c.iri === iri)!;
    enums[name(iri)] = clean({
      enum_uri: curie(iri),
      description: k.definition,
      permissible_values: Object.fromEntries(members.map((mm) => [name(mm), clean({ meaning: curie(mm), description: graph.term(mm)?.label })])),
    });
  }
  const types: Obj = {};
  for (const d of localDatatypes.values()) {
    const base = builtinRange(d.base!);
    if (d.values) {
      enums[name(d.iri)] = clean({
        enum_uri: curie(d.iri),
        ...common(d),
        permissible_values: Object.fromEntries(d.values.map((value) => [value, {}])),
        annotations: { owl_datatype: curie(d.base!) },
      });
      continue;
    }
    const f = d.facets ?? {};
    const number = (x?: string) => (x !== undefined && /^-?(0|[1-9]\d*)(\.\d*[1-9])?$/.test(x) && String(Number(x)) === x ? Number(x) : undefined);
    types[name(d.iri)] = clean({
      uri: curie(d.iri),
      ...common(d),
      typeof: base.range,
      pattern: f.pattern === undefined ? undefined : `^(?:${f.pattern})$`,
      minimum_value: number(f.minInclusive) ?? base.minimum_value,
      maximum_value: number(f.maxInclusive),
      annotations: { owl_datatype: curie(d.base!), ...(Object.keys(f).length ? { owl_facets: JSON.stringify(f) } : {}) },
    });
  }
  for (const [iri, stub] of stubs) if (!classes[name(iri)]) classes[name(iri)] = stub;

  const prefixes: Record<string, string> = { linkml: 'https://w3id.org/linkml/', [pref]: ns };
  for (const p of [...usedPrefixes].sort()) if (graph.prefixes[p] && !prefixes[p]) prefixes[p] = graph.prefixes[p];
  const schema = clean({
    id: m.iri,
    name: sanitizeName(m.preferredPrefix ?? localName(m.iri) ?? 'ontology'),
    title: m.title,
    description: m.description,
    license: m.license,
    version: m.versionInfo,
    prefixes,
    default_prefix: pref,
    default_range: 'string',
    annotations: m.profile || m.licenseStatus ? clean({ owl_profile: m.profile ? true : undefined, owl_license_status: m.licenseStatus }) : undefined,
    imports: ['linkml:types'],
    classes: sortObj(classes),
    slots: sortObj(slots),
    enums: Object.keys(enums).length ? sortObj(enums) : undefined,
    types: Object.keys(types).length ? sortObj(types) : undefined,
  });
  // In full each time: past a hundred aliases (&a1), readers refuse the file as an attack, this one's own among them.
  return YAML.stringify(schema, { lineWidth: 0, aliasDuplicateObjects: false });
}

/* ------------------------------------------------------------------------ */

/** The rules Concord wrote on a class, in full. */
function rulesIn<R = Restriction>(key: string, note: string, cls: string): R[] {
  try {
    const rules: unknown = JSON.parse(note);
    if (Array.isArray(rules)) return rules as R[];
  } catch { /* reported below */ }
  throw new Error(`The ${key} annotation of ${cls} isn't a JSON list of rules`);
}

/** Imports the OWL-expressible subset of a LinkML schema. */
export async function fromLinkML(yamlText: string): Promise<OntologyGraph> {
  const doc = YAML.parse(yamlText) as Obj;
  const rawPrefixes = (doc.prefixes ?? {}) as Record<string, string | { prefix_reference: string }>;
  const prefixes: Record<string, string> = {};
  for (const [p, val] of Object.entries(rawPrefixes)) prefixes[p] = typeof val === 'string' ? val : val.prefix_reference;
  const id = String(doc.id ?? 'https://example.org/linkml-import');
  const defaultPrefix = String(doc.default_prefix ?? doc.name ?? 'ont');
  const ns = prefixes[defaultPrefix] ?? (/[#/]$/.test(id) ? id : id + '#');
  prefixes[defaultPrefix] = ns;
  const g = OntologyGraph.empty({
    iri: id, namespace: ns, prefix: defaultPrefix, title: String(doc.title ?? doc.name ?? 'Imported LinkML schema'),
    description: doc.description ? String(doc.description) : undefined, license: doc.license ? String(doc.license) : undefined,
  });
  for (const [p, val] of Object.entries(prefixes)) if (!(p in g.prefixes)) g.prefixes[p] = val;
  const s = g.store;
  const add = (subj: Term | string, p: string, o: Term) => s.addQuad((typeof subj === 'string' ? nn(subj) : subj) as any, nn(p), o as any);
  if (doc.version) {
    for (const q of s.getQuads(nn(id), nn(NS.owl + 'versionInfo'), null, null)) s.removeQuad(q);
    for (const q of s.getQuads(nn(id), nn(NS.owl + 'versionIRI'), null, null)) s.removeQuad(q);
    add(id, NS.owl + 'versionInfo', literal(String(doc.version)));
    add(id, NS.owl + 'versionIRI', nn(`${id.replace(/[#/]$/, '')}/${doc.version}`));
  }
  const ex = (c: string) => expandIRI(c, prefixes);
  const classes = (doc.classes ?? {}) as Record<string, Obj>;
  const slots = (doc.slots ?? {}) as Record<string, Obj>;
  const enums = (doc.enums ?? {}) as Record<string, Obj>;
  const classIri = (n: string) => (classes[n]?.class_uri ? ex(String(classes[n].class_uri)) : enums[n]?.enum_uri ? ex(String(enums[n].enum_uri)) : ns + n);
  const slotIri = (n: string) => (slots[n]?.slot_uri ? ex(String(slots[n].slot_uri)) : ns + n.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase()));
  const types = (doc.types ?? {}) as Record<string, Obj>;
  const annotationOf = (el: Obj | undefined, key: string): string | undefined => {
    const a = (el?.annotations as Obj | undefined)?.[key];
    return a === undefined || a === null ? undefined : String(typeof a === 'object' ? (a as Obj).value : a);
  };
  // An enum Concord wrote for a datatype says so; any other enum is a class of individuals.
  const isDatatypeEnum = (n: string) => n in enums && !!annotationOf(enums[n], 'owl_datatype');
  const isClassRange = (r?: string) => !!r && (r in classes || (r in enums && !isDatatypeEnum(r)));
  /** The XSD datatype a type comes down to, following `typeof`. */
  const baseOf = (n: string, seen = new Set<string>()): string => {
    const t = types[n];
    if (!t || seen.has(n)) return NS.xsd + (LINKML_TO_XSD[n] ?? 'string');
    const own = annotationOf(t, 'owl_datatype');
    if (own && isBuiltinDatatype(ex(own))) return ex(own);
    return t.typeof ? baseOf(String(t.typeof), new Set([...seen, n])) : t.uri && isBuiltinDatatype(ex(String(t.uri))) ? ex(String(t.uri)) : NS.xsd + 'string';
  };
  const typeDefinitions = new Map<string, DatatypeDefinition>();
  for (const [n, t] of Object.entries(types)) {
    const d = datatypeOf(t, baseOf(n), annotationOf(t, 'owl_facets'));
    if (d) typeDefinitions.set(n, d);
  }
  const typeIri = (n: string) => { const uri = types[n]?.uri ? ex(String(types[n].uri)) : undefined; return uri && !isBuiltinDatatype(uri) ? uri : ns + n; };
  const xsdOf = (r?: string) => (r && isDatatypeEnum(r) ? classIri(r) : r && typeDefinitions.has(r) ? typeIri(r) : baseOf(r ?? 'string'));

  const annotate = (iri: string, el: Obj, nm: string) => {
    add(iri, P.label, langLit(String(el.title ?? humanize(nm))));
    if (el.description) add(iri, P.definition, langLit(String(el.description)));
    for (const a of (el.aliases as string[] | undefined) ?? []) add(iri, P.altLabel, langLit(a));
    for (const c of (el.comments as string[] | undefined) ?? []) add(iri, P.comment, langLit(c));
    if (iri.startsWith(ns)) add(iri, P.isDefinedBy, nn(id));
    if (el.deprecated) {
      add(iri, P.deprecated, typedLit('true', NS.xsd + 'boolean'));
      add(iri, P.historyNote, langLit(String(el.deprecated)));
    }
    for (const [pIri, key] of Object.entries(MAPPING_KEYS)) for (const t of (el[key] as string[] | undefined) ?? []) add(iri, pIri, nn(ex(t)));
  };

  // A property with no range of its own is an object property if a rule written in full names a class or an individual, follows it to another record, or asks for a web address.
  const notesIn = (key: string) => Object.entries(classes).flatMap(([cn, c]) => { const note = annotationOf(c, key); return note ? [{ cn, rules: rulesIn(key, note, cn) }] : []; });
  const adviceNotes = notesIn('owl_advice');
  const ruleNotes = notesIn('owl_rules');
  const fieldNotes = Object.entries(classes).flatMap(([cn, c]) => { const note = annotationOf(c, 'owl_field_rules'); return note ? [{ cn, rules: rulesIn<FieldRule>('owl_field_rules', note, cn) }] : []; });
  const isDatatype = (iri: string) => isBuiltinDatatype(iri) || [...typeDefinitions.keys()].some((n) => typeIri(n) === iri) || Object.keys(enums).some((n) => isDatatypeEnum(n) && classIri(n) === iri);
  /** The sets of codes a class's use of a slot is limited to, by the codes' names in the schema. */
  const codeSets = (u: Obj | undefined): [string, Obj | null][][] =>
    [u, ...((u?.all_of as Obj[] | undefined) ?? [])].flatMap((x) => {
      const values = (x?.enum_range as Obj | undefined)?.permissible_values as Record<string, Obj | null> | undefined;
      return values && typeof values === 'object' && Object.keys(values).length ? [Object.entries(values)] : [];
    });
  const memberIri = (name: string, def: Obj | null) => (def?.meaning ? ex(String(def.meaning)) : ns + name.replace(/[^A-Za-z0-9-]/g, ''));
  const advisedLinks = new Set([
    ...fieldNotes.flatMap(({ rules }) => rules.flatMap((r) => (r?.kind === 'condition' ? [r.when, r.then].flatMap((t) => (t.values && !t.datatype ? [ex(t.property)] : [])) : []))),
    ...fieldNotes.flatMap(({ rules }) => rules.flatMap((r) => [...(r?.kind === 'linked' || r?.kind === 'compare' ? [r.link] : []), ...(r?.kind === 'linked' && !r.datatype ? [r.property] : [])].flatMap((p) => (typeof p === 'string' ? [ex(p)] : [])))),
    ...[...adviceNotes, ...ruleNotes].flatMap(({ rules }) => rules.filter((r) => r.nodeKind || r.oneOf || (r.filler && !isDatatype(ex(r.filler)))).map((r) => ex(r.property))),
    ...Object.values(classes).flatMap((c) => Object.entries((c.slot_usage ?? {}) as Record<string, Obj>).filter(([, u]) => codeSets(u).length).map(([sn]) => slotIri(sn))),
  ]);

  /** Slots whose values can be links or text: Concord's own note says which kinds, and any_of a class and a type comes to the same. */
  const eitherKinds = new Map<string, string[]>();
  for (const [sn, sl] of Object.entries(slots)) {
    const noted = annotationOf(sl, 'owl_either')?.split(/\s+/).filter(Boolean).map(ex);
    const ranges = ((sl.any_of as Obj[] | undefined) ?? []).map((a) => a.range as string | undefined);
    if (noted?.length) eitherKinds.set(slotIri(sn), noted);
    else if (ranges.some(isClassRange) && !ranges.every(isClassRange)) eitherKinds.set(slotIri(sn), ranges.map((r) => (isClassRange(r) ? classIri(r!) : xsdOf(r))));
  }
  const sameCodes = (codes: string[], have: string[] | undefined) => have?.length === new Set(codes).size && have.every((c) => codes.includes(c));
  /** Codes that a class's rule lists, with a label for any that no enum has. */
  const listed = new Map<string, string>();
  for (const code of [...adviceNotes, ...ruleNotes].flatMap(({ rules }) => rules.flatMap((r) => r.oneOf ?? []))) if (!isDatatype(ex(code))) listed.set(ex(code), localName(ex(code)));
  for (const code of fieldNotes.flatMap(({ rules }) => rules.flatMap(fieldRuleCodes))) listed.set(ex(code), localName(ex(code)));
  /** Rules that list datatypes, which are written as edits: they need an annotation too. */
  const ofDatatypes: { cn: string; rules: Restriction[] }[] = [];
  const slotUsers = new Map<string, Set<string>>();
  /** What classes say of those slots, for when the kinds and the codes are all there. */
  const eitherUses: { cls: string; property: string; u: Obj }[] = [];
  for (const [cn, c] of Object.entries(classes)) {
    // Stub classes for external terms are referenced, not defined.
    const iri = classIri(cn);
    add(iri, RDF_TYPE, nn(T.Class));
    if (!iri.startsWith(ns) && !c.slots && !c.slot_usage) continue;
    annotate(iri, c, cn);
    for (const parent of [c.is_a, ...((c.mixins as string[]) ?? [])].filter(Boolean) as string[]) add(iri, P.subClassOf, nn(classIri(parent)));
    for (const sn of (c.slots as string[] | undefined) ?? []) {
      if (!slotUsers.has(sn)) slotUsers.set(sn, new Set());
      slotUsers.get(sn)!.add(iri);
    }
    const usages = (c.slot_usage ?? {}) as Record<string, Obj>;
    for (const sn of new Set([...((c.slots as string[] | undefined) ?? []), ...Object.keys(usages)])) {
      const property = slotIri(sn);
      if (!TEXT_ANNOTATIONS.has(property)) continue;
      // Built-in annotations are never declared, so what the slot says becomes the class's own rules.
      const u: Obj = { ...slots[sn], ...usages[sn] };
      const rule = (r: Omit<Restriction, 'property'>) => add(iri, P.subClassOf, writeRestriction(g, { property, ...r }));
      if (u.range && !isClassRange(String(u.range))) rule({ kind: 'only', filler: xsdOf(String(u.range)) });
      if (u.required && u.multivalued === false) rule({ kind: 'exactly', cardinality: 1 });
      else if (u.required) rule({ kind: 'min', cardinality: 1 });
      else if (u.multivalued === false) rule({ kind: 'max', cardinality: 1 });
    }
    for (const [sn, u] of Object.entries(usages)) {
      if (TEXT_ANNOTATIONS.has(slotIri(sn))) continue;
      if (eitherKinds.has(slotIri(sn))) {
        eitherUses.push({ cls: iri, property: slotIri(sn), u });
        continue;
      }
      const slot = slots[sn] ?? {};
      for (const set of codeSets(u)) {
        const members = [...new Set(set.map(([name, def]) => memberIri(name, def)))].sort();
        if (members.every(isDatatype)) {
          const noted = ruleNotes.some((n) => n.cn === cn && n.rules.some((r) => ex(r.property) === slotIri(sn) && sameCodes((r.oneOf ?? []).map(ex), members)));
          if (!noted) ofDatatypes.push({ cn, rules: [{ property: slotIri(sn), kind: 'only', oneOf: members }] });
          continue;
        }
        for (const [name, def] of set) {
          const code = memberIri(name, def);
          listed.set(code, String(def?.description ?? name));
        }
        add(iri, P.subClassOf, writeRestriction(g, { property: slotIri(sn), kind: 'only', oneOf: members }));
      }
      const rangeName = (u.range ?? slot.range) as string | undefined;
      const filler = isClassRange(rangeName) ? classIri(rangeName!) : !rangeName && advisedLinks.has(slotIri(sn)) ? T.Thing : xsdOf(rangeName);
      if (u.required) g.store.addQuad(nn(iri), nn(P.subClassOf), writeRestriction(g, { property: slotIri(sn), kind: 'some', filler }) as any);
      if (u.multivalued === false && slot.multivalued !== false) {
        g.store.addQuad(nn(iri), nn(P.subClassOf), writeRestriction(g, { property: slotIri(sn), kind: 'max', cardinality: 1, filler }) as any);
      }
      if (u.range && u.range !== slot.range && !u.required) {
        g.store.addQuad(nn(iri), nn(P.subClassOf), writeRestriction(g, { property: slotIri(sn), kind: 'only', filler }) as any);
      }
    }
  }
  for (const [sn, sl] of Object.entries(slots)) {
    const iri = slotIri(sn);
    if (TEXT_ANNOTATIONS.has(iri)) continue;
    const kinds = eitherKinds.get(iri);
    if (kinds) {
      add(iri, RDF_TYPE, nn(T.AnnotationProperty));
      annotate(iri, sl, sn);
      const noted = annotationOf(sl, 'owl_domain')?.split(/\s+/).filter(Boolean).map(ex);
      const domain = noted ?? (sl.domain ? [classIri(String(sl.domain))] : [...(slotUsers.get(sn) ?? [])].sort());
      for (const d of domain) add(iri, P.domain, nn(d));
      if (sl.required || sl.multivalued === false) for (const d of domain) eitherUses.push({ cls: d, property: iri, u: { required: sl.required, multivalued: sl.multivalued } });
      continue;
    }
    const ranges = sl.any_of ? (sl.any_of as Obj[]).map((a) => a.range as string) : [sl.range as string | undefined];
    const isLink = !sl.any_of && !sl.range && advisedLinks.has(iri);
    const isObj = isLink || ranges.some(isClassRange);
    add(iri, RDF_TYPE, nn(isObj ? T.ObjectProperty : T.DatatypeProperty));
    annotate(iri, sl, sn);
    if (sl.multivalued === false) add(iri, RDF_TYPE, nn(NS.owl + 'FunctionalProperty'));
    const rangeTerms = isLink ? [] : ranges.map((r) => nn(isObj ? classIri(r!) : xsdOf(r)));
    if (rangeTerms.length === 1) add(iri, P.range, rangeTerms[0]);
    else if (rangeTerms.length > 1) {
      const u = blankNode();
      add(u, RDF_TYPE, nn(isObj ? T.Class : T.Datatype));
      add(u, NS.owl + 'unionOf', writeList(s, rangeTerms));
      add(iri, P.range, u);
    }
    const domains = sl.domain ? [classIri(String(sl.domain))] : [...(slotUsers.get(sn) ?? [])].sort();
    if (domains.length === 1) add(iri, P.domain, nn(domains[0]));
    else if (domains.length > 1) {
      const u = blankNode();
      add(u, RDF_TYPE, nn(T.Class));
      add(u, NS.owl + 'unionOf', writeList(s, domains.map(nn)));
      add(iri, P.domain, u);
    }
    if (sl.inverse) add(iri, P.inverseOf, nn(slotIri(String(sl.inverse))));
    if (sl.is_a) add(iri, P.subPropertyOf, nn(slotIri(String(sl.is_a))));
    if (sl.required && sl.domain) g.store.addQuad(nn(classIri(String(sl.domain))), nn(P.subClassOf), writeRestriction(g, { property: iri, kind: 'some', filler: rangeTerms[0]?.value ?? NS.owl + 'Thing' }) as any);
  }
  for (const [tn, d] of typeDefinitions) {
    const iri = typeIri(tn);
    add(iri, RDF_TYPE, nn(T.Datatype));
    annotate(iri, types[tn], tn);
    add(iri, P.equivalentClass, writeDatatype(g, d));
  }
  for (const [en, e] of Object.entries(enums)) {
    const iri = classIri(en);
    if (isDatatypeEnum(en)) {
      const base = ex(annotationOf(e, 'owl_datatype')!);
      const values = Object.keys((e.permissible_values ?? {}) as Obj);
      add(iri, RDF_TYPE, nn(T.Datatype));
      annotate(iri, e, en);
      if (values.length) add(iri, P.equivalentClass, writeDatatype(g, { base: isBuiltinDatatype(base) ? base : NS.xsd + 'string', values }));
      continue;
    }
    add(iri, RDF_TYPE, nn(T.Class));
    annotate(iri, e, en);
    const members: Term[] = [];
    for (const [pv, pvDef] of Object.entries((e.permissible_values ?? {}) as Record<string, Obj | null>)) {
      const mIri = memberIri(pv, pvDef);
      add(mIri, RDF_TYPE, nn(T.NamedIndividual));
      add(mIri, RDF_TYPE, nn(iri));
      add(mIri, P.label, langLit(String(pvDef?.description ?? pv)));
      members.push(nn(mIri));
    }
    if (members.length) {
      const one = blankNode();
      add(one, RDF_TYPE, nn(T.Class));
      add(one, NS.owl + 'oneOf', writeList(s, members));
      add(iri, P.equivalentClass, one);
    }
  }
  for (const [code, label] of listed) {
    if (g.isDeclared(code)) continue;
    add(code, RDF_TYPE, nn(T.NamedIndividual));
    add(code, P.label, langLit(label));
  }
  declareAnnotationProperties(s, [P.definition, P.altLabel, P.historyNote, ...Object.keys(MAPPING_KEYS).filter((k) => k.startsWith(NS.skos))]);
  // Advice in full where Concord wrote it; a plain `recommended` is "should have at least one".
  const advice = Object.entries(classes).flatMap(([cn, c]) => {
    const note = adviceNotes.find((n) => n.cn === cn);
    const recommended = Object.entries((c.slot_usage ?? {}) as Record<string, Obj>).filter(([, u]) => u?.recommended).map(([sn]): Restriction => ({ property: slotIri(sn), kind: 'min', cardinality: 1, strength: 'should' }));
    return (note?.rules ?? recommended).map((restriction): ChangeOp => ({ op: 'addRestriction', classIri: classIri(cn), restriction }));
  });
  for (const [iri, kinds] of eitherKinds) setValueKinds(g, iri, kinds);
  for (const { cls, property, u } of eitherUses) {
    // The rules in full, where Concord wrote them, are read below.
    if (ruleNotes.some(({ cn, rules }) => classIri(cn) === cls && rules.some((r) => ex(r.property) === property))) continue;
    const rule = (r: Omit<Restriction, 'property'>) => writeEitherRule(s, cls, { property, ...r });
    if (u.required) rule({ kind: 'min', cardinality: 1 });
    if (u.multivalued === false) rule({ kind: 'max', cardinality: 1 });
    for (const set of codeSets(u)) {
      for (const [name, def] of set) if (!g.isDeclared(memberIri(name, def))) {
        add(memberIri(name, def), RDF_TYPE, nn(T.NamedIndividual));
        add(memberIri(name, def), P.label, langLit(String(def?.description ?? name)));
      }
      rule({ kind: 'only', oneOf: [...new Set(set.map(([name, def]) => memberIri(name, def)))].sort() });
    }
    const ranges = u.any_of ? (u.any_of as Obj[]).map((a) => String(a.range)) : u.range ? [String(u.range)] : [];
    const only = ranges.map((x) => (isClassRange(x) ? classIri(x) : xsdOf(x)));
    if (only.length) rule({ kind: 'only', ...(only.length > 1 ? { anyOf: only.sort() } : { filler: only[0] }) });
  }
  declareEitherVocabulary(s);
  // "Ordered" on a slot that OWL says something else of as a whole, such as an inverse, is let go: a list can't have both.
  for (const [sn, sl] of Object.entries(slots)) if (sl?.list_elements_ordered === true && !TEXT_ANNOTATIONS.has(slotIri(sn))) markOrdered(s, slotIri(sn), true);
  for (const p of orderProblems(s).keys()) markOrdered(s, p, false);
  if (orderedProperties(s).size) declareAnnotationProperties(s, [ORDERED]);
  // A must in full takes the place of what its slot_usage came to.
  const musts = [...ruleNotes, ...ofDatatypes].flatMap(({ cn, rules }) => rules.map((r): ChangeOp => {
    const cls = classIri(cn);
    const n = r.kind === 'some' ? 1 : r.cardinality ?? 0;
    const least = ['some', 'min', 'exactly'].includes(r.kind) && n >= 1;
    const most = ['max', 'exactly'].includes(r.kind) && n <= 1;
    for (const { node } of g.ruleNodes(cls)) {
      const have = g.restrictionOf(node);
      if (have?.property !== ex(r.property)) continue;
      if ((least && have.kind === 'some') || (most && have.kind === 'max' && have.cardinality === 1) || (r.kind === 'only' && have.kind === 'only' && (r.oneOf ? sameCodes(r.oneOf.map(ex), have.oneOf) : have.filler === ex(r.filler ?? '')))) removeAxiom(s, node);
    }
    return { op: 'addRestriction', classIri: cls, restriction: r };
  }));
  const out = applyChangeOps(g, [...musts, ...advice]).graph;
  for (const { cn, rules } of fieldNotes) for (const r of rules) {
    // Checked for its shape only: LinkML has fewer datatypes, so what could be compared may no longer look so.
    const rule = checkedFieldRule(out, r, ex);
    if (!findFieldRules(out, classIri(cn), rule).length) placeFieldRule(out, classIri(cn), rule);
  }
  const licenseStatus = annotationOf(doc, 'owl_license_status');
  if (isLicenseStatus(licenseStatus)) setMetadata(out, { licenseStatus });
  // A schema without a licence hasn't been given one by whoever imports it.
  else if (!doc.license) setMetadata(out, { licenseStatus: 'none' });
  if (annotationOf(doc, 'owl_profile') === 'true') setProfile(out, true);
  return out;
}

/* ------------------------------------------------------------------------ */

/** The datatype a LinkML type defines, or undefined when it is only another name for a built-in one. */
function datatypeOf(t: Obj, base: string, facetsNote: string | undefined): DatatypeDefinition | undefined {
  const facets: DatatypeFacets = {};
  const note = facetsNote ? readFacets(facetsNote) : undefined;
  if (note) return { base, facets: note };
  if (typeof t.pattern === 'string') facets.pattern = xsdPattern(t.pattern);
  if (t.minimum_value !== undefined) facets.minInclusive = String(t.minimum_value);
  if (t.maximum_value !== undefined) facets.maxInclusive = String(t.maximum_value);
  return Object.keys(facets).length ? { base, facets } : undefined;
}

function readFacets(json: string): DatatypeFacets | undefined {
  try {
    const f = JSON.parse(json) as Record<string, unknown>;
    if (!f || typeof f !== 'object' || !Object.keys(f).length) return undefined;
    return Object.entries(f).every(([k, v]) => DATATYPE_FACETS.has(k) && (typeof v === 'string' || typeof v === 'number')) ? (f as DatatypeFacets) : undefined;
  } catch {
    return undefined;
  }
}

/** A LinkML pattern can match anywhere in the value; an XML Schema one has to match all of it. */
function xsdPattern(p: string): string {
  const whole = p.match(/^\^\(\?:([\s\S]*)\)\$$/);
  if (whole) return whole[1];
  const start = p.startsWith('^'), end = /(^|[^\\])(\\\\)*\$$/.test(p);
  return `${start ? '' : '[\\s\\S]*'}(${p.slice(start ? 1 : 0, end ? -1 : undefined)})${end ? '' : '[\\s\\S]*'}`;
}

function clean(o: Obj): Obj {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

function sortObj<T>(o: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
}

function snakeCase(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/[-\s]+/g, '_').toLowerCase();
}

function sanitizeName(s: string): string {
  const n = s.replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z_]/.test(n) ? n : `_${n}`;
}
