import type { OntologyView, PropertyView } from '@concord/core/types';
import { datatypeName } from './format';

/** What the values of a “Link or text” property can be (docs/either-properties.md). */
export const ANY_LINK = 'http://www.w3.org/2002/07/owl#Thing';
export const ANY_TEXT = 'http://www.w3.org/2000/01/rdf-schema#Literal';

/** Properties that take links or text. The view leaves the list out when there are none. */
export const eitherProperties = (view?: OntologyView): PropertyView[] => view?.eitherProperties ?? [];

/** Whether a kind is text, a number or a date. The others are links. */
export const isTextKind = (iri: string, view?: OntologyView) => iri === ANY_TEXT || !!datatypeName(iri) || !!view?.datatypes?.some((d) => d.iri === iri);

export const kindWords = (iri: string, label: (iri: string) => string): string => (iri === ANY_LINK ? 'a link to anything' : iri === ANY_TEXT ? 'any text, number or date' : (datatypeName(iri) ?? label(iri)));

/** “Place or String”: a value is of any one of these. */
export const choiceWords = (kinds: string[], label: (iri: string) => string): string => {
  // Links first, as people think of them, whatever order their addresses put them in.
  const words = [...kinds].sort((a, b) => Number(isTextKind(a)) - Number(isTextKind(b))).map((k) => kindWords(k, label));
  return words.length > 1 ? `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}` : (words[0] ?? '');
};
