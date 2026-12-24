/**
 * What a class rule says that OWL has no words for: its own message, and that a link's values must have a web address.
 * Both are annotations on the rule's SubClassOf axiom (docs/profiles.md, "Messages and web addresses"), so they carry no logic:
 *
 *   [ a owl:Axiom ; owl:annotatedSource v:Visit ; owl:annotatedProperty rdfs:subClassOf ; owl:annotatedTarget _:rule ;
 *     sh:message "Say where the visit was."@en ; sh:nodeKind sh:IRI ] .
 *
 * The class and the annotation share the rule's blank node, as OWL 2 requires. Whatever removes or moves a rule has to
 * take its annotation along: `moveRuleNotes` for a move, and `tidyAxiomNotes` after every edit for the rest.
 */
import type { Literal, Quad, Store, Term } from 'n3';
import type { Restriction, RuleMessage } from './types.js';
import { COMPARISONS } from './fieldRules.js';
import { NS, RDF_TYPE } from './ns.js';
import { blankNode, canonical, cloneStore, literal, nn, removeBlankSubtree } from './rdf.js';
import { RULE_DATATYPE, datatypesOf } from './datatypeChoices.js';

const AXIOM = NS.owl + 'Axiom';
export const ANNOTATED_SOURCE = NS.owl + 'annotatedSource';
const ANNOTATED_PROPERTY = NS.owl + 'annotatedProperty';
export const ANNOTATED_TARGET = NS.owl + 'annotatedTarget';
const SUBCLASS = NS.rdfs + 'subClassOf';
export const RULE_MESSAGE = NS.sh + 'message';
export const RULE_NODE_KIND = NS.sh + 'nodeKind';
/** How the address has to look, beside `sh:nodeKind sh:IRI` (docs/rules-about-values.md). */
export const RULE_PATTERN = NS.sh + 'pattern';
const IRI_KIND = NS.sh + 'IRI';
/** What a comparison between two properties is written with (docs/rules-between-fields.md). */
export const RULE_COMPARISONS = COMPARISONS.map((c) => NS.sh + c);
/** Every annotation property that Concord writes on a rule. */
export const RULE_NOTE_PROPERTIES = [RULE_MESSAGE, RULE_NODE_KIND, RULE_PATTERN, ...RULE_COMPARISONS];
const FRAME = new Set([RDF_TYPE, ANNOTATED_SOURCE, ANNOTATED_PROPERTY, ANNOTATED_TARGET]);

export const MAX_MESSAGE = 500;
export const MAX_MESSAGES = 20;

type RuleNotes = Pick<Restriction, 'messages' | 'nodeKind' | 'addressPattern'> & { /** Datatypes to list as the values the rule allows. What is there stays when left out. */ datatypes?: string[] };

/** The language tag in the case SHACL and Turtle readers compare it in. */
const tag = (language: string | undefined) => language?.trim().toLowerCase() || undefined;

/** English first, then untagged, then by tag: the order people are shown them in. */
export const messageOrder = (a: RuleMessage, b: RuleMessage) => {
  const rank = (m: RuleMessage) => (m.language === 'en' ? 0 : m.language?.startsWith('en-') ? 1 : m.language ? 3 : 2);
  return rank(a) - rank(b) || (a.language ?? '').localeCompare(b.language ?? '') || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0);
};

export const messageLiteral = (m: RuleMessage): Literal => (m.language ? literal(m.text, m.language) : literal(m.text));

/** The messages among some literals, in order. Anything but plain or language-tagged text is no message. */
export function messagesOf(terms: Term[]): RuleMessage[] {
  return terms
    .filter((t): t is Literal => t.termType === 'Literal' && (!!t.language || t.datatype.value === NS.xsd + 'string'))
    .map((t): RuleMessage => ({ text: t.value, ...(t.language && { language: t.language.toLowerCase() }) }))
    .sort(messageOrder);
}

/** A message as Turtle writes it, for change lists: "Say where"@en. On one line, whatever the message holds. */
export const messageText = (m: RuleMessage) => `${JSON.stringify(m.text)}${m.language ? `@${m.language}` : ''}`;

/** The messages as they will be stored; throws what is wrong with them. */
export function checkedMessages(given: unknown): RuleMessage[] {
  if (!Array.isArray(given)) throw new Error('messages must be a list of { text, language }');
  if (given.length > MAX_MESSAGES) throw new Error(`a rule can have at most ${MAX_MESSAGES} messages, one for each language`);
  const seen = new Set<string>();
  return given.map((m: Partial<RuleMessage> | null): RuleMessage => {
    const text = typeof m?.text === 'string' ? m.text.trim() : '';
    if (!text) throw new Error('a message needs some text');
    if (text.length > MAX_MESSAGE) throw new Error(`a message can have at most ${MAX_MESSAGE} characters`);
    // Characters XML can't hold would make the RDF/XML file unreadable.
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(text) || /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) throw new Error('a message can’t have control characters in it');
    if (m!.language !== undefined && typeof m!.language !== 'string') throw new Error('a message’s language must be a tag such as "en" or "fr"');
    const language = tag(m!.language);
    if (language && !/^[a-z]{2,8}(-[a-z0-9]{1,8})*$/.test(language)) throw new Error(`"${language.slice(0, 40)}" is not a language tag such as "en" or "fr"`);
    if (seen.has(language ?? '')) throw new Error(`a rule can have one message ${language ? `in each language, and "${language}" is there twice` : 'without a language'}`);
    seen.add(language ?? '');
    return { text, ...(language && { language }) };
  }).sort(messageOrder);
}

/**
 * Whether two sets of messages say the same, but for spaces around them and the case of language tags. Imported files
 * hold messages that `checkedMessages` would refuse, and those have to be recognised for anyone to put them right.
 */
export function sameMessages(a: RuleMessage[], b: RuleMessage[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  const key = (ms: RuleMessage[]) => ms.map((m) => JSON.stringify([tag(m?.language) ?? '', String(m?.text).trim()])).sort().join();
  return key(a) === key(b);
}

/** The annotations of `holder rdfs:subClassOf node`. */
export function axiomNotes(store: Store, holder: string, node: Term): Term[] {
  if (node.termType !== 'BlankNode') return [];
  return (store.getSubjects(nn(ANNOTATED_TARGET), node, null) as Term[]).filter(
    (a) => a.termType === 'BlankNode' && store.countQuads(a, nn(ANNOTATED_SOURCE), nn(holder), null) > 0 && store.countQuads(a, nn(ANNOTATED_PROPERTY), nn(SUBCLASS), null) > 0,
  );
}

export function readRuleNotes(store: Store, holder: string, node: Term): RuleNotes {
  const axioms = axiomNotes(store, holder, node);
  if (!axioms.length) return {};
  const messages = messagesOf(axioms.flatMap((a) => store.getObjects(a as never, nn(RULE_MESSAGE), null) as Term[]));
  const address = axioms.some((a) => store.countQuads(a as never, nn(RULE_NODE_KIND), nn(IRI_KIND), null) > 0);
  const patterns = address ? [...new Set(axioms.flatMap((a) => (store.getObjects(a as never, nn(RULE_PATTERN), null) as Term[]).map((t) => t.value)))] : [];
  return { ...(messages.length && { messages }), ...(address && { nodeKind: 'iri' as const }), ...(patterns.length === 1 && { addressPattern: patterns[0] }) };
}

function removeAxiomNote(store: Store, a: Term): void {
  for (const q of store.getQuads(a as never, null, null, null)) {
    store.removeQuad(q);
    // The rule itself stays, unless the annotation had its own copy of it.
    if (q.predicate.value !== ANNOTATED_TARGET || !store.countQuads(null, null, q.object, null)) removeBlankSubtree(store, q.object as Term);
  }
}

/** Sets a rule's message and address setting, leaving any other annotation the axiom has as it is. */
export function writeRuleNotes(store: Store, holder: string, node: Term, notes: RuleNotes): void {
  const [first] = axiomNotes(store, holder, node);
  for (const a of axiomNotes(store, holder, node)) {
    for (const p of [RULE_MESSAGE, RULE_NODE_KIND, RULE_PATTERN, ...(notes.datatypes ? [RULE_DATATYPE] : [])]) store.removeQuads(store.getQuads(a as never, nn(p), null, null));
  }
  if (notes.messages?.length || notes.nodeKind || notes.datatypes?.length) {
    const a = first ?? blankNode();
    const add = (p: string, o: Term) => store.addQuad(a as never, nn(p), o as never);
    add(RDF_TYPE, nn(AXIOM));
    add(ANNOTATED_SOURCE, nn(holder));
    add(ANNOTATED_PROPERTY, nn(SUBCLASS));
    add(ANNOTATED_TARGET, node);
    for (const m of notes.messages ?? []) add(RULE_MESSAGE, messageLiteral(m));
    if (notes.nodeKind) add(RULE_NODE_KIND, nn(IRI_KIND));
    if (notes.nodeKind && notes.addressPattern !== undefined) add(RULE_PATTERN, literal(notes.addressPattern));
    for (const d of notes.datatypes ?? []) add(RULE_DATATYPE, nn(d));
  }
  for (const a of axiomNotes(store, holder, node)) if (store.getQuads(a as never, null, null, null).every((q) => FRAME.has(q.predicate.value))) removeAxiomNote(store, a);
}

/** Takes a rule's annotations off its axiom, to be put on again where the rule goes. */
export function liftRuleNotes(store: Store, holder: string, node: Term): (to: string) => void {
  const axioms = axiomNotes(store, holder, node);
  for (const a of axioms) store.removeQuads(store.getQuads(a as never, nn(ANNOTATED_SOURCE), null, null));
  return (to) => {
    for (const a of axioms) store.addQuad(a as never, nn(ANNOTATED_SOURCE), nn(to));
  };
}

const each = (store: Store, a: Term, p: string) => (store.getObjects(a as never, nn(p), null) as Term[])[0];

function isStated(store: Store, a: Term): boolean {
  const [s, p, o] = [ANNOTATED_SOURCE, ANNOTATED_PROPERTY, ANNOTATED_TARGET].map((x) => each(store, a, x));
  return !!s && !!p && !!o && store.countQuads(s as never, p as never, o as never, null) > 0;
}

const NOTE_PARTS = new Set([ANNOTATED_SOURCE, ANNOTATED_PROPERTY, ANNOTATED_TARGET]);

/**
 * Watches a store that is about to be edited. The function it returns, to call after each edit, removes the annotations
 * whose axiom that edit took away. It looks only at the axioms edits remove, as a file can annotate tens of thousands.
 */
export function watchAxiomNotes(store: Store): () => void {
  const disturbed = new Map<string, Term>();
  const note = (a: Term) => { if (!disturbed.has(a.value) && isStated(store, a)) disturbed.set(a.value, a); };
  const remove = store.removeQuad.bind(store) as (...x: unknown[]) => unknown;
  (store as unknown as { removeQuad: typeof remove }).removeQuad = (...x) => {
    const [s, p, o] = x.length > 1 ? (x as Term[]) : [(x[0] as Quad).subject, (x[0] as Quad).predicate, (x[0] as Quad).object];
    // Before it goes, while it can still be seen that the axiom was stated.
    if (NOTE_PARTS.has(p.value)) note(s);
    else for (const a of store.getSubjects(nn(ANNOTATED_SOURCE), s as never, null) as Term[]) {
      if (each(store, a, ANNOTATED_PROPERTY)?.value === p.value && each(store, a, ANNOTATED_TARGET)?.equals(o)) note(a);
    }
    return remove(...x);
  };
  return () => {
    // An annotation can have annotations of its own, which go with it.
    while (disturbed.size) {
      const were = [...disturbed.values()];
      disturbed.clear();
      for (const a of were) if (!isStated(store, a)) removeAxiomNote(store, a);
    }
  };
}

/** Whether anonymous node `a` is the annotation of a rule with a message, an address setting, a comparison or datatypes it allows. */
const saysOfRule = (store: Store, a: Term) =>
  RULE_NOTE_PROPERTIES.some((p) => store.countQuads(a as never, nn(p), null, null) > 0) ||
  (store.countQuads(a as never, nn(RULE_DATATYPE), null, null) > 0 && datatypesOf(store, each(store, a, ANNOTATED_TARGET)).length > 0);
export function isRuleNote(store: Store, a: Term): boolean {
  return a.termType === 'BlankNode' && store.countQuads(a as never, nn(ANNOTATED_TARGET), null, null) > 0 && each(store, a, ANNOTATED_PROPERTY)?.value === SUBCLASS && saysOfRule(store, a);
}

/** The graph without these annotations, for the logic check: they say nothing it can use. */
export function withoutRuleNotes(store: Store): Store {
  const notes = (store.getSubjects(nn(ANNOTATED_TARGET), null, null) as Term[]).filter((a) => isRuleNote(store, a));
  if (!notes.length) return store;
  const out = cloneStore(store);
  for (const a of notes) removeAxiomNote(out, a);
  return out;
}

/**
 * Some tools (older versions of Protégé) write an annotation with a copy of the rule instead of the rule's own node, which
 * then annotates nothing. Each copy that matches one rule of its class is pointed at that rule.
 */
export function relinkAxiomNotes(store: Store): void {
  for (const a of store.getSubjects(nn(ANNOTATED_TARGET), null, null) as Term[]) {
    const [source, property, target] = [ANNOTATED_SOURCE, ANNOTATED_PROPERTY, ANNOTATED_TARGET].map((x) => each(store, a, x));
    if (!source || !property || target?.termType !== 'BlankNode' || isStated(store, a)) continue;
    const want = canonical(store, target);
    const match = (store.getObjects(source as never, property as never, null) as Term[]).find((o) => o.termType === 'BlankNode' && canonical(store, o) === want);
    if (!match) continue;
    store.removeQuads(store.getQuads(a as never, nn(ANNOTATED_TARGET), null, null));
    if (!store.countQuads(null, null, target as never, null)) removeBlankSubtree(store, target);
    store.addQuad(a as never, nn(ANNOTATED_TARGET), match as never);
  }
}
