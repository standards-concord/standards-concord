import { addressPatternText, datatypeText, expandIRI, isOrderedProperty, localName as localNameOf, NS, restrictionKey, startsWithPattern, type OntologyGraph } from '@concord/core';
import type { ChangeOp, Restriction, RuleMessage } from '@concord/core/types';
import { describeFieldRuleOp, fieldRuleOps, proposedFieldRule } from './fieldRuleProposals.js';
import { TEXT_ANNOTATIONS } from '@concord/core/term-rules';
import type { ProposedTerm } from '../llm/schemas.js';

/** "volunteering opportunity" -> "VolunteeringOpportunity" / "volunteeringOpportunity" */
export function toLocalName(label: string, kind: ProposedTerm['kind']): string {
  const upper = kind === 'class' || kind === 'datatype';
  const words = label
    .replace(/['’]/g, '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  const camel = words.map((w, i) => (i === 0 && !upper ? w[0].toLowerCase() + w.slice(1) : w[0].toUpperCase() + w.slice(1))).join('');
  const name = /^[0-9]/.test(camel) ? `_${camel}` : camel;
  if (upper) return name;
  return name[0].toLowerCase() + name.slice(1);
}

const isFullIri = (s: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s);

/**
 * Resolves the label/CURIE/localName references a model (or a person) uses to
 * real IRIs: first the terms added in the same proposal, then CURIEs, then
 * existing terms by local name or label.
 */
export class TermResolver {
  private byName = new Map<string, string>();
  readonly warnings: string[] = [];

  constructor(
    private graph: OntologyGraph,
    newTerms: { localName: string }[] = [],
  ) {
    const view = graph.view();
    const all = [...view.classes, ...view.objectProperties, ...view.datatypeProperties, ...(view.eitherProperties ?? []), ...view.annotationProperties, ...(view.datatypes ?? []), ...view.individuals, ...view.concepts, ...view.conceptSchemes];
    for (const t of all) {
      this.byName.set(localNameOf(t.iri).toLowerCase(), t.iri);
      if (t.label) this.byName.set(t.label.toLowerCase(), t.iri);
    }
    for (const t of newTerms) this.byName.set(t.localName.toLowerCase(), graph.namespace + t.localName);
  }

  resolve(ref: string, kind: ProposedTerm['kind'] = 'class'): string {
    const s = ref.trim().replace(/^<|>$/g, '');
    if (isFullIri(s)) return s;
    const curie = s.match(/^([A-Za-z][\w-]*):(\S+)$/);
    if (curie) {
      const prefixes: Record<string, string> = { xsd: NS.xsd, rdfs: NS.rdfs, owl: NS.owl, skos: NS.skos, schema: NS.schema, prov: NS.prov, dcterms: NS.dcterms, foaf: NS.foaf, ...this.graph.prefixes };
      if (prefixes[curie[1]]) {
        const iri = expandIRI(s, prefixes);
        // A CURIE in our own namespace may still refer to a new term.
        return iri;
      }
    }
    const hit = this.byName.get(s.toLowerCase()) ?? this.byName.get(toLocalName(s, kind).toLowerCase());
    if (hit) return hit;
    const minted = this.graph.namespace + toLocalName(s, kind);
    this.warnings.push(`"${ref}" did not match an existing term; assumed ${minted}.`);
    return minted;
  }
}

/** Compile the model's flat proposal into engine ChangeOps. */
export function proposalToOps(graph: OntologyGraph, terms: ProposedTerm[], source?: string | string[]): { ops: ChangeOp[]; warnings: string[] } {
  const adds = terms
    .filter((t) => t.action === 'add')
    .map((t) => ({ ...t, localName: t.localName ? toLocalName(t.localName, t.kind) === t.localName ? t.localName : toLocalName(t.localName, t.kind) : toLocalName(t.label ?? 'Unnamed', t.kind) }));
  const added = new Set(adds.map((t) => graph.namespace + t.localName));
  const resolver = new TermResolver(graph, adds as { localName: string }[]);
  const ops: ChangeOp[] = [];
  /** Restrictions on reused classes, which may name properties this proposal adds. */
  const late: ChangeOp[] = [];
  const dropped: ChangeOp[] = [];
  /** Rules that others have taken the place of, which two entries about one class would both do. */
  const replaced = new Set<Restriction>();
  const r = (x: string, k: ProposedTerm['kind'] = 'class') => resolver.resolve(x, k);
  const restrictions = (t: ProposedTerm): Restriction[] =>
    (t.restrictions ?? []).map((x) => ({
      property: r(x.property, 'objectProperty'),
      kind: x.kind,
      filler: x.filler ? r(x.filler) : undefined,
      ...(x.oneOf?.length && { oneOf: x.oneOf.map((code) => r(code, 'individual')) }),
      ...(x.anyOf?.length && { anyOf: x.anyOf.map((k) => r(k)) }),
      cardinality: x.cardinality,
      ...(x.strength && x.strength !== 'must' && { strength: x.strength }),
      ...(x.message?.trim() && { messages: [{ text: x.message, language: 'en' }] }),
      ...(x.kind === 'value' && x.value !== undefined && { literal: x.value }),
      ...(x.webAddress && { nodeKind: 'iri' as const }),
      ...(x.addressStartsWith?.length && { nodeKind: 'iri' as const, addressPattern: startsWithPattern(x.addressStartsWith) }),
    }));
  /** Adds a class's rules. One that is there already at another strength is swapped for the new one, and keeps its message unless given another. */
  const ruleOps = (classIri: string, t: ProposedTerm): ChangeOp[] =>
    restrictions(t).flatMap((restriction, i, all): ChangeOp[] => {
      const key = (x: Restriction) => restrictionKey({ ...x, strength: undefined, property: expandIRI(x.property, graph.prefixes), filler: x.filler && expandIRI(x.filler, graph.prefixes), ...(x.oneOf && { oneOf: x.oneOf.map((code) => expandIRI(code, graph.prefixes)) }), ...(x.anyOf && { anyOf: x.anyOf.map((k) => expandIRI(k, graph.prefixes)) }) });
      const cls = graph.term(expandIRI(classIri, graph.prefixes));
      const same = cls?.kind === 'class' ? cls.restrictions.find((x) => key(x) === key(restriction)) : undefined;
      const { message, webAddress, addressStartsWith } = t.restrictions![i];
      // What the rule asks of addresses once this is done, given what it asks now.
      const addresses = (was: Restriction): Pick<Restriction, 'nodeKind' | 'addressPattern'> => {
        const nodeKind = restriction.nodeKind ?? (webAddress === undefined ? was.nodeKind : undefined);
        const addressPattern = nodeKind && (addressStartsWith ? restriction.addressPattern : was.addressPattern);
        return { ...(nodeKind && { nodeKind }), ...(addressPattern && { addressPattern }) };
      };
      // Other codes for the same property, as strictly: these take their place, as in the form.
      const property = expandIRI(restriction.property, graph.prefixes);
      const alike = (x: Restriction) => x.kind === 'only' && x.oneOf && expandIRI(x.property, graph.prefixes) === property && x.strength === restriction.strength;
      // Only the first of several proposed at once does so, and a rule that is proposed again stays.
      const others = !same && restriction.kind === 'only' && restriction.oneOf && cls?.kind === 'class' && all.findIndex(alike) === i ? cls.restrictions.filter((x) => alike(x) && !replaced.has(x) && !all.some((y) => key(y) === key(x))) : [];
      if (others.length) {
        others.forEach((x) => replaced.add(x));
        const said = [...(others[0].messages ?? []).filter((m) => !(message?.trim() && m.language === 'en')), ...(restriction.messages ?? [])];
        return [...others.map((x): ChangeOp => ({ op: 'removeRestriction', classIri, restriction: x })), { op: 'addRestriction', classIri, restriction: { ...restriction, ...(said.length && { messages: said }), ...addresses(others[0]) } }];
      }
      const messages = message?.trim() ? [...(same?.messages ?? []).filter((m) => m.language !== 'en'), ...restriction.messages!] : same?.messages;
      if (same && same.strength === restriction.strength && (message?.trim() || webAddress !== undefined || addressStartsWith))
        return [{ op: 'updateRestriction', classIri, restriction: same, set: { ...(message?.trim() && { messages }), ...(webAddress !== undefined && !restriction.addressPattern && { nodeKind: webAddress ? 'iri' as const : null }), ...(addressStartsWith && webAddress !== false && { addressPattern: restriction.addressPattern ?? null }) } }];
      if (!same || same.strength === restriction.strength) return [{ op: 'addRestriction', classIri, restriction }];
      return [{ op: 'removeRestriction', classIri, restriction: same }, { op: 'addRestriction', classIri, restriction: { ...restriction, ...(messages && { messages }), ...addresses(same) } }];
    });
  /** Rules between a class's properties, once all that this proposal adds is there. */
  const betweenOps = (classIri: string, t: ProposedTerm): ChangeOp[] => {
    const named = (iri: string, not: ProposedTerm['kind']) => terms.find((x) => x.kind !== not && (x.action === 'add' ? graph.namespace + toLocalName(x.localName ?? x.label ?? '', x.kind) : ['reuse', 'update'].includes(x.action) && r(x.existing ?? '', x.kind)) === iri);
    const holds = (p: string, values: string[]) => {
      const added = named(p, 'class');
      const kind = added?.kind ?? graph.term(p)?.kind;
      if (kind !== 'eitherProperty') return { codes: kind === 'objectProperty' };
      // Links or text: codes if any value is the name of one. Otherwise text, of the one datatype the property takes, or plain text.
      const codes = values.some((v) => { const iri = expandIRI(v, graph.prefixes); return iri !== v && (graph.isDeclared(iri) || !!named(iri, 'class')); });
      const texts = (added?.range?.map((x) => r(x)) ?? graph.view().eitherProperties?.find((x) => x.iri === p)?.range ?? []).filter((x) => x.startsWith(NS.xsd));
      return { codes, ...(!codes && { datatype: texts.length === 1 ? texts[0] : `${NS.xsd}string` }) };
    };
    const rules = (t.fieldRules ?? []).map((x) => proposedFieldRule(x, r, holds));
    if (rules.includes(undefined)) resolver.warnings.push(`A rule between properties of <${classIri}> was left out, because it doesn't say everything it needs to.`);
    return fieldRuleOps(graph, classIri, rules.filter((x) => x !== undefined));
  };
  const src = source === undefined ? undefined : Array.isArray(source) ? source : [source];

  const currentBase = (iri: string) => graph.view().datatypes?.find((d) => d.iri === iri)?.base;

  // Reused terms come before anything that refers to them.
  for (const t of terms) {
    if (t.action !== 'reuse') continue;
    const iri = r(t.existing ?? '', t.kind);
    if (TEXT_ANNOTATIONS.has(iri)) {
      resolver.warnings.push(`<${iri}> needs no reuse: name it in a class's restrictions directly.`);
      continue;
    }
    if (t.kind === 'individual' || t.kind === 'datatype') {
      resolver.warnings.push(`<${iri}> was not reused: only classes and properties of other vocabularies can be.`);
      continue;
    }
    if (!graph.isDeclared(iri)) ops.push({ op: 'reuseTerm', iri, kind: t.kind, label: t.label ?? localNameOf(iri), comment: t.comment, ...(t.kind === 'eitherProperty' && t.range?.length && { range: t.range.map((x) => r(x)) }) });
    late.push(...ruleOps(iri, t), ...betweenOps(iri, t));
  }

  // Adds first (datatypes, classes, then properties, then individuals) so later references resolve.
  const order = { datatype: 0, class: 1, objectProperty: 2, datatypeProperty: 3, eitherProperty: 3, individual: 4 } as const;
  for (const t of [...adds].sort((a, b) => order[a.kind] - order[b.kind])) {
    const base = {
      localName: t.localName,
      label: t.label ?? t.localName,
      definition: t.definition ?? `TODO: definition for ${t.label ?? t.localName}`,
      comment: t.comment,
      altLabels: t.altLabels,
      source: src,
      editorialNote: t.reason,
    };
    const ordered = t.ordered && { ordered: true };
    if (t.kind === 'datatype')
      ops.push({ op: 'addDatatype', ...base, base: r(t.base ?? 'xsd:string'), values: t.values, facets: t.facets });
    else if (t.kind === 'class') {
      // A rule about a property that this proposal adds has to wait until it's there, with its range.
      const all = restrictions(t);
      const waits = (x: Restriction) => [x.property, x.filler, ...(x.oneOf ?? []), ...(x.anyOf ?? [])].some((iri) => iri && added.has(iri));
      ops.push({ op: 'addClass', ...base, subClassOf: t.superClasses?.map((x) => r(x)), disjointWith: t.disjointWith?.map((x) => r(x)), restrictions: all.filter((x) => !waits(x)) });
      late.push(...all.filter(waits).map((restriction): ChangeOp => ({ op: 'addRestriction', classIri: graph.namespace + t.localName, restriction })));
      late.push(...betweenOps(graph.namespace + t.localName, t));
    }
    else if (t.kind === 'objectProperty')
      ops.push({ op: 'addObjectProperty', ...base, domain: t.domain?.map((x) => r(x)), range: t.range?.map((x) => r(x)), characteristics: t.characteristics, ...ordered });
    else if (t.kind === 'datatypeProperty')
      ops.push({
        op: 'addDatatypeProperty',
        ...base,
        domain: t.domain?.map((x) => r(x)),
        range: t.range?.map((x) => r(x)) ?? [NS.xsd + 'string'],
        functional: t.characteristics?.includes('functional'),
        ...ordered,
      });
    else if (t.kind === 'eitherProperty')
      ops.push({ op: 'addEitherProperty', ...base, domain: t.domain?.map((x) => r(x)), range: t.range?.map((x) => r(x)) ?? [NS.owl + 'Thing', NS.xsd + 'string'], ...ordered });
    else ops.push({ op: 'addIndividual', ...base, types: (t.types ?? []).map((x) => r(x)) });
  }

  ops.push(...late);

  for (const t of terms) {
    if (t.action === 'add' || t.action === 'reuse') continue;
    const iri = r(t.existing ?? t.localName ?? t.label ?? '', t.kind);
    if (t.action === 'stop-reusing') {
      dropped.push({ op: 'stopReusingTerm', iri });
      continue;
    }
    if (t.action === 'deprecate') {
      ops.push({ op: 'deprecateTerm', iri, reason: t.reason ?? 'Deprecated', replacedBy: t.replacedBy ? r(t.replacedBy, t.kind) : undefined });
      continue;
    }
    const set = { label: t.label, definition: t.definition, comment: t.comment, altLabels: t.altLabels };
    if (Object.values(set).some((v) => v !== undefined)) ops.push({ op: 'updateAnnotations', iri, set: JSON.parse(JSON.stringify(set)) });
    if (t.kind === 'datatype' && (t.values || t.facets)) ops.push({ op: 'setDatatype', iri, base: t.base ? r(t.base) : (currentBase(iri) ?? NS.xsd + 'string'), values: t.values, facets: t.facets });
    if (t.superClasses) ops.push({ op: 'setSuperClasses', iri, superClasses: t.superClasses.map((x) => r(x)) });
    const kinds = graph.kindsOf(expandIRI(iri, graph.prefixes));
    const becomes = t.kind === 'eitherProperty' && !kinds.has('eitherProperty') && (kinds.has('objectProperty') || kinds.has('datatypeProperty'));
    if (becomes) ops.push({ op: 'setPropertyKind', iri, kind: 'eitherProperty', ...(t.range && { range: t.range.map((x) => r(x)) }) });
    const range = becomes ? undefined : t.range?.map((x) => r(x));
    if (t.domain || range) ops.push({ op: 'setDomainRange', iri, domain: t.domain?.map((x) => r(x)), range });
    ops.push(...ruleOps(iri, t), ...betweenOps(iri, t));
    if (t.disjointWith?.length) ops.push({ op: 'addDisjointness', classes: [iri, ...t.disjointWith.map((x) => r(x))] });
    if (t.characteristics) ops.push({ op: 'setCharacteristics', iri, characteristics: t.characteristics });
    // Said again of a property that already has it, it's no change.
    if (t.ordered !== undefined && (kinds.has('eitherProperty') || kinds.has('objectProperty') || kinds.has('datatypeProperty')) && t.ordered !== isOrderedProperty(graph.store, expandIRI(iri, graph.prefixes))) ops.push({ op: 'setOrdered', iri, ordered: t.ordered });
  }
  // Last, so that a proposal can take away what used the term first.
  ops.push(...dropped);
  return { ops, warnings: resolver.warnings };
}

const inOrder = (op: { ordered?: boolean }) => (op.ordered ? ', in order' : '');
const strengthText = (r: Restriction) => (r.strength ? ` (advice: ${r.strength})` : '');

/** What a rule says to people and asks of its values' names, where it does. */
const notesText = (r: { messages?: RuleMessage[]; nodeKind?: 'iri' | null; addressPattern?: string | null }) =>
  `${r.addressPattern ? `; the web address of each value has to ${addressPatternText(r.addressPattern)}` : r.nodeKind ? '; each value needs a web address' : ''}${r.messages?.length ? `; message: ${r.messages.map((m) => `“${m.text}”${m.language && m.language !== 'en' ? ` (${m.language})` : ''}`).join(', ')}` : ''}`;

/** Human-readable one-liners for a ChangeOp, used in prompts, timelines and agent responses. */
export function describeOp(op: ChangeOp, compact: (iri: string) => string): string {
  switch (op.op) {
    case 'addConceptScheme':
      return `Create the code list “${op.label}”`;
    case 'addConcept':
      return `Add code “${op.label}”${op.notation ? ` (${op.notation})` : ''} to ${compact(op.scheme)}`;
    case 'reuseConcept':
      return `Add “${op.label}” (${compact(op.iri)}), from another vocabulary,${op.notation ? ` as ${op.notation},` : ''} to ${compact(op.scheme)}`;
    case 'updateConcept':
      return `Edit the code or code list “${compact(op.iri)}”: ${Object.keys(op.set).join(', ')}`;
    case 'moveConcept':
      return `Move code “${compact(op.iri)}” ${op.broader ? `under ${compact(op.broader)}` : `to the top of ${op.scheme ? compact(op.scheme) : 'its code list'}`}`;
    case 'addConceptToScheme':
      return `Put code “${compact(op.iri)}” in ${compact(op.scheme)} as well${op.broader ? `, under ${compact(op.broader)}` : ''}`;
    case 'removeConceptFromScheme':
      return `Take code “${compact(op.iri)}” out of ${compact(op.scheme)}`;
    case 'setCodeOrder':
      return op.order ? `Put the codes of ${compact(op.scheme)} in this order: ${op.order.slice(0, 20).map(compact).join(', ')}${op.order.length > 20 ? ` and ${op.order.length - 20} more` : ''}` : `Stop using a chosen order for the codes of ${compact(op.scheme)}`;
    case 'setCodeList':
      return `${op.scheme ? 'Set' : 'Clear'} the code list of ${compact(op.property)}${op.onClass ? ` on ${compact(op.onClass)}` : ''}${op.scheme ? ` to ${compact(op.scheme)}` : ''}`;
    case 'deprecateConcept':
      return `Deprecate code “${compact(op.iri)}”: ${op.reason}`;
    case 'addClass':
      return `Add class ${op.localName} ("${op.label}")${op.subClassOf?.length ? `, subclass of ${op.subClassOf.map(compact).join(', ')}` : ''}: ${op.definition}${(op.fieldRules ?? []).map((rule) => `; ${describeFieldRuleOp({ op: 'addFieldRule', classIri: op.localName, rule }, compact)}`).join('')}`;
    case 'addObjectProperty':
      return `Add object property ${op.localName} (${(op.domain ?? []).map(compact).join(' or ') || 'any'} → ${op.codeList ? `code list ${compact(op.codeList)}` : (op.range ?? []).map(compact).join(' or ') || 'any'}${inOrder(op)}): ${op.definition}`;
    case 'addDatatypeProperty':
      return `Add datatype property ${op.localName} (${(op.domain ?? []).map(compact).join(' or ') || 'any'} → ${(op.range ?? []).map(compact).join(' or ') || 'literal'}${inOrder(op)}): ${op.definition}`;
    case 'addEitherProperty':
      return `Add property ${op.localName}, which takes links or text (${(op.domain ?? []).map(compact).join(' or ') || 'any'} → ${op.range.map(compact).join(' or ')}${inOrder(op)}): ${op.definition}`;
    case 'setPropertyKind':
      return `Make ${compact(op.iri)} ${{ eitherProperty: 'take links or text', objectProperty: 'an object property, which takes only links', datatypeProperty: 'a datatype property, which takes only text and other values' }[op.kind] ?? op.kind}${op.range?.length ? ` (${op.range.map(compact).join(' or ')})` : ''}`;
    case 'addDatatype':
      return `Add datatype ${op.localName} (${datatypeText(op, compact)}): ${op.definition}`;
    case 'setDatatype':
      return `Change what the datatype ${compact(op.iri)} allows to ${datatypeText(op, compact)}`;
    case 'reuseTerm':
      return `Reuse ${compact(op.iri)} (“${op.label}”) from another vocabulary`;
    case 'addIndividual':
      return `Add individual ${op.localName} of type ${op.types.map(compact).join(', ')}`;
    case 'updateAnnotations':
      return `Update ${compact(op.iri)}: ${Object.entries(op.set)
        .map(([k, v]) => `${k} → ${Array.isArray(v) ? v.join(', ') : v}`)
        .join('; ')}`;
    case 'setSuperClasses':
      return `Set superclasses of ${compact(op.iri)} to ${op.superClasses.map(compact).join(', ') || 'none'}`;
    case 'setDomainRange':
      return `Set ${compact(op.iri)} ${op.domain ? `domain ${op.domain.map(compact).join(', ')}` : ''} ${op.range ? `range ${op.range.map(compact).join(', ')}` : ''}`.trim();
    case 'addRestriction':
      return `Add restriction on ${compact(op.classIri)}: ${compact(op.restriction.property)} ${op.restriction.kind} ${op.restriction.cardinality ?? ''} ${op.restriction.filler ? compact(op.restriction.filler) : op.restriction.oneOf ? `one of ${op.restriction.oneOf.map(compact).join(', ')}` : op.restriction.anyOf ? op.restriction.anyOf.map(compact).join(' or ') : op.restriction.literal ?? ''}`.replace(/\s+/g, ' ').trimEnd() + strengthText(op.restriction) + notesText(op.restriction);
    case 'removeRestriction':
      return `Remove restriction on ${compact(op.classIri)}: ${compact(op.restriction.property)} ${op.restriction.kind}${strengthText(op.restriction)}`;
    case 'updateRestriction': {
      const { messages, nodeKind, addressPattern } = op.set ?? {};
      const parts = [
        ...(messages ? [messages.length ? notesText({ messages }).slice(2) : 'remove its message'] : []),
        ...(addressPattern ? [notesText({ addressPattern }).slice(2)] : addressPattern === null && nodeKind !== null ? ['web addresses no longer have to look a certain way'] : []),
        ...(nodeKind !== undefined && !addressPattern ? [nodeKind ? 'each value needs a web address' : 'values no longer need a web address'] : []),
      ];
      return `Change the restriction on ${compact(op.classIri)}, ${compact(op.restriction.property)} ${op.restriction.kind}${strengthText(op.restriction)}: ${parts.join('; ')}`;
    }
    case 'addFieldRule':
    case 'removeFieldRule':
    case 'updateFieldRule':
      return describeFieldRuleOp(op, compact);
    case 'addDisjointness':
      return `Declare ${op.classes.map(compact).join(', ')} disjoint`;
    case 'removeDisjointness':
      return `Remove disjointness between ${op.classes.map(compact).join(', ')}`;
    case 'setCharacteristics':
      return `Set characteristics of ${compact(op.iri)} to ${op.characteristics.join(', ') || 'none'}`;
    case 'setOrdered':
      return op.ordered ? `Keep the values of ${compact(op.iri)} in order, in a list` : `Stop keeping the values of ${compact(op.iri)} in order`;
    case 'deprecateTerm':
      return `Deprecate ${compact(op.iri)}${op.replacedBy ? ` (replaced by ${compact(op.replacedBy)})` : ''}: ${op.reason}`;
    case 'stopReusingTerm':
      return `Stop reusing ${compact(op.iri)}`;
    case 'removeTerm':
      return `Remove ${compact(op.iri)}`;
    case 'renameTerm':
      return `Rename ${compact(op.iri)} to ${op.newLocalName} (old IRI deprecated)`;
    case 'setMetadata':
      return `Update ontology metadata: ${Object.entries(op.set).map(([k, v]) => k === 'licenseStatus' ? (v === 'none' ? 'no licence is stated' : v ? 'the licence isn’t known' : k) : k).join(', ')}`;
    case 'setProfile':
      return op.profile ? 'Make the ontology a profile: rules about other vocabularies’ classes hold only for data that follows it' : 'Stop the ontology being a profile: rules about other vocabularies’ classes are claimed of everything in them';
    case 'addImport':
      return `Import ${op.iri}`;
  }
}
