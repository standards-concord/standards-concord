import { expect, it } from 'vitest';
import type { Issue } from '@concord/core/types';
import { groupIssues } from './lintGroups';

const issue = (code: string, n: number): Issue => ({ severity: 'error', code, message: `${code} ${n}`, iri: `http://e.org/${n}` });

it('draws many issues of one kind together, and keeps a few, or a kind it can’t sum up, one by one', () => {
  const many = Array.from({ length: 6 }, (_, n) => issue('missing-definition', n));
  const few = [issue('missing-label', 1), issue('missing-label', 2)];
  const others = Array.from({ length: 8 }, (_, n) => issue('naming-class-case', n));
  const rows = groupIssues([few[0], ...many, few[1], ...others]);
  expect(rows).toHaveLength(1 + 1 + 1 + 8);
  expect(rows[1]).toMatchObject({ title: '6 terms have no definition', issues: many });
  expect(rows[0]).toEqual({ issue: few[0] });
});
