/**
 * Who contributed to the ontology and to its terms, beside data that says who contributed to something.
 *
 * Both are usually `dcterms:contributor`, as links or as text. OWL lets a property be an annotation or a property of
 * data, not both, and one whose values are links can't hold text. So once a model reuses it for its data, the
 * ontology's own credits are kept with Dublin Core's older property of the same name, `dc:contributor`, which has no
 * such limits, and every reader takes the two alike in a header. They go back when the reuse stops.
 */
import { NS, RDF_TYPE } from './ns.js';
import { defaultGraph, nn } from './rdf.js';
import { declareAnnotationProperties, type OntologyGraph, P, T } from './graph.js';
import { undeclareUnused } from './profile.js';

const PLAIN = NS.dc + 'contributor';

/** Whether the model uses dcterms:contributor as a property of its data. */
export const contributorIsData = (g: OntologyGraph) => [T.ObjectProperty, T.DatatypeProperty].some((t) => g.store.countQuads(nn(P.contributor), nn(RDF_TYPE), nn(t), null) > 0);

/** The property that credits those who worked on the ontology and its terms. */
export const creditProperty = (g: OntologyGraph) => (contributorIsData(g) ? PLAIN : P.contributor);

/** Moves the credits to (or, when the reuse stops, back from) dc:contributor. What individuals say with links stays: it is data. */
export function moveCredits(g: OntologyGraph, reuse: 'links' | 'text' | undefined): void {
  const [from, to] = reuse ? [P.contributor, PLAIN] : [PLAIN, P.contributor];
  for (const q of g.store.getQuads(null, nn(from), null, null)) {
    const kinds = g.kindsOf(q.subject.value);
    // An individual's value may be data, so it stays, unless the reused property can't hold it.
    if (reuse && kinds.size === 1 && kinds.has('individual') && (q.object.termType === 'NamedNode') === (reuse === 'links')) continue;
    if (q.subject.termType !== 'NamedNode' || q.object.termType === 'BlankNode') continue;
    g.store.removeQuad(q);
    g.store.addQuad(q.subject, nn(to), q.object, defaultGraph());
  }
  if (g.store.countQuads(null, nn(to), null, null)) declareAnnotationProperties(g.store, [to]);
  undeclareUnused(g, from);
}
