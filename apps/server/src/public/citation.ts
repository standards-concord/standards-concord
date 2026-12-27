import type { OntologyMetadata } from '@concord/core/types';
import { knownLicence } from '../licences.js';

/**
 * How to cite an ontology or one of its versions, in the forms people paste: a line of text, BibTeX, and
 * CITATION.cff (which GitHub shows as "Cite this repository" and Zenodo reads). One source, so they agree.
 */
/** Served beside each version's page, and at the top of its repository. */
export const CITATION_FILE = 'CITATION.cff';

export interface Citation {
  /** People or organisations, as written. Never empty: CITATION.cff needs one. */
  authors: string[];
  title: string;
  /** Absent for the working draft. */
  version?: string;
  /** YYYY-MM-DD. */
  date?: string;
  /** The ontology's IRI, or the version's. */
  url: string;
  /** The ontology's own IRI, when `url` is a version's. */
  ontologyIRI: string;
  description?: string;
  licence?: string;
  /** The repository that holds it, as https://github.com/<owner>/<repo>. */
  repository?: string;
  /** Its DOI: the version's own, or (at the top of the repository) the one for all its versions. */
  doi?: string;
}

const isIri = (v: string) => /^[a-z][a-z0-9+.-]*:[^\s]+$/i.test(v);

export function citationOf(meta: OntologyMetadata, opts: { title: string; ontologyIRI: string; version?: string; date?: string; repository?: string; doi?: string }): Citation {
  const title = meta.title ?? opts.title;
  const named = meta.creators.filter((c) => !isIri(c));
  const authors = named.length ? named : meta.publisher && !isIri(meta.publisher) ? [meta.publisher] : [`${title} contributors`];
  return {
    authors,
    title,
    version: opts.version,
    date: (opts.date ?? meta.issued)?.slice(0, 10),
    url: opts.version && meta.versionIRI ? meta.versionIRI : opts.ontologyIRI,
    ontologyIRI: opts.ontologyIRI,
    description: meta.description?.replace(/\s+/g, ' ').trim() || undefined,
    licence: meta.license,
    repository: opts.repository,
    doi: opts.doi,
  };
}

/** A YAML double-quoted string (JSON's escapes are YAML's). */
const q = (s: string) => JSON.stringify(s);

export function citationCff(c: Citation): string {
  const spdx = knownLicence(c.licence)?.spdx;
  const lines = [
    '# How to cite this ontology. GitHub shows it as "Cite this repository". Written by Concord.',
    'cff-version: 1.2.0',
    `message: ${q('If you use this ontology, please cite it as below.')}`,
    'type: dataset',
    `title: ${q(c.title)}`,
    ...(c.description ? [`abstract: ${q(c.description)}`] : []),
    'authors:',
    ...c.authors.map((a) => `  - name: ${q(a)}`),
    ...(c.version ? [`version: ${q(c.version)}`] : []),
    ...(c.doi ? [`doi: ${q(c.doi)}`] : []),
    ...(c.date && /^\d{4}-\d{2}-\d{2}$/.test(c.date) ? [`date-released: ${c.date}`] : []),
    // The format allows only web addresses here (a urn: IRI would make the file invalid).
    ...(/^https?:\/\//.test(c.url) ? [`url: ${q(c.url)}`] : []),
    ...(c.repository ? [`repository-code: ${q(c.repository)}`] : []),
    ...(spdx ? [`license: ${spdx}`] : c.licence ? [`license-url: ${q(c.licence)}`] : []),
  ];
  return `${lines.join('\n')}\n`;
}

/** Characters BibTeX or LaTeX treat as commands, escaped; the rest is kept as written. */
const BIB_ESCAPES: Record<string, string> = { '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', '&': '\\&', '%': '\\%', '#': '\\#', _: '\\_', $: '\\$', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' };
const bib = (s: string) => s.replace(/[\\{}&%#_$~^]/g, (ch) => BIB_ESCAPES[ch]);

export function bibtex(c: Citation): string {
  const year = c.date?.slice(0, 4);
  const key = `${c.title.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 24) || 'ontology'}${year ?? ''}`;
  const fields: [string, string | undefined][] = [
    // Each author in its own braces, so an organisation's name isn't split into first and last names.
    ['author', c.authors.map((a) => `{${bib(a)}}`).join(' and ')],
    ['title', `{${bib(c.title)}}`],
    ['year', year],
    ['version', c.version && bib(c.version)],
    // DOIs are kept to characters BibTeX reads as written (zenodo.ts), and escaping would change them.
    ['doi', c.doi],
    ['url', c.url],
    ['note', c.version ? `Version ${bib(c.version)}` : 'Working draft'],
  ];
  return `@misc{${key},\n${fields.filter(([, v]) => v).map(([k, v]) => `  ${k} = {${v}}`).join(',\n')}\n}\n`;
}
