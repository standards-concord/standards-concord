import type { Issue } from '@concord/core/types';

/** From this many of one kind on, they are told in one line. */
const MANY = 6;

/** What each rule that an ordinary existing file breaks for most of its terms says about all of them at once. */
const ABOUT: Record<string, (n: number) => { title: string; help: string }> = {
  'missing-definition': (n) => ({ title: `${n} terms have no definition`, help: 'Open a term and choose Edit to say what it means. If that is in its comment today, copy it to Definition.' }),
  'missing-label': (n) => ({ title: `${n} terms have no label`, help: 'Open a term and choose Edit to give it the name people should read.' }),
  'missing-domain': (n) => ({ title: `${n} properties don’t say which class they belong to`, help: 'Such a property can be used on anything, and shows up under no class.' }),
  'missing-range': (n) => ({ title: `${n} properties don’t say what values they take`, help: 'Data with any kind of value for them passes.' }),
  'datatype-not-owl2': (n) => ({ title: `${n} properties use a datatype that the reasoner can’t check`, help: 'Dates without a time are the usual one. Data is still checked against them, so this rarely needs a change.' }),
  'label-not-english': (n) => ({ title: `${n} terms have no label marked as English`, help: 'Add one, or mark the language of the label that is there.' }),
};

export type LintRow = { issue: Issue } | { code: string; title: string; help: string; issues: Issue[] };

/** The issues in order, with many of the same kind drawn together where the first of them was. */
export function groupIssues(issues: Issue[]): LintRow[] {
  const byCode = new Map<string, Issue[]>();
  for (const i of issues) byCode.set(i.code, [...(byCode.get(i.code) ?? []), i]);
  const done = new Set<string>();
  return issues.flatMap((issue): LintRow[] => {
    const all = byCode.get(issue.code)!;
    const about = ABOUT[issue.code];
    if (!about || all.length < MANY) return [{ issue }];
    if (done.has(issue.code)) return [];
    done.add(issue.code);
    return [{ code: issue.code, ...about(all.length), issues: all }];
  });
}
