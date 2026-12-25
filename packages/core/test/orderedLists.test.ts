import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { DataFactory, Parser, Store } from 'n3';
import {
  type ChangeOp, NS, type OntologyGraph, XSD, applyChangeOps, checkTerms, classifyChange, compareGraphs, diffOntologies, fromLinkML, importOntology, lint, owlReasoner, parseData, prepareOntology,
  serialize, toLinkML, toShacl, toShaclc, toWrapperClasses, upstreamOps,
} from '../src/index.js';
import { OntologyGraph as Graph } from '../src/index.js';
import { ORDERED, readListsForTest } from './orderedHelpers.js';
import { X, baseOntology } from './helpers.js';
import { type Checks, checksOf } from './jsonData.js';

const D = { date: '2026-01-01' };
const apply = (g: OntologyGraph, ...ops: ChangeOp[]) => applyChangeOps(g, ops, D).graph;
const PRE = `@prefix e: <${X('')}> . @prefix xsd: <${NS.xsd}> . @prefix rdf: <${NS.rdf}> .\n`;

/** A recipe has 2 to 3 steps, in order, and authors who are people or names. */
const base = () => apply(baseOntology(),
  { op: 'addClass', localName: 'Recipe', label: 'recipe', definition: 'A document that says how to cook something.' },
  { op: 'addClass', localName: 'Step', label: 'step', definition: 'A part of a recipe.' },
  { op: 'addClass', localName: 'LongStep', label: 'long step', definition: 'A step that takes an hour.', subClassOf: [X('Step')] },
  { op: 'addObjectProperty', localName: 'steps', label: 'steps', definition: 'Relates a recipe to a step of it.', domain: [X('Recipe')], range: [X('Step')], ordered: true });
const recipes = () => apply(base(),
  { op: 'addDatatypeProperty', localName: 'tested', label: 'tested', definition: 'A day the recipe was tested.', domain: [X('Recipe')], range: [XSD.date], ordered: true },
  { op: 'addDatatypeProperty', localName: 'title', label: 'title', definition: 'What the recipe is called.', domain: [X('Recipe')], range: [XSD.string] },
  { op: 'addEitherProperty', localName: 'authors', label: 'authors', definition: 'Relates a recipe to who wrote it.', domain: [X('Recipe')], range: [X('Person'), XSD.string], ordered: true },
  { op: 'addRestriction', classIri: X('Recipe'), restriction: { property: X('steps'), kind: 'min', cardinality: 2 } },
  { op: 'addRestriction', classIri: X('Recipe'), restriction: { property: X('steps'), kind: 'max', cardinality: 3 } },
  { op: 'addRestriction', classIri: X('Recipe'), restriction: { property: X('authors'), kind: 'min', cardinality: 1 } });

describe('saying that the order of a property’s values matters', () => {
  it('is a mark on the property, which stays valid OWL 2 DL, and comes back from the file', async () => {
    const g = recipes();
    const file = await serialize(g, 'turtle');
    const steps = file.split('\n\n').find((b) => b.startsWith('ex:steps a owl:ObjectProperty'));
    expect(steps).toContain('linkml:list_elements_ordered true');
    expect(steps).toContain('rdfs:range ex:Step');
    expect(file).toContain('linkml:list_elements_ordered a owl:AnnotationProperty');
    const back = await Graph.fromTurtle(file);
    expect(back.propertyView(X('steps'), 'objectProperty').ordered).toBe(true);
    expect(back.propertyView(X('title'), 'datatypeProperty').ordered).toBeUndefined();
    expect(await serialize(back, 'turtle')).toBe(file);
    const r = await owlReasoner(g);
    expect([r.consistent, r.checked, r.profile ?? []]).toEqual([true, 'complete', []]);
  });

  it('can be turned on and off again, and asked for only when it changes something', async () => {
    const before = baseOntology();
    const on = apply(before, { op: 'setOrdered', iri: X('knows'), ordered: true });
    expect(on.propertyView(X('knows'), 'objectProperty').ordered).toBe(true);
    const off = apply(on, { op: 'setOrdered', iri: X('knows'), ordered: false });
    expect(diffOntologies(before, off).terms).toEqual([]);
    expect(await toShacl(off)).toBe(await toShacl(before));
    expect(() => apply(on, { op: 'setOrdered', iri: X('knows'), ordered: true })).toThrow(/already kept in order/);
    expect(() => apply(before, { op: 'setOrdered', iri: X('knows'), ordered: false })).toThrow(/not kept in order/);
    expect(() => apply(before, { op: 'setOrdered', iri: X('Person'), ordered: true })).toThrow(/not an object or datatype property/);
    expect(() => apply(before, { op: 'setOrdered', iri: X('knows') } as ChangeOp)).toThrow(/ordered is required/);
  });

  it('is refused, in plain words, beside what can’t be said of a list', () => {
    const on: ChangeOp = { op: 'setOrdered', iri: X('knows'), ordered: true };
    const functional: ChangeOp = { op: 'setCharacteristics', iri: X('knows'), characteristics: ['functional'] };
    expect(() => apply(baseOntology(), functional, on)).toThrow(/one value has no order/);
    expect(() => apply(baseOntology(), on, functional)).toThrow(/one value has no order/);
    expect(() => apply(baseOntology(), on, { op: 'setCharacteristics', iri: X('knows'), characteristics: ['inverseFunctional'] })).toThrow(/can't be inverse functional/);
    const inverse: ChangeOp = { op: 'addObjectProperty', localName: 'knownBy', label: 'known by', definition: 'd', inverseOf: X('knows') };
    expect(() => apply(baseOntology(), on, inverse)).toThrow(/can't have an inverse/);
    expect(() => apply(baseOntology(), inverse, on)).toThrow(/can't have an inverse/);
    expect(() => apply(baseOntology(), on, { op: 'addObjectProperty', localName: 'likes', label: 'likes', definition: 'd', subPropertyOf: [X('knows')] })).toThrow(/can't have a super-property/);
    const fact: ChangeOp = { op: 'addIndividual', localName: 'ann', label: 'Ann', types: [X('Person')], facts: { [X('knows')]: [X('bob')] } };
    const bob: ChangeOp = { op: 'addIndividual', localName: 'bob', label: 'Bob', types: [X('Person')] };
    expect(() => apply(baseOntology(), on, bob, fact)).toThrow(/OWL can't hold a list/);
    expect(() => apply(baseOntology(), bob, fact, on)).toThrow(/OWL can't hold a list/);
    // An ontology that came with such a problem can still be edited, and lint says what it is.
    const odd = baseOntology();
    odd.store.addQuad(DataFactory.namedNode(X('knows')), DataFactory.namedNode(ORDERED), DataFactory.literal('true', DataFactory.namedNode(XSD.boolean)));
    odd.store.addQuad(DataFactory.namedNode(X('knows')), DataFactory.namedNode(NS.rdf + 'type'), DataFactory.namedNode(NS.owl + 'SymmetricProperty'));
    apply(odd, { op: 'updateAnnotations', iri: X('Place'), set: { comment: 'c' } });
    expect(lint(odd).find((i) => i.code === 'ordered-values-conflict')?.message).toMatch(/ex:knows are kept in order, in a list, so it can't be symmetric/);
  });

  // Taking away one of two such problems was refused, as the one that was left had not been the first to be found before.
  it('lets several such problems of a file be put right one at a time', () => {
    const odd = apply(baseOntology(), { op: 'addIndividual', localName: 'bob', label: 'Bob', types: [X('Person')] }, { op: 'addIndividual', localName: 'ann', label: 'Ann', types: [X('Person')], facts: { [X('knows')]: [X('bob')] } });
    const knows = DataFactory.namedNode(X('knows'));
    odd.store.addQuad(knows, DataFactory.namedNode(ORDERED), DataFactory.literal('true', DataFactory.namedNode(XSD.boolean)));
    for (const x of ['Functional', 'Symmetric']) odd.store.addQuad(knows, DataFactory.namedNode(NS.rdf + 'type'), DataFactory.namedNode(`${NS.owl}${x}Property`));
    const said = (g: OntologyGraph) => lint(g).filter((i) => i.code === 'ordered-values-conflict').length;
    expect(said(odd)).toBe(3);
    const less = apply(odd, { op: 'setCharacteristics', iri: X('knows'), characteristics: ['symmetric'] });
    expect(said(less)).toBe(2);
    expect(said(apply(less, { op: 'setCharacteristics', iri: X('knows'), characteristics: [] }))).toBe(1);
    expect(() => apply(less, { op: 'setCharacteristics', iri: X('knows'), characteristics: ['symmetric', 'transitive'] })).toThrow(/can't be transitive/);
  });

  it('stays with the property when it is renamed, or its kind changes', () => {
    const g = apply(recipes(), { op: 'renameTerm', iri: X('steps'), newLocalName: 'method' }, { op: 'setPropertyKind', iri: X('tested'), kind: 'eitherProperty' });
    expect(['method', 'steps'].map((n) => g.propertyView(X(n), 'objectProperty').ordered)).toEqual([true, true]);
    expect(g.propertyView(X('tested'), 'eitherProperty').ordered).toBe(true);
  });

  it('is a major change on a released property, either way, and no news on a new one', () => {
    const before = baseOntology();
    const on = apply(before, { op: 'setOrdered', iri: X('knows'), ordered: true });
    const said = (a: OntologyGraph, b: OntologyGraph) => { const c = classifyChange(diffOntologies(a, b), a, b); return [c.level, ...c.reasons.map((r) => `${r.rule}: ${r.message}`)]; };
    expect(said(before, on)).toEqual(['major', 'order-kept: the values of ex:knows "knows" are now kept in order, in a list']);
    expect(said(on, before)).toEqual(['major', 'order-dropped: the values of ex:knows "knows" are no longer kept in order']);
    expect(said(before, base())[0]).toBe('minor');
  });

  it('is a conflict between two ontologies that say otherwise, and goes along when a term is handed up', async () => {
    const [before, on] = [baseOntology(), apply(baseOntology(), { op: 'setOrdered', iri: X('knows'), ordered: true })];
    const knows = async (a: OntologyGraph, b: OntologyGraph) => (await compareGraphs(a, b)).terms.find((t) => t.iri === X('knows'));
    expect(await knows(before, on)).toMatchObject({ relation: 'conflict', onlyInB: ['its values are in one list, in order'], onlyInA: [] });
    expect(await knows(on, before)).toMatchObject({ relation: 'conflict', onlyInA: ['its values are in one list, in order'] });
    expect(await knows(on, on)).toMatchObject({ relation: 'same' });
    expect(upstreamOps(on, [X('knows')], await Graph.fromTurtle(`<https://z.example/v> a <${NS.owl}Ontology> .`)).ops).toMatchObject([{ op: 'addObjectProperty', ordered: true }]);
  });

  it('is what a file with an RDF list as the range comes to', async () => {
    const file = (more: string) => `@prefix owl: <${NS.owl}> . @prefix rdfs: <${NS.rdfs}> . @prefix rdf: <${NS.rdf}> . @prefix e: <https://a.example/v#> .
      <https://a.example/v> a owl:Ontology . e:R a owl:Class . e:steps a owl:ObjectProperty, owl:FunctionalProperty ; rdfs:domain e:R ; rdfs:range rdf:List . ${more}`;
    const opts = { title: 'T', description: 'D', prefix: 'e', license: 'https://creativecommons.org/licenses/by/4.0/' };
    const { graph, notes } = await importOntology(file(''), opts);
    expect(graph.propertyView('https://a.example/v#steps', 'objectProperty')).toMatchObject({ ordered: true, range: [], characteristics: [] });
    expect(notes?.join(' ')).toContain('the order of its values matters');
    expect((await owlReasoner(graph)).profile ?? []).toEqual([]);
    // "Exactly 1" means one list there, so nothing is made of it.
    const ruled = await importOntology(file('e:R rdfs:subClassOf [ a owl:Restriction ; owl:onProperty e:steps ; owl:cardinality 1 ] .'), opts);
    expect(ruled.graph.propertyView('https://a.example/v#steps', 'objectProperty')).toMatchObject({ range: [NS.rdf + 'List'] });
    // Another range is said of the list as well. It used to end up as the kind of each value in it.
    const both = await importOntology(file('e:steps rdfs:range rdf:Seq .'), opts);
    const steps = both.graph.propertyView('https://a.example/v#steps', 'objectProperty');
    expect([steps.ordered, [...steps.range].sort()]).toEqual([undefined, [NS.rdf + 'List', NS.rdf + 'Seq']]);
  });
});

describe('checking data that has lists', () => {
  const S = 'e:a a e:Step . e:b a e:LongStep . e:c a e:Step . e:d a e:Step . e:p a e:Place .\n';
  const recipe = (steps: string, authors = '("Ann")', more = '') => `${S}e:r a e:Recipe ; e:steps ${steps} ; e:authors ${authors} . ${more}`;
  const cases: [string, string, string[]][] = [
    ['a list', recipe('( e:a e:b )'), []],
    ['the same value twice, which counts twice', recipe('( e:a e:a )', '( "Ann" "Ann" )'), []],
    ['too few values', recipe('( e:a )'), ['steps QualifiedMinCount The list needs at least 2 values']],
    ['too many, all the same', recipe('( e:a e:a e:a e:a )'), ['steps QualifiedMaxCount The list takes at most 3 values']],
    ['a value of the wrong kind', recipe('( e:a e:p )', '( "Ann" 3 )'), ['authors Or', 'steps Class']],
    ['no list at all', recipe('e:a'), ['steps Node', 'steps QualifiedMinCount The list needs at least 2 values']],
    ['two lists', recipe('( e:a e:b ) , ( e:b )'), ['steps MaxCount']],
    ['text in place of a list', recipe('( e:a e:b )', '"Ann"'), ['authors MinCount', 'authors Node']],
    ['a list that goes round', recipe('_:l', undefined, '_:l rdf:first e:a ; rdf:rest [ rdf:first e:b ; rdf:rest _:l ] .'), ['steps Node']],
    ['a list with no end', recipe('_:l', undefined, '_:l rdf:first e:a ; rdf:rest [ rdf:first e:b ] .'), ['steps Node']],
    ['a place with two values', recipe('_:l', undefined, '_:l rdf:first e:a , e:b ; rdf:rest ( e:c ) .'), ['steps Node']],
    ['a place with no value', recipe('_:l', undefined, '_:l rdf:rest ( e:a e:c ) .'), ['steps Node']],
    ['an empty list', recipe('()', '()'), ['authors MinCount', 'steps QualifiedMinCount The list needs at least 2 values']],
    ['nothing', 'e:r a e:Recipe .', ['authors MinCount', 'steps QualifiedMinCount The list needs at least 2 values']],
  ];
  let prepared: Awaited<ReturnType<typeof prepareOntology>>;
  beforeAll(async () => { prepared = await prepareOntology(recipes(), await toShacl(recipes())); });

  it.each(cases)('finds what is wrong with %s', async (_name, turtle, wrong) => {
    const data = await parseData(PRE + turtle, 'turtle');
    const run = async (batched: boolean) => (await prepared.validator.validate(data, prepared.hierarchy, { batched })).results;
    const words = (rs: Awaited<ReturnType<typeof run>>) => rs.map((r) => `${r.path!.split('#')[1]} ${r.constraint.split('#')[1].replace('ConstraintComponent', '')}${r.constraint.includes('Qualified') ? ` ${r.message}` : ''}`).sort();
    const found = await run(true);
    expect(words(found)).toEqual(wrong);
    // Checked a few records at a time, as big data is, or all at once.
    expect(words(await run(false))).toEqual(words(found));
    expect(checkTerms(prepared.graph, data)).toEqual([]);
  });

  it('checks lists in batches, however many records there are, and says the path in the report', async () => {
    expect((prepared.validator as unknown as { batching?: unknown }).batching).toBeTruthy();
    const many = PRE + S + Array.from({ length: 400 }, (_, i) => `e:r${i} a e:Recipe ; e:authors ( "x" ) ; e:steps ( e:a ${i % 100 ? 'e:b' : ''} ) .`).join('\n');
    const report = await prepared.validator.validate(await parseData(many, 'turtle'), prepared.hierarchy, { batchChars: 500 });
    expect(report.results.map((r) => r.focusNode.split('#')[1])).toEqual(['r0', 'r100', 'r200', 'r300']);
    expect(prepared.validator.reportTurtle(report, { ex: X('') })).toContain('sh:resultPath ( ex:steps [ sh:zeroOrMorePath rdf:rest ] )');
  });

  // Each further statement of one place copied all those before it: seconds of work, on data within the limits.
  it('is quick with a place that has very many values', async () => {
    const data = await parseData(`${PRE}e:r a e:Recipe ; e:steps _:l . _:l rdf:rest () .\n${Array.from({ length: 24_000 }, (_, i) => `_:l rdf:first e:s${i} .`).join('\n')}`, 'turtle');
    const from = performance.now();
    expect(checkTerms(prepared.graph, data)).toEqual([]);
    expect(performance.now() - from).toBeLessThan(1000);
  });

  it('gives a rule’s own message, and leaves advice as advice', async () => {
    const g = apply(base(),
      { op: 'addRestriction', classIri: X('Recipe'), restriction: { property: X('steps'), kind: 'min', cardinality: 2, messages: [{ text: 'Say at least two steps.', language: 'en' }] } },
      { op: 'addRestriction', classIri: X('Recipe'), restriction: { property: X('steps'), kind: 'min', cardinality: 3, strength: 'should' } });
    const p = await prepareOntology(g, await toShacl(g));
    const out = await p.validator.validate(await parseData(`${PRE}${S}e:r a e:Recipe ; e:steps ( e:a ) .`, 'turtle'), p.hierarchy);
    expect(out.results.map((r) => [r.severity, r.message])).toEqual([['Violation', 'Say at least two steps.'], ['Warning', 'The list needs at least 3 values']]);
  });

  it('has the same shapes in compact syntax', async () => {
    const text = await toShaclc(recipes());
    expect(text).toContain('ex:steps/rdf:rest*/rdf:first ex:Step');
    expect(text).toContain('Recipe-steps-value');
    expect(text).toBe(await toShaclc(await Graph.fromTurtle(await recipes().toTurtle())));
  });

  it('works with rules between properties, but not one that compares values', async () => {
    const g = apply(recipes(), { op: 'addFieldRule', classIri: X('Recipe'), rule: { kind: 'condition', when: { property: X('authors'), is: 'oneOf', values: ['Ann'], datatype: XSD.string }, then: { property: X('tested'), is: 'given' } } });
    const p = await prepareOntology(g, await toShacl(g));
    const broken = async (more: string) => (await p.validator.validate(await parseData(PRE + recipe('( e:a e:b )', '( "Bob" "Ann" )', more), 'turtle'), p.hierarchy)).results.length;
    expect(await broken('')).toBe(1);
    expect(await broken('e:r e:tested () .')).toBe(1);
    expect(await broken('e:r e:tested ( "2026-01-01"^^xsd:date ) .')).toBe(0);
    const compare: ChangeOp = { op: 'addFieldRule', classIri: X('Recipe'), rule: { kind: 'compare', property: X('title'), compare: 'disjoint', other: X('tested') } };
    expect(() => apply(recipes(), compare)).toThrow(/kept in order, in a list, which can't be compared/);
    const text: ChangeOp = { op: 'addDatatypeProperty', localName: 'other', label: 'other title', definition: 'd', range: [XSD.string] };
    const both = apply(recipes(), text, { ...compare, rule: { kind: 'compare', property: X('title'), compare: 'disjoint', other: X('other') } } as ChangeOp);
    expect(() => apply(both, { op: 'setOrdered', iri: X('other'), ordered: true })).toThrow(/remove that rule first/);
  });
});

describe('lists in the other formats', () => {
  let c: Checks;
  beforeAll(async () => { c = await checksOf(recipes()); });
  const doc = (more: object) => ({ '@id': X('r'), '@type': 'Recipe', authors: ['Ann'], steps: [X('a'), X('b')], ...more });
  const known = [X('a'), X('b')].map((id) => ({ '@id': id, '@type': 'Step' }));

  it('are plain arrays in JSON, which the context makes RDF lists', async () => {
    expect(c.context.steps).toEqual({ '@id': X('steps'), '@type': '@id', '@container': '@list' });
    const quads = await parseData(JSON.stringify({ '@context': c.context, ...doc({ steps: [X('b'), X('a'), X('b')] }) }), 'jsonld');
    expect(readListsForTest(quads as never, X('steps'))).toEqual([[X('b'), X('a'), X('b')]]);
  });

  it('are asked for alike by JSON Schema and the shapes', async () => {
    const steps = (c.schema.$defs as Record<string, { properties: Record<string, object> }>).Recipe.properties.steps;
    expect(steps).toMatchObject({ type: 'array', minItems: 2, maxItems: 3 });
    expect(JSON.stringify(steps)).not.toContain('uniqueItems');
    for (const [more, fine] of [
      [{}, true], [{ steps: [X('a'), X('a')] }, true], [{ steps: [X('a')] }, false], [{ steps: [X('a'), X('a'), X('b'), X('b')] }, false], [{ authors: [] }, false],
      [{ authors: ['Ann', { '@id': X('p'), '@type': 'Person' }] }, true], [{ authors: [3] }, false], [{ tested: ['2026-01-02', '2026-01-01', '2026-01-02'] }, true], [{ tested: ['soon'] }, false],
    ] as [object, boolean][]) {
      const d = [doc(more), ...known];
      expect([c.json(d).length === 0, (await c.shacl(d)).length === 0], JSON.stringify(more)).toEqual([fine, fine]);
    }
  });

  it('are ordered slots in LinkML, and come back from it', async () => {
    const text = await toLinkML(recipes());
    expect(text).toMatch(/ {2}steps:\n(?: {4}.*\n)*? {4}multivalued: true\n {4}list_elements_ordered: true/);
    expect(text).not.toContain('multivalued: false');
    const back = await fromLinkML(text);
    for (const [p, kind] of [['steps', 'objectProperty'], ['tested', 'datatypeProperty'], ['authors', 'eitherProperty']] as const) expect(back.propertyView(X(p), kind).ordered, p).toBe(true);
    const rules = (g: OntologyGraph) => g.classView(X('Recipe')).restrictions.map((r) => `${r.property} ${r.kind} ${r.cardinality}`).sort();
    expect(rules(back)).toEqual(rules(recipes()));
  });

  it('are a Vec in Rust, where a value may be there twice', async () => {
    const at3 = apply(recipes(), { op: 'addRestriction', classIri: X('Recipe'), restriction: { property: X('tested'), kind: 'min', cardinality: 2 } });
    const text = await serialize(at3, 'rust');
    expect(text).toContain('pub tested: Vec<String>');
    expect(text).toContain('self.tested.len() >= 2');
    expect(text).not.toContain('no_repeats(&self.tested)');
  });

  describe('as TypeScript classes', () => {
    const here = path.dirname(new URL(import.meta.url).pathname);
    const dir = path.join(here, '..', '.gen', 'test', `lists-${process.pid}`);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let mod: any;
    beforeAll(async () => {
      const m = await toWrapperClasses(recipes());
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'index.js'), m.js);
      writeFileSync(path.join(dir, 'source.ts'), m.ts);
      writeFileSync(path.join(dir, 'index.d.ts'), m.dts);
      writeFileSync(path.join(dir, 'use.ts'), `import type { Recipe, Step } from './source.js';
export function use(r: Recipe, s: Step): (string | object)[] {
  r.steps = [...r.steps, s];
  r.tested = [new Date()];
  // @ts-expect-error A list is changed by setting it.
  r.steps.push(s);
  // @ts-expect-error A step is not text.
  r.steps = ['x'];
  return [r.steps[0], ...r.authors];
}
`);
      mod = await import(path.join(dir, 'index.js'));
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('type-check', () => {
      writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, module: 'nodenext', moduleResolution: 'nodenext', target: 'es2022', noEmit: true, types: [] }, files: ['source.ts', 'index.d.ts', 'use.ts'] }));
      try {
        execFileSync(path.join(here, '..', 'node_modules', '.bin', 'tsc'), ['-p', dir], { stdio: 'pipe' });
      } catch (err) {
        throw new Error(`tsc failed:\n${(err as { stdout?: Buffer }).stdout?.toString()}`);
      }
    }, 60_000);

    it('read and write real RDF lists', () => {
      const data = new Store(new Parser().parse(`${PRE}e:r a e:Recipe ; e:steps ( e:b e:a e:b ) ; e:authors ( "Ann" e:p ) . e:p a e:Person . e:s a e:Recipe ; e:steps _:l . e:t e:steps _:l . _:l rdf:first e:a ; rdf:rest () .`));
      const r = new mod.Recipe(X('r'), data, DataFactory);
      const names = () => r.steps.map((s: { value: string }) => s.value.split('#')[1]);
      expect(names()).toEqual(['b', 'a', 'b']);
      expect([r.authors[0], r.authors[1].value, r.tested]).toEqual(['Ann', X('p'), []]);
      r.steps = [...r.steps].reverse().slice(1);
      expect(names()).toEqual(['a', 'b']);
      r.tested = [new Date('2026-02-01'), new Date('2026-01-01')];
      expect(readListsForTest(data.getQuads(null, null, null, null), X('tested'))).toEqual([['2026-02-01', '2026-01-01']]);
      expect(r.tested.map((d: Date) => d.toISOString().slice(0, 10))).toEqual(['2026-02-01', '2026-01-01']);
      // The places of the old lists are gone, but not of one that another record has too.
      expect(data.countQuads(null, DataFactory.namedNode(NS.rdf + 'first'), null, null)).toBe(2 + 2 + 2 + 1);
      const s = new mod.Recipe(X('s'), data, DataFactory);
      s.steps = [];
      expect([s.steps, readListsForTest(data.getQuads(DataFactory.namedNode(X('t')), null, null, null).concat(data.getQuads(null, null, null, null).filter((q) => q.subject.termType === 'BlankNode')), X('steps'))]).toEqual([[], [[X('a')]]]);
    });

    it('refuse data that has no proper list', () => {
      const data = new Store(new Parser().parse(`${PRE}e:r e:steps e:a . e:s e:steps _:l . _:l rdf:first e:a ; rdf:rest _:l . e:t e:steps ( e:a ) , ( e:b ) .`));
      for (const id of ['r', 's', 't']) expect(() => new mod.Recipe(X(id), data, DataFactory).steps, id).toThrow(/one complete list/);
    });
  });
});
