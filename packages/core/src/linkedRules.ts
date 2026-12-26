/**
 * Rules between fields that follow one link, to a record that this one is about (docs/rules-between-fields.md, "A value of
 * a linked record"): a value of that record compared with one of this record, or asked to be one of some values.
 * Plain functions with no RDF, as fieldRules.ts, which uses them.
 */
import type { FieldRule, FieldTest, IRI } from './types.js';

export type LinkedCompare = Extract<FieldRule, { kind: 'compare' }> & { link: IRI };
export type LinkedValue = Extract<FieldRule, { kind: 'linked' }>;
export type LinkedRule = LinkedCompare | LinkedValue;

/** Whether a rule is about a record that this one links to. */
export const followsLink = (rule: FieldRule): rule is LinkedRule => rule.kind === 'linked' || (rule.kind === 'compare' && !!rule.link);

/** What is asked of the linked record's property, as a test of one property. */
export const linkedTest = (rule: LinkedValue): FieldTest => ({ property: rule.property, is: 'oneOf', values: rule.values, ...(rule.datatype && { datatype: rule.datatype }) });

/** "The appraisal’s completion date must be before closing date". */
export const linkedText = (rule: { link?: IRI; property: IRI }, label: (iri: IRI) => string, asked: string): string => `The ${label(rule.link!)}’s ${label(rule.property)} ${asked}`;
