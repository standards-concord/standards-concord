import type { AnonymisedDraft } from '@concord/shared';
import { Plus } from 'lucide-react';
import { Button, Field, Input, Textarea } from './ui';

/** The words of a use case as a form: its author's own (UseCaseEdit), or the anonymised version of it (UseCaseSharing). */

export const lines = (s: string) =>
  s
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean);

export type DraftForm = {
  name: string;
  goal: string;
  actors: string;
  description: string;
  requirements: string;
  scope: string;
  scenarios: string;
  steps: string;
  questions: { id?: string; question: string; exampleAnswer: string }[];
  terms: { label: string; kind: AnonymisedDraft['terms'][number]['kind']; definition: string }[];
};

export const toForm = (d: Pick<AnonymisedDraft, 'sections' | 'competencyQuestions' | 'terms'>): DraftForm => ({
  name: d.sections.name ?? '',
  goal: d.sections.goal ?? '',
  actors: d.sections.actors ?? '',
  description: d.sections.description ?? '',
  requirements: d.sections.requirements ?? '',
  scope: d.sections.scope ?? '',
  scenarios: (d.sections.usageScenarios ?? []).join('\n'),
  steps: (d.sections.basicFlow ?? []).map((f) => f.description).join('\n'),
  questions: d.competencyQuestions.map((q) => ({ ...('id' in q ? { id: String(q.id) } : {}), question: q.question, exampleAnswer: q.exampleAnswer ?? '' })),
  terms: d.terms.map((t) => ({ label: t.label, kind: t.kind, definition: t.definition ?? '' })),
});

/** Exactly what will be published: the server cuts it to the same fields. */
export const fromForm = (f: DraftForm): Partial<AnonymisedDraft> => ({
  sections: {
    name: f.name,
    goal: f.goal,
    actors: f.actors,
    description: f.description,
    requirements: f.requirements,
    scope: f.scope,
    usageScenarios: lines(f.scenarios),
    basicFlow: lines(f.steps).map((description, i) => ({ step: i + 1, description })),
  },
  competencyQuestions: f.questions.filter((q) => q.question.trim()).map((q) => ({ question: q.question, ...(q.exampleAnswer.trim() ? { exampleAnswer: q.exampleAnswer } : {}) })),
  terms: f.terms.filter((t) => t.label.trim()).map((t) => ({ label: t.label, kind: t.kind, ...(t.definition.trim() ? { definition: t.definition } : {}) })),
});

export function UseCaseFields({ form, set }: { form: DraftForm; set: (patch: Partial<DraftForm>) => void }) {
  return (
    <div className="space-y-3">
      <Field label="Title">
        <Input value={form.name} onChange={(e) => set({ name: e.target.value })} />
      </Field>
      <Field label="Goal">
        <Textarea rows={2} value={form.goal} onChange={(e) => set({ goal: e.target.value })} />
      </Field>
      <Field label="Actors">
        <Input value={form.actors} onChange={(e) => set({ actors: e.target.value })} />
      </Field>
      <Field label="Description">
        <Textarea rows={2} value={form.description} onChange={(e) => set({ description: e.target.value })} />
      </Field>
      <Field label="Requirements">
        <Textarea rows={2} value={form.requirements} onChange={(e) => set({ requirements: e.target.value })} />
      </Field>
      <Field label="Scope">
        <Textarea rows={2} value={form.scope} onChange={(e) => set({ scope: e.target.value })} />
      </Field>
      <Field label="Scenarios" hint="One per line.">
        <Textarea rows={3} value={form.scenarios} onChange={(e) => set({ scenarios: e.target.value })} />
      </Field>
      <Field label="Main steps" hint="One per line.">
        <Textarea rows={3} value={form.steps} onChange={(e) => set({ steps: e.target.value })} />
      </Field>
      <fieldset className="space-y-2">
        <legend className="text-xs font-medium">Questions the data should answer, and example answers</legend>
        {form.questions.map((q, i) => (
          <div key={i} className="grid gap-1.5 sm:grid-cols-[1fr_1fr_auto]">
            <Input aria-label={`Question ${i + 1}`} value={q.question} onChange={(e) => set({ questions: form.questions.map((x, j) => (j === i ? { ...x, question: e.target.value } : x)) })} />
            <Input aria-label={`Example answer ${i + 1}`} placeholder="Example answer" value={q.exampleAnswer} onChange={(e) => set({ questions: form.questions.map((x, j) => (j === i ? { ...x, exampleAnswer: e.target.value } : x)) })} />
            <Button type="button" size="sm" variant="ghost" onClick={() => set({ questions: form.questions.filter((_, j) => j !== i) })}>
              Remove
            </Button>
          </div>
        ))}
        {!form.questions.length && <p className="text-xs text-muted">No questions.</p>}
        <Button type="button" size="sm" variant="ghost" icon={Plus} onClick={() => set({ questions: [...form.questions, { question: '', exampleAnswer: '' }] })}>
          Add a question
        </Button>
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="text-xs font-medium">Terms</legend>
        {form.terms.map((t, i) => (
          <div key={i} className="grid gap-1.5 sm:grid-cols-[1fr_2fr_auto]">
            <Input aria-label={`Term ${i + 1}`} value={t.label} onChange={(e) => set({ terms: form.terms.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} />
            <Input aria-label={`Definition ${i + 1}`} placeholder="Definition" value={t.definition} onChange={(e) => set({ terms: form.terms.map((x, j) => (j === i ? { ...x, definition: e.target.value } : x)) })} />
            <Button type="button" size="sm" variant="ghost" onClick={() => set({ terms: form.terms.filter((_, j) => j !== i) })}>
              Remove
            </Button>
          </div>
        ))}
        {!form.terms.length && <p className="text-xs text-muted">No terms.</p>}
      </fieldset>
    </div>
  );
}
