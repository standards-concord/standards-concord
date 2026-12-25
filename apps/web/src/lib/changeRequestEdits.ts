import type { ChangeOp, ChangeRequest, OntologyView } from '@concord/shared';
import { mapFieldRule } from '@concord/core/field-rules';
import type { FieldRule, Restriction, TermAnnotations } from '@concord/core/types';
import { expandIRI } from '@concord/core/names';
import { isValidLocalName } from '@concord/core/term-rules';
import { allTerms } from './ontology';

/** The same token updateOps uses for AI revisions, from the exact edits loaded by the page. */
export const changeEditsBasis = (cr: ChangeRequest) => `${cr.opsUpdatedAt ?? cr.createdAt} ${JSON.stringify(cr.ops)}`;

export type AddedOp = Extract<ChangeOp, { localName: string }>;
export const isAddedOp = (op: ChangeOp): op is AddedOp => 'localName' in op;

export function draftedNameError(op: AddedOp, name: string, namespace: string, view: OntologyView, ops: ChangeOp[], index: number) {
  const kind = op.op === 'addClass' || op.op === 'addConceptScheme' || op.op === 'addDatatype' ? 'class' : op.op === 'addObjectProperty' || op.op === 'addDatatypeProperty' || op.op === 'addEitherProperty' ? 'property' : 'individual';
  if (!isValidLocalName(name, kind)) return kind === 'class' ? 'Use UpperCamelCase letters and digits, starting with a capital letter.' : kind === 'property' ? 'Use lowerCamelCase letters and digits, starting with a small letter.' : 'Use letters, digits and hyphens, starting with a letter or digit.';
  if (allTerms(view).some((t) => t.iri === namespace + name) || ops.some((o, i) => i !== index && ((isAddedOp(o) && o.localName === name) || (o.op === 'renameTerm' && o.newLocalName === name)))) return 'This IRI is already used. Choose another local name.';
}

/**
 * For each edit, whether a property's fact values are literal text where that edit applies: a datatype
 * property in the ontology or added earlier in these edits, followed through renames, and no longer one once
 * removed or added again as an object property.
 */
export function literalFacts(ops: ChangeOp[], namespace: string, view?: OntologyView, prefixes: Record<string, string> = {}): (index: number) => (property: string) => boolean {
  const literal = new Set((view?.datatypeProperties ?? []).map((p) => p.iri));
  const before = ops.map((o) => {
    const snapshot = new Set(literal);
    if (o.op === 'addDatatypeProperty') literal.add(namespace + o.localName);
    else if (o.op === 'addObjectProperty' || o.op === 'addEitherProperty') literal.delete(namespace + o.localName);
    else if (o.op === 'removeTerm' || o.op === 'stopReusingTerm') literal.delete(expandIRI(o.iri, prefixes));
    // A rename keeps the old name as a deprecated term of the same kind, so both names hold literal text.
    else if (o.op === 'renameTerm' && literal.has(expandIRI(o.iri, prefixes))) literal.add(namespace + o.newLocalName);
    return snapshot;
  });
  return (index) => (property) => !!before[index]?.has(property);
}

/**
 * Rewrite references, never prose or annotation expectations (which record the starting values). References
 * are compared as the engine reads them (a CURIE, a full IRI or one in angle brackets). `literal` says which
 * properties hold literal fact values, which are data and never rewritten.
 */
export function rewriteOpIris(op: ChangeOp, oldIri: string, newIri: string, prefixes: Record<string, string> = {}, literal: (property: string) => boolean = () => false): ChangeOp {
  const iri = (value: string): string => (expandIRI(value, prefixes) === oldIri ? newIri : value);
  const list = (values: string[] | undefined) => values?.map(iri);
  const record = (values: Record<string, string[]>) => Object.fromEntries(Object.entries(values).map(([key, values]) => [iri(key), values.map(iri)]));
  const annotations = <T extends TermAnnotations>(a: T): T => ({ ...a, ...(a.source && { source: list(a.source) }), ...(a.mappings && { mappings: record(a.mappings) }) });
  const restriction = (r: Restriction): Restriction => ({ ...r, property: iri(r.property), ...(r.filler !== undefined && { filler: iri(r.filler) }), ...(r.oneOf && { oneOf: r.oneOf.map(iri) }), ...(r.anyOf && { anyOf: r.anyOf.map(iri) }),
    ...(r.fillerExpression !== undefined && { fillerExpression: r.fillerExpression.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|<[^>]*>|[^\s()]+/g, (token) => {
      if (token.startsWith('"') || token.startsWith("'")) return token;
      if (token.startsWith('<')) return `<${iri(token.slice(1, -1))}>`;
      const rewritten = iri(token);
      return rewritten === token ? token : `<${rewritten}>`;
    }) }),
  });
  const fieldRule = (r: FieldRule) => mapFieldRule(r, iri, (property) => literal(expandIRI(property, prefixes)));
  switch (op.op) {
    case 'addClass': return { ...annotations(op), ...(op.subClassOf && { subClassOf: list(op.subClassOf) }), ...(op.equivalentTo && { equivalentTo: list(op.equivalentTo) }), ...(op.disjointWith && { disjointWith: list(op.disjointWith) }), ...(op.restrictions && { restrictions: op.restrictions.map(restriction) }), ...(op.fieldRules && { fieldRules: op.fieldRules.map(fieldRule) }) };
    case 'addObjectProperty': return { ...annotations(op), ...(op.domain && { domain: list(op.domain) }), ...(op.range && { range: list(op.range) }), ...(op.subPropertyOf && { subPropertyOf: list(op.subPropertyOf) }), ...(op.inverseOf && { inverseOf: iri(op.inverseOf) }), ...(op.codeList && { codeList: iri(op.codeList) }) };
    case 'addDatatypeProperty': return { ...annotations(op), ...(op.domain && { domain: list(op.domain) }), ...(op.range && { range: list(op.range) }), ...(op.subPropertyOf && { subPropertyOf: list(op.subPropertyOf) }) };
    case 'addEitherProperty': return { ...annotations(op), ...(op.domain && { domain: list(op.domain) }), range: op.range.map(iri) };
    case 'setPropertyKind': return { ...op, iri: iri(op.iri), ...(op.range && { range: list(op.range) }) };
    case 'addDatatype': return { ...annotations(op), base: iri(op.base) };
    case 'setDatatype': return { ...op, iri: iri(op.iri), base: iri(op.base) };
    case 'reuseTerm': return { ...op, iri: iri(op.iri), ...(op.range && { range: list(op.range) }) };
    case 'addIndividual': return { ...annotations(op), types: op.types.map(iri), ...(op.facts && { facts: Object.fromEntries(Object.entries(op.facts).map(([property, values]) => [iri(property), literal(expandIRI(property, prefixes)) ? values : values.map(iri)])) }) };
    case 'addConceptScheme': return annotations(op);
    case 'addConcept': return { ...annotations(op), scheme: iri(op.scheme), ...(op.broader && { broader: iri(op.broader) }) };
    case 'reuseConcept': return { ...op, iri: iri(op.iri), scheme: iri(op.scheme), ...(op.broader && { broader: iri(op.broader) }) };
    case 'updateAnnotations': return { ...op, iri: iri(op.iri), set: annotations(op.set) };
    case 'updateConcept': return { ...op, iri: iri(op.iri) };
    case 'moveConcept': return { ...op, iri: iri(op.iri), broader: op.broader === null ? null : iri(op.broader), ...(op.scheme && { scheme: iri(op.scheme) }), ...(op.expect && { expect: { broader: op.expect.broader === null ? null : iri(op.expect.broader) } }) };
    case 'addConceptToScheme': return { ...op, iri: iri(op.iri), scheme: iri(op.scheme), ...(op.broader && { broader: iri(op.broader) }) };
    case 'removeConceptFromScheme': return { ...op, iri: iri(op.iri), scheme: iri(op.scheme) };
    case 'setCodeOrder': return { ...op, scheme: iri(op.scheme), order: op.order && op.order.map(iri), ...(op.expect && { expect: op.expect.map(iri) }) };
    case 'setCodeList': return { ...op, property: iri(op.property), scheme: op.scheme === null ? null : iri(op.scheme), ...(op.onClass && { onClass: iri(op.onClass) }) };
    case 'setSuperClasses': return { ...op, iri: iri(op.iri), superClasses: op.superClasses.map(iri) };
    case 'setDomainRange': return { ...op, iri: iri(op.iri), ...(op.domain && { domain: list(op.domain) }), ...(op.range && { range: list(op.range) }) };
    case 'addRestriction': case 'removeRestriction': case 'updateRestriction': return { ...op, classIri: iri(op.classIri), restriction: restriction(op.restriction) };
    case 'addFieldRule': case 'removeFieldRule': case 'updateFieldRule': return { ...op, classIri: iri(op.classIri), rule: fieldRule(op.rule) };
    case 'addDisjointness': case 'removeDisjointness': return { ...op, classes: op.classes.map(iri) };
    case 'deprecateTerm': case 'deprecateConcept': return { ...op, iri: iri(op.iri), ...(op.replacedBy && { replacedBy: iri(op.replacedBy) }) };
    case 'setCharacteristics': case 'setOrdered': case 'removeTerm': case 'stopReusingTerm': case 'renameTerm': case 'addImport': return { ...op, iri: iri(op.iri) };
    case 'setProfile': return op;
    case 'setMetadata': {
      const set = { ...op.set };
      for (const key of ['versionIRI', 'priorVersion', 'license', 'publisher', 'preferredNamespace'] as const) if (set[key] !== undefined) set[key] = iri(set[key]);
      for (const key of ['backwardCompatibleWith', 'incompatibleWith', 'creators', 'contributors'] as const) if (set[key]) set[key] = list(set[key]);
      return { ...op, set };
    }
    default: { const unreachable: never = op; return unreachable; }
  }
}

/** Rename the new term and every reference to it in one immutable edit list. */
export function renameDraftedTerm(ops: ChangeOp[], index: number, name: string, namespace: string, prefixes: Record<string, string> = {}, view?: OntologyView): ChangeOp[] {
  const op = ops[index];
  if (!op || !isAddedOp(op)) return ops;
  const literal = literalFacts(ops, namespace, view, prefixes);
  return ops.map((other, i) => {
    const rewritten = rewriteOpIris(other, namespace + op.localName, namespace + name, prefixes, literal(i));
    return i === index && isAddedOp(rewritten) ? { ...rewritten, localName: name } : rewritten;
  });
}

/** The other edits that refer to the term this edit adds (or the code it takes from another vocabulary), or to the new name this edit gives a term. */
export function dependentEdits(ops: ChangeOp[], index: number, namespace: string, prefixes: Record<string, string> = {}, view?: OntologyView): number[] {
  const op = ops[index];
  const provided = !op ? undefined : isAddedOp(op) ? namespace + op.localName : op.op === 'renameTerm' ? namespace + op.newLocalName : op.op === 'reuseConcept' ? expandIRI(op.iri, prefixes) : undefined;
  if (!provided) return [];
  const literal = literalFacts(ops, namespace, view, prefixes);
  return ops.flatMap((other, i) => i !== index && JSON.stringify(other) !== JSON.stringify(rewriteOpIris(other, provided, namespace + '__removed__', prefixes, literal(i))) ? [i] : []);
}
