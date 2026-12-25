/**
 * JSON Schema (draft 2020-12) for data that follows the ontology, written as JSON-LD with the context in dataContext.ts.
 *
 * Property names, counts and types come from the code model behind the TypeScript classes, and what each value has to be
 * from the SHACL shapes (dataModel.ts), so data that passes one passes the others, except where JSON Schema has no way
 * to ask. What it can't ask is said in the schema's own `$comment`.
 *
 * The shape of the file:
 *  - `$defs/<Class>` is a record of one class, with everything asked of it, its superclasses' rules included. It refers
 *    to no other class's rules, so code generators make one type from it.
 *  - `$defs/Any<Class>` is a record of a class or of any kind of it, for links to it. Only classes with kinds have one.
 *  - `$defs/Thing` is any record, checked by the rules of each of its types.
 *  - The document is one record, or a list of them in `@graph`.
 *
 * Where a rule about one record goes (one not about a single property): `recordRules`. What a value of a property can be:
 * `valueSchema`. The set of values a rule lists: `codesSchema`.
 */
import { linkedProperty } from './linkedData.js';
import { linkedTest } from './linkedRules.js';
import { compactIRI, humanize, localName, NS } from './ns.js';
import { codeModel, identifierFrom } from './codemodel.js';
import { contextTerms } from './dataContext.js';
import { type DataClass, type DataModel, type DataProperty, dataModel } from './dataModel.js';
import type { Literal, Term } from 'n3';
import type { OntologyGraph } from './graph.js';
import { addressPatternText } from './addressPatterns.js';
import { ADDRESS, DATE_TIME_IN_CALENDAR, decimalBound, ecmaPattern, LEXICAL, WEB_ADDRESS } from './jsonPatterns.js';
import type { ValueChoice, ValueKind } from './eitherShapes.js';
import { inCodeOrder } from './codeSort.js';
import { orderOf } from './fieldRules.js';
import type { PropShape } from './shacl.js';
import type { ClassView, ConceptView, FieldRule, FieldTest, OntologyView, PropertyView, Restriction, RuleMessage, TermView } from './types.js';
import { compare, valueSpace, WHOLE_NUMBER_PATTERN } from './valuespace.js';
import { derives, primitiveOf, writtenAs } from './xsdTypes.js';

type Schema = Record<string, unknown>;

const XSD = NS.xsd;
const DIALECT = 'https://json-schema.org/draft/2020-12/schema';

export interface JsonSchemaOptions {
  /** This version's public address without an extension. The schema's `$id` and the address of its context come from it. */
  url?: string;
}

/** Schemas that all have to hold, as one: side by side when they share no keyword, and in an `allOf` otherwise. */
function all(...parts: Schema[]): Schema {
  const out: Schema = {};
  const rest: Schema[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const key = JSON.stringify(part);
    if (key === '{}' || seen.has(key)) continue;
    seen.add(key);
    // `maxContains` counts what the `contains` beside it finds, so a part goes in whole or not at all.
    if (Object.keys(part).some((k) => k in out)) rest.push(part);
    else Object.assign(out, part);
  }
  if (!rest.length) return out;
  return { ...out, allOf: [...((out.allOf as Schema[] | undefined) ?? []), ...rest] };
}
const either = (options: Schema[]): Schema => (options.length === 1 ? options[0] : { anyOf: options });
const NOTHING: Schema = { not: {} };
/** How many classes one definition checks a record against. */
const MAX_TOGETHER = 200;

export function toJsonSchema(graph: OntologyGraph, opts: JsonSchemaOptions = {}): string {
  const model = dataModel(graph);
  return `${JSON.stringify(new Writer(graph, model, opts).document(), null, 2)}\n`;
}

class Writer {
  private readonly defs: Record<string, Schema> = {};
  private readonly taken = new Set<string>();
  private readonly notes: string[] = [];
  private readonly view: OntologyView;
  private readonly terms: Map<string, TermView>;
  private readonly concepts: Map<string, ConceptView>;
  private readonly properties: Map<string, PropertyView>;
  private readonly recordOf = new Map<string, Schema>();
  private readonly codeSets = new Map<string, Schema>();
  /** The classes whose rules a class has: its own and those it is a kind of. */
  private readonly holders = new Map<string, ClassView[]>();
  /** Names in `$defs` for what every schema has. */
  private readonly names: Record<'thing' | 'address' | 'webAddress' | 'type' | 'property', string>;

  constructor(private readonly graph: OntologyGraph, private readonly model: DataModel, private readonly opts: JsonSchemaOptions) {
    this.view = graph.view();
    this.concepts = new Map(this.view.concepts.map((c) => [c.iri, c]));
    this.properties = new Map([...this.view.objectProperties, ...this.view.datatypeProperties].map((p) => [p.iri, p]));
    this.terms = new Map<string, TermView>([...this.view.classes, ...this.properties.values(), ...this.view.conceptSchemes, ...this.view.concepts, ...this.view.individuals].map((t) => [t.iri, t]));
    for (const c of model.classes) this.taken.add(c.name);
    // The same name for any record as the TypeScript classes have, where they have one.
    const thing = codeModel(model.derived, model.derived.propertyInfo).thingName;
    if (thing) this.taken.add(thing);
    this.names = {
      thing: thing ?? this.name('Thing'), address: this.name('Address'), webAddress: this.name('WebAddress'),
      type: this.name('TypeName'), property: this.name('PropertyName'),
    };
  }

  private name(wanted: string): string {
    let name = wanted;
    for (let n = 2; this.taken.has(name); n++) name = `${wanted}${n}`;
    this.taken.add(name);
    return name;
  }
  private readonly ref = (name: string): Schema => ({ $ref: `#/$defs/${name}` });
  private readonly label = (iri: string) => this.terms.get(iri)?.label ?? humanize(localName(iri));
  private readonly short = (iri: string) => compactIRI(iri, this.graph.prefixes);

  document(): Schema {
    const { model, names } = this;
    const meta = this.view.metadata;
    const { renamed } = contextTerms(model);
    const url = this.opts.url;
    for (const c of model.classes) this.defs[c.name] = {};
    for (const c of model.classes) this.defs[c.name] = this.classSchema(c);

    this.defs[names.thing] = {
      title: 'Any record',
      description: 'A record of any type. One of a class in this schema is checked by the rules for that class.',
      type: 'object',
      properties: { '@id': this.ref(names.address), '@type': { anyOf: [this.ref(names.type), { type: 'array', items: this.ref(names.type) }] } },
      propertyNames: this.ref(names.property),
      ...(model.classes.length && {
        allOf: this.inParts(model.classes.map((c) => ({ if: { type: 'object', properties: { '@type': this.ref(`${c.name}/properties/@type`) }, required: ['@type'] }, then: this.ref(c.name) }))),
      }),
    };
    this.defs[names.address] = { title: 'Address', description: 'The address (IRI) of a record in full, or the "_:" label of a record in the same document that has none.', type: 'string', pattern: ADDRESS };
    this.defs[names.webAddress] = { title: 'Web address', description: 'The address (IRI) of a record in full.', type: 'string', pattern: WEB_ADDRESS };
    const classNames = model.classes.map((c) => c.name);
    this.defs[names.type] = {
      title: 'Type',
      description: 'The name of a class in this schema, or the address in full of any other class.',
      type: 'string',
      anyOf: [...(classNames.length ? [{ enum: classNames }] : []), { type: 'string', pattern: WEB_ADDRESS, ...(classNames.length && { not: { enum: model.classes.map((c) => c.iri) } }) }],
    };
    const propertyNames = [...new Set(model.classes.flatMap((c) => c.properties.map((p) => p.name)))].sort();
    const paths = [...new Set(model.classes.flatMap((c) => c.properties.map((p) => p.path)))].filter((p) => !renamed.has(p)).sort();
    this.defs[names.property] = {
      title: 'Property name',
      description: 'A name in the JSON-LD context, or the address in full of a property that has no name there. JSON-LD silently drops any other name, so a misspelt one is refused here.',
      anyOf: [{ enum: ['@context', '@id', '@type', ...propertyNames] }, { type: 'string', pattern: WEB_ADDRESS, ...(paths.length && { not: { enum: paths } }) }],
    };

    return {
      $schema: DIALECT,
      ...(url && { $id: `${url}.schema.json` }),
      title: meta.title ?? graphTitle(this.graph),
      ...(meta.description && { description: meta.description }),
      $comment: this.comment(url),
      type: 'object',
      properties: { '@context': { description: `The JSON-LD context that says what the names mean${url ? `: "${url}.context.jsonld", or what is in that file` : ', published beside this schema'}.` } },
      if: { type: 'object', required: ['@graph'] },
      then: {
        type: 'object', properties: { '@context': true, '@graph': { description: 'The records in this document.', type: 'array', items: this.ref(names.thing) } },
        additionalProperties: false,
      },
      else: this.ref(names.thing),
      $defs: this.defs,
    };
  }

  /** Schemas for an `allOf`, in definitions of their own when there are many: a validator makes one function of a definition, and one about thousands of classes is too big to run. */
  private inParts(schemas: Schema[]): Schema[] {
    if (schemas.length <= MAX_TOGETHER) return schemas;
    return Array.from({ length: Math.ceil(schemas.length / MAX_TOGETHER) }, (_, i) => {
      const name = this.name(`${this.names.thing}Part${i + 1}`);
      this.defs[name] = { title: `Any record, part ${i + 1}`, type: 'object', allOf: schemas.slice(i * MAX_TOGETHER, (i + 1) * MAX_TOGETHER) };
      return this.ref(name);
    });
  }

  /** What the schema is for and what it leaves to SHACL. */
  private comment(url: string | undefined): string {
    const at = (ext: string, words: string) => (url ? `${words} (${url}.${ext})` : words);
    const notes = [...new Set([...this.model.notes, ...this.notes])];
    return [
      `Generated by Concord from the same rules as the SHACL shapes and the TypeScript classes. Do not edit.`,
      `It describes one way to write the data: JSON-LD using ${at('context.jsonld', 'the context published with it')}. Addresses are written in full. A property that can have several values is a list, even with one value in it. A decimal is text ("12.50"), because JSON-LD reads a JSON number with a fraction as floating point.`,
      `JSON Schema looks at one JSON value at a time, so it cannot check: that a record given by its address exists or is of the right type; what is said about one record in two places, such as a value too many between them; every type of a nested record that has several (records at the top level and in "@graph" are checked by all of theirs); a value written with a datatype of its own. Advice, which data may leave out, is in the descriptions and never fails.`,
      `The full check is ${at('shacl.ttl', 'the SHACL shapes')}.`,
      ...(notes.length ? [`In this ontology: ${notes.join(' ')}`] : []),
    ].join(' ');
  }

  /* ------------------------------ classes ------------------------------ */

  private classSchema(c: DataClass): Schema {
    // Of two classes that are each a kind of the other, neither gives way.
    const kinds = this.model.kindsOf(c.iri).filter((iri) => !this.model.isKind(c.iri, iri)).flatMap((iri) => this.model.byIri.get(iri)?.name ?? []);
    const term = this.terms.get(c.iri);
    const listed: Schema = {
      type: 'array', items: this.ref(this.names.type), contains: { const: c.name },
      // One that is also of a kind of this class is checked by that kind's rules, which include these.
      ...(kinds.length && { not: { contains: { enum: kinds } } }),
    };
    return {
      title: this.label(c.iri),
      ...describe(term?.definition ?? term?.comment, ...this.recordWords(c)),
      type: 'object',
      properties: {
        '@type': { anyOf: [{ const: c.name }, listed] },
        '@id': this.ref(this.names.address),
        ...Object.fromEntries(c.properties.map((p) => [p.name, this.propertySchema(c, p)])),
      },
      required: ['@type', ...c.properties.filter((p) => p.min > 0 || p.checks.some((x) => !x.strength && (x.hasValues || x.qualified.some((q) => (q.min ?? 0) > 0)))).map((p) => p.name)],
      propertyNames: this.ref(this.names.property),
      ...this.recordRules(c),
    };
  }

  /** What JSON Schema can't check of the rules about a record as a whole: advice, and one value compared with another. */
  private recordWords(c: DataClass): string[] {
    return c.fields.flatMap(({ rule, text, on }) => {
      const said = messageOf(rule.messages) ?? `${text}.`;
      if (rule.strength) return [`Advice, not checked here: ${said}`];
      if (rule.kind !== 'compare') return [];
      this.notes.push(`${this.label(on)}: only SHACL checks that “${text}”.`);
      return [`Not checked here: ${said}`];
    });
  }

  /** Rules about a record as a whole, one entry of an `allOf` for each. A value that isn't given is a name left out, or an empty list. */
  private recordRules(c: DataClass): Schema {
    const entries = c.fields.flatMap(({ rule, text, on }): Schema[] => {
      if (rule.strength || rule.kind === 'compare') return [];
      const asked = this.recordRule(c, rule);
      if (!asked) this.notes.push(`${this.label(on)}: only SHACL checks that “${text}”.`);
      return asked ? [{ description: messageOf(rule.messages) ?? `${text}.`, ...asked }] : [];
    });
    return entries.length ? { allOf: entries } : {};
  }

  private recordRule(c: DataClass, rule: Exclude<FieldRule, { kind: 'compare' }>): Schema | undefined {
    if (rule.kind === 'linked') {
      const there = linkedProperty(this.model, rule);
      const is = there && this.oneOfValues(there, linkedTest(rule));
      if (!is) return undefined;
      // Only of a record that is written in place: an address says nothing of what it leads to.
      const record: Schema = { if: { type: 'object' }, then: { type: 'object', properties: { [there.name]: { if: { type: 'array' }, then: { type: 'array', items: is }, else: is } } } };
      const link = c.properties.find((p) => p.path === rule.link)!;
      return { properties: { [link.name]: link.many ? { type: 'array', items: record } : record } };
    }
    if (rule.kind === 'types') {
      const states = (types: Schema): Schema => ({ properties: { '@type': { anyOf: [types, { type: 'array', contains: types }] } } });
      // A class with no rules here has no name in the context, so data gives its address.
      const names = rule.types.map((t) => this.model.byIri.get(t)?.name ?? t);
      if (rule.is === 'excludes') return { not: states({ enum: names }) };
      return names.length === 1 ? states({ const: names[0] }) : { allOf: names.map((n) => states({ const: n })) };
    }
    const property = (path: string) => c.properties.find((p) => p.path === path)!;
    const given = (...paths: string[]): Schema => {
      const lists = paths.map(property).filter((p) => p.many);
      return {
        required: paths.map((x) => property(x).name),
        ...(lists.length && { properties: Object.fromEntries(lists.map((p) => [p.name, { type: 'array', minItems: 1 }])) }),
      };
    };
    if (rule.kind === 'group') {
      const ps = rule.properties;
      if (rule.count !== 'atMostOne') return { [rule.count === 'atLeastOne' ? 'anyOf' : 'oneOf']: ps.map((p) => given(p)) };
      const pairs = ps.flatMap((a, i) => ps.slice(i + 1).map((b): Schema => ({ not: given(a, b) })));
      return pairs.length === 1 ? pairs[0] : { allOf: pairs };
    }
    const { when, then } = rule;
    const [a, b] = [property(when.property), property(then.property)];
    if (when.is === 'given' && then.is === 'given' && !a.many && !b.many) return { dependentRequired: { [a.name]: [b.name] } };
    /** As a condition it is enough that one of the values is one of these. As what is asked, all of them have to be. */
    const test = (t: FieldTest, p: DataProperty, all: boolean): Schema | undefined => {
      if (t.is === 'given') return given(t.property);
      if (t.is === 'notGiven') return { not: given(t.property) };
      const is = this.oneOfValues(p, t);
      if (!is) return undefined;
      if (t.is === 'excludes') return { not: test({ ...t, is: 'includes' }, p, false)! };
      return { required: [p.name], properties: { [p.name]: !p.many ? is : { type: 'array', ...(all ? { minItems: 1, items: is } : { contains: is }) } } };
    };
    const [first, second] = [test(when, a, false), test(then, b, then.is === 'oneOf')];
    return first && second && { if: first, then: second };
  }

  /** One of the values that a condition names. Undefined when the schema has no sure way to tell. */
  private oneOfValues(p: DataProperty, t: FieldTest): Schema | undefined {
    if (!t.datatype) {
      if (p.kind === 'literal') return NOTHING;
      const address: Schema = { enum: t.values! };
      const record: Schema = { type: 'object', properties: { '@id': address }, required: ['@id'] };
      return p.kind === 'code' ? address : p.kind === 'link' ? { anyOf: [address, record] } : record;
    }
    if (p.kind === 'link' || p.kind === 'code') return NOTHING;
    const each = t.values!.map((v) => this.literalIs(p, v, t.datatype!));
    return each.every((x) => x) ? either(each as Schema[]) : undefined;
  }

  /** Exactly this value, or this number however it is written. */
  private literalIs(p: DataProperty, value: string, datatype: string): Schema | undefined {
    const dt = p.kind === 'literal' ? p.datatype! : datatype;
    if (primitiveOf(dt) !== primitiveOf(datatype)) return NOTHING;
    const number = orderOf(datatype) === 'number';
    // A date with a time and one that has to have a time zone are written alike, but are two datatypes to SHACL.
    if (dt !== datatype && !number) return undefined;
    let is: Schema = { const: jsonValue(value, dt) };
    if (number && datatypeSchema(dt).type === 'string') {
      const [min, max] = [decimalBound(value, 'min', true), decimalBound(value, 'max', true)];
      if (!min || !max) return undefined;
      is = { type: 'string', allOf: [{ pattern: min }, { pattern: max }], $comment: `The number ${value}.` };
    }
    return p.kind === 'literal' ? is : tagged(dt, is);
  }

  /* ----------------------------- properties ----------------------------- */

  private propertySchema(c: DataClass, p: DataProperty): Schema {
    const musts = p.checks.filter((x) => !x.strength);
    const term = this.properties.get(p.path);
    const about: Schema = {
      title: this.label(p.path),
      ...describe(term?.definition ?? term?.comment, ...this.ruleWords(c, p)),
      ...(term?.deprecated && { deprecated: true }),
    };
    const looks = [...new Set(musts.flatMap((x) => x.addressPatterns ?? []))].map((x) => this.addressLooks(p, x));
    const value = looks.length ? all(this.valueSchema(p, musts), ...looks) : this.valueSchema(p, musts);
    const counted = musts.flatMap((x) => [
      ...(x.hasValues ?? []).map((v) => ({ is: this.oneValue(p, v), min: 1, max: undefined as number | undefined })),
      ...x.qualified.flatMap((q): { is: Schema; min: number; max: number | undefined }[] => {
        if (q.shape.number) return [{ is: this.literalIs(p, q.shape.number.value, q.shape.number.datatype.value) ?? this.missed(p, `the value ${q.shape.number.value}`), min: 1, max: undefined }];
        // An address doesn't say what it is the address of, so it can be one of the least asked for and is never one too many.
        const sure = this.qualifiedValue(p, q.shape, false);
        return [...(q.min ? [{ is: this.qualifiedValue(p, q.shape, true), min: q.min, max: undefined }] : []), ...(q.max !== undefined ? [{ is: sure, min: 0, max: q.max }] : [])];
      }),
    ]);
    if (!p.many) {
      const on = counted.map((q): Schema => (q.min > 1 ? NOTHING : q.min === 1 ? q.is : q.max === 0 ? { not: q.is } : {}));
      return { ...about, ...all(value, ...on) };
    }
    const least = Math.max(p.min, 0);
    const list: Schema = {
      type: 'array',
      ...(JSON.stringify(value) !== '{}' && { items: value }),
      ...(least > 0 && { minItems: least }),
      ...(p.max !== undefined && { maxItems: p.max }),
      // A value given twice is one value. Two nameless records that look alike are still two, so links are left alone.
      ...(least > 1 && !p.ordered && (p.kind === 'code' || p.kind === 'literal') && { uniqueItems: true }),
    };
    return { ...about, ...all(list, ...counted.map((q): Schema => ({ contains: q.is, minContains: q.min, ...(q.max !== undefined && { maxContains: q.max }) }))) };
  }

  /** What one value of the property has to be. */
  private valueSchema(p: DataProperty, musts: PropShape[]): Schema {
    if (p.impossible) return NOTHING;
    if (p.kind === 'code') {
      const choices = musts.flatMap((x) => x.anyOf ?? []).map((x) => x.of.filter((k) => !isText(k)));
      return this.codesSchema([...musts.flatMap((x) => (x.in ? [x.in] : [])), ...choices.filter((of) => of.every((k) => k.in)).map((of) => of.flatMap((k) => k.in!))]);
    }
    if (this.model.derived.propertyInfo.get(p.path)?.either) return this.choicesSchema(p, musts);
    if (p.kind === 'link') return this.linkSchema(p, musts);
    if (p.kind === 'literal') return this.literalSchema(p, p.datatype!, musts.flatMap((x) => (x.values ? [x.values] : [])));
    return {};
  }

  /** The set of codes that every rule allows, in the shapes' order, with what each code is called. */
  private codesSchema(sets: string[][]): Schema {
    const allowed = sets.reduce((a, b) => a.filter((x) => b.includes(x)));
    const codes = inCodeOrder(allowed.map((iri) => ({ iri, order: this.concepts.get(iri)?.order }))).map((x) => x.iri);
    if (!codes.length) return NOTHING;
    const key = [...codes].sort().join(' ');
    const known = this.codeSets.get(key);
    if (known) return known;
    const schema: Schema = {
      type: 'string',
      oneOf: codes.map((iri) => {
        const code = this.concepts.get(iri);
        return { const: iri, title: code?.notation ? `${this.label(iri)} (${code.notation})` : this.label(iri), ...describe(this.terms.get(iri)?.definition), ...(this.terms.get(iri)?.deprecated && { deprecated: true }) };
      }),
    };
    // A whole code list is defined once under its own name. A rule's own choice of codes stays where it is used.
    const list = this.view.conceptSchemes.find((s) => codes.length === [...this.concepts.values()].filter((k) => k.inScheme.includes(s.iri)).length && codes.every((k) => this.concepts.get(k)?.inScheme.includes(s.iri)));
    let out = schema;
    if (list) {
      const name = this.name(identifierFrom(localName(list.iri), 'pascal'));
      this.defs[name] = { title: this.label(list.iri), ...describe(list.definition), ...schema };
      out = this.ref(name);
    }
    this.codeSets.set(key, out);
    return out;
  }

  /** A link is the other record's address, or the record itself in place. */
  private linkSchema(p: DataProperty, musts: PropShape[]): Schema {
    const named = musts.some((x) => x.nodeKind === 'iri');
    const asked = [...new Set(musts.flatMap((x) => [x, ...(x.alsoTypes ?? [])].flatMap((t) => t.cls ?? [])))];
    const narrowest = asked.filter((a) => !asked.some((b) => b !== a && this.model.isKind(b, a) && !(this.model.isKind(a, b) && a < b)));
    const record = narrowest.length ? all(...narrowest.map((iri) => this.record(iri))) : this.ref(this.names.thing);
    return this.linkTo(p, record, named);
  }

  /** The address of a record, or the record. Where text will do too, an address is `{ "@id": … }`, as plain text would be taken for text. */
  private linkTo(p: DataProperty, record: Schema, named: boolean): Schema {
    const inPlace = named ? all(record, { type: 'object', properties: { '@id': this.ref(this.names.webAddress) }, required: ['@id'] }) : record;
    const address = this.ref(named ? this.names.webAddress : this.names.address);
    return { anyOf: [p.kind === 'either' ? { type: 'object', properties: { '@id': address }, required: ['@id'], additionalProperties: false } : address, inPlace] };
  }

  /** An address that a rule's pattern lets through, on its own or as the `@id` of a record in place. */
  private addressLooks(p: DataProperty, pattern: string): Schema {
    const ecma = ecmaPattern(pattern);
    // A code is only ever its address, and a strict validator refuses a schema that asks what an object of it would be.
    if (ecma && p.kind === 'code') return { type: 'string', pattern: ecma };
    return ecma ? { anyOf: [{ type: 'string', pattern: ecma }, { type: 'object', properties: { '@id': { type: 'string', pattern: ecma } }, required: ['@id'] }] } : this.missed(p, `that addresses match the pattern ${pattern}, which JavaScript has no way to write`);
  }

  /** A value of a property that can take links or text: of one of the kinds that each rule allows. */
  private choicesSchema(p: DataProperty, musts: PropShape[]): Schema {
    const named = musts.some((x) => x.nodeKind);
    const open: ValueChoice = { of: p.kind === 'literal' ? [{ datatype: p.datatype }] : [{ any: 'link' }, ...(p.kind === 'link' ? [] : [{ any: 'text' as const }])] };
    const choices = musts.flatMap((x) => x.anyOf ?? []);
    // Having an address is a rule about every link, whether or not another says which.
    return all(...(choices.length ? choices : [open]).map(({ of }): Schema => {
      const kinds = of.filter((k) => !of.some((x) => x !== k && x.datatype && k.datatype && x.datatype !== k.datatype && derives(k.datatype, x.datatype)));
      const options = kinds.map((k) => (isText(k) ? this.textKind(p, k) : this.linkKind(p, k, named))).filter((x) => x !== NOTHING);
      return options.length ? either(options) : NOTHING;
    }));
  }

  private linkKind(p: DataProperty, k: ValueKind, named: boolean): Schema {
    if (p.kind === 'literal') return NOTHING;
    if (!k.in) return this.linkTo(p, k.cls ? this.record(k.cls) : this.ref(this.names.thing), named);
    const code = this.codesSchema([k.in]);
    const inPlace: Schema = { type: 'object', properties: { '@id': code }, required: ['@id'], propertyNames: this.ref(this.names.property) };
    return p.kind === 'either' ? inPlace : { anyOf: [code, inPlace] };
  }

  private textKind(p: DataProperty, k: ValueKind): Schema {
    if (p.kind === 'link') return NOTHING;
    if (k.any) return p.kind === 'literal' ? datatypeSchema(p.datatype!) : ANY_TEXT;
    // A datatype the ontology defines is checked by value, and written as the one it comes down to.
    const own = k.datatype ? writtenAs(k.datatype, this.model.derived.datatypeBases) : k.values!.patterns.includes(WHOLE_NUMBER_PATTERN) ? XSD + 'integer' : k.values!.datatypes[0];
    if (p.kind !== 'literal') return tagged(own, this.literalSchema(p, own, k.values ? [k.values] : []));
    return primitiveOf(own) === primitiveOf(p.datatype!) ? this.literalSchema(p, p.datatype!, k.values ? [k.values] : []) : NOTHING;
  }

  private missed(p: DataProperty, what: string): Schema {
    this.notes.push(`${this.short(p.path)}: only SHACL checks ${what}.`);
    return {};
  }

  /** A record of a class or of any kind of it. */
  private record(iri: string): Schema {
    const known = this.recordOf.get(iri);
    if (known) return known;
    const every = [iri, ...this.model.kindsOf(iri)];
    const mine = every.flatMap((x) => this.model.byIri.get(x)?.name ?? []);
    // Classes with no rules here have no name in the context, so data gives their address.
    const others = every.filter((x) => !this.model.byIri.has(x));
    const options = [
      ...mine.map(this.ref),
      ...(others.length ? [all(this.ref(this.names.thing), { type: 'object', properties: { '@type': { anyOf: [{ enum: others }, { type: 'array', contains: { enum: others } }] } }, required: ['@type'] })] : []),
    ];
    let out = options[0];
    if (options.length > 1 || others.length) {
      const own = this.model.byIri.get(iri)?.name;
      const name = this.name(`Any${own ?? identifierFrom(localName(iri), 'pascal')}`);
      this.defs[name] = { title: `${this.label(iri)}${every.length > 1 ? ', or a kind of it' : ''}`, ...either(options) };
      out = this.ref(name);
    }
    this.recordOf.set(iri, out);
    return out;
  }

  private literalSchema(p: DataProperty, dt: string, values: NonNullable<PropShape['values']>[]): Schema {
    const base = datatypeSchema(dt);
    const text = base.type === 'string';
    const decimal = dt === XSD + 'decimal';
    const missed = (what: string) => this.missed(p, what);
    const facets = values.flatMap((v): Schema[] => {
      if (v.oneOf) return [{ enum: v.oneOf.map((l) => jsonValue(l.value, dt)) }];
      const bound = (side: 'min' | 'max'): Schema => {
        const b = v[side];
        if (!b) return {};
        if (!text) return { [side === 'min' ? (b.inclusive ? 'minimum' : 'exclusiveMinimum') : b.inclusive ? 'maximum' : 'exclusiveMaximum']: Number(b.value) };
        const pattern = decimal ? decimalBound(b.value, side, b.inclusive) : undefined;
        return pattern ? { pattern, $comment: `${side === 'min' ? (b.inclusive ? 'At least' : 'More than') : b.inclusive ? 'At most' : 'Less than'} ${b.value}.` } : missed(`the bound ${b.value}`);
      };
      const pattern = (x: string): Schema => {
        if (!text) return base.type === 'integer' && x === WHOLE_NUMBER_PATTERN ? {} : missed(`the pattern ${x}, as the value is a JSON ${String(base.type)}`);
        const ecma = ecmaPattern(x);
        return ecma ? { pattern: ecma } : missed(`the pattern ${x}, which JavaScript has no way to write`);
      };
      return [
        bound('min'), bound('max'),
        text && v.minLength !== undefined ? { minLength: v.minLength } : {},
        text && v.maxLength !== undefined ? { maxLength: v.maxLength } : {},
        ...v.patterns.map(pattern),
      ];
    });
    return tidyBounds(all(base, ...facets));
  }

  /** A value of the type that a qualified count is about. `orAddress` also takes an address, which might be one. */
  private qualifiedValue(p: DataProperty, shape: PropShape['qualified'][number]['shape'], orAddress: boolean): Schema {
    if (shape.cls) return p.kind === 'literal' ? NOTHING : orAddress ? this.linkTo(p, this.record(shape.cls), false) : this.record(shape.cls);
    if (shape.any) {
      if (p.kind !== 'either') return (shape.any === 'link') === (p.kind !== 'literal') ? {} : NOTHING;
      const text: Schema = { type: 'object', required: ['@value'] };
      return shape.any === 'link' ? { type: 'object', not: text } : { anyOf: [{ not: { type: 'object' } }, text] };
    }
    if (shape.codes) {
      const inPlace: Schema = { type: 'object', properties: { '@id': { enum: shape.codes } }, required: ['@id'] };
      return p.kind === 'literal' || !shape.codes.length ? NOTHING : p.kind === 'code' ? { enum: shape.codes } : p.kind === 'either' ? inPlace : { anyOf: [{ enum: shape.codes }, inPlace] };
    }
    if (!shape.datatype) return {};
    const base = datatypeSchema(shape.datatype);
    if (p.kind === 'either') return tagged(shape.datatype, base);
    const typed: Schema = { type: 'object', properties: { '@type': { const: shape.datatype } }, required: ['@value', '@type'] };
    // Text, whole numbers and true or false need no datatype beside them.
    return PLAIN.has(shape.datatype) ? { anyOf: [base, typed] } : typed;
  }

  private oneValue(p: DataProperty, v: Term): Schema {
    if (v.termType === 'Literal') {
      const { language, datatype } = v as Literal;
      if (p.kind === 'link' || p.kind === 'code') return NOTHING;
      if (language) return p.datatype && p.datatype !== NS.rdf + 'langString' ? NOTHING : { type: 'object', properties: { '@value': { const: v.value }, '@language': { const: language } }, required: ['@value', '@language'] };
      return this.literalIs(p, v.value, datatype.value) ?? this.missed(p, `the value ${v.value}`);
    }
    if (p.kind === 'literal') return NOTHING;
    const record: Schema = { type: 'object', properties: { '@id': { const: v.value } }, required: ['@id'] };
    return p.kind === 'link' ? { anyOf: [{ const: v.value }, record] } : p.kind === 'code' ? { const: v.value } : record;
  }

  /** What the class's rules about a property tell people: a rule's message, and advice, which nothing here checks. */
  private ruleWords(c: DataClass, p: DataProperty): string[] {
    let holders = this.holders.get(c.iri);
    if (!holders) this.holders.set(c.iri, (holders = this.view.classes.filter((k) => k.restrictions.length && this.model.isKind(c.iri, k.iri))));
    const rules = holders.flatMap((k) => k.restrictions.filter((r) => r.property === p.path));
    const said = rules.map((r) => {
      const m = messageOf(r.messages);
      return r.strength ? `Advice, not checked here: ${m ?? `${r.strength} ${this.asks(r)}.`}` : (m ?? '');
    });
    return [...new Set(said.filter(Boolean))];
  }

  private asks(r: Restriction): string {
    const what = r.oneOf ? `one of ${r.oneOf.map(this.label).join(', ')}` : r.literal !== undefined ? `"${r.literal}"` : r.filler ? this.label(r.filler) : 'value';
    const n = r.cardinality ?? 0;
    const counted = r.oneOf || (r.filler && r.filler !== NS.owl + 'Thing') ? ` (${what})` : '';
    const values = `${n} value${n === 1 ? '' : 's'}${counted}`;
    switch (r.kind) {
      case 'some': return `have a value${counted}`;
      case 'only': return r.nodeKind && (!r.filler || r.filler === NS.owl + 'Thing') ? `only have values with a web address${r.addressPattern ? ` that has to ${addressPatternText(r.addressPattern)}` : ''}` : `only have values that are ${what}`;
      case 'value': return `have the value ${what}`;
      case 'min': return `have at least ${values}`;
      case 'max': return `have at most ${values}`;
      case 'exactly': return `have exactly ${values}`;
    }
  }
}

const isText = (k: ValueKind) => k.any === 'text' || k.datatype !== undefined || k.values !== undefined;
/** What to tell people, in English if it is said in English. */
export const messageOf = (messages: RuleMessage[] | undefined) => (messages?.find((m) => !m.language || /^en\b/i.test(m.language)) ?? messages?.[0])?.text;

export const PLAIN = new Set([XSD + 'string', XSD + 'integer', XSD + 'boolean']);

const graphTitle = (g: OntologyGraph) => g.ontologyIRI || 'Ontology';
const describe = (...parts: (string | undefined)[]): Schema => {
  const text = parts.map((x) => x?.trim()).filter(Boolean).join('\n\n');
  return text ? { description: text } : {};
};

/** How a value of a datatype is written as JSON, as JSON-LD reads it back. */
export function datatypeSchema(dt: string): Schema {
  if (dt === XSD + 'boolean') return { type: 'boolean' };
  if (derives(dt, XSD + 'integer')) {
    const { min, max } = valueSpace(dt, new Map());
    return { type: 'integer', ...(min && { minimum: Number(min.value) }), ...(max && { maximum: Number(max.value) }) };
  }
  if (dt === XSD + 'double' || dt === XSD + 'float') return { type: 'number' };
  if (dt === NS.rdf + 'langString')
    return {
      type: 'object',
      description: 'Text and the language it is in, such as { "@value": "Hello", "@language": "en" }.',
      properties: { '@value': { type: 'string' }, '@language': { type: 'string', pattern: '^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*$' } },
      required: ['@value', '@language'], additionalProperties: false,
    };
  const local = dt.startsWith(XSD) ? dt.slice(XSD.length) : '';
  if (local === 'date') return { type: 'string', format: 'date', pattern: LEXICAL.date };
  // XML Schema lets a date and time go without a time zone, which the format "date-time" refuses, so only the pattern asks.
  if (local === 'dateTime') return { type: 'string', pattern: DATE_TIME_IN_CALENDAR };
  if (local === 'dateTimeStamp') return { type: 'string', format: 'date-time', pattern: LEXICAL.dateTimeStamp };
  if (local === 'yearMonthDuration' || local === 'dayTimeDuration') return { type: 'string', pattern: LEXICAL.duration };
  if (local === 'base64Binary') return { type: 'string', contentEncoding: 'base64' };
  if (local === 'language') return { type: 'string', pattern: '^[a-zA-Z]{1,8}(-[a-zA-Z0-9]{1,8})*$' };
  return { type: 'string', ...(LEXICAL[local] && { pattern: LEXICAL[local] }) };
}

/** A literal where nothing else says its datatype: text, whole numbers, true and false as they are, and the rest with theirs beside them. */
function tagged(dt: string, value: Schema): Schema {
  if (PLAIN.has(dt) || dt === NS.rdf + 'langString') return value;
  return { type: 'object', properties: { '@value': value, '@type': { const: dt } }, required: ['@value', '@type'], additionalProperties: false };
}
/** Any text, number or date. */
const ANY_TEXT: Schema = {
  anyOf: [
    { type: 'string' }, { type: 'number' }, { type: 'boolean' },
    {
      type: 'object', description: 'A value with its datatype, or text with its language.',
      properties: { '@value': { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] }, '@type': { type: 'string', pattern: WEB_ADDRESS }, '@language': { type: 'string' } },
      required: ['@value'], additionalProperties: false,
    },
  ],
};

/** A literal's value as JSON has it. */
function jsonValue(value: string, dt: string): unknown {
  const type = datatypeSchema(dt).type;
  if (type === 'boolean') return value === 'true' || value === '1';
  return type === 'integer' || type === 'number' ? Number(value) : value;
}

/** One `minimum` and one `maximum` for a number, where the datatype and a rule each have their own. */
function tidyBounds(s: Schema): Schema {
  if ((s.type !== 'integer' && s.type !== 'number') || !s.allOf) return s;
  const out: Schema = { ...s };
  const left: Schema[] = [];
  for (const part of s.allOf as Schema[]) {
    const [key, ...more] = Object.keys(part);
    if (more.length || !(key === 'minimum' || key === 'maximum') || typeof out[key] !== 'number') {
      left.push(part);
      continue;
    }
    const order = compare(plain(part[key] as number), plain(out[key] as number));
    if (key === 'minimum' ? order > 0 : order < 0) out[key] = part[key];
  }
  if (left.length) out.allOf = left;
  else delete out.allOf;
  return out;
}
const plain = (n: number) => (Number.isInteger(n) ? BigInt(n).toString() : String(n));
