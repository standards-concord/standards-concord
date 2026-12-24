// AUTHORED-BY Claude Opus 5.6
import { useState } from 'react';
import type { CompetencyQuestion, UseCaseDetail, UseCaseSections } from '@concord/shared';
import { USE_CASE_SECTION_LABELS } from '@concord/shared';
import { api } from '../api';
import { useAction } from '../lib/hooks';
import { UseCaseFields, fromForm, lines, toForm, type DraftForm } from './UseCaseFields';
import { Button, Field, InlineError, Textarea } from './ui';

/** Sections the interview may have filled that the main form doesn't have: shown here only when they hold something. */
const TEXTS = ['stakeholders', 'priority', 'preconditions', 'postconditions', 'triggers', 'performance', 'assumptions', 'openIssues', 'notes'] as const;
const LISTS = {
  alternateFlows: { shown: (x: { title: string; steps: { description: string }[] }) => x.steps.map((s) => s.description).join(' '), made: (t: string) => ({ title: t.split(/[.!?]/)[0].slice(0, 60), steps: [{ step: 1, description: t }] }) },
  dataSources: { shown: (x: { name: string }) => x.name, made: (name: string) => ({ name }) },
  externalOntologies: { shown: (x: { name: string }) => x.name, made: (name: string) => ({ name }) },
  references: { shown: (x: string) => x, made: (x: string) => x },
} as const;
type ListKey = keyof typeof LISTS;
const oneLine = (s: string) => s.replace(/\s*\n\s*/g, ' ').trim();
const shownAs = (k: ListKey, s: UseCaseSections) => ((s[k] ?? []) as never[]).map((x) => oneLine((LISTS[k].shown as (x: never) => string)(x)));

/** The author puts their own use case right, whatever stage it has reached. Only what they changed is sent. */
export function UseCaseEdit({ uc, onDone }: { uc: UseCaseDetail; onDone: (saved?: UseCaseDetail) => void }) {
  const s = uc.sections;
  const [before] = useState(() => toForm(uc));
  const [form, setForm] = useState<DraftForm>(before);
  const [more, setMore] = useState<Record<string, string>>(() =>
    Object.fromEntries([...TEXTS.filter((k) => s[k]?.trim()).map((k) => [k, s[k]!]), ...(Object.keys(LISTS) as ListKey[]).filter((k) => s[k]?.length).map((k) => [k, shownAs(k, s).join('\n')])]),
  );
  const save = useAction(async () => {
    const now = fromForm(form).sections!;
    const was = fromForm(before).sections!;
    const sections: UseCaseSections = {};
    for (const k of Object.keys(now) as (keyof typeof now)[]) if (JSON.stringify(now[k]) !== JSON.stringify(was[k])) (sections as Record<string, unknown>)[k] = now[k];
    // A step that wasn't touched keeps who does it.
    if (sections.basicFlow) sections.basicFlow = sections.basicFlow.map((f) => ({ ...s.basicFlow?.find((x) => x.description.trim() === f.description), ...f }));
    for (const k of TEXTS) if (k in more && more[k] !== s[k]) sections[k] = more[k];
    for (const k of Object.keys(LISTS) as ListKey[]) {
      if (!(k in more)) continue;
      const old = shownAs(k, s);
      const next = lines(more[k]);
      if (JSON.stringify(next) !== JSON.stringify(old)) (sections as Record<string, unknown>)[k] = next.map((t) => (old.includes(t) ? s[k]![old.indexOf(t)] : LISTS[k].made(t)));
    }
    const competencyQuestions = form.questions
      .filter((q) => q.question.trim())
      .map((q) => ({ ...(uc.competencyQuestions.find((x) => x.id === q.id) ?? { id: '', status: 'untested' }), question: q.question.trim(), exampleAnswer: q.exampleAnswer.trim() || undefined }) as CompetencyQuestion);
    const terms = fromForm(form).terms!.map((t) => ({ ...uc.terms.find((x) => x.label === t.label && x.kind === t.kind), ...t, definition: t.definition }));
    onDone(
      await api.updateUseCase(uc.id, {
        ...(Object.keys(sections).length ? { sections } : {}),
        ...(JSON.stringify(form.questions) !== JSON.stringify(before.questions) ? { competencyQuestions } : {}),
        ...(JSON.stringify(form.terms) !== JSON.stringify(before.terms) ? { terms } : {}),
      }),
    );
  });
  const crs = uc.trace.changeRequests;
  const tested = uc.competencyQuestions.some((q) => q.sparql);
  return (
    <form
      aria-label="Edit this use case"
      onSubmit={(e) => {
        e.preventDefault();
        void save.run();
      }}
    >
      {(crs.length > 0 || tested) && (
        <div className="mb-4 space-y-1 rounded-lg bg-surface-2 p-3 text-sm" role="note">
          {crs.length > 0 && (
            <p>
              {crs.map((c) => `#${c.number}`).join(', ')} {crs.length === 1 ? 'was' : 'were'} drafted from this use case and won’t change with it. If your edit matters there, say so in a comment on {crs.length === 1 ? 'it' : 'them'}, or draft changes again.
            </p>
          )}
          {tested && <p>If you change what a question asks, its test is dropped, because it was written for the old question.</p>}
        </div>
      )}
      <UseCaseFields form={form} set={(patch) => setForm((f) => ({ ...f, ...patch }))} />
      <div className="mt-3 space-y-3">
        {Object.keys(more).map((k) => (
          <Field key={k} label={USE_CASE_SECTION_LABELS[k as keyof UseCaseSections]} hint={k in LISTS ? 'One per line.' : undefined}>
            <Textarea rows={2} value={more[k]} onChange={(e) => setMore((m) => ({ ...m, [k]: e.target.value }))} />
          </Field>
        ))}
      </div>
      <div className="mt-4 flex gap-2">
        <Button type="submit" variant="primary" loading={save.pending} disabled={!form.name.trim()}>
          Save
        </Button>
        <Button type="button" variant="ghost" onClick={() => onDone()}>
          Cancel
        </Button>
      </div>
      <InlineError error={save.error} />
    </form>
  );
}
