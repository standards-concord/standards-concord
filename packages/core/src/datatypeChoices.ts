/**
 * A rule whose allowed values are datatypes: the address of xsd:date itself, say, for a record of what a column holds.
 *
 * OWL 2 DL can't list a built-in datatype in an owl:oneOf, as that makes it an individual. So the rule is stored as
 * `only owl:Thing`, which claims nothing, and the addresses are annotations on its axiom (docs/profiles.md, "Datatypes as values"):
 *
 *   [ a owl:Axiom ; owl:annotatedSource v:Column ; owl:annotatedProperty rdfs:subClassOf ; owl:annotatedTarget _:rule ;
 *     dcterms:references xsd:date , xsd:string ] .
 *
 * Everywhere else it reads as any other rule that lists what it allows (`Restriction.oneOf`), and becomes sh:in in the shapes.
 */
import type { Store, Term } from 'n3';
import { NS, OWL2_DATATYPES, RDF_TYPE, XSD, isBuiltinDatatype } from './ns.js';
import { nn } from './rdf.js';

export const RULE_DATATYPE = NS.dcterms + 'references';
const ANNOTATED_TARGET = NS.owl + 'annotatedTarget';

const XSD_NAMES = new Set([...Object.values(XSD), ...OWL2_DATATYPES,
  ...['gMonthDay', 'gDay', 'gMonth', 'NMTOKEN', 'Name', 'NCName', 'QName', 'NOTATION', 'yearMonthDuration', 'dayTimeDuration'].map((n) => NS.xsd + n)]);

const isDeclaredDatatype = (store: Store, iri: string) => store.countQuads(nn(iri), nn(RDF_TYPE), nn(NS.rdfs + 'Datatype'), null) > 0;
/** Whether an address is a datatype's, as an annotation could hold any. */
export const isDatatypeValue = (store: Store, iri: string) => isBuiltinDatatype(iri) || isDeclaredDatatype(store, iri);
/** A datatype that exists, so that a slip such as xsd:strng isn't taken for one. */
export const isKnownDatatype = (store: Store, iri: string) => (iri.startsWith(NS.xsd) ? XSD_NAMES.has(iri) : isDatatypeValue(store, iri));

/** The datatypes that the annotations of a rule say it allows, sorted. None unless the rule itself claims nothing. */
export function datatypesOf(store: Store, rule: Term): string[] {
  if (rule.termType !== 'BlankNode' || !store.countQuads(rule as never, nn(NS.owl + 'allValuesFrom'), nn(NS.owl + 'Thing'), null)) return [];
  return [...new Set((store.getSubjects(nn(ANNOTATED_TARGET), rule as never, null) as Term[])
    .flatMap((a) => store.getObjects(a as never, nn(RULE_DATATYPE), null) as Term[])
    .filter((o) => o.termType === 'NamedNode' && isDatatypeValue(store, o.value)).map((o) => o.value))].sort();
}

/** The annotations that list this datatype for a rule, with the rule and the class it is on. */
export function choicesOfDatatype(store: Store, iri: string): { note: Term; rule: Term; holder?: string }[] {
  return (store.getSubjects(nn(RULE_DATATYPE), nn(iri), null) as Term[]).flatMap((note) => {
    const rule = (store.getObjects(note as never, nn(ANNOTATED_TARGET), null) as Term[])[0];
    if (!rule || !datatypesOf(store, rule).includes(iri)) return [];
    return [{ note, rule, holder: (store.getObjects(note as never, nn(NS.owl + 'annotatedSource'), null) as Term[])[0]?.value }];
  });
}
