# /concord/

Persistent IRIs for ontologies (open data standards) developed with
[Concord](https://github.com/standards-concord/standards-concord), an open source tool where working groups design,
review and release OWL ontologies together.

- `https://w3id.org/concord/<slug>` is an ontology's IRI. It redirects (303) to the ontology's public page at
  `https://standards-concord.vercel.app/def/<slug>`, which serves HTML, Turtle, JSON-LD, RDF/XML and N-Triples by
  content negotiation.
- `https://w3id.org/concord/<slug>/<version>` is a released version's IRI and redirects to
  `https://standards-concord.vercel.app/def/<slug>/<version>`.
- `https://w3id.org/concord/alpha#` is Concord's own small vocabulary for recording which app versions a tester used.

Concord gives each new ontology a unique slug, so one directory covers them all.

This file and [.htaccess](.htaccess) are kept in Concord's repository under `docs/w3id/concord/` and copied to
`ids/concord/` in [perma-id/w3id.org](https://github.com/perma-id/w3id.org).

## Contacts

This space is administered by:

**Jesse Wright**<br>
GitHub: [jeswr](https://github.com/jeswr)
