/**
 * A w3id.org name of an ontology's own: https://w3id.org/<name>, registered by its maintainers in
 * perma-id/w3id.org (ids/<name>/.htaccess). Concord's shared directory, w3id.org/concord, needs no request.
 */

/** Lowercase letters, digits and hyphens, 3 to 40 characters, starting and ending with a letter or digit. */
export const W3ID_NAME = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

/** Names that already have a meaning here, or that w3id.org would surely decline. */
const NOT_OURS = new Set(['concord', 'people', 'security', 'w3id', 'www', 'ids', 'tools', 'docs']);

/** Why a name can't be asked for, in a sentence, or undefined if it can. */
export function w3idNameProblem(name: string): string | undefined {
  if (!W3ID_NAME.test(name)) return 'Use 3 to 40 lowercase letters, digits or hyphens, starting and ending with a letter or digit.';
  if (/--/.test(name)) return 'Use one hyphen at a time.';
  if (NOT_OURS.has(name)) return `w3id.org/${name} isn’t available. Use your project’s own name.`;
  return undefined;
}

/** The w3id.org name an ontology IRI is, if it is exactly https://w3id.org/<name> for a name that could be asked for. */
export function ownW3idName(ontologyIRI: string): string | undefined {
  const m = /^https:\/\/w3id\.org\/([^/#?]+)$/.exec(ontologyIRI);
  return m && !w3idNameProblem(m[1]) ? m[1] : undefined;
}

export interface W3idState {
  /** not-asked: the name was chosen here; asked: an owner asked w3id.org; live: the address leads to this ontology's page. */
  state: 'not-asked' | 'asked' | 'live';
  askedAt?: string;
  /** The GitHub account named as maintainer in the request. */
  githubUser?: string;
  liveAt?: string;
  /** When Concord last tried the address. */
  checkedAt?: string;
}
