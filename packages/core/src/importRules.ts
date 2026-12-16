/**
 * Import rules: what a process (an ontology's governance policy) adds to validation about the
 * ontologies it imports.
 *
 * By default only the ontology's own problems fail it: the union with its imports must be
 * consistent and none of its own classes unsatisfiable. An import that could not be loaded, and a
 * class of an imported ontology that is unsatisfiable, are reported but are the imported
 * ontology's (or the host's) to fix. A group can choose to make either of them fail validation, so
 * that a change can't be approved or merged while they stand.
 *
 * The rules are applied to a report after it is computed (and again whenever it is read for a
 * decision), so changing the policy takes effect at once, on reports already stored.
 */
import type { ValidationReport } from './types.js';

export interface ImportRules {
  /** An owl:imports that could not be loaded (not hosted on Concord, waiting for approval, past the limit) fails validation. */
  failOnUnresolved?: boolean;
  /** A class of an imported ontology that is unsatisfiable once everything is loaded together fails validation. */
  failOnImportedUnsatisfiable?: boolean;
}

const REASON: Record<string, string> = {
  'not-hosted': 'not hosted on Concord',
  held: 'waiting for approval',
  limit: 'past the import limit',
};

const localName = (iri: string) => iri.replace(/^.*[#/]/, '') || iri;

/** Why the report fails under these rules, in words; empty when the rules add nothing. */
export function importRuleFailures(report: Pick<ValidationReport, 'imports'>, rules: ImportRules | undefined): string[] {
  const check = report.imports;
  if (!check || !rules) return [];
  const out: string[] = [];
  if (rules.failOnUnresolved && check.unresolved.length) {
    const list = check.unresolved.map((u) => `${u.iri} (${REASON[u.reason] ?? u.reason})`).join(', ');
    out.push(`This ontology's process treats imports that can't be loaded as failures: ${list}.`);
  }
  if (rules.failOnImportedUnsatisfiable) {
    if (check.inheritedUnsatisfiable.length)
      out.push(`This ontology's process treats unsatisfiable classes in imported ontologies as failures: ${check.inheritedUnsatisfiable.map(localName).join(', ')} can never have members.`);
    // Without a full classification nobody knows whether an imported class is unsatisfiable: the rule fails closed.
    else if (check.imports.length && check.checked !== 'complete')
      out.push("This ontology's process treats unsatisfiable classes in imported ontologies as failures, and the classes of its imports could not all be checked.");
  }
  return out;
}

/**
 * The report as the process sees it: `passed` also requires the import rules, `checksPassed` keeps
 * the verdict without them, and `processFailures` says what the rules failed. Applying it again,
 * with other rules, starts from `checksPassed`, so loosening a rule passes a report it failed.
 */
export function applyImportRules<R extends ValidationReport>(report: R, rules: ImportRules | undefined): R {
  const checksPassed = report.checksPassed ?? report.passed;
  const failures = importRuleFailures(report, rules);
  const { processFailures: _old, ...rest } = report;
  return { ...rest, checksPassed, passed: checksPassed && failures.length === 0, ...(failures.length ? { processFailures: failures } : {}) } as R;
}
