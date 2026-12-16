import { useEffect, useState } from 'react';
import type { CompetencyQuestion, CqCheck, CqExpected, UseCaseDetail } from '@concord/shared';
import type { CompetencyQuestionResult } from '@concord/core/types';
import { describeExpected, expectedFromAnswer } from '@concord/core/cq-expected';
import { CircleCheck, CircleX, Play, Plus, Target, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { plural } from '../lib/format';
import { Button, InlineError, Input, Select } from './ui';

type Row = Record<string, string>;

/** A small table of SPARQL bindings, one column per variable. */
export function BindingsTable({ rows, caption }: { rows: Row[]; caption?: string }) {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return (
    <div className="overflow-x-auto">
      <table className="text-xs">
        {caption && <caption className="pb-1 text-left text-xs font-medium text-muted">{caption}</caption>}
        <thead>
          <tr>
            {cols.map((k) => (
              <th key={k} className="border-b border-line px-2 py-1 text-left font-medium">
                ?{k}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={ri}>
              {cols.map((k) => (
                <td key={k} className="px-2 py-1 font-mono break-all">
                  {r[k] ?? '—'}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The expected answer in words, with its rows. */
export function ExpectedSummary({ expected }: { expected: CqExpected }) {
  return (
    <div className="space-y-1">
      <p className="text-xs">
        <span className="font-medium">Expected answer:</span> {describeExpected(expected)}
        {expected.kind === 'rows' && expected.match === 'at-least' && <span className="text-muted"> (others may come back too)</span>}
      </p>
      {expected.kind === 'rows' && expected.rows.length > 0 && <BindingsTable rows={expected.rows} />}
    </div>
  );
}

/** What differed between a question's answer and its expected answer. */
export function CheckDifferences({ check }: { check: CqCheck }) {
  if (check.matched) return <p className="text-xs text-ok">Matches the expected answer.</p>;
  return (
    <div className="space-y-2" role="group" aria-label="What differed from the expected answer">
      {check.message && <p className="text-xs text-danger">{check.message}</p>}
      {check.missingCount > 0 && <BindingsTable rows={check.missing} caption={`Expected but not returned (${check.missingCount})`} />}
      {check.unexpectedCount > 0 && <BindingsTable rows={check.unexpected} caption={`Returned but not expected (${check.unexpectedCount})`} />}
    </div>
  );
}

type Run = CompetencyQuestionResult & { variables: string[] };

/**
 * For a question's author and editors: its expected answer, setting, changing or removing it, and
 * running the test on the working draft to see whether it passes and what differed.
 */
export function ExpectedAnswer({ useCaseId, q, onSaved }: { useCaseId: string; q: CompetencyQuestion; onSaved: (u: UseCaseDetail) => void }) {
  const [editing, setEditing] = useState(false);
  const [run, setRun] = useState<Run>();
  const test = useAction(async () => {
    // A result from before a change must not stand in for the new one, even if this run fails.
    setRun(undefined);
    setRun(await api.runCompetencyQuestion(useCaseId, q.id));
  });
  if (!q.sparql) return null;
  return (
    <div className="mt-2 space-y-2 rounded-md border border-line p-2.5">
      {q.expected ? <ExpectedSummary expected={q.expected} /> : <p className="text-xs text-muted">No expected answer: any answer passes.</p>}
      {!editing && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" icon={Target} onClick={() => setEditing(true)}>
            {q.expected ? 'Change expected answer' : 'Set expected answer'}
            <span className="sr-only"> for “{q.question}”</span>
          </Button>
          <Button size="sm" variant="ghost" icon={Play} loading={test.pending} onClick={() => void test.run()}>
            Run the test
            <span className="sr-only"> for “{q.question}”</span>
          </Button>
        </div>
      )}
      <InlineError error={test.error} />
      {/* Always mounted, so screen readers announce a result when it arrives. */}
      <div aria-live="polite">{!editing && run && <RunResult run={run} />}</div>
      {editing && (
        <ExpectedAnswerForm
          useCaseId={useCaseId}
          q={q}
          onCancel={() => setEditing(false)}
          onSaved={async (u) => {
            onSaved(u);
            setEditing(false);
            // Show straight away whether the draft gives the answer just saved.
            await test.run();
          }}
        />
      )}
    </div>
  );
}

function RunResult({ run }: { run: Run }) {
  return (
    <div className="space-y-2">
      <p className="flex items-center gap-1.5 text-xs font-medium">
        {run.satisfied ? <CircleCheck className="size-3.5 text-ok" aria-hidden /> : <CircleX className="size-3.5 text-danger" aria-hidden />}
        {run.error ? 'The test failed to run' : run.satisfied ? 'Passes on the working draft' : 'Fails on the working draft'}
      </p>
      {run.error && <p className="text-xs text-danger">{run.error}</p>}
      {run.check && !run.check.matched && <CheckDifferences check={run.check} />}
      {!run.error && (!run.check || run.check.matched) && (run.boolean !== undefined ? <p className="text-xs text-muted">It answers {run.boolean ? 'yes' : 'no'}.</p> : <AnswerRows rows={run.rows} />)}
    </div>
  );
}

function AnswerRows({ rows }: { rows: Row[] }) {
  if (!rows.length) return <p className="text-xs text-muted">It returns no rows.</p>;
  return <BindingsTable rows={rows.slice(0, 10)} caption={`It returns ${plural(rows.length, 'row')}${rows.length > 10 ? ' (first 10 shown)' : ''}`} />;
}

function ExpectedAnswerForm({ useCaseId, q, onCancel, onSaved }: { useCaseId: string; q: CompetencyQuestion; onCancel: () => void; onSaved: (u: UseCaseDetail) => void | Promise<void> }) {
  const [current, setCurrent] = useState<Run>();
  const [ask, setAsk] = useState<boolean | undefined>(q.expected?.kind === 'ask' ? q.expected.value : undefined);
  const [match, setMatch] = useState<'exactly' | 'at-least'>(q.expected?.kind === 'rows' ? q.expected.match : 'exactly');
  const [rows, setRows] = useState<Row[]>(q.expected?.kind === 'rows' ? q.expected.rows : []);
  // What the query looks like decides the form: yes/no for ASK, a table for the rest.
  const load = useAction(async () => setCurrent(await api.runCompetencyQuestion(useCaseId, q.id)));
  const runLoad = load.run;
  useEffect(() => void runLoad(), [runLoad]);
  const save = useAction(async (expected: CqExpected | null) => onSaved(await api.setExpectedAnswer(useCaseId, q.id, expected)));
  const isAsk = current ? current.boolean !== undefined : q.expected?.kind === 'ask';
  const variables = [...new Set([...(current?.variables ?? []), ...rows.flatMap((r) => Object.keys(r))])];
  const setCell = (ri: number, v: string, value: string) => setRows((rs) => rs.map((r, i) => (i === ri ? { ...r, [v]: value } : r)));
  const expected: CqExpected | undefined = isAsk ? (ask === undefined ? undefined : { kind: 'ask', value: ask }) : { kind: 'rows', match, rows };
  const label = `Expected answer for “${q.question}”`;
  // What the query returns now, as an answer that passes on it (blank nodes can't be expected).
  const fillable = expectedFromAnswer(current?.rows ?? []);
  const [note, setNote] = useState<string>();
  const fill = () => {
    setRows(fillable.rows);
    if (fillable.atLeast) setMatch('at-least');
    setNote(
      [
        fillable.blank > 0 && `${plural(fillable.blank, 'row')} naming a blank node ${fillable.blank === 1 ? 'was' : 'were'} left out: blank nodes have no lasting name to expect.`,
        fillable.truncated && `Only the first ${fillable.rows.length} rows fit.`,
        fillable.atLeast && 'So this expects at least these rows.',
      ].filter(Boolean).join(' ') || undefined,
    );
  };

  return (
    <form
      className="space-y-3"
      aria-label={label}
      onSubmit={(ev) => {
        ev.preventDefault();
        if (expected) void save.run(expected);
      }}
    >
      {!current && !load.error && <p className="text-xs text-muted">Running the test to see what it returns…</p>}
      <InlineError error={load.error} />
      {current && isAsk && (
        <fieldset className="space-y-1">
          <legend className="text-xs font-medium">The answer should be</legend>
          <p className="text-xs text-muted">Now it answers {current.boolean ? 'yes' : 'no'}.</p>
          {[true, false].map((v) => (
            <label key={String(v)} className="mr-4 inline-flex items-center gap-1.5 text-sm">
              <input type="radio" name={`expected-${q.id}`} checked={ask === v} onChange={() => setAsk(v)} />
              {v ? 'Yes' : 'No'}
            </label>
          ))}
        </fieldset>
      )}
      {current && !isAsk && (
        <div className="space-y-2">
          <label className="block text-xs font-medium">
            Rows to match
            <Select className="mt-1 block" value={match} onChange={(ev) => setMatch(ev.target.value as 'exactly' | 'at-least')}>
              <option value="exactly">Exactly these rows</option>
              <option value="at-least">At least these rows (others may come back too)</option>
            </Select>
          </label>
          <p className="text-xs text-muted">
            Rows are compared as a set, by value. Write IRIs in full or as prefixed names such as vol:Volunteer, and literals without quotes. Leave a cell empty when the variable has no value.
            {match === 'exactly' && ' With no rows, the question expects no answer.'}
          </p>
          {variables.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="text-xs">
                <thead>
                  <tr>
                    {variables.map((v) => (
                      <th key={v} className="px-1 py-1 text-left font-medium">
                        ?{v}
                      </th>
                    ))}
                    <th>
                      <span className="sr-only">Remove</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, ri) => (
                    <tr key={ri}>
                      {variables.map((v) => (
                        <td key={v} className="px-1 py-0.5">
                          <Input aria-label={`?${v}, row ${ri + 1}`} className="h-8 min-w-72 font-mono text-xs" value={r[v] ?? ''} onChange={(ev) => setCell(ri, v, ev.target.value)} />
                        </td>
                      ))}
                      <td>
                        <Button type="button" size="sm" variant="ghost" icon={Trash2} aria-label={`Remove row ${ri + 1}`} onClick={() => setRows((rs) => rs.filter((_, i) => i !== ri))} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-xs text-muted">The query doesn’t name its variables (SELECT *, CONSTRUCT or DESCRIBE) and returns nothing now, so it can only be expected to return no rows.</p>
          )}
          <div className="flex flex-wrap gap-2">
            {variables.length > 0 && (
              <Button type="button" size="sm" icon={Plus} onClick={() => setRows((rs) => [...rs, {}])}>
                Add row
              </Button>
            )}
            {fillable.rows.length > 0 && (
              <Button type="button" size="sm" variant="ghost" onClick={fill}>
                Fill in the current answer ({plural(fillable.rows.length, 'row')})
              </Button>
            )}
          </div>
          {note && <p className="text-xs text-muted">{note}</p>}
        </div>
      )}
      <InlineError error={save.error} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" variant="primary" disabled={!current || !expected} loading={save.pending}>
          Save expected answer
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        {q.expected && (
          <Button type="button" size="sm" variant="ghost" icon={Trash2} disabled={save.pending} onClick={() => void save.run(null)}>
            Remove expected answer
          </Button>
        )}
      </div>
    </form>
  );
}
