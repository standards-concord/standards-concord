/**
 * What a data publisher has to say that no tool can work out from the data: its licence, who publishes it,
 * a contact point, how often it changes and where it came from. Reusers, and the AI agents reading data on
 * their behalf, can't infer these, so the validator asks for them.
 *
 * Advisory only: it never changes `conforms` or `valid`, is not counted in the summary and is not written
 * into the SHACL report. It looks only at nodes the data itself types as a dataset or catalogue (or as an
 * ontology class that is a subclass of one), checks whether the properties are present, and never fetches or
 * judges their values. Runs in the browser too (dataCheck.ts).
 */
import type { Quad } from 'n3';
import { RDF_TYPE } from './ns.js';

const DCAT = 'http://www.w3.org/ns/dcat#';
const DCT = 'http://purl.org/dc/terms/';
const PROV = 'http://www.w3.org/ns/prov#';
const VOID = 'http://rdfs.org/ns/void#';
const SCHEMA = ['http://schema.org/', 'https://schema.org/'];
const RDFS_SUBCLASS = 'http://www.w3.org/2000/01/rdf-schema#subClassOf';

/** Classes whose instances describe a dataset as a whole. */
export const DATASET_CLASSES = [`${DCAT}Dataset`, `${DCAT}Catalog`, `${VOID}Dataset`, ...SCHEMA.map((s) => `${s}Dataset`), ...SCHEMA.map((s) => `${s}DataCatalog`)];

/** The most dataset nodes a report lists, and checks. */
export const MAX_DATASETS = 20;

export type DatasetMetadataKey = 'licence' | 'publisher' | 'contact' | 'updates' | 'provenance';

interface Wanted {
  key: DatasetMetadataKey;
  label: string;
  /** Properties that say it, on the dataset itself. */
  properties: string[];
  /** Also accepted on one of the dataset's dcat:distribution nodes. */
  onDistribution?: boolean;
  suggest: string;
  why: string;
}

const s = (local: string) => SCHEMA.map((ns) => `${ns}${local}`);

export const DATASET_METADATA: Wanted[] = [
  {
    key: 'licence', label: 'Licence', properties: [`${DCT}license`, `${DCT}rights`, ...s('license')], onDistribution: true, suggest: 'dcterms:license',
    why: 'Without one, people and the agents working for them can’t tell what they may do with the data.',
  },
  {
    key: 'publisher', label: 'Publisher', properties: [`${DCT}publisher`, `${DCT}creator`, ...s('publisher'), ...s('creator')], suggest: 'dcterms:publisher',
    why: 'Reusers need to know who stands behind the data.',
  },
  {
    key: 'contact', label: 'Contact point', properties: [`${DCAT}contactPoint`, ...s('contactPoint')], suggest: 'dcat:contactPoint',
    why: 'It gives people somewhere to report a problem or ask a question.',
  },
  {
    key: 'updates', label: 'How current it is', properties: [`${DCT}accrualPeriodicity`, `${DCT}modified`, ...s('dateModified')], suggest: 'dcterms:accrualPeriodicity or dcterms:modified',
    why: 'Without it, nobody can tell whether the data is still up to date.',
  },
  {
    key: 'provenance', label: 'Where it came from', properties: [`${PROV}wasDerivedFrom`, `${PROV}wasGeneratedBy`, `${DCT}source`, `${DCT}provenance`, ...s('isBasedOn')], suggest: 'prov:wasDerivedFrom or dcterms:source',
    why: 'When data is combined, its trustworthiness depends on tracing each part to its source.',
  },
];

export interface DatasetMetadataItem {
  key: DatasetMetadataKey;
  label: string;
  /** Every dataset node says it. */
  found: boolean;
  /** Dataset nodes that don't (the first MAX_DATASETS). */
  missingOn: string[];
  /** A property to add, as a CURIE. */
  suggest: string;
  why: string;
}

export interface DatasetMetadata {
  /** Nodes the data describes as a dataset or catalogue (the first MAX_DATASETS); empty when there are none. */
  datasets: string[];
  /** One item per piece of information, in a fixed order; empty when there are no dataset nodes. */
  items: DatasetMetadataItem[];
}

/**
 * Checks the dataset descriptions in `data`. `hierarchy` is the ontology's rdfs:subClassOf quads (classHierarchy),
 * so an ontology class declared a subclass of dcat:Dataset counts too.
 */
export function checkDatasetMetadata(data: Quad[], hierarchy: Quad[] = []): DatasetMetadata {
  const datasetClasses = new Set(DATASET_CLASSES);
  // Subclasses of the dataset classes, in the ontology and in the data, to any depth.
  const subclassOf = [...hierarchy, ...data.filter((q) => q.predicate.value === RDFS_SUBCLASS && q.object.termType === 'NamedNode')];
  for (let grew = true; grew; ) {
    grew = false;
    for (const q of subclassOf) if (datasetClasses.has(q.object.value) && !datasetClasses.has(q.subject.value)) {
      datasetClasses.add(q.subject.value);
      grew = true;
    }
  }
  const datasets: string[] = [];
  const said = new Map<string, Set<string>>();
  const distributions = new Map<string, string[]>();
  for (const q of data) {
    const subject = q.subject.value;
    if (q.predicate.value === RDF_TYPE && datasetClasses.has(q.object.value) && !datasets.includes(subject) && datasets.length < MAX_DATASETS) datasets.push(subject);
    said.set(subject, (said.get(subject) ?? new Set()).add(q.predicate.value));
    if (q.predicate.value === `${DCAT}distribution` || SCHEMA.some((ns) => q.predicate.value === `${ns}distribution`))
      distributions.set(subject, [...(distributions.get(subject) ?? []), q.object.value]);
  }
  if (!datasets.length) return { datasets, items: [] };
  const has = (node: string, w: Wanted) => {
    const own = said.get(node);
    if (w.properties.some((p) => own?.has(p))) return true;
    return !!w.onDistribution && (distributions.get(node) ?? []).some((d) => w.properties.some((p) => said.get(d)?.has(p)));
  };
  return {
    datasets,
    items: DATASET_METADATA.map((w) => {
      const missingOn = datasets.filter((d) => !has(d, w));
      return { key: w.key, label: w.label, found: missingOn.length === 0, missingOn, suggest: w.suggest, why: w.why };
    }),
  };
}
