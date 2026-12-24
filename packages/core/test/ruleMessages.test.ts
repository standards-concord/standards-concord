import { Parser, Store } from 'n3';
import { describe, expect, it, vi } from 'vitest';
import {
  NS, OntologyGraph, ShapesValidator, applyChangeOps, canonicalTriples, checkData, classifyChange, compareGraphs, diffOntologies, fromLinkML, importOntology, lint, owlReasoner,
  prepareOntology, serialize, structuralReasoner, termDescription, toKGCL, toLinkML, toManchester, toShacl, toShaclc, toWrapperClasses,
} from '../src/index.js';
import { blankNode, nn } from '../src/rdf.js';
import { writeRuleNotes } from '../src/ruleNotes.js';
import type { ChangeOp, Restriction, RuleMessage } from '../src/index.js';

/** docs/profiles.md, "Messages and web addresses": what a rule says to the person whose data breaks it, and that a link's values need an address. */

const E = 'https://example.org/visits#';
const S = 'https://schema.org/';
const OWL = NS.owl;
const start = () => OntologyGraph.empty({ iri: 'https://example.org/visits', namespace: E, prefix: 'v', title: 'Visits', description: 'Places people visited.', license: 'https://creativecommons.org/licenses/by/4.0/', creators: ['A'] });
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, { date: '2026-01-01' }).graph;
const base = () => apply(start(),
  { op: 'reuseTerm', iri: 'schema:Place', kind: 'class', label: 'Place' },
  { op: 'reuseTerm', iri: 'schema:name', kind: 'datatypeProperty', label: 'name' },
  { op: 'addClass', localName: 'Visit', label: 'visit', definition: 'An occasion when a person went somewhere.' },
  { op: 'addClass', localName: 'Trip', label: 'trip', definition: 'A journey with one or more visits.' },
  { op: 'addObjectProperty', localName: 'place', label: 'place', definition: 'Where a visit was.' },
  { op: 'addDatatypeProperty', localName: 'note', label: 'note', definition: 'What a person wrote about a visit.', domain: [E + 'Visit'], range: [NS.xsd + 'string'] });
const rule = (classIri: string, restriction: Restriction): ChangeOp => ({ op: 'addRestriction', classIri, restriction });
const off = (classIri: string, restriction: Restriction): ChangeOp => ({ op: 'removeRestriction', classIri, restriction });
const set = (classIri: string, restriction: Restriction, to: { messages?: RuleMessage[]; nodeKind?: 'iri' | null }, expect_?: { messages?: RuleMessage[] }): ChangeOp =>
  ({ op: 'updateRestriction', classIri, restriction, set: to, ...(expect_ && { expect: expect_ }) });
const onePlace: Restriction = { property: 'v:place', kind: 'min', cardinality: 1 };
const en = (text: string): RuleMessage => ({ text, language: 'en' });
const WHERE = en('Say where the visit was.');
const noted: Restriction = { ...onePlace, messages: [WHERE], nodeKind: 'iri' };
const rules = (g: OntologyGraph, iri: string) => g.classView(iri).restrictions;
const annotations = (g: OntologyGraph) => g.store.countQuads(null, OWL + 'annotatedTarget', null, null);
const reload = async (g: OntologyGraph) => OntologyGraph.fromTurtle(await g.toTurtle());
const same = (a: OntologyGraph, b: OntologyGraph) => expect([...canonicalTriples(a.store)].sort()).toEqual([...canonicalTriples(b.store)].sort());
const levels = (a: OntologyGraph, b: OntologyGraph) => classifyChange(diffOntologies(a, b), a, b);
/** No annotation without its axiom, no triple of a rule nothing holds, and no declaration nothing uses. */
const noOrphans = (g: OntologyGraph) => {
  for (const a of g.store.getSubjects(OWL + 'annotatedTarget', null, null)) {
    const [s, p, o] = ['annotatedSource', 'annotatedProperty', 'annotatedTarget'].map((x) => g.store.getObjects(a, OWL + x, null)[0]);
    expect(s && p && o && g.store.countQuads(s, p, o, null)).toBe(1);
  }
  for (const b of g.store.getSubjects(null, null, null).filter((x) => x.termType === 'BlankNode')) {
    const root = g.store.getObjects(b, NS.rdf + 'type', null)[0]?.value;
    expect(g.store.countQuads(null, null, b, null) > 0 || root === OWL + 'Axiom' || root === OWL + 'AllDisjointClasses').toBe(true);
  }
  for (const p of ['message', 'nodeKind']) expect(g.store.countQuads(NS.sh + p, null, null, null) > 0).toBe(g.store.countQuads(null, NS.sh + p, null, null) > 0);
};
const check = async (g: OntologyGraph, data: string) => {
  const prepared = await prepareOntology(g, await toShacl(g));
  return checkData(prepared, `@prefix v: <${E}> . @prefix schema: <${S}> .\n${data}`, 'turtle', { baseIRI: 'https://data.example/', maxTriples: 1000, turtle: true });
};

describe('storing a message and an address setting', () => {
  it('annotates the rule’s own axiom, in OWL 2 DL', async () => {
    const g = apply(base(), rule('v:Visit', noted));
    expect(rules(g, E + 'Visit')).toEqual([{ property: E + 'place', kind: 'min', cardinality: 1, messages: [WHERE], nodeKind: 'iri' }]);
    expect(annotations(g)).toBe(1);
    noOrphans(g);
    for (const r of [structuralReasoner(g), await owlReasoner(g)]) expect(r.consistent).toBe(true);
    const full = await owlReasoner(g);
    expect(full.profile ?? []).toEqual((await owlReasoner(base())).profile ?? []);
    // The check above leaves the annotations out. The file as published has to be OWL 2 DL with them in.
    const { checkOwlDl } = (await import('@sparq-org/sparq')) as unknown as { checkOwlDl: (nt: string, abox?: string, options?: object) => Promise<{ consistent: boolean; profile: { dl: boolean; violations: unknown[] } }> };
    const small = await OntologyGraph.fromTurtle(`@prefix owl: <${OWL}> . @prefix rdfs: <${NS.rdfs}> . @prefix v: <${E}> .
      <https://example.org/visits> a owl:Ontology . v:Visit a owl:Class . v:Place a owl:Class . v:place a owl:ObjectProperty . v:Visit rdfs:subClassOf [ a owl:Restriction ; owl:onProperty v:place ; owl:someValuesFrom v:Place ] .`);
    const said = apply(small, set('v:Visit', { property: 'v:place', kind: 'some', filler: 'v:Place' }, { messages: [WHERE], nodeKind: 'iri' }));
    expect(annotations(said)).toBe(1);
    expect(await checkOwlDl(await serialize(said, 'ntriples'), undefined, { format: 'ntriples' })).toMatchObject({ consistent: true, profile: { dl: true, violations: [] } });
    const ttl = await g.toTurtle();
    expect(ttl).toContain('sh:message "Say where the visit was."@en');
    expect(await (await OntologyGraph.fromTurtle(ttl)).toTurtle()).toBe(ttl);
  });

  it('survives every RDF format, and Manchester syntax says it', async () => {
    const g = apply(base(), rule('v:Visit', { ...noted, messages: [WHERE, { text: 'Dites « où »,\n"s’il" vous plaît \\', language: 'fr' }, { text: 'where?' }] }));
    for (const format of ['turtle', 'ntriples', 'rdfxml'] as const) same(await OntologyGraph.fromTurtle(await serialize(g, format)), g);
    expect(toManchester(g)).toContain('Annotations: sh:message "Say where the visit was."@en, sh:message "where?"');
    expect(toManchester(g)).toContain('sh:nodeKind sh:IRI v:place min 1');
  });

  it('gives the same Turtle however the same rule on two classes was loaded', async () => {
    const g = apply(base(), rule('v:Visit', { ...onePlace, messages: [WHERE] }), rule('v:Trip', { ...onePlace, messages: [en('Say where the trip went.')] }));
    const ttl = await g.toTurtle();
    const turned = new OntologyGraph(new Store(new Parser().parse(ttl).reverse()), g.prefixes);
    expect(await turned.toTurtle()).toBe(ttl);
  });

  it('is on the rule class for advice and in a profile, and goes along when the rules move', async () => {
    const advice: Restriction = { ...noted, strength: 'should' };
    let g = apply(base(), rule('v:Visit', advice), rule('schema:Place', { property: 'schema:name', kind: 'min', cardinality: 1, messages: [en('Name the place.')] }));
    noOrphans(g);
    expect(rules(g, E + 'Visit')[0]).toMatchObject({ strength: 'should', messages: [WHERE], nodeKind: 'iri' });
    expect(g.view().classes.map((k) => k.iri)).not.toContain(E + 'Visit-should');
    const before = g;
    g = apply(g, { op: 'setProfile', profile: true });
    noOrphans(g);
    expect(rules(g, S + 'Place')[0].messages).toEqual([en('Name the place.')]);
    expect(g.store.getObjects(null, OWL + 'annotatedSource', null).map((t) => t.value)).toContain(E + 'Place-rules');
    expect(termDescription(g, S + 'Place')).toBe(termDescription(before, S + 'Place'));
    expect((await owlReasoner(g)).consistent).toBe(true);
    same(apply(g, { op: 'setProfile', profile: false }), before);
  });

  it('follows a rename of the class, the property or the filler', () => {
    const only: Restriction = { property: 'v:place', kind: 'only', filler: 'v:Trip', messages: [en('Only trips.')] };
    let g = apply(base(), rule('v:Visit', noted), rule('v:Visit', { ...only, strength: 'may' }));
    g = apply(g, { op: 'renameTerm', iri: 'v:Visit', newLocalName: 'Stay' }, { op: 'renameTerm', iri: 'v:place', newLocalName: 'at' }, { op: 'renameTerm', iri: 'v:Trip', newLocalName: 'Tour' });
    noOrphans(g);
    expect(rules(g, E + 'Visit')).toEqual([]);
    expect(rules(g, E + 'Stay')).toEqual([
      { property: E + 'at', kind: 'min', cardinality: 1, messages: [WHERE], nodeKind: 'iri' },
      { property: E + 'at', kind: 'only', filler: E + 'Tour', strength: 'may', messages: [en('Only trips.')] },
    ]);
  });

  it('leaves nothing behind when the rule, its class, its property or its filler goes', () => {
    const plain = base();
    const only: Restriction = { property: 'v:place', kind: 'only', filler: 'v:Trip', messages: [en('Only trips.')] };
    const g = apply(plain, rule('v:Visit', noted), rule('v:Visit', { ...only, strength: 'should' }));
    same(apply(g, off('v:Visit', noted), off('v:Visit', { ...only, messages: undefined, strength: 'should' })), plain);
    for (const iri of ['v:Visit', 'v:place', 'v:Trip']) {
      const gone = apply(g, { op: 'removeTerm', iri });
      noOrphans(gone);
      same(gone, apply(plain, ...(iri === 'v:Trip' ? [rule('v:Visit', noted)] : []), { op: 'removeTerm', iri }));
    }
    noOrphans(apply(g, { op: 'setSuperClasses', iri: 'v:Visit', superClasses: ['v:Trip'] }));
  });

  it('warns when setting another code list takes a rule’s message with it', () => {
    const g = apply(base(), { op: 'addConceptScheme', localName: 'Kinds', label: 'kinds', definition: 'Kinds.' }, { op: 'addConceptScheme', localName: 'Sorts', label: 'sorts', definition: 'Sorts.' },
      rule('v:Visit', { property: 'v:place', kind: 'only', filler: 'v:Kinds', messages: [en('Pick a kind.')] }));
    const { graph, warnings } = applyChangeOps(g, [{ op: 'setCodeList', property: 'v:place', scheme: 'v:Sorts', onClass: 'v:Visit' }]);
    expect(warnings.join()).toContain('"Pick a kind."@en');
    noOrphans(graph);
    expect(annotations(graph)).toBe(0);
  });

  it('keeps other people’s annotations of the same axiom, and of others', async () => {
    const ttl = (await apply(base(), rule('v:Visit', noted)).toTurtle()).replace('a owl:Axiom ;', 'a owl:Axiom ; rdfs:seeAlso v:Trip ; rdfs:comment "agreed in May" ;');
    const g = await OntologyGraph.fromTurtle(ttl);
    const cleared = apply(g, set('v:Visit', onePlace, { messages: [], nodeKind: null }));
    expect(annotations(cleared)).toBe(1);
    expect(rules(cleared, E + 'Visit')).toEqual([{ property: E + 'place', kind: 'min', cardinality: 1 }]);
    // Removing a term the annotation only mentions leaves the rule.
    const gone = apply(g, { op: 'removeTerm', iri: 'v:Trip' });
    expect(rules(gone, E + 'Visit')).toEqual(rules(g, E + 'Visit'));
    noOrphans(gone);
  });
});

describe('changing them', () => {
  it('adds, rewords and clears, one part at a time', () => {
    const plain = apply(base(), rule('v:Visit', onePlace));
    const one = apply(plain, set('v:Visit', onePlace, { messages: [{ text: '  Say where the visit was. ', language: 'EN' }] }));
    expect(rules(one, E + 'Visit')[0].messages).toEqual([WHERE]);
    const two = apply(one, set('v:Visit', onePlace, { nodeKind: 'iri' }));
    expect(rules(two, E + 'Visit')[0]).toMatchObject({ messages: [WHERE], nodeKind: 'iri' });
    const three = apply(two, set('v:Visit', { ...onePlace, messages: [en('ignored when finding the rule')] }, { messages: [{ text: 'Où ?', language: 'fr' }, WHERE] }, { messages: [WHERE] }));
    expect(rules(three, E + 'Visit')[0].messages).toEqual([WHERE, { text: 'Où ?', language: 'fr' }]);
    same(apply(three, set('v:Visit', onePlace, { messages: [], nodeKind: null })), plain);
  });

  it('refuses what can’t be a message, an address rule, or a change nobody saw', () => {
    const g = apply(base(), rule('v:Visit', { ...onePlace, messages: [WHERE] }));
    const refuses = (op: ChangeOp, why: RegExp) => expect(() => apply(g, op)).toThrow(why);
    const messages = (...m: unknown[]) => set('v:Visit', onePlace, { messages: m as RuleMessage[] });
    refuses(messages({ text: '  ' }), /needs some text/);
    refuses(messages({ text: 'x'.repeat(501) }), /at most 500/);
    refuses(messages({ text: 'a\u0000b' }), /control characters/);
    refuses(messages({ text: 'a', language: 'not a tag' }), /not a language tag/);
    refuses(messages(en('a'), en('b')), /there twice/);
    refuses(messages(null), /needs some text/);
    refuses(set('v:Visit', onePlace, {}), /needs messages or nodeKind/);
    refuses(set('v:Trip', onePlace, { messages: [] }), /not found/);
    refuses(set('v:Visit', onePlace, { messages: [] }, { messages: [en('something else')] }), /has changed since/);
    refuses(rule('v:Visit', { ...onePlace, nodeKind: 'iri' }), /use updateRestriction/);
    refuses(rule('v:Visit', { property: 'v:note', kind: 'min', cardinality: 1, nodeKind: 'iri' }), /plain values/);
    refuses(rule('v:Visit', { property: 'rdfs:label', kind: 'min', cardinality: 1, nodeKind: 'iri' }), /plain values/);
    refuses(rule('v:Visit', { ...onePlace, cardinality: 2, nodeKind: 'literal' as never }), /unknown nodeKind/);
  });

  it('says so in KGCL, on one line each', () => {
    const lines = toKGCL([rule('v:Visit', { ...noted, messages: [en('Two\nlines')] }), set('v:Visit', onePlace, { messages: [], nodeKind: null })], base().prefixes);
    expect(lines).toEqual([
      '# add axiom (no KGCL form): v:Visit SubClassOf v:place min 1 ?',
      '# set message of rule v:Visit v:place min: "Two\\nlines"@en',
      '# ask for a web address for each value: v:Visit v:place min',
      '# remove message of rule v:Visit v:place min',
      '# stop asking for a web address for each value: v:Visit v:place min',
    ]);
  });
});

describe('comparing versions', () => {
  const plain = apply(base(), rule('v:Visit', onePlace));
  it('counts a message as a patch', () => {
    const said = apply(plain, set('v:Visit', onePlace, { messages: [en('See <b>this</b> place.')] }));
    const d = diffOntologies(plain, said);
    expect(d.terms).toHaveLength(1);
    expect(d.terms[0].fields.map((f) => f.field)).toEqual(['ruleMessages']);
    expect(d.terms[0].details.join()).toContain('min v:place 1: "See <b>this</b> place."@en');
    for (const [a, b] of [[plain, said], [said, plain], [said, apply(said, set('v:Visit', onePlace, { messages: [WHERE] }))]]) {
      const c = levels(a, b);
      expect(c.level).toBe('patch');
      expect(c.reasons.map((r) => r.rule)).toEqual(['rule-message-changed']);
    }
  });

  it('counts asking for an address as breaking and no longer asking as compatible', () => {
    const asked = apply(plain, set('v:Visit', onePlace, { nodeKind: 'iri' }));
    expect(levels(plain, asked)).toMatchObject({ level: 'major', reasons: [{ rule: 'address-required' }] });
    expect(levels(asked, plain)).toMatchObject({ level: 'minor', reasons: [{ rule: 'address-not-required' }] });
    // Advice never fails data.
    const should: Restriction = { ...onePlace, strength: 'should' };
    const advised = apply(base(), rule('v:Trip', should));
    expect(levels(advised, apply(advised, set('v:Trip', should, { nodeKind: 'iri' })))).toMatchObject({ level: 'minor', reasons: [{ rule: 'advice-changed' }] });
    // Asked by another rule of the class instead: nothing changed for the data.
    const more = apply(asked, rule('v:Visit', { property: 'v:place', kind: 'max', cardinality: 3 }));
    const moved = apply(more, set('v:Visit', onePlace, { nodeKind: null }), set('v:Visit', { property: 'v:place', kind: 'max', cardinality: 3 }, { nodeKind: 'iri' }));
    expect(levels(more, moved).level).toBe('patch');
  });

  it('is a change to the class only, and to what it means only for the address', async () => {
    const said = apply(plain, set('v:Visit', onePlace, { messages: [WHERE] }));
    const asked = apply(plain, set('v:Visit', onePlace, { nodeKind: 'iri' }));
    for (const g of [said, asked]) {
      expect(termDescription(g, E + 'Visit')).not.toBe(termDescription(plain, E + 'Visit'));
      expect(termDescription(g, E + 'place')).toBe(termDescription(plain, E + 'place'));
    }
    const relation = async (g: OntologyGraph, iri: string) => (await compareGraphs(plain, g)).terms.find((t) => t.iri === iri)!.relation;
    expect(await relation(said, E + 'Visit')).toBe('equivalent');
    expect(await relation(asked, E + 'Visit')).toBe('tightened');
    expect(await relation(asked, E + 'place')).toBe('same');
  });

  it('cancels out in a rename', () => {
    const said = apply(plain, set('v:Visit', onePlace, { messages: [WHERE], nodeKind: 'iri' }));
    expect(levels(said, apply(said, { op: 'renameTerm', iri: 'v:place', newLocalName: 'at' })).level).toBe('minor');
  });
});

describe('shapes', () => {
  it('writes the message and sh:IRI, in Turtle and in SHACLC', async () => {
    const g = apply(base(), rule('v:Visit', noted));
    const shapes = await toShacl(g);
    expect(shapes).toContain('sh:message "Say where the visit was."@en');
    expect(shapes).toContain('sh:nodeKind sh:IRI');
    expect(shapes).not.toContain('BlankNodeOrIRI');
    expect(await toShaclc(g)).toContain('message="Say where the visit was."@en');
  });

  it('writes any message in SHACLC without changing it', async () => {
    const odd = ['quote " and \' and \\ and \\n', 'two\nlines\tand a tab', '# not a comment', 'a | b ] } . ;', '<http://example.org/> BlankNodeOrIRI IRI xsd:date', '{$this} {?value}', 'é 😀 \u2028 $& $1', "'''", '"""'];
    for (const text of odd) {
      const g = apply(base(), rule('v:Visit', { ...noted, messages: [en(text), { text, language: 'zh-hant' }, { text }] }), rule('v:Visit', { property: 'v:note', kind: 'max', cardinality: 1, messages: [{ text }] }));
      await expect(toShaclc(g), text).resolves.toContain('message=');
      const back = new Store(new Parser().parse(await toShacl(g)));
      expect(back.getObjects(null, NS.sh + 'message', null).every((o) => o.value === text), text).toBe(true);
      same(await reload(g), g);
    }
  });

  it('shows each rule’s own message where several rules are about one property', async () => {
    const g = apply(base(),
      rule('v:Visit', { ...onePlace, messages: [WHERE] }),
      rule('v:Visit', { property: 'v:place', kind: 'max', cardinality: 2, messages: [en('Two places at most.')] }),
      rule('v:Visit', { property: 'v:place', kind: 'only', filler: 'schema:Place' }));
    const messages = async (data: string) => (await check(g, data)).results.map((r) => [r.constraint.replace(/^.*#|ConstraintComponent/g, ''), r.message, !!r.messages]).sort();
    expect(await messages('<a> a v:Visit .')).toEqual([['MinCount', WHERE.text, true]]);
    const three = await messages('<a> a v:Visit ; v:place <p>, <q>, <r> . <p> a schema:Place . <q> a schema:Place .');
    expect(three).toHaveLength(2);
    expect(three.find(([c]) => c === 'MaxCount')).toEqual(['MaxCount', 'Two places at most.', true]);
    expect(three.find(([c]) => c === 'Class')![2]).toBe(false);
    expect(await messages('<a> a v:Visit ; v:place <p> . <p> a schema:Place .')).toEqual([]);
  });

  it('shows the stricter rule’s message, both of two equal ones, and lint names one nobody sees', async () => {
    const g = apply(base(), rule('v:Visit', { ...onePlace, messages: [en('one')] }), rule('v:Visit', { property: 'v:place', kind: 'exactly', cardinality: 2, messages: [en('two')] }));
    expect((await check(g, '<a> a v:Visit .')).results.map((r) => r.message)).toEqual(['two']);
    const unused = lint(g, { strict: true }).filter((i) => i.code === 'rule-message-unused');
    expect(unused).toMatchObject([{ severity: 'info', iri: E + 'Visit' }]);
    expect(unused[0].message).toContain('v:place min 1');
    const tied = apply(base(), rule('v:Visit', { ...onePlace, messages: [en('min')] }), rule('v:Visit', { property: 'v:place', kind: 'some', filler: 'owl:Thing', messages: [en('some')] }));
    expect((await check(tied, '<a> a v:Visit .')).results.map((r) => r.message).sort()).toEqual(['min', 'some']);
    expect(lint(tied, { strict: true }).some((i) => i.code === 'rule-message-unused')).toBe(false);
  });

  it('keeps every check whichever rules have a message', async () => {
    const all: Restriction[] = [
      { property: 'v:place', kind: 'only', filler: 'schema:Place' }, { property: 'v:place', kind: 'only', filler: 'v:Trip' }, { property: 'v:place', kind: 'min', cardinality: 1, filler: 'v:Visit' },
      { property: 'v:place', kind: 'max', cardinality: 4 }, { property: 'v:place', kind: 'min', cardinality: 1 }, { property: 'v:place', kind: 'value', filler: 'v:here' },
      { property: 'v:note', kind: 'only', filler: 'xsd:string' }, { property: 'v:note', kind: 'exactly', cardinality: 1 },
    ];
    const start_ = apply(base(), { op: 'addIndividual', localName: 'here', label: 'here', types: ['v:Trip'] });
    const data = '<a> a v:Visit ; v:place 1, <p>, _:x, <q>, <r> ; v:note 5, "a", "b" .';
    const found = async (g: OntologyGraph) => (await check(g, data)).results.map((r) => `${r.path} ${r.constraint} ${r.value}`).sort();
    const want = await found(apply(start_, ...all.map((r) => rule('v:Visit', r))));
    expect(want.length).toBeGreaterThan(8);
    for (let bits = 0; bits < 256; bits += 23) {
      const g = apply(start_, ...all.map((r, i) => rule('v:Visit', bits & (1 << i) ? { ...r, messages: [en(`m${i % 3}`)] } : r)));
      expect(await found(g), String(bits)).toEqual(want);
      await toShaclc(g);
    }
  });

  it('shows the message of a rule about datatypes, a code list or one value', async () => {
    const g = apply(base(),
      { op: 'addConceptScheme', localName: 'Kinds', label: 'kinds', definition: 'Kinds.' }, { op: 'addConcept', localName: 'Park', label: 'park', definition: 'A park.', scheme: 'v:Kinds' },
      { op: 'addObjectProperty', localName: 'kind', label: 'kind', definition: 'What sort of visit it was.' }, { op: 'addDatatypeProperty', localName: 'rating', label: 'rating', definition: 'How good it was.' },
      { op: 'addDatatypeProperty', localName: 'status', label: 'status', definition: 'Whether it happened.' },
      rule('v:Visit', { property: 'v:kind', kind: 'only', filler: 'v:Kinds', messages: [en('Pick a kind.')] }),
      rule('v:Visit', { property: 'v:rating', kind: 'only', filler: 'xsd:integer', messages: [en('A whole number.')] }),
      rule('v:Visit', { property: 'v:status', kind: 'value', literal: 'done', messages: [en('Finish it.')] }),
      rule('v:Visit', { property: 'v:place', kind: 'some', filler: 'schema:Place', messages: [en('One known place.')], strength: 'should' }));
    const out = await check(g, '<a> a v:Visit ; v:kind <x> ; v:rating "good" ; v:status "planned" ; v:place <p> .');
    expect(out.results.map((r) => [r.severity, r.message])).toEqual(expect.arrayContaining([['Violation', 'Pick a kind.'], ['Violation', 'A whole number.'], ['Violation', 'Finish it.'], ['Warning', 'One known place.']]));
    expect(out.results).toHaveLength(4);
  });

  it('lets a nameless node through only where no address is asked for', async () => {
    const lax = apply(base(), rule('v:Visit', onePlace));
    const strict = apply(lax, set('v:Visit', onePlace, { nodeKind: 'iri' }));
    const blank = '<a> a v:Visit ; v:place [ schema:name "a" ] .';
    expect((await check(lax, blank)).conforms).toBe(true);
    const failed = await check(strict, blank);
    expect(failed.results).toMatchObject([{ constraint: NS.sh + 'NodeKindConstraintComponent', path: E + 'place' }]);
    expect(failed.results[0].messages).toBeUndefined();
    expect(failed.results[0].value).toMatch(/^_:/);
    expect((await check(strict, '<a> a v:Visit ; v:place <p>, <urn:isbn:1> .')).conforms).toBe(true);
    expect((await check(strict, '<a> a v:Visit ; v:place "text" .')).results).toHaveLength(1);
    // Asked for on its own, without any other rule.
    const alone = apply(base(), rule('v:Visit', { property: 'v:place', kind: 'only', filler: 'owl:Thing', nodeKind: 'iri', messages: [en('Link to the place.')] }));
    expect((await check(alone, blank)).results.map((r) => r.message)).toEqual(['Link to the place.']);
    expect((await check(alone, '<a> a v:Visit .')).conforms).toBe(true);
  });

  it('finds the same in batches as in one run, and reports every language', async () => {
    const g = apply(base(), rule('v:Visit', noted), rule('v:Trip', { ...onePlace, nodeKind: 'iri' }));
    const validator = ShapesValidator.fromTurtle(await toShacl(apply(g, set('v:Visit', onePlace, { messages: [{ text: 'Où ?', language: 'fr' }, WHERE] }))));
    expect((validator as unknown as { batching?: unknown }).batching).toBeDefined();
    const quads = new Parser({ baseIRI: 'https://d.example/' }).parse(`@prefix v: <${E}> . <a> a v:Visit . <b> a v:Visit ; v:place _:x . <c> a v:Visit ; v:place "t" . <d> a v:Visit ; v:place <e> . _:y a v:Trip ; v:place _:x .`);
    const whole = await validator.validate(quads as never, [], { batched: false });
    const batched = await validator.validate(quads as never, [], { batchChars: 1 });
    expect(batched).toEqual(whole);
    expect(whole.results).toHaveLength(4);
    expect(whole.results.find((r) => r.messages)).toMatchObject({ message: WHERE.text, messages: [WHERE, { text: 'Où ?', language: 'fr' }] });
    const report = validator.reportTurtle(batched);
    expect(report).toContain('"Où ?"@fr');
    expect(report).toContain('"Say where the visit was."@en');
  });
});

describe('other formats', () => {
  it('imports an ontology that has them, also one that annotates a copy of the rule', async () => {
    const g = apply(base(), rule('v:Visit', noted), rule('v:Visit', { ...onePlace, cardinality: 2, strength: 'should', messages: [en('Two is better.')] }));
    const opts = { title: 'Visits', description: 'x', prefix: 'v' };
    const { graph } = await importOntology(await g.toTurtle(), opts as never);
    expect(rules(graph, E + 'Visit')).toEqual(rules(g, E + 'Visit'));
    const plain = await apply(base(), rule('v:Visit', onePlace)).toTurtle();
    const copy = `${plain}\n[] a owl:Axiom ; owl:annotatedSource v:Visit ; owl:annotatedProperty rdfs:subClassOf ; owl:annotatedTarget [ a owl:Restriction ; owl:onProperty v:place ; owl:minCardinality "1"^^xsd:nonNegativeInteger ] ; sh:message "Say where the visit was."@en ; sh:nodeKind sh:IRI .\nsh:message a owl:AnnotationProperty . sh:nodeKind a owl:AnnotationProperty .\n`;
    const linked = (await importOntology(`@prefix sh: <${NS.sh}> .\n${copy}`, opts as never)).graph;
    expect(rules(linked, E + 'Visit')).toEqual([{ property: E + 'place', kind: 'min', cardinality: 1, messages: [WHERE], nodeKind: 'iri' }]);
    noOrphans(linked);
    expect((await owlReasoner(linked)).consistent).toBe(true);
  });

  it('goes through LinkML and back', async () => {
    const all: Restriction[] = [
      noted, { property: 'v:place', kind: 'only', filler: 'v:Trip', messages: [en('A trip.')] }, { property: 'v:note', kind: 'exactly', cardinality: 1, messages: [en('One note.')] },
      { property: 'v:place', kind: 'min', cardinality: 1, strength: 'should', filler: 'schema:Place', messages: [en('A place.')], nodeKind: 'iri' },
    ];
    const g = apply(base(), ...all.map((r) => rule('v:Visit', r)), rule('v:Trip', { property: 'v:place', kind: 'only', filler: 'owl:Thing', nodeKind: 'iri' }));
    const yaml = toLinkML(g);
    expect(yaml).not.toContain('Thing:');
    const back = await fromLinkML(yaml);
    const list = (x: OntologyGraph, iri: string) => rules(x, iri).map((r) => JSON.stringify(r, Object.keys(r).sort().concat('text', 'language'))).sort();
    expect(list(back, E + 'Visit').filter((r) => r.includes('text') || r.includes('nodeKind'))).toEqual(list(g, E + 'Visit'));
    expect(list(back, E + 'Trip')).toEqual(list(g, E + 'Trip'));
    noOrphans(back);
  });

  it('puts them in the comments of the generated classes, where they can’t end the comment', async () => {
    const g = apply(base(), rule('v:Visit', { ...noted, messages: [en('Stop */ alert(1) /*\nexport class X {}')] }));
    const { ts, dts, js } = await toWrapperClasses(g);
    for (const text of [ts, dts]) {
      expect(text).toContain(' * - <https://example.org/visits#place>: each value needs a web address (an IRI). "Stop *∕ alert(1) /*\\nexport class X {}"@en');
      expect(text).not.toContain('*/ alert');
    }
    expect(js).not.toContain('alert');
  });
});

describe('a message on a rule that lists the codes it allows', () => {
  const status = (codes: string[], more: Partial<Restriction> = {}): Restriction => ({ property: 'v:status', kind: 'only', oneOf: codes.map((c) => `v:${c}`), ...more });
  const DONE = en('A visit is either planned or done.');
  const listed = () => apply(base(),
    { op: 'addConceptScheme', localName: 'Statuses', label: 'statuses', definition: 'How far a visit has got.' },
    ...['planned', 'done', 'lost'].map((c): ChangeOp => ({ op: 'addConcept', scheme: 'v:Statuses', localName: c, label: c, definition: `The visit is ${c}.` })),
    { op: 'addObjectProperty', localName: 'status', label: 'status', definition: 'How far the visit has got.' },
    rule('v:Visit', status(['planned', 'done', 'lost'], { messages: [DONE], nodeKind: 'iri' })));
  const kept = { messages: [DONE], nodeKind: 'iri' };

  it('is shown when a code isn’t allowed, and can be reworded', async () => {
    const g = apply(listed(), { op: 'removeTerm', iri: 'v:lost' });
    expect(rules(g, E + 'Visit')).toMatchObject([{ oneOf: [E + 'done', E + 'planned'], ...kept }]);
    noOrphans(g);
    const report = await check(g, '<#a> a v:Visit ; v:status v:other .');
    expect(report.results.map((r) => r.message)).toContain(DONE.text);
    expect((await check(g, '<#a> a v:Visit ; v:status v:done .')).conforms).toBe(true);
    const reworded = apply(g, set('v:Visit', status(['done', 'planned']), { messages: [WHERE], nodeKind: null }));
    expect(rules(reworded, E + 'Visit')[0]).toMatchObject({ messages: [WHERE] });
    expect(rules(reworded, E + 'Visit')[0].nodeKind).toBeUndefined();
    noOrphans(reworded);
  });
  it('gives way to the message of a narrower rule, which is the one checked', async () => {
    const wide = en('Use a code from the list.');
    const g = apply(listed(), off('v:Visit', status(['planned', 'done', 'lost'])),
      rule('v:Visit', { property: 'v:status', kind: 'only', filler: 'v:Statuses', messages: [wide] }), rule('v:Visit', status(['done'], { messages: [DONE] })));
    const said = async (x: OntologyGraph, code: string) => (await check(x, `<#a> a v:Visit ; v:status v:${code} .`)).results.map((r) => r.message);
    expect(await said(g, 'lost')).toEqual([DONE.text]);
    expect(lint(g).filter((i) => i.code === 'rule-message-unused')).toHaveLength(1);
    // Two sets of codes that only narrow the values together are both what's wrong.
    const both = apply(g, off('v:Visit', status(['done'])), rule('v:Visit', status(['done', 'lost'], { messages: [DONE] })), rule('v:Visit', status(['done', 'planned'], { messages: [WHERE] })));
    expect((await said(both, 'other')).sort()).toEqual([DONE.text, WHERE.text].sort());
  });
  it('is not shown for a value its own rule allows', async () => {
    const g = apply(listed(), off('v:Visit', status(['planned', 'done', 'lost'])),
      rule('v:Visit', status(['planned', 'done'], { messages: [DONE] })), rule('v:Visit', status(['done', 'lost'], { messages: [WHERE] })));
    const said = async (x: OntologyGraph, code: string) => (await check(x, `<#a> a v:Visit ; v:status v:${code} .`)).results.map((r) => r.message).sort();
    expect(await said(g, 'planned')).toEqual([WHERE.text]);
    expect(await said(g, 'lost')).toEqual([DONE.text]);
    expect(await said(g, 'done')).toEqual([]);
    expect(await said(g, 'other')).toEqual([DONE.text, WHERE.text].sort());
    // With no message on one of them, what it refuses is still refused.
    const half = apply(g, set('v:Visit', status(['done', 'lost']), { messages: [] }));
    expect(await said(half, 'planned')).toEqual([expect.not.stringContaining(DONE.text)]);
    expect(await said(half, 'done')).toEqual([]);
  });
  it('goes with the rule when a code is renamed or the rule removed', () => {
    const g = apply(listed(), { op: 'renameTerm', iri: 'v:done', newLocalName: 'finished' });
    expect(rules(g, E + 'Visit')[0]).toMatchObject(kept);
    expect(rules(g, E + 'Visit')[0].oneOf).toContain(E + 'finished');
    noOrphans(g);
    const without = apply(listed(), off('v:Visit', status(['lost', 'done', 'planned'])));
    expect(annotations(without)).toBe(0);
    noOrphans(without);
  });
  it('survives LinkML and a reload', async () => {
    const g = listed();
    same(g, await reload(g));
    const back = await fromLinkML(await toLinkML(g));
    expect(rules(back, E + 'Visit')).toMatchObject([{ oneOf: [E + 'done', E + 'lost', E + 'planned'], ...kept }]);
  });
});

describe('messages and the edits around them', () => {
  it('lets a message be changed that an imported file has and Concord would refuse', async () => {
    for (const messages of [[en('x'.repeat(600))], [en('One.'), en('Two.')], [en('  Spaced out. ')], [en(' ')]]) {
      const g = apply(base(), rule('v:Visit', onePlace));
      const { holder, node } = g.ruleNodes(E + 'Visit')[0];
      writeRuleNotes(g.store, holder, node, { messages });
      const now = rules(g, E + 'Visit')[0].messages!;
      expect(rules(apply(g, set('v:Visit', onePlace, { messages: [WHERE] }, { messages: now })), E + 'Visit')[0].messages).toEqual([WHERE]);
      expect(() => apply(g, set('v:Visit', onePlace, { messages: [WHERE] }, { messages: [en('Other.')] }))).toThrow(/has changed since/);
    }
  });
  it('looks only at the annotations of axioms that an edit removes', () => {
    const g = base();
    const annotate = (source: string, property: string, target: string) => {
      const a = blankNode();
      for (const [p, o] of [[NS.rdf + 'type', OWL + 'Axiom'], [OWL + 'annotatedSource', source], [OWL + 'annotatedProperty', property], [OWL + 'annotatedTarget', target], [NS.rdfs + 'seeAlso', 'https://example.org/why']]) g.store.addQuad(a, nn(p), nn(o));
    };
    g.store.addQuad(nn(E + 'Trip'), nn(NS.rdfs + 'subClassOf'), nn(E + 'Visit'));
    annotate(E + 'Trip', NS.rdfs + 'subClassOf', E + 'Visit');
    // An annotation of something nobody states was so before the edit, and isn't the edit's to remove.
    annotate(E + 'Trip', NS.rdfs + 'subClassOf', S + 'Place');
    expect(annotations(apply(g, { op: 'renameTerm', iri: 'v:Trip', newLocalName: 'Journey' }))).toBe(2);
    expect(annotations(apply(g, { op: 'setSuperClasses', iri: 'v:Trip', superClasses: [] }))).toBe(1);
    // An annotation's own annotation goes with it, as OWL writes those.
    const [note] = g.store.getSubjects(OWL + 'annotatedTarget', nn(E + 'Visit'), null);
    const nested = blankNode();
    for (const [p, o] of [['annotatedSource', note], ['annotatedProperty', nn(NS.rdfs + 'seeAlso')], ['annotatedTarget', nn('https://example.org/why')]] as const) g.store.addQuad(nested, nn(OWL + p), o as never);
    expect(annotations(g)).toBe(3);
    expect(annotations(apply(g, { op: 'setSuperClasses', iri: 'v:Trip', superClasses: [] }))).toBe(1);
  });
  it('reads each long set of codes once, however many rules a class has', () => {
    // Forty rules of 200 codes each took 19 seconds to add and 8 to lint: every rule read all the others, code by code.
    const names = Array.from({ length: 240 }, (_, i) => `code${i}`);
    const g = apply(base(), { op: 'addConceptScheme', localName: 'Codes', label: 'codes', definition: 'Codes.' },
      ...names.map((c): ChangeOp => ({ op: 'addConcept', scheme: 'v:Codes', localName: c, label: c, definition: `Code ${c}.` })),
      { op: 'addObjectProperty', localName: 'code', label: 'code', definition: 'Its code.' });
    const quads = vi.spyOn(Store.prototype, 'getQuads');
    const count = (k: number) => {
      quads.mockClear();
      const h = apply(g, ...Array.from({ length: k }, (_, i): ChangeOp => rule('v:Visit', { property: 'v:code', kind: 'only', oneOf: names.slice(i, i + 200).map((c) => `v:${c}`) })));
      const added = quads.mock.calls.length;
      lint(h);
      return [added, quads.mock.calls.length - added];
    };
    const [few, many] = [count(5), count(20)];
    quads.mockRestore();
    // Four times the rules is about four times the reading, not sixteen.
    for (const i of [0, 1]) expect(many[i] / few[i]).toBeLessThan(6);
  });
});
