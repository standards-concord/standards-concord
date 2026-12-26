/**
 * Derives SHACL node shapes from the ontology: one sh:NodeShape per named class
 * (sh:targetClass), with property shapes from domain/range, restrictions and
 * functional characteristics. Qualified constraints are used where OWL semantics
 * require them (`p some F` does not mean every value is an F).
 */
import { DataFactory, Store } from 'n3';
import type { Literal, Quad, Term } from 'n3';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import type { PropertyView, Restriction, RuleMessage, RuleStrength } from './types.js';
import { NS, RDF_TYPE, compactIRI, localName } from './ns.js';
import { blankNode, canonical, literal, nn, objects, readList, typedLit, writeList } from './rdf.js';
import { messageLiteral, messageText } from './ruleNotes.js';
import { isDatatype } from './changes.js';
import { SEVERITY_IRI, type OntologyGraph } from './graph.js';
import { writeTurtle } from './turtle.js';
import { codeModel, derivesFrom, type PropertyInfo } from './codemodel.js';
import { addEitherChecks, addValue, anyKind, askFor, writeChoice, type ValueChoice, type ValueKind } from './eitherShapes.js';
import { boundDatatype, datatypeDefinitions, family, intersect, uncheckable, WHOLE_NUMBER_PATTERN } from './valuespace.js';
import { derivedTypes, writtenAs } from './xsdTypes.js';
import { type FieldShape, deriveFieldShapes, writeFieldShapes } from './fieldRuleShapes.js';
import { inCodeOrder } from './codeSort.js';
import { patternUnrunnable } from './patterns.js';
import { memberPath, orderedProperties, placePath, writeListCheck, writeListShape } from './orderedLists.js';
import { fieldRuleProperties } from './fieldRules.js';
export { identifierFrom } from './codemodel.js';

const SH = NS.sh;

/** The checks of a property shape that can come from one rule or another. */
type Check = 'in' | 'cls' | 'datatype' | 'values' | 'alsoTypes' | 'minCount' | 'maxCount' | 'hasValues' | 'nodeKind' | 'addressPatterns' | 'qualified';

export interface PropShape {
  path: string;
  /** Advice: breaking it is a warning (should) or a note (may), and generated code doesn't rely on it. */
  strength?: RuleStrength;
  /** Allowed code IRIs (including deprecated codes). Empty means no value is allowed. */
  in?: string[];
  cls?: string;
  datatype?: string;
  minCount?: number;
  maxCount?: number;
  /** Values that each have to be among those given, one for each rule that asks for one. */
  hasValues?: Term[];
  /** An object property with no class to check: its values still have to be things, not text or numbers. */
  resource?: boolean;
  /** The value type is only the property's global range (from its domain), not a restriction on this class. */
  fromRange?: boolean;
  /**
   * Further value types the values must also have, none narrower than another
   * (from several `only` restrictions or a range). Each is checked by a
   * property shape of its own.
   */
  alsoTypes?: { cls?: string; datatype?: string }[];
  /**
   * Values checked by value rather than by datatype IRI, when several
   * datatypes apply at once (see valuespace.ts): any of `datatypes`, within
   * the bounds and lengths, matching every pattern.
   */
  values?: {
    datatypes: string[];
    min?: { value: string; inclusive: boolean };
    max?: { value: string; inclusive: boolean };
    minLength?: number;
    maxLength?: number;
    /** The only values allowed. */
    oneOf?: Literal[];
    /** SHACL (XPath) patterns, already anchored. */
    patterns: string[];
  };
  /** The value type for generated code, when the shape checks values without one sh:datatype or sh:class. */
  codeType?: { cls?: string; datatype?: string };
  /** Patterns (SHACL's own, not anchored) that every address has to match. */
  addressPatterns?: string[];
  /** Counts of some of the values: those of a class or a datatype, any link or any text, one of these codes, or one number, however it is written. */
  qualified: { shape: { cls?: string; datatype?: string; any?: 'link' | 'text'; codes?: string[]; list?: string; number?: Literal }; min?: number; max?: number }[];
  /** Every value (or every link, where text will do too) has to have a web address (an IRI): a nameless node won't do. */
  nodeKind?: 'iri' | 'iriOrLiteral';
  /** For a property that takes links or text: each value has to be of one of the kinds in every one of these. */
  anyOf?: ValueChoice[];
  /** The kinds that come to, all together, for generated code. */
  codeTypes?: ValueKind[];
  /**
   * Checks set by rules with a message of their own, one entry for each such rule. `index` is the place in `qualified`,
   * `alsoTypes`, `addressPatterns` or `hasValues`; `codes` are those that the rule itself allows, which `in` may narrow. A check that isn't here shows the validator's own words.
   */
  said?: { check: Check; index?: number; codes?: string[]; messages: RuleMessage[] }[];
}

/** One derived node shape: the shape for a class the ontology defines, or one it reuses and constrains. */
export interface DerivedNodeShape {
  iri: string;
  targetClass: string;
  label?: string;
  /** Named superclasses that have shapes too. */
  superClasses: string[];
  properties: PropShape[];
  /** Rules between the properties of a record. Absent when there are none. */
  fields?: FieldShape[];
}

export interface DerivedShapes {
  /** Object or datatype property, and its declared range, for every property in the ontology. */
  propertyInfo: Map<string, PropertyInfo>;
  /** Properties whose values are kept in a list, in order. */
  ordered: Set<string>;
  /** Datatypes the ontology defines, and the datatypes each is based on. */
  datatypeBases: Map<string, string[]>;
  /** Constraints the shapes can't express. */
  notes: string[];
  /** IRI of the shapes graph (`<ontology>/shapes`), when the ontology has an IRI. */
  shapesIRI?: string;
  shapesNs: string;
  /** Namespace of the ontology's own terms. */
  namespace: string;
  prefixes: Record<string, string>;
  title?: string;
  source?: string;
  shapes: DerivedNodeShape[];
  /** Rules whose message no shape shows, because a stricter rule (or nothing) is what the data is checked against. */
  unshown: { classIri: string; rule: Restriction }[];
}

/**
 * The SHACL shapes implied by the ontology, as a model. `toShacl`, `toShaclc`
 * and the generated JavaScript classes are all rendered from it, so they agree.
 */
export function deriveShapes(graph: OntologyGraph): DerivedShapes {
  const v = graph.view();
  const ont = graph.ontologyIRI || graph.namespace.replace(/[#/]$/, '');
  const shapesNs = `${ont}/shapes#`;
  const pref = v.metadata.preferredPrefix ?? 'ont';
  const props = new Map([...v.objectProperties, ...v.datatypeProperties, ...(v.eitherProperties ?? [])].map((p) => [p.iri, p]));
  // This ontology's own classes, and classes of other vocabularies it declares and says something about: a
  // restriction, or a property of its own on them. A term that is only mentioned gets no shape.
  const domains = new Map([...props.keys()].map((iri) => [iri, new Set(domainMembers(graph, iri))]));
  const ownDomains = new Set([...props.values()].filter((p) => !p.deprecated && p.iri.startsWith(graph.namespace)).flatMap((p) => [...domains.get(p.iri)!]));
  const ofClass = new Map<string, PropertyView[]>();
  for (const p of props.values()) if (!p.deprecated) for (const c of domains.get(p.iri)!) ofClass.set(c, [...(ofClass.get(c) ?? []), p]);
  const isOwn = (iri: string) => iri.startsWith(graph.namespace);
  const own = v.classes.filter((k) => !k.deprecated && (isOwn(k.iri) || k.restrictions.length > 0 || k.fieldRules || ownDomains.has(k.iri)));
  const shapeIri = shapeNames(shapesNs, own.map((k) => k.iri), graph);
  const shapeIris = new Set(shapeIri.values());
  const ownIris = new Set(own.map((k) => k.iri));
  const shapes: DerivedNodeShape[] = [];
  const notes: string[] = [];
  // Whether type `a` is narrower than or equal to `b`: a subclass, or a derived datatype.
  const bases = datatypeBases(graph);
  const defs = datatypeDefinitions(graph.store);
  const supers = new Map(v.classes.map((k) => [k.iri, k.superClasses]));
  const isSubClass = (a: string, b: string) => {
    const seen = new Set([a]);
    for (const todo = [a]; todo.length; ) {
      const x = todo.pop()!;
      if (x === b) return true;
      for (const y of supers.get(x) ?? []) if (!seen.has(y)) seen.add(y), todo.push(y);
    }
    return false;
  };
  const narrowerOrEqual = (a: ValueType, b: ValueType) =>
    a.datatype && b.datatype ? derivesFrom(a.datatype, b.datatype, bases) : a.cls && b.cls ? isSubClass(a.cls, b.cls) : false;
  const schemes = new Set(v.conceptSchemes.map((k) => k.iri));
  const places = new Map(v.concepts.map((k) => [k.iri, k.order]));
  /** Codes in the order their list has, or by address. */
  const sorted = (codes: string[]) => inCodeOrder([...codes].sort().map((iri) => ({ iri, order: places.get(iri) }))).map((c) => c.iri);
  const unshown: DerivedShapes['unshown'] = [];
  for (const k of own) {
    // One property shape per property and strength, musts first.
    const byPath = new Map<string, PropShape>();
    const get = (p: string, strength?: RuleStrength) => {
      const key = strength ? `${p} ${strength}` : p;
      if (!byPath.has(key)) byPath.set(key, { path: p, ...(strength && { strength }), qualified: [] });
      return byPath.get(key)!;
    };
    // Properties whose (named) domain is this class: value type from the range.
    for (const p of ofClass.get(k.iri) ?? []) {
      const ps = get(p.iri);
      if (p.kind === 'eitherProperty') continue;
      const r = p.range[0];
      // Membership supplies the code-list range; independent restrictions still apply below.
      if (r && p.range.length === 1 && !p.codeList) {
        if (isDatatype(graph, r)) ps.datatype = r;
        // Everything is an owl:Thing, and data never says so.
        else if (r !== NS.owl + 'Thing') ps.cls = r;
        if (ps.datatype || ps.cls) ps.fromRange = true;
      }
      if (p.characteristics.includes('functional')) ps.maxCount = 1;
    }
    const lists = new Map<PropShape, string[]>();
    const choices = new Map<PropShape, string[][]>();
    for (const r of k.restrictions)
      if (props.get(r.property)?.kind === 'eitherProperty') get(r.property, r.strength);
      else if (r.oneOf && r.kind === 'only') choices.set(get(r.property, r.strength), [...(choices.get(get(r.property, r.strength)) ?? []), r.oneOf]);
      else if (r.kind === 'only' && r.filler && schemes.has(r.filler)) lists.set(get(r.property, r.strength), [...(lists.get(get(r.property, r.strength)) ?? []), r.filler]);
      else if (r.kind !== 'value' && (r.oneOf || schemes.has(r.filler ?? ''))) {
        const codes = r.oneOf ?? v.concepts.filter((c) => c.inScheme.includes(r.filler!)).map((c) => c.iri);
        if (codes.length || isOwn(r.filler!)) countCodes(get(r.property, r.strength), r, sorted(codes));
        else notes.push(`${compactIRI(k.iri, graph.prefixes)}, ${compactIRI(r.property, graph.prefixes)}: the code list ${compactIRI(r.filler!, graph.prefixes)} has no codes in this ontology, so its codes are not counted.`);
      } else applyRestriction(graph, get(r.property, r.strength), r, props.get(r.property)?.range ?? [], narrowerOrEqual);
    for (const ps of byPath.values()) {
      const either = props.get(ps.path)?.kind === 'eitherProperty' ? props.get(ps.path)! : undefined;
      if (either) {
        const mine = k.restrictions.filter((r) => r.property === ps.path && r.strength === ps.strength);
        const inDomain = !ps.strength && domains.get(ps.path)!.has(k.iri);
        for (const rule of addEitherChecks(ps, mine, inDomain ? either.range : undefined, {
          isDatatype: (iri) => isDatatype(graph, iri),
          narrowerOrEqual,
          codesOf: (iri) => {
            if (!schemes.has(iri)) return null;
            const codes = v.concepts.filter((x) => x.inScheme.includes(iri)).map((x) => x.iri);
            return codes.length || isOwn(iri) ? codes : undefined;
          },
          checked: (datatype) => {
            const one: PropShape = { path: ps.path, datatype, qualified: [] };
            combineDatatypes(k.iri, one, defs, notes);
            if (one.values && !one.values.oneOf && Object.values({ ...one.values, datatypes: undefined, patterns: undefined }).every((x) => x === undefined) && !one.values.patterns.length) return one.values.datatypes.map((d) => ({ datatype: d }));
            return one.datatype ? [{ datatype }] : one.values ? [{ values: one.values }] : [];
          },
          note: (list) => notes.push(`${compactIRI(k.iri, graph.prefixes)}, ${compactIRI(ps.path, graph.prefixes)}: the code list ${compactIRI(list, graph.prefixes)} has no codes in this ontology, so values are not checked against it.`),
        })) unshown.push({ classIri: k.iri, rule });
        continue;
      }
      const everywhere = ps.strength ? undefined : props.get(ps.path)?.codeList;
      const named = [...(everywhere ? [everywhere] : []), ...(lists.get(ps) ?? [])];
      // Another vocabulary's list whose codes aren't here can't say which values are allowed. An empty list of this ontology's own allows none.
      const codeLists = named.filter((list) => (isOwn(list) && schemes.has(list)) || v.concepts.some((c) => c.inScheme.includes(list)));
      for (const list of named) if (!codeLists.includes(list)) notes.push(`${compactIRI(k.iri, graph.prefixes)}, ${compactIRI(ps.path, graph.prefixes)}: the code list ${compactIRI(list, graph.prefixes)} has no codes in this ontology, so values are not checked against it.`);
      const chosen = choices.get(ps) ?? [];
      const codesIn = (list: string) => v.concepts.filter((c) => c.inScheme.includes(list)).map((c) => c.iri);
      if (codeLists.length || chosen.length) {
        // The list (or the codes a rule lists) names every allowed value. Data that uses a code doesn't also say what type the code is.
        if (ps.fromRange) delete ps.cls;
        delete ps.fromRange;
        const listed = codeLists.length ? v.concepts.filter((c) => codeLists.every((list) => c.inScheme.includes(list))).map((c) => c.iri) : chosen[0];
        ps.in = sorted(listed.filter((code) => chosen.every((codes) => codes.includes(code))));
        ps.codeType = { datatype: NS.xsd + 'anyURI' };
      }
      const rules = k.restrictions.filter((r) => r.property === ps.path && r.strength === ps.strength);
      // The check on codes is about the narrowest sets: a rule is passed over if another allows only some of its codes.
      const sets = [...codeLists.map(codesIn), ...chosen].map((codes) => new Set(codes));
      const codesOf = (r: Restriction) => {
        if (r.kind !== 'only') return undefined;
        const codes = r.oneOf ?? (r.filler && codeLists.includes(r.filler) ? codesIn(r.filler) : undefined);
        return ps.in && codes && !sets.some((x) => x.size < new Set(codes).size && [...x].every((c) => codes.includes(c))) ? sorted(codes) : undefined;
      };
      const types = [ps, ...(ps.alsoTypes ?? [])].flatMap((t) => t.datatype ?? t.cls ?? []);
      const had = ps.maxCount;
      combineDatatypes(k.iri, ps, defs, notes);
      if (rules.some((r) => r.nodeKind) && !(graph.kindsOf(ps.path).has('datatypeProperty') || types.some((t) => isDatatype(graph, t)))) {
        ps.nodeKind = 'iri';
        const patterns = [...new Set(rules.flatMap((r) => (r.addressPattern !== undefined && !patternUnrunnable(r.addressPattern) ? [r.addressPattern] : [])))].sort();
        if (patterns.length) ps.addressPatterns = patterns;
      }
      const written = [ps.datatype ?? ps.codeType?.datatype, ...(props.get(ps.path)?.range ?? [])].find((d) => d && isDatatype(graph, d));
      const valued = new Map(rules.filter((r) => r.literal !== undefined).map((r) => [r, addValue(ps, r, written && writtenAs(written, bases))]));
      for (const r of rules) if (r.messages?.length) {
        const value = valued.get(r);
        const said = value ? [value] : checksOf(graph, ps, r, props.get(ps.path)?.range ?? [], types, had !== ps.maxCount, codesOf(r));
        if (said.length) (ps.said ??= []).push(...said.map((s) => ({ ...s, messages: r.messages! })));
        else unshown.push({ classIri: k.iri, rule: r });
      }
      // A count of codes says nothing of the other values.
      const checked = ps.cls || ps.in || ps.hasValues || ps.qualified.some((q) => !q.shape.codes);
      // Asked of the graph, as the view leaves out SKOS's own properties (skos:broader).
      if (!checked && graph.kindsOf(ps.path).has('objectProperty') && !ps.nodeKind) ps.resource = true;
    }
    shapes.push({
      iri: shapeIri.get(k.iri)!,
      targetClass: k.iri,
      label: k.label,
      superClasses: k.superClasses.filter((s) => ownIris.has(s) && s !== k.iri),
      properties: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path) || ORDER.indexOf(a.strength) - ORDER.indexOf(b.strength)),
      ...(k.fieldRules && { fields: deriveFieldShapes(graph, k, shapeIri.get(k.iri)!, shapeIris) }),
    });
  }
  return {
    propertyInfo: new Map<string, PropertyInfo>([
      ...v.objectProperties.map((p): [string, PropertyInfo] => [p.iri, { objectProperty: true, range: p.range }]),
      ...v.datatypeProperties.map((p): [string, PropertyInfo] => [p.iri, { objectProperty: false, range: p.range }]),
      ...(v.eitherProperties ?? []).map((p): [string, PropertyInfo] => [p.iri, {
        objectProperty: false, range: p.range, either: p.range.map((r) => (r === NS.owl + 'Thing' ? { any: 'link' } : r === NS.rdfs + 'Literal' ? { any: 'text' } : isDatatype(graph, r) ? { datatype: r } : { cls: r })),
      }]),
    ]),
    ordered: orderedProperties(graph.store),
    datatypeBases: bases,
    notes,
    shapesIRI: graph.ontologyIRI ? `${ont}/shapes` : undefined,
    shapesNs,
    namespace: graph.namespace,
    prefixes: { ...graph.prefixes, sh: SH, [`${pref}sh`]: shapesNs },
    title: v.metadata.title ?? ont,
    source: v.metadata.versionIRI ?? ont,
    shapes,
    unshown,
  };
}

const ORDER = [undefined, 'should', 'may'];

/** A shape IRI for each class. The ontology's own classes keep their plain name; a reused one takes its vocabulary's prefix when that is taken. */
function shapeNames(shapesNs: string, classes: string[], graph: OntologyGraph): Map<string, string> {
  const out = new Map<string, string>();
  const taken = new Set<string>();
  const own = (iri: string) => iri.startsWith(graph.namespace);
  for (const iri of [...classes].sort((a, b) => Number(own(b)) - Number(own(a)) || a.localeCompare(b))) {
    const prefix = Object.entries(graph.prefixes).filter(([p, ns]) => p && iri.startsWith(ns)).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))[0]?.[0];
    const names = [localName(iri), ...(prefix && !own(iri) ? [`${prefix}-${localName(iri)}`] : [])].map((n) => `${n}Shape`);
    let name = names.find((n) => !taken.has(n));
    for (let i = 2; !name; i++) if (!taken.has(`${localName(iri)}Shape${i}`)) name = `${localName(iri)}Shape${i}`;
    taken.add(name);
    out.set(iri, shapesNs + name);
  }
  return out;
}

/**
 * The shapes as RDF. Each node shape and its main property shapes carry
 * sh:codeIdentifier (SHACL 1.2), the class and accessor names used for the
 * generated JavaScript classes, unless `codeIdentifiers` is false. `compact`
 * leaves out what SHACL's compact syntax has no way to write.
 */
export function shaclStore(derived: DerivedShapes, opts: { codeIdentifiers?: boolean; compact?: boolean } = {}): Store {
  const out = new Store();
  const int = (n: number) => typedLit(String(n), NS.xsd + 'integer');
  const add = (s: Term, p: string, o: Term) => out.addQuad(s as any, nn(p), o as any);
  const model = opts.codeIdentifiers === false ? undefined : codeModel(derived, derived.propertyInfo);

  if (derived.shapesIRI) {
    const sh = nn(derived.shapesIRI);
    add(sh, RDF_TYPE, nn(NS.owl + 'Ontology'));
    add(sh, NS.rdfs + 'label', literal(`SHACL shapes derived from ${derived.title}`, 'en'));
    if (derived.source) add(sh, NS.dcterms + 'source', nn(derived.source));
  }

  /** Where a property's values are: at its end, or in the list there. */
  const valuePath = (p: string): Term => (derived.ordered.has(p) ? memberPath(out, p) : nn(p));
  const listShape = `${derived.shapesNs}OrderedList`;
  const listed = new Set<string>();

  for (const s of derived.shapes) {
    const shape = nn(s.iri);
    add(shape, RDF_TYPE, nn(SH + 'NodeShape'));
    add(shape, SH + 'targetClass', nn(s.targetClass));
    if (s.label) add(shape, SH + 'name', literal(s.label, 'en'));
    const cls = model?.byShape.get(s.iri);
    if (cls) add(shape, SH + 'codeIdentifier', literal(cls.name));

    for (const whole of s.properties) for (const ps of splitByMessage(whole)) {
      const ordered = derived.ordered.has(ps.path);
      const propertyShape = (path = valuePath(ps.path)) => {
        const b = blankNode();
        add(shape, SH + 'property', b);
        add(b, SH + 'path', path);
        if (ps.strength) add(b, SH + 'severity', nn(SEVERITY_IRI[ps.strength]));
        for (const m of ps.messages ?? []) add(b, SH + 'message', messageLiteral(m));
        return b;
      };
      const b = propertyShape();
      // The accessor's name goes on the property's first shape only.
      const accessor = ps.first && s.properties.find((x) => x.path === ps.path) === whole ? cls?.effective.get(ps.path)?.name : undefined;
      if (accessor) add(b, SH + 'codeIdentifier', literal(accessor));
      if (ps.in) add(b, SH + 'in', writeList(out, ps.in.map(nn)));
      if (ps.datatype) add(b, SH + 'datatype', nn(ps.datatype));
      if (ps.cls) add(b, SH + 'class', nn(ps.cls));
      if (ps.nodeKind) add(b, SH + 'nodeKind', nn(SH + (ps.nodeKind === 'iri' ? 'IRI' : 'IRIOrLiteral')));
      if (ps.resource) add(b, SH + 'nodeKind', nn(SH + 'BlankNodeOrIRI'));
      ps.addressPatterns?.forEach((pattern, i) => add(i === 0 ? b : propertyShape(), SH + 'pattern', literal(pattern)));
      const facets = (at: Term, vc: NonNullable<PropShape['values']>, more: () => Term) => {
        if (vc.datatypes.length === 1) add(at, SH + 'datatype', nn(vc.datatypes[0]));
        else if (vc.datatypes.length)
          add(at, SH + 'or', writeList(out, vc.datatypes.map((d) => {
            const alt = blankNode();
            add(alt, SH + 'datatype', nn(d));
            return alt;
          })));
        const bound = (x: { value: string }) => typedLit(x.value, boundDatatype(x.value));
        if (vc.min) add(at, SH + (vc.min.inclusive ? 'minInclusive' : 'minExclusive'), bound(vc.min));
        if (vc.max) add(at, SH + (vc.max.inclusive ? 'maxInclusive' : 'maxExclusive'), bound(vc.max));
        if (vc.minLength !== undefined) add(at, SH + 'minLength', int(vc.minLength));
        if (vc.maxLength !== undefined) add(at, SH + 'maxLength', int(vc.maxLength));
        if (vc.oneOf) add(at, SH + 'in', writeList(out, vc.oneOf));
        // sh:pattern takes one pattern per property shape here, so SHACLC can write it.
        vc.patterns.forEach((pattern, i) => add(i === 0 ? at : more(), SH + 'pattern', literal(pattern)));
      };
      if (ps.values) facets(b, ps.values, propertyShape);
      for (const choice of ps.anyOf ?? []) {
        // A shape holds one node kind, and one choice.
        const shared = choice === ps.anyOf![0] && !(choice.of.length === 1 && choice.of[0].any && ps.nodeKind);
        writeChoice(out, shared ? b : propertyShape(), choice, (at, vc) => facets(at, vc, () => {
          const also = blankNode();
          add(at, SH + 'node', also);
          return also;
        }));
      }
      // Each further type gets a property shape of its own (SHACLC allows one datatype or class per property shape).
      for (const t of ps.alsoTypes ?? []) {
        const tb = propertyShape();
        add(tb, SH + (t.datatype ? 'datatype' : 'class'), nn((t.datatype ?? t.cls)!));
      }
      /** SHACL counts a value that is in a list twice as one, so more than one is counted by the places in the list. */
      const places = (says: 'minCount' | 'maxCount', n: number) => {
        const pb = propertyShape(placePath(out, ps.path));
        const vs = blankNode();
        const at = blankNode();
        add(pb, SH + 'qualifiedValueShape', vs);
        add(vs, SH + 'property', at);
        add(at, SH + 'path', nn(NS.rdf + 'first'));
        add(at, SH + 'minCount', int(1));
        add(pb, SH + (says === 'minCount' ? 'qualifiedMinCount' : 'qualifiedMaxCount'), int(n));
        if (!ps.messages) add(pb, SH + 'message', literal(`The list ${says === 'minCount' ? 'needs at least' : 'takes at most'} ${n} value${n === 1 ? '' : 's'}`, 'en'));
      };
      for (const says of ['minCount', 'maxCount'] as const) {
        const n = ps[says];
        if (n === undefined) continue;
        if (ordered && n > (says === 'minCount' ? 1 : 0)) places(says, n);
        else add(b, SH + says, int(n));
      }
      ps.hasValues?.forEach((value, i) => add(i === 0 ? b : propertyShape(), SH + 'hasValue', value));
      for (const q of ps.qualified) {
        // Each qualified constraint needs its own property shape in SHACL.
        // A validator says of a number only that something is missing, so without words of its own the rule says which.
        const wordless = q.shape.number && !ps.messages;
        const qb = ordered ? propertyShape(placePath(out, ps.path)) : q === ps.qualified[0] && !wordless ? b : propertyShape();
        if (wordless) add(qb, SH + 'message', literal(`Missing the value ${q.shape.number!.value}`, 'en'));
        let vs: Term = blankNode();
        add(qb, SH + 'qualifiedValueShape', vs);
        if (ordered) {
          const at = blankNode();
          add(vs, SH + 'property', at);
          add(at, SH + 'path', nn(NS.rdf + 'first'));
          add(at, SH + 'minCount', int(1));
          vs = at;
        }
        if (q.shape.cls) add(vs, SH + 'class', nn(q.shape.cls));
        if (q.shape.datatype) add(vs, SH + 'datatype', nn(q.shape.datatype));
        if (q.shape.codes) add(vs, SH + 'in', writeList(out, q.shape.codes.map(nn)));
        if (q.shape.any) add(vs, SH + 'nodeKind', anyKind(q.shape.any));
        if (q.shape.number) for (const side of ['minInclusive', 'maxInclusive']) add(vs, SH + side, q.shape.number);
        if (q.min !== undefined) add(qb, SH + 'qualifiedMinCount', int(q.min));
        if (q.max !== undefined) add(qb, SH + 'qualifiedMaxCount', int(q.max));
      }
    }
    if (s.fields) writeFieldShapes(out, s.iri, s.targetClass, opts.compact ? s.fields.filter((f) => !f.iri) : s.fields, valuePath);
    if (!derived.ordered.size) continue;
    for (const p of new Set([...s.properties.map((x) => x.path), ...(s.fields ?? []).flatMap((f) => fieldRuleProperties(f.rule))])) if (derived.ordered.has(p)) {
      writeListCheck(out, shape, p, listShape);
      listed.add(p);
    }
  }
  if (listed.size) writeListShape(out, listShape);
  return out;
}

/**
 * Datatypes defined in the ontology and every datatype each restricts or
 * equals: `e:Code owl:equivalentClass [ owl:onDatatype xsd:string ; ... ]`
 * gives e:Code → xsd:string. All definitions count, in any order.
 */
function datatypeBases(graph: OntologyGraph): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const d of graph.store.getSubjects(nn(RDF_TYPE), nn(NS.rdfs + 'Datatype'), null)) {
    if (d.termType !== 'NamedNode') continue;
    const bases = new Set<string>();
    for (const eq of objects(graph.store, d, NS.owl + 'equivalentClass')) {
      const base = eq.termType === 'NamedNode' ? eq : objects(graph.store, eq, NS.owl + 'onDatatype')[0];
      if (base?.termType === 'NamedNode' && base.value !== d.value) bases.add(base.value);
    }
    if (bases.size) out.set(d.value, [...bases].sort());
  }
  return out;
}

export async function toShacl(graph: OntologyGraph): Promise<string> {
  const derived = deriveShapes(graph);
  return noteLines(derived.notes) + (await writeTurtle(shaclStore(derived), derived.prefixes, { ontologyIRI: derived.shapesIRI }));
}

/** Notes as comment lines, for the top of the Turtle or SHACLC shapes. */
const noteLines = (notes: string[]) => notes.map((n) => `# Note: ${commentLine(n)}\n`).join('');

export interface ShaclcOptions {
  /**
   * Use shaclc-write's extended syntax to keep what standard SHACLC can't say
   * (shape names, the shapes graph's label). Off by default: the standard
   * output parses with any SHACLC parser.
   */
  extended?: boolean;
}

/**
 * SHACL compact syntax (SHACLC) for the same shapes, which is far easier to
 * read than Turtle. Written with shaclc-write, then parsed back with
 * shaclc-parse and compared with the shapes it came from, so what is served
 * always means the same as the Turtle shapes (less what the header says is
 * left out). sh:codeIdentifier is left out, as it is only there for code
 * generation.
 */
export async function toShaclc(graph: OntologyGraph, opts: ShaclcOptions = {}): Promise<string> {
  const derived = deriveShapes(graph);
  const store = shaclStore(derived, { codeIdentifiers: false, compact: true });
  nameQualifiedShapes(store, derived.shapesNs);
  nameAlternatives(store, derived.shapesNs);
  // Standard SHACLC has no place for shape names or the shapes graph's label and source.
  const dropped = opts.extended ? [SH + 'description'] : [SH + 'description', SH + 'name', NS.rdfs + 'label', NS.dcterms + 'source'];
  // "At least 0" allows anything, and SHACLC writes it by saying nothing.
  for (const p of ['minCount', 'qualifiedMinCount']) for (const q of store.getQuads(null, nn(SH + p), null, null)) if (Number(q.object.value) === 0) store.removeQuad(q);
  for (const p of dropped) for (const q of store.getQuads(null, nn(p), null, null)) store.removeQuad(q);

  const { write } = await import('shaclc-write');
  // shaclc-write abbreviates any IRI whose namespace has a prefix, including its
  // built-in rdf:, rdfs:, sh:, xsd: and owl:, and `ex:p*` would read back as a
  // path. So IRIs that aren't safe to abbreviate are swapped for placeholders it
  // writes in full, and put back afterwards.
  const { quads, restore } = shieldUnsafeIris(store);
  const prefixes = Object.fromEntries(Object.entries(derived.prefixes).filter(([p]) => p));
  const { text } = await write(quads as any, {
    prefixes,
    extendedSyntax: Boolean(opts.extended),
    // Without an ontology IRI there is no BASE to write.
    requireBase: Boolean(derived.shapesIRI),
  });
  const header = opts.extended
    ? `# SHACL shapes for ${commentLine(derived.title ?? '')}, in SHACL compact syntax with shaclc-write's extended syntax.\n`
    : `# SHACL shapes for ${commentLine(derived.title ?? '')}, in SHACL compact syntax.\n# Shape names and the shapes graph's label are in the Turtle shapes (.shacl.ttl); SHACLC has no place for them.\n`;
  const left = derived.shapes.flatMap((x) => (x.fields ?? []).filter((f) => f.iri).map((f) => `${compactIRI(x.targetClass, graph.prefixes)}: the rule “${f.text}” is only in the Turtle shapes. SHACLC can't write a choice between properties.`));
  const notes = noteLines([...derived.notes, ...left]);
  const body = restore(explicitDatatypes(rawUnicodeEscapes(text), new Store(quads), prefixes));
  const out = header + notes + body + (body.endsWith('\n') ? '' : '\n');

  // Check: the SHACLC must parse back to exactly the shapes it was written from.
  const back = new Store(await parseShaclc(out, Boolean(opts.extended)));
  const diff = graphDifference(store, back);
  if (diff) throw new Error(`SHACLC output would change the shapes (${diff}); use the Turtle shapes instead`);
  return out;
}

/** shaclc-write's split of an IRI into namespace and local name. */
const writerNamespace = (iri: string) => /^[^]*[#/]/.exec(iri)?.[0] ?? '';

/** Properties whose SHACL values are part of the syntax: the type of a shape, and a node kind. */
const SYNTAX = new Set([RDF_TYPE, SH + 'nodeKind']);

/**
 * Swaps every IRI whose local name isn't safe to abbreviate for a placeholder
 * IRI with no namespace, which shaclc-write can only write in full. `restore`
 * puts the real IRIs back into the written text. So is a SHACL term used as a
 * value (a property whose values are sh:NodeShapes): shaclc-write drops the
 * `sh:`, and what is left is a keyword or nothing at all. So is the datatype of
 * a yes or no written as 1 or 0, which shaclc-write would write as a number.
 */
function shieldUnsafeIris(store: Store): { quads: Quad[]; restore: (text: string) => string } {
  const nonce = randomBytes(8).toString('hex');
  const swap = new Map<string, string>();
  const placeholder = (iri: string) => {
    if (!swap.has(iri)) swap.set(iri, `urn:x-concord-iri:${nonce}:${swap.size}`);
    return nn(swap.get(iri)!);
  };
  const shield = <T extends Term>(t: T, asValue = false): T => {
    if (t.termType === 'Literal' && (t.value === '0' || t.value === '1') && (t as unknown as Literal).datatype.value === NS.xsd + 'boolean') return DataFactory.literal(t.value, placeholder(NS.xsd + 'boolean')) as unknown as T;
    if (t.termType !== 'NamedNode' || (!(asValue && t.value.startsWith(SH)) && SAFE_LOCAL.test(t.value.slice(writerNamespace(t.value).length)))) return t;
    return placeholder(t.value) as unknown as T;
  };
  const quads = store.getQuads(null, null, null, null).map((q) => DataFactory.quad(shield(q.subject), shield(q.predicate), shield(q.object, !SYNTAX.has(q.predicate.value)), q.graph));
  const back = new Map([...swap].map(([iri, ph]) => [`<${ph}>`, `<${iri}>`]));
  const restore = (text: string) => (back.size ? text.replace(new RegExp(`<urn:x-concord-iri:${nonce}:\\d+>`, 'g'), (m) => back.get(m) ?? m) : text);
  return { quads, restore };
}

/** Escapes N3's string literal parser understands. */
const STRING_ESCAPES = { '\\': '\\', "'": "'", '"': '"', n: '\n', r: '\r', t: '\t', f: '\f', b: '\b' };

/**
 * shaclc-parse 2.0.0 unescapes literals with a private N3 lexer method that, in
 * n3 2.x, needs a table of escapes, which shaclc-parse doesn't pass; so any
 * literal with a backslash escape (a newline, a quote) fails to parse. Its IRI
 * rule also leaves out '=', which IRIs may contain, and it can't read
 * lessThanOrEquals. All are put right for the duration of the (synchronous) parse.
 */
export async function parseShaclc(text: string, extended: boolean): Promise<Quad[]> {
  const { parse } = await import('shaclc-parse');
  const req = createRequire(createRequire(import.meta.url).resolve('shaclc-parse'));
  const lexer = (req('n3') as typeof import('n3')).Lexer.prototype as unknown as {
    _unescape: (item: string, replacements?: Record<string, string>) => string | null;
  };
  const rules = (req('./ShaclcParser.js') as { lexer: { rules: RegExp[] } }).lexer.rules;
  // The IRIREF rule, which excludes '=' (the SHACLC grammar allows it, as in `?key=value`).
  const iriRule = rules.findIndex((r) => r.source.startsWith('^(?:(<([^=<>'));
  const originalRule = rules[iriRule];
  // Its rule for parameters tries lessThan first, and so never reads lessThanOrEquals.
  const paramRule = rules.findIndex((r) => r.source.includes('|lessThan|lessThanOrEquals|'));
  const originalParam = rules[paramRule];
  const original = lexer._unescape;
  lexer._unescape = function (item, replacements) {
    return original.call(this, item, replacements ?? STRING_ESCAPES);
  };
  if (iriRule >= 0) rules[iriRule] = new RegExp(originalRule.source.replace('^(?:(<([^=<>', '^(?:(<([^<>'), originalRule.flags);
  if (paramRule >= 0) rules[paramRule] = new RegExp(originalParam.source.replace('|lessThan|lessThanOrEquals|', '|lessThanOrEquals|lessThan|'), originalParam.flags);
  try {
    return parse(text, { extendedSyntax: extended }) as unknown as Quad[];
  } finally {
    lexer._unescape = original;
    if (iriRule >= 0) rules[iriRule] = originalRule;
    if (paramRule >= 0) rules[paramRule] = originalParam;
  }
}

/**
 * Splits SHACLC text into string literals, IRI references and everything else
 * (comments included), so a rewrite never touches the inside of a string, an
 * IRI or a comment.
 */
function scanText(text: string, on: { string: (s: string) => void; iri: (s: string) => void; other: (s: string) => void }): void {
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'") {
      const end = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + end.length;
      while (j < text.length && !text.startsWith(end, j)) j += text[j] === '\\' ? 2 : 1;
      j = Math.min(text.length, j + end.length);
      on.string(text.slice(i, j));
      i = j;
    } else if (c === '#') {
      // A comment (shaclc-write writes no '#' outside IRIs, strings and comments) runs to the end of the line.
      const nl = text.indexOf('\n', i);
      const j = nl < 0 ? text.length : nl;
      on.other(text.slice(i, j));
      i = j;
    } else if (c === '<') {
      const close = text.indexOf('>', i);
      const j = close < 0 ? text.length : close + 1;
      on.iri(text.slice(i, j));
      i = j;
    } else {
      let j = i;
      while (j < text.length && !'"\'<#'.includes(text[j])) j++;
      on.other(text.slice(i, j));
      i = j;
    }
  }
}

/** What a character becomes inside a SHACLC string: a short escape where it needs one. */
const SHORT_ESCAPES: Record<string, string> = { '"': '\\"', "'": "\\'", '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' };

/**
 * SHACLC strings only allow the short escapes (\n, \", ...), but shaclc-write
 * writes characters outside ASCII as \uXXXX or \UXXXXXXXX. Those are written
 * as the characters themselves.
 */
function rawUnicodeEscapes(text: string): string {
  if (!/\\[uU]/.test(text)) return text;
  let out = '';
  scanText(text, {
    other: (s) => (out += s),
    iri: (s) => (out += s),
    string: (s) =>
      (out += s.replace(/\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)/gs, (m, e: string) => {
        if (e.length === 1) return m;
        const ch = String.fromCodePoint(parseInt(e.slice(1), 16));
        return SHORT_ESCAPES[ch] ?? ch;
      })),
  });
  return out;
}


const commentLine = (s: string) => s.replace(/[\r\n\u2028\u2029]+/g, ' ');

/** A local name that is safe to write after a prefix in SHACLC (no path operators, escapes or trailing dots), and that shaclc-parse reads whole: it drops an underscore and what follows it. */
const SAFE_LOCAL = /^[A-Za-z][A-Za-z0-9-]*$/;

function namedIris(store: Store): string[] {
  const out = new Set<string>();
  for (const q of store.getQuads(null, null, null, null)) for (const t of [q.subject, q.predicate, q.object]) if (t.termType === 'NamedNode') out.add(t.value);
  return [...out];
}

/** Blank-node-insensitive comparison of two graphs: undefined when equal, else a short description. */
function graphDifference(a: Store, b: Store): string | undefined {
  const key = (s: Store) =>
    new Set(
      s
        .getQuads(null, null, null, null)
        .filter((q) => q.subject.termType !== 'BlankNode')
        .map((q) => `${canonical(s, q.subject as Term)} <${q.predicate.value}> ${canonical(s, q.object as Term)}`),
    );
  const ka = key(a);
  const kb = key(b);
  const missing = [...ka].filter((k) => !kb.has(k));
  const extra = [...kb].filter((k) => !ka.has(k));
  if (!missing.length && !extra.length && a.size === b.size) return undefined;
  return [missing.length ? `missing ${missing[0]}` : '', extra.length ? `extra ${extra[0]}` : '', a.size !== b.size ? `${a.size} vs ${b.size} triples` : '']
    .filter(Boolean)
    .join('; ');
}

/**
 * Datatypes SHACLC parsers recognise in the short form (`ex:p xsd:string`);
 * any other IRI there is read as a class. This is shaclc-parse's list, which
 * leaves out xsd:unsignedInt (the specification's list has it), so that one is
 * written explicitly too.
 */
const SHORT_FORM_DATATYPES = new Set([
  ...['integer', 'decimal', 'float', 'double', 'string', 'boolean', 'dateTime', 'nonPositiveInteger', 'negativeInteger', 'long', 'int', 'short',
    'byte', 'nonNegativeInteger', 'unsignedLong', 'unsignedShort', 'unsignedByte', 'positiveInteger'].map((l) => NS.xsd + l),
  NS.rdf + 'langString',
]);

/**
 * Writes node kinds and other datatypes (xsd:anyURI, xsd:date, custom datatypes) as
 * `datatype=…`, so they read back as datatypes, not classes. Only whole
 * tokens outside string literals, in property lines, are touched; the
 * round-trip check in toShaclc catches anything else.
 */
function explicitDatatypes(text: string, store: Store, prefixes: Record<string, string>): string {
  const tokens = new Map<string, string>();
  for (const dt of new Set(store.getObjects(null, nn(SH + 'datatype'), null).map((o) => o.value))) {
    if (SHORT_FORM_DATATYPES.has(dt)) continue;
    tokens.set(`<${dt}>`, `datatype=<${dt}>`);
    for (const [p, ns] of Object.entries({ ...prefixes, xsd: NS.xsd, rdf: NS.rdf })) if (dt.startsWith(ns)) tokens.set(`${p}:${dt.slice(ns.length)}`, `datatype=${p}:${dt.slice(ns.length)}`);
  }
  // The other node kinds that only a property that takes links or text asks for.
  for (const kind of ['Literal', 'IRIOrLiteral']) if (store.countQuads(null, nn(SH + 'nodeKind'), nn(SH + kind), null)) tokens.set(kind, `nodeKind=sh:${kind}`);
  // shaclc-parse reads the short form of this one as two node kinds.
  if (store.countQuads(null, nn(SH + 'nodeKind'), nn(SH + 'BlankNodeOrIRI'), null)) tokens.set('BlankNodeOrIRI', 'nodeKind=sh:BlankNodeOrIRI');
  if (!tokens.size) return text;
  return text
    .split('\n')
    // The whole of a named value shape can be its node kind, which loses its prefix.
    .map((line) => (/^\t/.test(line) ? rewriteTokens(line.replace(/^(\s+nodeKind=)(\w+)(?=\s)/, '$1sh:$2'), tokens) : line))
    .join('\n');
}

/** Replaces whole tokens with their form in `tokens`, skipping string literals, the insides of IRIs, lists of values and the first token (the path). */
function rewriteTokens(line: string, tokens: Map<string, string>): string {
  let out = '';
  let i = 0;
  let first = true;
  // In a list of values (in=[xsd:date xsd:string]) a datatype is a value, not a check.
  let listed = false;
  while (i < line.length) {
    const c = line[i];
    if (c === '"' || c === "'") {
      const long = line.startsWith(c.repeat(3), i);
      const end = long ? c.repeat(3) : c;
      let j = i + end.length;
      while (j < line.length && !line.startsWith(end, j)) j += line[j] === '\\' ? 2 : 1;
      j = Math.min(line.length, j + end.length);
      out += line.slice(i, j);
      i = j;
      first = false;
      continue;
    }
    // '|' separates the alternatives of an sh:or (it can't occur in an IRI reference).
    if (/[\s|]/.test(c)) {
      out += c;
      i++;
      continue;
    }
    let j = i;
    // An IRI reference runs to its closing '>' (it may contain quotes); otherwise a token ends at whitespace, '|' or a quote.
    if (c === '<') j = line.indexOf('>', i) < 0 ? line.length : line.indexOf('>', i) + 1;
    else while (j < line.length && !/[\s"'|]/.test(line[j])) j++;
    const tok = line.slice(i, j);
    const inside = listed;
    if (c !== '<') listed = /\[[^\]]*$/.test(tok) || (listed && !tok.includes(']'));
    out += (!first && !inside && tokens.get(tok)) || tok;
    first = false;
    i = j;
  }
  return out;
}

/**
 * SHACLC can only refer to a qualified value shape by IRI, so each anonymous
 * one becomes a named node shape (e.g. volsh:Employee-worksFor-Charity),
 * written as its own `shape` block. The constraint is unchanged. Names never
 * reuse an IRI already in the graph.
 */
function nameQualifiedShapes(store: Store, shapesNs: string): void {
  const taken = new Set(namedIris(store));
  for (const q of store.getQuads(null, nn(SH + 'qualifiedValueShape'), null, null)) {
    if (q.object.termType !== 'BlankNode') continue;
    const owner = store.getSubjects(nn(SH + 'property'), q.subject, null)[0];
    const path = store.getObjects(q.subject, nn(SH + 'path'), null)[0];
    const filler = ['class', 'datatype', 'nodeKind'].flatMap((p) => store.getObjects(q.object, nn(SH + p), null))[0];
    // A path through a list goes by its property, and one along a list by the step it takes.
    const step = path?.termType === 'BlankNode' ? readList(store, path as Term)?.[0] ?? store.getObjects(path, nn(SH + 'zeroOrMorePath'), null)[0] : path;
    const parts = [owner ? localName(owner.value).replace(/Shape$/, '') : 'Shape', step ? localName(step.value) : 'value', filler ? localName(filler.value) : 'value'];
    const stem = `${shapesNs}${parts.map((x) => x.replace(/[^A-Za-z0-9_]/g, '_') || 'x').join('-')}`;
    let iri = stem;
    for (let n = 2; taken.has(iri); n++) iri = `${stem}${n}`;
    taken.add(iri);
    const named = nn(iri);
    for (const inner of store.getQuads(q.object, null, null, null)) {
      store.removeQuad(inner);
      store.addQuad(named, inner.predicate, inner.object);
    }
    store.removeQuad(q);
    store.addQuad(q.subject, q.predicate, named);
    store.addQuad(named, nn(RDF_TYPE), nn(SH + 'NodeShape'));
  }
}

/** SHACLC has room for one check in each alternative of an sh:or, so an alternative with more becomes a named shape as well. */
function nameAlternatives(store: Store, shapesNs: string): void {
  const taken = new Set(namedIris(store));
  let n = 0;
  const name = (t: Term): Term => {
    let iri: string;
    do iri = `${shapesNs}Value${++n}`; while (taken.has(iri));
    const named = nn(iri);
    for (const q of store.getQuads(t as never, null, null, null)) {
      store.removeQuad(q);
      const nested = q.predicate.value === SH + 'node' && q.object.termType === 'BlankNode';
      store.addQuad(named, q.predicate, (nested ? name(q.object as Term) : q.object) as never);
    }
    store.addQuad(named, nn(RDF_TYPE), nn(SH + 'NodeShape'));
    return named;
  };
  for (const q of store.getQuads(null, nn(SH + 'or'), null, null)) for (const t of readList(store, q.object as Term) ?? []) {
    if (t.termType === 'BlankNode' && store.countQuads(t as never, null, null, null) > 1) store.addQuad(t as never, nn(SH + 'node'), name(t) as never);
  }
  for (const q of store.getQuads(null, nn(SH + 'node'), null, null)) if (q.object.termType === 'BlankNode') {
    store.removeQuad(q);
    store.addQuad(q.subject, q.predicate, name(q.object as Term) as never);
  }
}

type ValueType = { cls?: string; datatype?: string };

/** xsd:string or a built-in datatype derived from it. */
const isStringType = (dt: string) => dt === NS.xsd + 'string' || derivedTypes(NS.xsd + 'string').includes(dt);

/** The datatype from outside the ontology (rdf:XMLLiteral, say) that one the ontology defines comes down to, if any. */
function outsideBase(dt: string, defs: ReturnType<typeof datatypeDefinitions>, seen = new Set<string>()): string | undefined {
  if (!defs.has(dt)) return dt;
  if (seen.has(dt)) return undefined;
  seen.add(dt);
  for (const d of defs.get(dt)!) {
    const base = outsideBase(d.base, defs, seen);
    if (base) return base;
  }
  return undefined;
}

/**
 * Several datatypes apply to one property (from several `only` restrictions,
 * or one and the range), none of them narrower than another. No literal has
 * two datatype IRIs, so one sh:datatype each would reject every value,
 * including those OWL allows in the overlap of their value spaces (0 for
 * xsd:nonNegativeInteger and xsd:nonPositiveInteger). The overlap is checked
 * by value instead; if there is none, the property can have no values. What
 * can't be expressed is left unchecked, never rejected, and a note says so.
 *
 * One datatype isn't always one sh:datatype either (#27): a built-in one
 * also takes the built-ins derived from it (`only xsd:integer` takes
 * "1"^^xsd:byte), and one the ontology defines (an alias of xsd:string, or one
 * with facets), which is never a literal's own datatype, is checked by value.
 *
 * Accepted limits, which the finding text in Validate data words as such:
 * - A built-in datatype is checked by how values are written, not by value
 *   across types that don't derive from it: "3"^^xsd:integer for an
 *   xsd:nonNegativeInteger, or "1.0"^^xsd:decimal for an xsd:integer, is
 *   rejected though OWL counts it. Checking that by value would put every
 *   decimal type, a pattern and bounds on every number property.
 * - Text takes only xsd:string, not xsd:token or the other types derived from
 *   it, nor does a string datatype the ontology defines.
 */
function combineDatatypes(cls: string, ps: PropShape, defs: ReturnType<typeof datatypeDefinitions>, notes: string[]): void {
  const types = [...(ps.datatype ? [{ datatype: ps.datatype }] : ps.cls ? [{ cls: ps.cls }] : []), ...(ps.alsoTypes ?? [])];
  const datatypes = types.flatMap((t) => (t.datatype ? [t.datatype] : []));
  const classes = types.filter((t) => t.cls);
  if (!datatypes.length) return;
  const single = datatypes.length === 1 && !classes.length;
  if (single && !defs.has(datatypes[0])) {
    // One built-in (or unknown) datatype: its own values and those of the built-ins derived from it, so `only
    // xsd:integer` takes "1"^^xsd:byte. Nothing more is needed when nothing derives from it. Strings are the
    // exception: literals written as xsd:token, xsd:NCName and the like are rare, and listing ten datatypes on
    // every text property would make the shapes hard to read, so xsd:string stays one exact check.
    const derived = isStringType(datatypes[0]) ? [] : derivedTypes(datatypes[0]);
    if (derived.length) {
      delete ps.datatype;
      ps.codeType = { datatype: datatypes[0] };
      ps.values = { datatypes: [datatypes[0], ...derived], patterns: [] };
    }
    return;
  }
  const where = `<${cls}> <${ps.path}>`;
  const all = types.map((t) => `<${t.datatype ?? t.cls}>`).join(', ');
  delete ps.datatype;
  delete ps.cls;
  delete ps.alsoTypes;
  ps.codeType = types[0];
  // A literal is never an instance of a class, so a datatype and a class together allow nothing.
  const v = classes.length ? undefined : intersect(datatypes, defs);
  if (!v || v.empty) {
    ps.maxCount = 0;
    notes.push(single ? `${where}: values must be in ${all}, which has no values, so it can have none.` : `${where}: values must be all of ${all}, which have no values in common, so it can have none.`);
    return;
  }
  const decimal = v.root === NS.xsd + 'decimal';
  if (v.oneOf) {
    // sh:in compares whole literals, so it settles the datatype too; what else applies is kept beside it.
    const base = v.oneOf[0].datatype.value;
    ps.values = { datatypes: [base], min: v.min, max: v.max, minLength: v.minLength, maxLength: v.maxLength, oneOf: v.oneOf, patterns: v.patterns };
    if (!single) ps.codeType = { datatype: base };
    if (v.partial.length) notes.push(`${where}: values must be ${single ? `in ${all}` : `all of ${all}`}. The shapes check the list of values, but not ${v.partial.join(' or ')}.`);
    return;
  }
  // One datatype the ontology defines on a datatype Concord can't check by value (rdf:XMLLiteral, say) still needs
  // its values to be of that datatype: checking nothing would let any value through.
  const base = single && !v.root ? outsideBase(datatypes[0], defs) : undefined;
  ps.values = {
    // One datatype the ontology defines on a string is checked as an xsd:string, as a built-in one is (see above).
    datatypes: v.root ? (single && v.root === NS.xsd + 'string' ? [v.root] : family(v.root)) : base ? [base] : [],
    min: v.min,
    max: v.max,
    minLength: v.minLength,
    maxLength: v.maxLength,
    patterns: [...(v.whole ? [WHOLE_NUMBER_PATTERN] : []), ...v.patterns],
  };
  // Generated code keeps one datatype as declared: checking its values more widely doesn't change how they are read
  // (an integer the ontology defines stays a string in code, so a value past 2^53 isn't rounded).
  if (v.root && !single) ps.codeType = { datatype: decimal ? NS.xsd + (v.whole ? 'integer' : 'decimal') : v.root };
  const unchecked = [...v.partial.filter((p) => !base || p !== uncheckable(base)), ...(v.root || base ? [] : ['their datatype'])];
  if (unchecked.length)
    notes.push(`${where}: values must be ${single ? `in ${all}` : `all of ${all}`}. The shapes check what they can by value, but not ${unchecked.join(' or ')}, so they accept some values the ontology doesn't.`);
}

/**
 * Adds an `only` type to a property shape. Every such type applies, as does
 * the range: the narrowest is kept, and types none of which is narrower are
 * all kept (the first restriction's as the main one, and a restriction's over
 * the range's).
 */
function addOnlyType(ps: PropShape, t: ValueType, narrowerOrEqual: (a: ValueType, b: ValueType) => boolean): void {
  const cur: ValueType | undefined = ps.datatype ? { datatype: ps.datatype } : ps.cls ? { cls: ps.cls } : undefined;
  const range = ps.fromRange ? cur : undefined;
  delete ps.fromRange;
  // The types so far are already the narrowest, in order of preference. One as narrow as the new type
  // makes it redundant; otherwise it replaces those it is narrower than. A restriction goes before the range's.
  let types = [...(cur ? [cur] : []), ...(ps.alsoTypes ?? [])];
  if (!types.some((x) => narrowerOrEqual(x, t))) {
    types = types.filter((x) => !narrowerOrEqual(t, x));
    if (range && types[0] === range) types.unshift(t);
    else types.push(t);
  }
  delete ps.cls;
  delete ps.datatype;
  Object.assign(ps, types[0]);
  if (types.length > 1) ps.alsoTypes = types.slice(1);
  else delete ps.alsoTypes;
}

function applyRestriction(graph: OntologyGraph, ps: PropShape, r: Restriction, range: string[], narrowerOrEqual: (a: ValueType, b: ValueType) => boolean): void {
  const filler = r.filler && r.filler !== NS.owl + 'Thing' && r.filler !== NS.rdfs + 'Literal' ? r.filler : undefined;
  // A filler equal to the property's range adds no type constraint beyond the range.
  const sameAsRange = countsAll(range, filler);
  const typed = filler ? (isDatatype(graph, filler) ? { datatype: filler } : { cls: filler }) : {};
  const n = r.cardinality ?? 0;
  switch (r.kind) {
    case 'some':
      if (sameAsRange) ps.minCount = Math.max(ps.minCount ?? 0, 1);
      else ps.qualified.push({ shape: typed, min: 1 });
      break;
    case 'only':
      if (filler) addOnlyType(ps, typed, narrowerOrEqual);
      break;
    case 'value':
      // One that is text, a number or a date waits until the datatype is known.
      if (r.literal === undefined) askFor(ps, nn(r.filler!));
      break;
    case 'min':
      if (sameAsRange) ps.minCount = Math.max(ps.minCount ?? 0, n);
      else ps.qualified.push({ shape: typed, min: n });
      break;
    case 'max':
      if (sameAsRange) ps.maxCount = Math.min(ps.maxCount ?? Infinity, n);
      else ps.qualified.push({ shape: typed, max: n });
      break;
    case 'exactly':
      if (sameAsRange) {
        ps.minCount = Math.max(ps.minCount ?? 0, n);
        ps.maxCount = Math.min(ps.maxCount ?? Infinity, n);
      } else ps.qualified.push({ shape: typed, min: n, max: n });
      break;
  }
}

/** How many of its values have to be among these codes. Unlike an `only` rule it says nothing of the others. */
function countCodes(ps: PropShape, r: Restriction, codes: string[]): void {
  const n = r.kind === 'some' ? 1 : r.cardinality ?? 0;
  ps.qualified.push({ shape: { codes, ...(r.filler && { list: r.filler }) }, ...(r.kind !== 'max' && { min: n }), ...(r.kind !== 'some' && r.kind !== 'min' && { max: n }) });
}

/** Whether a rule with this filler counts every value of the property, not only those of a narrower type. */
function countsAll(range: string[], filler: string | undefined): boolean {
  return !filler || filler === NS.owl + 'Thing' || filler === NS.rdfs + 'Literal' || (range.length === 1 && range[0] === filler);
}

/**
 * Which checks of the finished property shape a rule set, so that each can show that rule's message. Where rules overlap
 * the strictest is the one checked, so only it is shown. Two that ask the same each show their own.
 */
function checksOf(graph: OntologyGraph, ps: PropShape, r: Restriction, range: string[], types: string[], emptied: boolean, codes: string[] | undefined): { check: Check; index?: number; codes?: string[] }[] {
  const out: { check: Check; index?: number; codes?: string[] }[] = [];
  const n = r.kind === 'some' ? 1 : r.cardinality ?? 0;
  const [least, most] = [['some', 'min', 'exactly'].includes(r.kind), ['max', 'exactly'].includes(r.kind)];
  if (codes) out.push({ check: 'in', codes });
  else if (r.kind === 'only' && r.filler) {
    if (types.includes(r.filler)) {
      if (ps.cls === r.filler) out.push({ check: 'cls' });
      else if (ps.datatype === r.filler) out.push({ check: 'datatype' });
      else if (ps.alsoTypes) ps.alsoTypes.forEach((t, index) => (t.cls ?? t.datatype) === r.filler && out.push({ check: 'alsoTypes', index }));
      // Several datatypes at once are one check, or none at all where no value is of every one.
      else if (ps.values) out.push({ check: 'values' });
      else if (emptied) out.push({ check: 'maxCount' });
    }
  } else if (r.kind === 'value') {
    out.push({ check: 'hasValues', index: askFor(ps, nn(r.filler!)) });
  } else if (!r.oneOf && countsAll(range, r.filler)) {
    if (least && n > 0 && ps.minCount === n) out.push({ check: 'minCount' });
    if (most && !emptied && ps.maxCount === n) out.push({ check: 'maxCount' });
  } else {
    const at = ps.qualified.findIndex((q) => (r.oneOf ? !q.shape.list && q.shape.codes?.length === r.oneOf.length && q.shape.codes.every((c) => r.oneOf!.includes(c)) : (q.shape.cls ?? q.shape.datatype ?? q.shape.list) === r.filler) && q.min === (least ? n : undefined) && q.max === (most ? n : undefined));
    if (at >= 0) out.push({ check: 'qualified', index: at });
  }
  if (r.nodeKind && ps.nodeKind) out.push({ check: 'nodeKind', ...(codes && { codes }) });
  const pattern = ps.addressPatterns?.indexOf(r.addressPattern ?? '') ?? -1;
  if (pattern >= 0) out.push({ check: 'addressPatterns', index: pattern, ...(codes && { codes }) });
  return out;
}

/**
 * A SHACL property shape has one message for all it checks, so checks that say something of their own get a property
 * shape for each message. The first has whatever is left; with no messages it is the shape as it was.
 */
function splitByMessage(ps: PropShape): (PropShape & { messages?: RuleMessage[]; first?: boolean })[] {
  const spoken = ps.anyOf?.filter((c) => c.messages);
  if (!ps.said && !spoken?.length) return [{ ...ps, first: true }];
  const base: PropShape = { ...ps, qualified: [...ps.qualified], ...(ps.alsoTypes && { alsoTypes: [...ps.alsoTypes] }) };
  const parts = new Map<string, PropShape & { messages: RuleMessage[] }>();
  const taken = { qualified: new Set<number>(), alsoTypes: new Set<number>(), addressPatterns: new Set<number>(), hasValues: new Set<number>() };
  spoken?.forEach(({ of, messages }, i) => parts.set(`choice ${i}`, { path: ps.path, ...(ps.strength && { strength: ps.strength }), qualified: [], messages: messages!, anyOf: [{ of }] }));
  if (spoken?.length) base.anyOf = ps.anyOf!.filter((c) => !c.messages);
  for (const { check, index, codes, messages } of ps.said ?? []) {
    // A further type can't share a property shape with the main one.
    const key = messages.map(messageText).join(' ') + (check === 'alsoTypes' ? ` ${index}` : codes ? ` ${codes.join(' ')}` : '');
    if (!parts.has(key)) parts.set(key, { path: ps.path, ...(ps.strength && { strength: ps.strength }), qualified: [], messages });
    const part = parts.get(key)!;
    if (check === 'qualified') {
      if (!part.qualified.includes(ps.qualified[index!])) part.qualified.push(ps.qualified[index!]);
      taken.qualified.add(index!);
    } else if (check === 'alsoTypes') {
      Object.assign(part, ps.alsoTypes![index!]);
      taken.alsoTypes.add(index!);
    } else if (check === 'addressPatterns') {
      part.addressPatterns = [...new Set([...(part.addressPatterns ?? []), ps.addressPatterns![index!]])];
      taken.addressPatterns.add(index!);
    } else if (check === 'hasValues') {
      part.hasValues = [...new Set([...(part.hasValues ?? []), ps.hasValues![index!]])];
      taken.hasValues.add(index!);
    } else if (check === 'in' && codes) {
      // The rule's own codes: a value that only another rule refuses isn't what this message is about.
      part.in = codes;
    } else {
      Object.assign(part, { [check]: ps[check] });
      delete base[check];
    }
  }
  // The codes are checked again only if the rules with messages don't come to the same.
  const own = (ps.said ?? []).flatMap((x) => (x.codes ? [x.codes] : []));
  if (own.length && own[0].filter((c) => own.every((codes) => codes.includes(c))).every((c) => ps.in!.includes(c))) delete base.in;
  base.qualified = ps.qualified.filter((_, i) => !taken.qualified.has(i));
  const also = (ps.alsoTypes ?? []).filter((_, i) => !taken.alsoTypes.has(i));
  const patterns = (ps.addressPatterns ?? []).filter((_, i) => !taken.addressPatterns.has(i));
  if (patterns.length) base.addressPatterns = patterns;
  else delete base.addressPatterns;
  const values = (ps.hasValues ?? []).filter((_, i) => !taken.hasValues.has(i));
  if (values.length) base.hasValues = values;
  else delete base.hasValues;
  if (also.length) base.alsoTypes = also;
  else delete base.alsoTypes;
  // The next type takes the main one's place, which a shape needs something in.
  if (base.alsoTypes && !base.cls && !base.datatype) {
    Object.assign(base, base.alsoTypes[0]);
    base.alsoTypes = base.alsoTypes.length > 1 ? base.alsoTypes.slice(1) : undefined;
  }
  const checks: Check[] = ['in', 'cls', 'datatype', 'values', 'minCount', 'maxCount', 'hasValues', 'nodeKind', 'addressPatterns'];
  const left = base.resource || base.qualified.length || base.anyOf?.length || checks.some((x) => base[x] !== undefined);
  return [...(left ? [base] : []), ...parts.values()].map((p, i) => ({ ...p, first: i === 0 }));
}

/** Named domain classes of a property, including members of a union domain. */
function domainMembers(graph: OntologyGraph, p: string): string[] {
  const out: string[] = [];
  for (const d of objects(graph.store, p, NS.rdfs + 'domain')) {
    if (d.termType === 'NamedNode') out.push(d.value);
    else for (const head of objects(graph.store, d, NS.owl + 'unionOf')) for (const m of readList(graph.store, head) ?? []) out.push(m.value);
  }
  return out;
}
