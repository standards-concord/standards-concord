import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import {
  OntologyGraph, applyChangeOps, canonicalTriples, checkData, classifyChange, compareGraphs, deriveShapes, diffOntologies, importOntology, lint,
  owlReasoner, prepareOntology, serialize, termDescription, toKGCL, toLinkML, toShacl,
} from '../src/index.js';
import type { ChangeOp, ClassView, ConceptSchemeView, ConceptView } from '../src/types.js';

/** A code list with an order its editors chose (docs/features.md). */

const ns = 'https://example.org/orders#';
const I = (local: string) => ns + local;
const list = (localName: string): ChangeOp => ({ op: 'addConceptScheme', localName, label: localName, definition: `The list ${localName}.` });
const code = (localName: string, scheme: string, extra = {}): ChangeOp => ({ op: 'addConcept', scheme: I(scheme), localName, label: localName, definition: `The code ${localName}.`, ...extra });
const order = (scheme: string, codes: string[] | null, expected?: string[] | null): ChangeOp => ({ op: 'setCodeOrder', scheme: I(scheme), order: codes && codes.map(I), ...(expected !== undefined && { expect: expected && expected.map(I) }) });
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops).graph;
const orderOf = (g: OntologyGraph, scheme = 'Statuses') => (g.term(I(scheme)) as ConceptSchemeView).codeOrder?.map((c) => c.slice(ns.length));
const placeOf = (g: OntologyGraph, name: string) => (g.term(I(name)) as ConceptView).order;
const judge = (before: OntologyGraph, after: OntologyGraph) => { const c = classifyChange(diffOntologies(before, after), before, after); return { level: c.level, rules: c.reasons.map((r) => r.rule) }; };
const allowed = (g: OntologyGraph) => deriveShapes(g).shapes.find((s) => s.targetClass === I('Order'))?.properties.find((p) => p.path === I('status'))?.in?.map((x) => x.slice(ns.length));
const same = (a: OntologyGraph, b: OntologyGraph) => expect([...canonicalTriples(a.store)].sort()).toEqual([...canonicalTriples(b.store)].sort());

const orders = () => apply(OntologyGraph.empty({ iri: 'https://example.org/orders', namespace: ns, prefix: 'o', title: 'Orders', description: 'Orders and where they are' }),
  list('Statuses'), code('open', 'Statuses'), code('paid', 'Statuses'), code('sent', 'Statuses'), code('lost', 'Statuses'),
  { op: 'addClass', localName: 'Order', label: 'order', definition: 'A request to buy something.' },
  { op: 'addObjectProperty', localName: 'status', label: 'status', definition: 'Where the order is.', domain: [I('Order')], codeList: I('Statuses') });
const CHOSEN = ['open', 'paid', 'sent', 'lost'];

describe('the order of a code list', () => {
  it('is kept as sh:order, read back from every format, and used in the shapes and LinkML', async () => {
    const plain = orders();
    expect(orderOf(plain)).toBeUndefined();
    expect(allowed(plain)).toEqual([...CHOSEN].sort());
    const g = apply(plain, order('Statuses', CHOSEN));
    expect(await g.toTurtle()).toMatch(/sh:order 2/);
    expect(orderOf(g)).toEqual(CHOSEN);
    expect(allowed(g)).toEqual(CHOSEN);
    expect((await toShacl(g)).replace(/\s+/g, ' ')).toContain('sh:in ( o:open o:paid o:sent o:lost )');
    const values = Object.values((YAML.parse(toLinkML(g)) as { enums: Record<string, { permissible_values: Record<string, { rank?: number }> }> }).enums)[0].permissible_values;
    expect(Object.keys(values)).toEqual(CHOSEN);
    expect(Object.values(values).map((v) => v.rank)).toEqual([1, 2, 3, 4]);
    expect(toLinkML(plain)).not.toContain('rank');
    expect(toKGCL([order('Statuses', CHOSEN)], g.prefixes).join()).toContain('order the codes of');
    for (const format of ['turtle', 'rdfxml', 'jsonld', 'ntriples'] as const) {
      const back = await OntologyGraph.parse(await serialize(g, format), format);
      expect(orderOf(back), format).toEqual(CHOSEN);
      expect(diffOntologies(g, back).terms, format).toEqual([]);
    }
    expect(orderOf((await importOntology(await g.toTurtle(), { namespace: ns, prefix: 'o', title: 'Orders', description: 'Orders.' })).graph)).toEqual(CHOSEN);
    // The same data passes, and the reasoner has nothing to say.
    const data = `@prefix o: <${ns}> . [] a o:Order ; o:status o:sent .`;
    expect((await checkData(await prepareOntology(g, await toShacl(g)), data, 'turtle', { baseIRI: 'https://data.example/', maxTriples: 100 })).conforms).toBe(true);
    const reasoned = await owlReasoner(g);
    expect(reasoned.consistent).toBe(true);
    expect(reasoned.profile ?? []).toEqual([]);
    expect(lint(g, { strict: true }).filter((i) => i.severity === 'error' || i.code.startsWith('code-order'))).toEqual([]);
  });

  it('shows the codes a rule allows in that order, which is no change to the rule', () => {
    const rule: ChangeOp = { op: 'addRestriction', classIri: I('Order'), restriction: { property: I('status'), kind: 'only', oneOf: [I('open'), I('lost'), I('sent')] } };
    const before = apply(orders(), rule);
    const g = apply(before, order('Statuses', CHOSEN));
    expect((g.term(I('Order')) as ClassView).restrictions[0].oneOf).toEqual(['open', 'sent', 'lost'].map(I));
    expect(allowed(g)).toEqual(['open', 'sent', 'lost']);
    expect(diffOntologies(before, g).terms.map((t) => t.iri)).toEqual([I('Statuses')]);
  });

  it('is a patch, undone without a trace', async () => {
    const before = orders();
    const g = apply(before, order('Statuses', CHOSEN, null));
    expect(judge(before, g)).toEqual({ level: 'patch', rules: ['code-order-changed'] });
    const [term] = diffOntologies(before, g).terms;
    expect(term).toMatchObject({ iri: I('Statuses'), fields: [{ field: 'codeOrder', removed: [], added: [CHOSEN.map((c) => `<${I(c)}>`).join(', ')] }] });
    const swapped = apply(g, order('Statuses', ['lost', 'open', 'paid', 'sent'], CHOSEN));
    expect(judge(g, swapped)).toEqual({ level: 'patch', rules: ['code-order-changed'] });
    expect(termDescription(swapped, I('open'))).toBe(termDescription(g, I('open')));
    expect(termDescription(swapped, I('Statuses'))).not.toBe(termDescription(g, I('Statuses')));
    expect((await compareGraphs(g, swapped)).terms.find((t) => t.iri === I('Statuses'))?.relation).toBe('equivalent');
    same(apply(swapped, order('Statuses', null)), before);
  });

  it('puts new codes last, and leaves no place behind when one goes', () => {
    const g = apply(orders(), order('Statuses', CHOSEN));
    const more = apply(g, code('archived', 'Statuses'));
    expect(orderOf(more)).toEqual([...CHOSEN, 'archived']);
    expect(judge(g, more).rules).toEqual(['code-added']);
    expect(orderOf(apply(more, { op: 'removeTerm', iri: I('paid') }))).toEqual(['open', 'sent', 'lost', 'archived']);
    expect(orderOf(apply(g, { op: 'renameTerm', iri: I('paid'), newLocalName: 'settled' }))).toEqual(expect.arrayContaining(['paid', 'settled']));
    // Out of the only ordered list it was in.
    const shared = apply(g, list('Ended'), { op: 'addConceptToScheme', iri: I('lost'), scheme: I('Ended') }, code('returned', 'Ended'));
    expect(orderOf(shared, 'Ended')).toBeUndefined();
    const out = apply(shared, { op: 'removeConceptFromScheme', iri: I('lost'), scheme: I('Statuses') });
    expect(placeOf(out, 'lost')).toBeUndefined();
    expect(orderOf(out)).toEqual(['open', 'paid', 'sent']);
  });

  it('checks what it is given', () => {
    const g = orders();
    const bad = (...ops: ChangeOp[]) => () => apply(g, ...ops);
    expect(bad(order('Order', CHOSEN))).toThrow();
    expect(bad(order('Statuses', ['open', 'open']))).toThrow(/in it twice/);
    expect(bad(order('Statuses', ['open', 'Order']))).toThrow(/is not in the code list/);
    expect(bad(order('Statuses', null))).toThrow(/has no order of its own/);
    expect(bad(list('Empty'), order('Empty', []))).toThrow(/has no codes/);
    expect(bad(order('Statuses', CHOSEN), order('Statuses', ['lost'], null))).toThrow(/has changed since/);
    expect(bad(order('Statuses', CHOSEN), order('Statuses', ['lost'], ['paid', 'open']))).toThrow(/has changed since/);
    // Codes added since the order was proposed go last, with a word about it.
    const { graph, warnings } = applyChangeOps(g, [order('Statuses', ['sent', 'open'])]);
    expect(orderOf(graph)).toEqual(['sent', 'open', 'lost', 'paid']);
    expect(warnings.join()).toMatch(/leaves out .*they go last/);
  });

  it('agrees with the other lists its codes are in', () => {
    const g = apply(orders(), list('Ended'), code('returned', 'Ended'), ...['sent', 'lost'].map((c): ChangeOp => ({ op: 'addConceptToScheme', iri: I(c), scheme: I('Ended') })), order('Ended', ['returned', 'sent', 'lost']));
    const both = apply(g, order('Statuses', ['open', 'sent', 'paid', 'lost']));
    expect(orderOf(both)).toEqual(['open', 'sent', 'paid', 'lost']);
    expect(orderOf(both, 'Ended')).toEqual(['returned', 'sent', 'lost']);
    expect(() => apply(g, order('Statuses', ['lost', 'sent', 'open', 'paid']))).toThrow(/Ended> has an order of its own in which <.*sent> comes before <.*lost>/);
    // Clearing one keeps the other's.
    const cleared = apply(both, order('Statuses', null));
    expect(orderOf(cleared)).toBeUndefined();
    expect(orderOf(cleared, 'Ended')).toEqual(['returned', 'sent', 'lost']);
    // A list made only of these codes takes the order on.
    const { graph, warnings } = applyChangeOps(orders(), [list('Some'), ...['open', 'lost'].map((c): ChangeOp => ({ op: 'addConceptToScheme', iri: I(c), scheme: I('Some') })), order('Statuses', ['lost', 'open', 'paid', 'sent'])]);
    expect(orderOf(graph, 'Some')).toEqual(['lost', 'open']);
    expect(warnings.join()).toMatch(/Some> is in this order now too/);
  });

  it('is not used while some codes have no place, and lint says so', async () => {
    const text = (await apply(orders(), order('Statuses', CHOSEN)).toTurtle()).replace(/sh:order 2/, 'sh:order "second"');
    const g = await OntologyGraph.fromTurtle(text);
    expect(orderOf(g)).toBeUndefined();
    expect(allowed(g)).toEqual([...CHOSEN].sort());
    expect(lint(g).find((i) => i.code === 'code-order-incomplete')?.message).toMatch(/paid has none/);
  });
});
