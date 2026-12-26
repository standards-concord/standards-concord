import type { OntologyProject } from '@concord/shared';
import { config } from '../config.js';

/** Where public ontology pages live on this site. */
export const PUBLIC_BASE = '/def';

/** One version's public address on this site, without an extension: a release, or `draft`. */
export const versionUrl = (project: Pick<OntologyProject, 'slug'>, version: string) => `${config.publicUrl}${PUBLIC_BASE}/${encodeURIComponent(project.slug)}/${version}`;

/**
 * Concord's own w3id.org directory (docs/w3id/concord/): one rule there sends https://w3id.org/concord/<slug> and
 * its versions to standards-concord.vercel.app/def/<slug>, so those IRIs need no rules of their own.
 */
export const SHARED_W3ID_BASE = 'https://w3id.org/concord';
export const SHARED_W3ID_TARGET = 'https://standards-concord.vercel.app';

/**
 * The w3id.org file for an ontology IRI under a w3id.org directory of its own: `ids/<dir>/.htaccess` in
 * perma-id/w3id.org, sending the ontology IRI and every version IRI (https://w3id.org/<dir>/<version>) to the
 * public page here. Written to w3id.org's rules (docs/rules in that repository): a contact with a GitHub username,
 * `RewriteEngine on`, 303 redirects for ontology IRIs (they keep the Accept header, so content negotiation still
 * works through them), patterns relative to the directory, and no `Options` line (it used to start with
 * `Options +FollowSymLinks`, which w3id.org asks people not to add). Only w3id.org is generated.
 * IRIs under SHARED_W3ID_BASE get `shared` instead: the shared directory already covers them.
 */
export function persistentIdRules(
  project: Pick<OntologyProject, 'ontologyIRI' | 'slug'> & { title?: string },
  base: string,
  maintainer: { name?: string; github?: string } = {},
): { service: string; file: string; rules: string; shared?: boolean } | undefined {
  if (project.ontologyIRI === `${SHARED_W3ID_BASE}/${project.slug}`) return { service: 'w3id.org/concord', file: 'concord/.htaccess', rules: '', shared: true };
  let url: URL;
  try {
    url = new URL(project.ontologyIRI);
  } catch {
    return undefined;
  }
  if (url.hostname !== 'w3id.org') return undefined;
  const dir = url.pathname.replace(/^\/|\/$/g, '');
  if (!dir) return undefined;
  const target = `${base}${PUBLIC_BASE}/${encodeURIComponent(project.slug)}`;
  const iri = `https://w3id.org/${dir}`;
  // One line each: a title or name typed with a line break must not start a rule of its own.
  const line = (v: string | undefined, fallback: string) => v?.replace(/\s+/g, ' ').trim() || fallback;
  const rules = [
    `# # /${dir}/`,
    '#',
    `# Persistent IRIs for ${line(project.title, 'an ontology')}, developed with Concord.`,
    '#',
    `# ${iri}            -> ${target}`,
    `# ${iri}/<version>  -> ${target}/<version>`,
    '#',
    '# The target serves HTML, Turtle, JSON-LD, RDF/XML and N-Triples by content',
    '# negotiation, so the redirect is a 303 and passes the Accept header through.',
    '#',
    '# ## Contact',
    '# This space is administered by:',
    '#',
    `# ${line(maintainer.name, '<your name>')}`,
    `# GitHub username: ${line(maintainer.github, '<your GitHub username>')}`,
    '',
    'RewriteEngine on',
    `RewriteRule ^$ ${target} [R=303,L]`,
    `RewriteRule ^(.+)$ ${target}/$1 [R=303,L]`,
    '',
  ].join('\n');
  return { service: 'w3id.org', file: `ids/${dir}/.htaccess`, rules };
}
