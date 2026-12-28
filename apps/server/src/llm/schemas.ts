import * as z from 'zod';

/**
 * Schemas for structured LLM output. These are deliberately flatter than the
 * engine's ChangeOp union: the model proposes terms by label/CURIE and the
 * server resolves them to IRIs and compiles valid ChangeOps, so the model can
 * never emit malformed RDF.
 */

const str = z.string();
const opt = <T extends z.ZodType>(t: T) => t.optional();

export const SectionsSchema = z.object({
  name: opt(str),
  goal: opt(str),
  requirements: opt(str),
  scope: opt(str),
  priority: opt(str),
  stakeholders: opt(str),
  description: opt(str),
  actors: opt(str),
  preconditions: opt(str),
  postconditions: opt(str),
  triggers: opt(str),
  performance: opt(str),
  assumptions: opt(str),
  openIssues: opt(str),
  usageScenarios: opt(z.array(str)),
  basicFlow: opt(
    z.array(z.object({ step: z.number(), actorPerson: opt(str), actorSystem: opt(str), description: str })),
  ),
  alternateFlows: opt(
    z.array(
      z.object({
        title: str,
        steps: z.array(z.object({ step: z.number(), actorPerson: opt(str), actorSystem: opt(str), description: str })),
      }),
    ),
  ),
  dataSources: opt(z.array(z.object({ name: str, type: opt(str), description: opt(str), owner: opt(str), access: opt(str) }))),
  externalOntologies: opt(z.array(z.object({ name: str, language: opt(str), description: opt(str), source: opt(str) }))),
  references: opt(z.array(str)),
  notes: opt(str),
});

export const TermKind = z.enum(['class', 'objectProperty', 'datatypeProperty', 'individual']);

export const ElicitedTermSchema = z.object({
  label: str,
  kind: TermKind,
  definition: opt(str),
  evidence: opt(z.array(str)),
});

export const InterviewTurnSchema = z.object({
  reply: str.describe('Your next message to the participant (markdown allowed). One focused question.'),
  targets: z.array(str).describe('Template section keys this question targets, e.g. ["goal"] or ["competencyQuestions"].'),
  sectionUpdates: SectionsSchema.describe('Full new values for any sections you can now fill or improve. Omit unchanged sections.'),
  newCompetencyQuestions: z.array(z.object({ question: str, exampleAnswer: opt(str) })),
  newTerms: z.array(ElicitedTermSchema),
  done: z.boolean(),
});
export type InterviewTurn = z.infer<typeof InterviewTurnSchema>;

export const RestrictionSchema = z.object({
  property: str.describe('CURIE of an existing property, or localName of a property added in this proposal. rdfs:label and rdfs:comment need no declaration, and take a datatype as filler'),
  kind: z.enum(['some', 'only', 'min', 'max', 'exactly', 'value']),
  filler: opt(str).describe('CURIE/localName of a class, or an xsd datatype CURIE such as xsd:string. With some, min, max or exactly it counts only the values of that class. A code list works too: exactly 1 of a list means one value from that list, whatever other values there are'),
  oneOf: opt(z.array(str)).describe('Instead of filler. For kind only: the codes allowed, as CURIEs of codes already in the ontology, when just some of a code list may be used. It can also list properties of the ontology, when the values are properties, or, for kind only, datatypes such as xsd:date, when each value of an object property is the address of a datatype. For some, min, max or exactly: count only the values that are one of these codes'),
  value: opt(str).describe('Only for kind value, on a property that holds text, a number, a date or true or false: the exact value it must have, as data has it ("true", "5", "2026-01-31"). It asks for that value to be among those given, so add an exactly 1 rule if there may be no other'),
  anyOf: opt(z.array(str)).describe('For kind only, on an eitherProperty, instead of filler: the kinds of value allowed, such as schema:Place and xsd:string'),
  cardinality: opt(z.number()),
  strength: opt(z.enum(['must', 'should', 'may'])).describe('must (the default): data that breaks it fails. should: advice, data gets a warning but stays valid. may: a suggestion, noted only. To change how strongly an existing rule is meant, repeat it with the new strength'),
  message: opt(str).describe('What to tell the person whose data breaks the rule, in English and in their words, such as "Say where the visit was." Without one they see a generated text. To reword an existing rule\'s message, repeat the rule with the new one'),
  webAddress: opt(z.boolean()).describe('Only for a rule about an object property or an eitherProperty: true if every value has to have a web address (an IRI) of its own, so a nameless node fails. Repeat an existing rule with true or false to change it'),
  addressStartsWith: opt(z.array(str)).describe('Only for a rule about an object property: how the web address of each value has to start, such as ["https://"] or ["https://a.example/", "https://b.example/"] for either. Repeat an existing rule with other starts to change them, or with [] to allow any address'),
});

const FieldTestSchema = z.object({
  property: str.describe('CURIE of an existing property, or localName of a property added in this proposal'),
  is: z.enum(['given', 'notGiven', 'oneOf', 'includes', 'excludes']).describe('oneOf: it has one of the values (in then: and no others). Only in then: includes (one of the values is among those it has) and excludes (none of them is)'),
  values: opt(z.array(str)).describe('For oneOf, includes and excludes: CURIEs of codes for a property that links to things, or else plain values as data has them ("true", "5", "2026-01-31", "closed")'),
  datatype: opt(str).describe('Only for values of an eitherProperty whose values are text, not codes: their datatype, such as xsd:string'),
});

/** Flat, as models fill in one object more reliably than a choice of four. */
export const FieldRuleSchema = z.object({
  kind: z.enum(['compare', 'group', 'condition', 'types', 'linked']).describe('compare: one value against another. group: how many of several properties are given. condition: when one property is so, another has to be, or when a list includes one value, it has to include another, or not. types: which types a record states for itself. linked: which values a record that this one links to may have'),
  property: opt(str).describe('For compare: CURIE or localName of the property whose value is compared. For linked: the property of the linked record'),
  link: opt(str).describe('For linked, and for compare when property is not of this record but of one it links to: the object property that leads there. The appraisal has to be completed before the closing date: link appraisal, property completedOn, compare lessThan, other closingOn. Only one link can be followed, and the value of the linked record always comes first'),
  values: opt(z.array(str)).describe('For linked: the values the property may have, as in a condition'),
  compare: opt(z.enum(['lessThan', 'lessThanOrEquals', 'equals', 'disjoint'])).describe('For compare: before or less than, not after or not more than, the same as, different from'),
  other: opt(str).describe('For compare: the property it is compared with, which holds the same kind of value'),
  count: opt(z.enum(['atLeastOne', 'exactlyOne', 'atMostOne'])).describe('For group'),
  properties: opt(z.array(str)).describe('For group: 2 to 10 properties'),
  when: opt(FieldTestSchema).describe('For condition: the first part'),
  then: opt(FieldTestSchema).describe('For condition: what then has to be so. It can be about the same property only with when.is oneOf and then.is includes or excludes: when type includes refinance, type also includes cash-out'),
  states: opt(z.enum(['includes', 'excludes'])).describe('For types: includes if a record has to name all of these types besides its own, excludes if it may name none of them'),
  types: opt(z.array(str)).describe('For types: 1 to 10 classes. Types that only follow from a subclass do not count, so use this only when data has to name several'),
  strength: RestrictionSchema.shape.strength,
  message: RestrictionSchema.shape.message,
});
export type ProposedFieldRule = z.infer<typeof FieldRuleSchema>;

export const FacetsSchema = z.object({
  minInclusive: opt(str).describe('A plain number written as text, such as "-90"'),
  maxInclusive: opt(str),
  minExclusive: opt(str),
  maxExclusive: opt(str),
  minLength: opt(z.number()),
  maxLength: opt(z.number()),
  pattern: opt(str).describe('An XML Schema pattern; it has to match the whole value'),
});

export const ProposedTermSchema = z.object({
  action: z.enum(['add', 'update', 'deprecate', 'reuse', 'stop-reusing']).describe('reuse declares a term of another vocabulary (such as schema:Place) so this ontology can put restrictions, domains and ranges on it. stop-reusing takes that back for a reused term nothing here uses'),
  kind: z.enum([...TermKind.options, 'datatype', 'eitherProperty']).describe('eitherProperty: a property whose value is a link in one place and text in another, or either on one class, such as schema:location. Its range names both, such as schema:Place and xsd:string (owl:Thing for a link to anything). Update an object or datatype property with this kind to make it one. datatype: a list of allowed literal values, or a built-in datatype with bounds, lengths or a pattern'),
  /** For add: the new local name. For update/deprecate: CURIE of the existing term. */
  localName: opt(str),
  existing: opt(str).describe('CURIE of the existing term (update/deprecate/stop-reusing), or CURIE or IRI of the term to reuse'),
  label: opt(str),
  definition: opt(str),
  comment: opt(str),
  altLabels: opt(z.array(str)),
  superClasses: opt(z.array(str)),
  disjointWith: opt(z.array(str)),
  restrictions: opt(z.array(RestrictionSchema)),
  fieldRules: opt(z.array(FieldRuleSchema)).describe('For classes: rules between two or more properties of the same record, such as a start date before an end date, or values that go together in one property'),
  domain: opt(z.array(str)),
  range: opt(z.array(str)),
  characteristics: opt(z.array(z.enum(['functional', 'inverseFunctional', 'transitive', 'symmetric', 'asymmetric', 'reflexive', 'irreflexive']))),
  ordered: opt(z.boolean()).describe('For properties: true when the order of its values matters, such as the steps of a recipe or the authors of a paper. Data then gives them in one list, which may hold a value twice. Such a property has no characteristics, and no rule compares it with another. false on an update takes it back'),
  base: opt(str).describe('For datatypes: the built-in datatype it narrows, such as xsd:string or xsd:decimal'),
  values: opt(z.array(str)).describe('For datatypes: the only values allowed. Give values or facets, not both'),
  facets: opt(FacetsSchema).describe('For datatypes: bounds for numbers, or lengths and a pattern for text'),
  types: opt(z.array(str)).describe('For individuals: class CURIEs/localNames'),
  replacedBy: opt(str),
  reason: opt(str).describe('Why this change is needed; for deprecations, the reason recorded in the ontology'),
  evidence: opt(z.array(str)).describe('Use case names / quotes that motivate the change'),
});
export type ProposedTerm = z.infer<typeof ProposedTermSchema>;

export const CqTestSchema = z.object({
  question: str,
  sparql: str,
  exampleData: str.describe('Turtle example instance data used to test this question'),
});

export const ProposalSchema = z.object({
  title: str.describe('Short title for the change request, e.g. "Add shifts and skills needed for opportunities"'),
  summary: str,
  rationale: str,
  terms: z.array(ProposedTermSchema),
  competencyQuestionTests: z.array(CqTestSchema),
  conflicts: z.array(str).describe('Terminology conflicts between participants and how they were resolved'),
  risks: z.array(str),
});
export type Proposal = z.infer<typeof ProposalSchema>;

export const AnalysisSchema = z.object({
  summary: str,
  recommendation: z.enum(['change-ontology', 'use-existing-terms', 'local-extension', 'needs-discussion']),
  existingTerms: z.array(str),
  rationale: str,
  risks: z.array(str),
  suggestedLevel: z.enum(['patch', 'minor', 'major']),
});

export const GapAnalysisSchema = AnalysisSchema.extend({
  terms: z.array(ProposedTermSchema).describe('Edits, only when recommendation is change-ontology'),
});

export const MeetingAnalysisSchema = z.object({
  summary: str,
  useCases: z.array(z.object({ title: str, speaker: opt(str), sections: SectionsSchema })),
  terms: z.array(ElicitedTermSchema),
  competencyQuestions: z.array(z.object({ question: str, askedBy: opt(str) })),
  disagreements: z.array(z.object({ topic: str, positions: z.array(z.object({ speaker: str, position: str })) })),
  openQuestions: z.array(str),
  decisions: z.array(str),
  actions: z.array(z.object({ action: str, owner: opt(str), due: opt(str) })),
});

export const FacilitatorSchema = z.object({
  speak: z.boolean(),
  prompt: opt(str),
});

export const FeedbackTurnSchema = z.object({
  reply: str,
  answers: z
    .array(z.object({ questionId: str, value: str.describe('The answer; for multi-select, values separated by " | "') }))
    .describe('New or updated answers from the latest message'),
  nextQuestionId: opt(str),
  done: z.boolean(),
});

export const FeedbackSummarySchema = z.object({
  summary: str,
  themes: z.array(z.object({ theme: str, count: z.number() })),
});

export const PersonaActionSchema = z.object({
  decision: z.enum(['approve', 'request-changes', 'object', 'comment']),
  comment: str,
  vote: z.enum(['yes', 'no', 'abstain']),
});

export const QueryChatSchema = z.object({
  reply: str.describe('One to three plain sentences for a non-technical reader: what the query finds and any choice you made. No SPARQL here.'),
  query: str.describe('The complete SPARQL 1.1 query, with every PREFIX it uses declared at the top'),
  target: z.enum(['ontology', 'data']).describe('The dataset the page runs the query over, as given on <current_query>: return it unchanged'),
  columns: z.array(z.object({ variable: str.describe('A projected variable, without "?"'), label: str.describe('A short readable column heading') })),
});

export const AnonymisedDraftSchema = z.object({
  sections: SectionsSchema.describe('The anonymised use case, against the same template sections. Leave out notes and references.'),
  competencyQuestions: z.array(z.object({ question: str, exampleAnswer: opt(str) })),
  terms: z.array(ElicitedTermSchema.omit({ evidence: true })),
  changes: z.array(str).describe('What was changed to anonymise it, in plain words, without repeating the removed details.'),
});

export const RequirementsDraftSchema = z.object({
  title: str,
  intro: str.describe('Markdown. Sets the scene and introduces the fictional cast.'),
  sections: z.array(z.object({ heading: str, markdown: str.describe('Markdown with [UC-n] (and optionally [Rn]) citations.'), useCaseRefs: z.array(str).describe('Refs cited, e.g. ["UC-2","UC-5"].') })),
  requirements: z.array(z.object({ text: str, useCaseRefs: z.array(str), terms: z.array(str).describe('Labels or CURIEs of ontology terms that meet it; empty if none yet.') })),
});
export type RequirementsDraft = z.infer<typeof RequirementsDraftSchema>;

/** Concord as scribe in an IRC channel (services/ircScribe.ts): one summary per turn, and perhaps one thing agreed. */
export const ScribeSchema = z.object({
  turns: z.array(z.object({ id: str, text: str.describe('One or two sentences of reported speech, present tense; empty when the turn adds nothing.') })),
  suggestion: opt(
    z.object({
      kind: z.enum(['decision', 'action', 'proposal']),
      text: str.describe('What was agreed, or the task, in a few words.'),
      owner: opt(str.describe('For an action: who took it, as named in the call.')),
    }),
  ),
});
export type ScribeAnswer = z.infer<typeof ScribeSchema>;
