import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import {
  OntologyGraph, applyChangeOps, checkData, classifyChange, deriveShapes, diffOntologies, fromLinkML, lint, owlReasoner, prepareOntology,
  importOntology, serialize, termDetail, toKGCL, toLinkML, toShacl, toShaclc,
} from '../src/index.js';
import { toWrapperClasses } from '../src/codegen.js';
import type { ChangeOp, ClassView, ConceptView, Restriction } from '../src/types.js';

/** A rule that lists the codes it allows, and codes that are in several lists. */

const ns = 'https://example.org/orders#';
const I = (local: string) => ns + local;
const list = (localName: string): ChangeOp => ({ op: 'addConceptScheme', localName, label: localName, definition: `The list ${localName}.` });
const code = (localName: string, scheme: string, extra = {}): ChangeOp => ({ op: 'addConcept', scheme: I(scheme), localName, label: localName, definition: `The code ${localName}.`, ...extra });
const only = (codes: string[], extra: Partial<Restriction> = {}): Restriction => ({ property: I('status'), kind: 'only', oneOf: codes.map(I), ...extra });
const add = (cls: string, restriction: Restriction): ChangeOp => ({ op: 'addRestriction', classIri: I(cls), restriction });
const remove = (cls: string, restriction: Restriction): ChangeOp => ({ op: 'removeRestriction', classIri: I(cls), restriction });
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops).graph;
const change = (g: OntologyGraph, ...ops: ChangeOp[]) => {
  const after = apply(g, ...ops);
  const diff = diffOntologies(g, after);
  const c = classifyChange(diff, g, after);
  return { diff, level: c.level, rules: c.reasons.map((r) => r.rule), messages: c.reasons.map((r) => r.message) };
};
const cls = (g: OntologyGraph, name: string) => g.term(I(name)) as ClassView;
const concept = (g: OntologyGraph, name: string) => g.term(I(name)) as ConceptView;
const allowed = (g: OntologyGraph, name: string, strength?: string) =>
  deriveShapes(g).shapes.find((s) => s.targetClass === I(name))?.properties.find((p) => p.path === I('status') && p.strength === strength)?.in?.map((x) => x.slice(ns.length));

function orders({ codeList = true } = {}) {
  return apply(OntologyGraph.empty({ iri: 'https://example.org/orders', namespace: ns, prefix: 'o', title: 'Orders', description: 'Orders and where they are' }),
    list('Statuses'), list('Finished'),
    code('open', 'Statuses', { notation: 'OP' }), code('paid', 'Statuses'), code('sent', 'Statuses'), code('lost', 'Statuses'), code('returned', 'Finished'),
    { op: 'addClass', localName: 'Order', label: 'order', definition: 'A request to buy something.' },
    { op: 'addClass', localName: 'Quote', label: 'quote', definition: 'A price offered.', subClassOf: [I('Order')] },
    { op: 'addObjectProperty', localName: 'status', label: 'status', definition: 'Where the order is.', domain: [I('Order')], ...(codeList && { codeList: I('Statuses') }) });
}

describe('a rule that lists the codes it allows', () => {
  it('is plain OWL, and reads back whatever order it was written in', async () => {
    const g = apply(orders(), add('Order', only(['paid', 'open', 'paid'])));
    const text = await g.toTurtle();
    expect(text.replace(/\s+/g, ' ')).toMatch(/owl:allValuesFrom \[ a owl:Class ; owl:oneOf \( o:open o:paid \) \]/);
    expect(cls(g, 'Order').restrictions).toEqual([{ property: I('status'), kind: 'only', oneOf: [I('open'), I('paid')], fillerExpression: '{o:open , o:paid}' }]);
    expect(await serialize(g, 'manchester')).toContain('o:status only {o:open , o:paid}');
    expect(lint(g, { strict: true }).filter((i) => i.severity === 'error')).toEqual([]);
    for (const format of ['turtle', 'rdfxml', 'jsonld', 'ntriples'] as const) {
      const back = await OntologyGraph.parse(await serialize(g, format), format);
      expect(diffOntologies(g, back).terms, format).toEqual([]);
      expect(await toShacl(back), format).toBe(await toShacl(g));
    }
    const gone = apply(g, remove('Order', { property: 'o:status', kind: 'only', oneOf: ['o:paid', 'o:open'] }));
    expect(await gone.toTurtle()).toBe(await orders().toTurtle());
  });

  it('checks what it is given', () => {
    const g = orders();
    const bad = (restriction: Restriction) => () => apply(g, add('Order', restriction));
    expect(bad(only([]))).toThrow(/at least one code/);
    // At least one of these codes is a rule of its own (ruleValues.test.ts).
    expect(cls(apply(g, add('Order', only(['open'], { kind: 'some' }))), 'Order').restrictions).toMatchObject([{ kind: 'some', oneOf: [I('open')] }]);
    expect(bad(only(['open'], { filler: I('Statuses') }))).toThrow(/not both/);
    expect(bad(only(['nothing']))).toThrow(/not a code in this ontology/);
    expect(bad(only(['Order']))).toThrow(/not a code in this ontology/);
    expect(bad(only(['Statuses']))).toThrow(/not a code in this ontology/);
    expect(bad(only(['open'], { property: 'rdfs:label' }))).toThrow(/holds text/);
    const h = apply(g, { op: 'addDatatypeProperty', localName: 'note', label: 'note', definition: 'A note.', domain: [I('Order')], range: ['xsd:string'] });
    expect(() => apply(h, add('Order', only(['open'], { property: I('note') })))).toThrow(/can't be codes/);
    const with2 = apply(g, add('Order', only(['open', 'paid'])));
    expect(() => apply(with2, add('Order', only(['paid', 'open'])))).toThrow(/already has this restriction/);
    expect(() => apply(with2, add('Order', only(['paid', 'open'], { strength: 'should' })))).toThrow(/as a must/);
    expect(() => apply(with2, remove('Order', only(['paid'])))).toThrow(/not found/);
  });

  it('narrows with every list and rule that also applies', () => {
    // On its own.
    expect(allowed(apply(orders({ codeList: false }), add('Order', only(['paid', 'returned']))), 'Order')).toEqual(['paid', 'returned']);
    // With the property's own list.
    const g = apply(orders(), add('Order', only(['open', 'paid', 'returned'])));
    expect(allowed(g, 'Order')).toEqual(['open', 'paid']);
    // With a second set, and with a whole list on the class.
    expect(allowed(apply(g, add('Order', only(['paid', 'sent']))), 'Order')).toEqual(['paid']);
    expect(allowed(apply(orders({ codeList: false }), add('Order', only(['paid', 'returned'])), { op: 'setCodeList', property: I('status'), scheme: I('Finished'), onClass: I('Order') }), 'Order')).toEqual(['returned']);
    // Nothing in common allows nothing.
    expect(allowed(apply(orders(), add('Order', only(['returned']))), 'Order')).toEqual([]);
  });

  it('keeps advice apart from the musts, and works in a profile', async () => {
    const g = apply(orders(), add('Order', only(['open'], { strength: 'should' })), add('Order', only(['open', 'paid'])));
    expect(allowed(g, 'Order')).toEqual(['open', 'paid']);
    expect(allowed(g, 'Order', 'should')).toEqual(['open']);
    expect(await toShacl(g)).toMatch(/sh:in \( o:open \) ;\s+sh:path o:status ;\s+sh:severity sh:Warning/);

    const Event = 'https://schema.org/Order', status = 'https://schema.org/orderStatus';
    const rule: Restriction = { property: status, kind: 'only', oneOf: [I('open'), I('sent')] };
    const borrowed = apply(orders(), { op: 'reuseTerm', iri: Event, kind: 'class', label: 'order (schema.org)' }, { op: 'reuseTerm', iri: status, kind: 'objectProperty', label: 'order status' },
      { op: 'addRestriction', classIri: Event, restriction: rule });
    const profile = apply(borrowed, { op: 'setProfile', profile: true });
    expect((profile.term(Event) as ClassView).restrictions[0].oneOf).toEqual(rule.oneOf);
    expect(await profile.toTurtle()).toContain('sh:targetClass schema:Order');
    expect(await toShacl(profile)).toBe(await toShacl(borrowed));
    expect((apply(profile, { op: 'removeRestriction', classIri: Event, restriction: rule }).term(Event) as ClassView).restrictions).toEqual([]);
  });

  it('checks data: a listed code passes, another code of the list fails, and advice only warns', async () => {
    const check = async (g: OntologyGraph, status: string) => {
      const prepared = await prepareOntology(g, await toShacl(g));
      return checkData(prepared, `<https://data.example/1> a <${I('Order')}> ; <${I('status')}> <${I(status)}> .`, 'turtle', { baseIRI: 'https://data.example/', maxTriples: 100 });
    };
    const must = apply(orders(), add('Order', only(['open', 'paid'])));
    expect((await check(must, 'open')).valid).toBe(true);
    expect((await check(must, 'sent')).valid).toBe(false);
    const advice = await check(apply(orders(), add('Order', only(['open'], { strength: 'should' }))), 'sent');
    expect(advice.valid).toBe(true);
    expect(JSON.stringify(advice)).toMatch(/warning/i);
  });

  it('is consistent for the reasoner, inside OWL 2 DL', async () => {
    const r = await owlReasoner(apply(orders(), add('Order', only(['open', 'paid'])), add('Order', { property: I('status'), kind: 'min', cardinality: 1 })));
    expect(r).toMatchObject({ engine: 'sparq', available: true, consistent: true, unsatisfiable: [] });
    expect(r.profile ?? []).toEqual([]);
  }, 60000);

  it('reads the same in compact shapes and generated code', async () => {
    const g = apply(orders(), add('Order', only(['open', 'paid'])));
    expect(await toShaclc(g)).toMatch(/in=\[ ?o:open o:paid ?\]/);
    // Code keeps codes as addresses, as for a whole list.
    const [a, b] = [await toWrapperClasses(orders()), await toWrapperClasses(g)];
    expect(b.ts).toBe(a.ts);
    const { ts } = await toWrapperClasses(apply(orders({ codeList: false }), add('Order', only(['open', 'paid']))));
    expect(ts).toContain('NamedNodeAs.string');
  });

  describe('versions', () => {
    const g = apply(orders(), add('Order', only(['open', 'paid'])));
    const swap = (to: string[]) => [remove('Order', only(['open', 'paid'])), add('Order', only(to))];
    it('is major to limit a class for the first time, or to stop', () => {
      expect(change(orders(), add('Order', only(['open'])))).toMatchObject({ level: 'major', rules: ['restriction-universal-added'] });
      expect(change(g, remove('Order', only(['open', 'paid'])))).toMatchObject({ level: 'major', rules: ['restriction-removed'] });
    });
    it('is minor to allow another code and major to take one away', () => {
      expect(change(g, ...swap(['open', 'paid', 'sent']))).toMatchObject({ level: 'minor', rules: ['allowed-codes-widened'], messages: ['the rule of o:Order "order" about o:status now also allows o:sent'] });
      expect(change(g, ...swap(['open']))).toMatchObject({ level: 'major', rules: ['allowed-codes-narrowed'], messages: ['the rule of o:Order "order" about o:status no longer allows o:paid'] });
      expect(change(g, ...swap(['open', 'sent']))).toMatchObject({ level: 'major', rules: ['allowed-codes-narrowed'] });
    });
    it('compares a list of codes with the whole code list', () => {
      const whole: Restriction = { property: I('status'), kind: 'only', filler: I('Statuses') };
      expect(change(g, remove('Order', only(['open', 'paid'])), add('Order', whole))).toMatchObject({ level: 'minor', rules: ['allowed-codes-widened'] });
      expect(change(apply(orders(), add('Order', whole)), remove('Order', whole), add('Order', only(['open', 'paid'])))).toMatchObject({ level: 'major', rules: ['allowed-codes-narrowed'] });
    });
    it('treats advice as advice', () => {
      const advised = apply(orders(), add('Order', only(['open'], { strength: 'should' })));
      expect(change(advised, remove('Order', only(['open'], { strength: 'should' })), add('Order', only(['paid'], { strength: 'should' })))).toMatchObject({ level: 'minor', rules: ['advice-changed', 'advice-changed'] });
      expect(change(advised, remove('Order', only(['open'], { strength: 'should' })), add('Order', only(['open'])))).toMatchObject({ level: 'major', rules: ['advice-made-required'] });
    });
    it('shows the codes in comparisons, change logs and uses', () => {
      expect(change(g, ...swap(['open'])).diff.terms[0].details).toEqual(['restrictions: only o:status {o:open o:paid} → only o:status {o:open}']);
      expect(toKGCL([add('Order', only(['open', 'paid']))], g.prefixes, ns)).toEqual(['# add axiom (no KGCL form): o:Order SubClassOf o:status only {o:open, o:paid}']);
      expect(termDetail(g.view(), I('paid'))?.usedBy).toContainEqual({ iri: I('Order'), label: 'order', via: 'restriction o:status only' });
    });
  });

  it('survives its codes being removed or renamed', () => {
    const g = apply(orders(), add('Order', only(['open', 'paid', 'sent'])), add('Quote', only(['open'], { strength: 'may' })));
    // Used to be the whole rule that went, so that every code was allowed.
    const { graph, warnings } = applyChangeOps(g, [{ op: 'removeTerm', iri: I('paid') }]);
    expect(allowed(graph, 'Order')).toEqual(['open', 'sent']);
    expect(warnings.join()).toMatch(/took it out of the codes a rule on <.*Order> allows/);
    expect(change(g, { op: 'removeTerm', iri: I('paid') }).rules).toEqual(expect.arrayContaining(['code-removed', 'allowed-codes-narrowed']));
    expect(() => apply(g, { op: 'removeTerm', iri: I('open') })).toThrow(/the only code a rule on <.*Quote> allows/);

    // The old name stays valid beside the new, as it does in the list.
    const renamed = apply(g, { op: 'renameTerm', iri: I('open'), newLocalName: 'placed' });
    expect(allowed(renamed, 'Order')).toEqual(['open', 'paid', 'placed', 'sent']);
    expect(allowed(renamed, 'Quote', 'may')).toEqual(['open', 'placed']);
    expect(change(g, { op: 'renameTerm', iri: I('sent'), newLocalName: 'shipped' })).toMatchObject({ level: 'minor' });
    expect(lint(renamed, { strict: true }).filter((i) => i.code === 'deprecated-term-used' || i.severity === 'error')).toEqual([]);

    expect(allowed(apply(g, { op: 'deprecateConcept', iri: I('paid'), reason: 'Merged with sent', replacedBy: I('sent') }), 'Order')).toEqual(['open', 'paid', 'sent']);
  });

  it('warns about a code that something else rules out', () => {
    const { graph, warnings } = applyChangeOps(orders(), [add('Order', only(['open', 'returned'])), add('Quote', only(['paid'], { strength: 'should' }))]);
    expect(warnings.filter((w) => w.includes("still isn't allowed"))).toHaveLength(2);
    const found = lint(graph).filter((i) => i.code === 'rule-code-not-allowed');
    expect(found.map((i) => i.message)).toEqual([
      "a rule on o:Order allows o:returned for o:status, but it isn't in the code list o:Statuses, which those values have to come from, so it can never be used",
      "a rule on o:Quote allows o:paid for o:status, but it isn't in the codes that another rule on o:Order allows, so it can never be used",
    ]);
    expect(lint(apply(orders(), add('Order', only(['open'])))).filter((i) => i.code === 'rule-code-not-allowed')).toEqual([]);
  });

  it('goes through LinkML and back', async () => {
    const g = apply(orders(), add('Order', only(['open', 'paid'])), add('Order', only(['open', 'sent'])), add('Order', only(['open'], { strength: 'should' })), add('Order', { property: I('status'), kind: 'min', cardinality: 1 }));
    const yaml = toLinkML(g);
    const usage = YAML.parse(yaml).classes.Order.slot_usage.status;
    expect(usage.enum_range.permissible_values).toEqual({ OP: { meaning: I('open'), description: 'The code open.' }, paid: { meaning: I('paid'), description: 'The code paid.' } });
    expect(usage.all_of).toHaveLength(1);
    const back = await fromLinkML(yaml);
    const sets = (x: OntologyGraph) => cls(x, 'Order').restrictions.filter((r) => r.oneOf).map((r) => [r.strength, r.oneOf]);
    expect(sets(back)).toEqual(sets(g));
    expect(allowed(back, 'Order', undefined)).toEqual(['open']);
    // Also where nothing but the rule says that the property holds codes.
    const bare = await fromLinkML(toLinkML(apply(orders({ codeList: false }), add('Quote', only(['returned'])))));
    expect(bare.kindsOf(I('status'))).toEqual(new Set(['objectProperty']));
    expect(sets(bare)).toEqual([]);
    expect(cls(bare, 'Quote').restrictions[0].oneOf).toEqual([I('returned')]);
  });

  it('imports an ontology that already has such rules without losing anything', async () => {
    const text = `@prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix skos: <http://www.w3.org/2004/02/skos/core#> . @prefix x: <https://example.org/x#> .
      <https://example.org/x> a owl:Ontology .
      x:Thing1 a owl:Class ; rdfs:label "thing"@en ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty x:p ; owl:allValuesFrom [ a owl:Class ; owl:oneOf ( x:c x:a ) ] ] ,
        [ a owl:Restriction ; owl:onProperty x:p ; owl:someValuesFrom [ a owl:Class ; owl:oneOf ( x:a x:b ) ] ] .
      x:p a owl:ObjectProperty ; rdfs:label "p"@en .
      x:q a owl:DatatypeProperty ; rdfs:label "q"@en . x:Thing2 a owl:Class ; rdfs:subClassOf [ a owl:Restriction ; owl:onProperty x:q ; owl:allValuesFrom [ a rdfs:Datatype ; owl:oneOf ( "u" "v" ) ] ] .
      x:L a skos:ConceptScheme . x:M a skos:ConceptScheme .
      x:a a skos:Concept, owl:NamedIndividual ; skos:prefLabel "a"@en ; skos:inScheme x:L, x:M ; skos:topConceptOf x:L ; skos:broader x:b .
      x:b a skos:Concept, owl:NamedIndividual ; skos:prefLabel "b"@en ; skos:inScheme x:M ; skos:topConceptOf x:M .
      x:c a owl:NamedIndividual ; rdfs:label "c"@en .`;
    const given = await OntologyGraph.fromTurtle(text);
    const { graph } = await importOntology(text, { title: 'X', description: 'x', license: 'https://creativecommons.org/licenses/by/4.0/', prefix: 'x' });
    expect(diffOntologies(given, graph).removedNTriples).toEqual([]);
    const t = graph.term('https://example.org/x#Thing1') as ClassView;
    expect(t.restrictions.map((r) => [r.kind, r.oneOf])).toEqual([['only', ['https://example.org/x#a', 'https://example.org/x#c']], ['some', ['https://example.org/x#a', 'https://example.org/x#b']]]);
    // A set of texts is no set of codes: still shown as it is.
    expect((graph.term('https://example.org/x#Thing2') as ClassView).restrictions[0]).toEqual({ property: 'https://example.org/x#q', kind: 'only', fillerExpression: '{"u" , "v"}' });
    expect(await toShacl(graph)).toMatch(/sh:in \( x:a x:c \)/);
    expect(lint(graph).filter((i) => i.severity === 'error')).toEqual([]);
    // An edit elsewhere leaves both as they were, and the rule can be taken off by what it says.
    const edited = apply(graph, { op: 'updateAnnotations', iri: t.iri, set: { label: 'something' } }, { op: 'removeRestriction', classIri: t.iri, restriction: t.restrictions[0] });
    expect((edited.term(t.iri) as ClassView).restrictions).toHaveLength(1);
  });
});

describe('codes in several lists', () => {
  const both = () => apply(orders(), { op: 'addConceptToScheme', iri: I('lost'), scheme: I('Finished') });

  it('puts a code in another list, at the top or under a code there', () => {
    const g = both();
    expect(concept(g, 'lost')).toMatchObject({ inScheme: [I('Finished'), I('Statuses')], topConceptOf: [I('Finished'), I('Statuses')], broader: [] });
    const under = apply(orders(), { op: 'addConceptToScheme', iri: 'o:lost', scheme: 'o:Finished', broader: 'o:returned' });
    expect(concept(under, 'lost')).toMatchObject({ topConceptOf: [I('Statuses')], broader: [I('returned')] });
    // A parent that is in the new list already places it.
    const nested = apply(g, code('mislaid', 'Statuses', { broader: I('lost') }), { op: 'addConceptToScheme', iri: I('mislaid'), scheme: I('Finished') });
    expect(concept(nested, 'mislaid')).toMatchObject({ topConceptOf: [], broader: [I('lost')] });
    // And a parent that joins later takes its place above.
    const later = apply(orders(), code('mislaid', 'Statuses', { broader: I('lost') }), { op: 'addConceptToScheme', iri: I('mislaid'), scheme: I('Finished') }, { op: 'addConceptToScheme', iri: I('lost'), scheme: I('Finished') });
    expect(concept(later, 'mislaid').topConceptOf).toEqual([]);
    for (const x of [g, under, nested, later]) expect(lint(x, { strict: true }).filter((i) => i.severity === 'error')).toEqual([]);
  });

  it('refuses what makes no sense', () => {
    const g = both();
    const join = (iri: string, scheme: string, extra = {}) => () => apply(g, { op: 'addConceptToScheme', iri: I(iri), scheme: I(scheme), ...extra });
    expect(join('lost', 'Finished')).toThrow(/already in the code list/);
    expect(join('open', 'Order')).toThrow(/not a code list/);
    expect(join('Order', 'Finished')).toThrow(/not a code/);
    expect(join('open', 'Finished', { broader: I('paid') })).toThrow(/same scheme/);
    expect(() => apply(g, code('op2', 'Finished', { notation: 'OP' }), { op: 'addConceptToScheme', iri: I('open'), scheme: I('Finished') })).toThrow(/already used/);
    expect(() => apply(g, { op: 'removeConceptFromScheme', iri: I('open'), scheme: I('Statuses') })).toThrow(/no other code list/);
    expect(() => apply(g, { op: 'removeConceptFromScheme', iri: I('open'), scheme: I('Finished') })).toThrow(/is not in the code list/);
    expect(() => apply(g, { op: 'removeTerm', iri: I('Finished') })).toThrow(/still has codes/);
    // Notations stay unique in every list a code is in.
    expect(() => apply(g, code('x', 'Finished', { notation: 'L' }), { op: 'updateConcept', iri: I('lost'), set: { notation: 'L' } })).toThrow(/already used/);
  });

  it('takes a code out of one list and keeps the rest of its place', async () => {
    const g = apply(both(), { op: 'moveConcept', iri: I('lost'), scheme: I('Statuses'), broader: I('open') }, code('burnt', 'Finished', { broader: I('lost') }));
    expect(concept(g, 'lost')).toMatchObject({ broader: [I('open')], topConceptOf: [I('Finished')] });
    const { graph, warnings } = applyChangeOps(g, [{ op: 'removeConceptFromScheme', iri: I('lost'), scheme: I('Finished') }]);
    expect(concept(graph, 'lost')).toMatchObject({ inScheme: [I('Statuses')], broader: [I('open')], topConceptOf: [] });
    expect(concept(graph, 'burnt')).toMatchObject({ broader: [], topConceptOf: [I('Finished')] });
    expect(warnings.join()).toMatch(/burnt> was under <.*lost>/);
    expect(lint(graph, { strict: true }).filter((i) => i.severity === 'error')).toEqual([]);
    expect(await apply(both(), { op: 'removeConceptFromScheme', iri: I('lost'), scheme: I('Finished') }).toTurtle()).toBe(await orders().toTurtle());
  });

  it('moves a code in one list without disturbing its parent in another', () => {
    const g = apply(both(), { op: 'moveConcept', iri: I('lost'), broader: I('open') }, { op: 'moveConcept', iri: I('lost'), broader: I('returned') });
    expect(concept(g, 'lost')).toMatchObject({ broader: [I('open'), I('returned')], topConceptOf: [] });
    expect(concept(apply(g, { op: 'moveConcept', iri: I('lost'), broader: I('paid') }), 'lost').broader).toEqual([I('paid'), I('returned')]);
    const top = apply(g, { op: 'moveConcept', iri: I('lost'), broader: null, scheme: I('Finished'), expect: { broader: I('returned') } });
    expect(concept(top, 'lost')).toMatchObject({ broader: [I('open')], topConceptOf: [I('Finished')] });
    expect(concept(apply(g, { op: 'moveConcept', iri: I('lost'), broader: null }), 'lost')).toMatchObject({ broader: [], topConceptOf: [I('Finished'), I('Statuses')] });
    expect(() => apply(g, { op: 'moveConcept', iri: I('lost'), broader: null, scheme: I('Finished'), expect: { broader: I('open') } })).toThrow(/has changed/);
    expect(() => apply(g, { op: 'moveConcept', iri: I('open'), broader: null, scheme: I('Finished') })).toThrow(/not in the code list/);
    expect(() => apply(g, { op: 'moveConcept', iri: I('open'), broader: I('lost') })).toThrow(/cycle/);
  });

  it('needs a replacement that is in every list the old code is in', () => {
    const g = both();
    expect(() => apply(g, { op: 'deprecateConcept', iri: I('lost'), reason: 'x', replacedBy: I('open') })).toThrow(/same scheme/);
    expect(concept(apply(g, { op: 'deprecateConcept', iri: I('open'), reason: 'x', replacedBy: I('lost') }), 'open').replacedBy).toBe(I('lost'));
  });

  it('is in the shapes, exports and versions of each list', async () => {
    const g = apply(both(), { op: 'setCodeList', property: I('status'), scheme: I('Finished') });
    expect(allowed(g, 'Order')).toEqual(['lost', 'returned']);
    expect(allowed(apply(both(), { op: 'setCodeList', property: I('status'), scheme: I('Finished'), onClass: I('Order') }), 'Order')).toEqual(['lost']);
    const enums = YAML.parse(toLinkML(g)).enums;
    expect(Object.keys(enums.Finished.permissible_values)).toEqual(['lost', 'returned']);
    expect(Object.keys(enums.Statuses.permissible_values)).toContain('lost');
    const back = await fromLinkML(toLinkML(g));
    expect(back.individualView(I('lost')).types.sort()).toEqual([I('Finished'), I('Statuses')]);
    expect(await serialize(g, 'manchester')).toMatch(/skos:inScheme o:Finished,\s+skos:inScheme o:Statuses/);
    expect(toKGCL([{ op: 'addConceptToScheme', iri: I('lost'), scheme: I('Finished'), broader: I('returned') }, { op: 'removeConceptFromScheme', iri: I('lost'), scheme: I('Finished') }], g.prefixes, ns)).toEqual([
      'create edge o:lost skos:inScheme o:Finished', 'create edge o:lost skos:broader o:returned', 'delete edge o:lost skos:inScheme o:Finished']);

    expect(change(orders(), { op: 'addConceptToScheme', iri: I('lost'), scheme: I('Finished') })).toMatchObject({ level: 'minor', rules: ['code-listed'] });
    expect(change(orders(), { op: 'addConceptToScheme', iri: I('lost'), scheme: I('Finished'), broader: I('returned') })).toMatchObject({ level: 'minor', rules: ['code-listed'] });
    expect(change(both(), { op: 'removeConceptFromScheme', iri: I('lost'), scheme: I('Finished') })).toMatchObject({ level: 'major', rules: ['code-moved'] });
    expect(change(both(), { op: 'addConceptToScheme', iri: I('open'), scheme: I('Finished') }, { op: 'moveConcept', iri: I('open'), broader: I('paid') }).level).toBe('major');
  });

  it('keeps every list when a code or a list is renamed', () => {
    const g = apply(both(), { op: 'renameTerm', iri: I('lost'), newLocalName: 'missing' }, { op: 'renameTerm', iri: I('Finished'), newLocalName: 'Closed' });
    expect(concept(g, 'missing').inScheme).toEqual([I('Closed'), I('Statuses')]);
    expect(concept(g, 'lost').inScheme).toEqual([I('Closed'), I('Statuses')]);
  });
});
