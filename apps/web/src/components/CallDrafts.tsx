import { useId, useState } from "react";
import { Link } from "react-router";
import { callDraftRunning, type CallDraft, type Meeting } from "@concord/shared";
import { FilePlus2, GitPullRequestArrow } from "lucide-react";
import { api } from "../api";
import { useAction } from "../lib/hooks";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  InlineError,
  Input,
  Spinner,
  Textarea,
} from "./ui";

const fmtT = (t?: number) =>
  t === undefined
    ? ""
    : `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/**
 * Changes drafted from inside a call (docs/call-drafts.md): anyone who can see the call asks for one here, or says
 * “Concord, propose that…” in the call; a facilitator opens a draft as a change request.
 */
export function CallDraftsCard({
  m,
  ontologyId,
  mayOpen,
  onChange,
}: {
  m: Meeting;
  ontologyId: string;
  mayOpen: boolean;
  onChange: (m: Meeting) => void;
}) {
  const [ask, setAsk] = useState("");
  const askId = useId();
  const request = useAction(async () => {
    onChange(await api.requestCallDraft(m.id, ask.trim()));
    setAsk("");
  });
  const drafts = [...(m.callDrafts ?? [])].reverse();
  return (
    <Card as="section" labelledBy={`${askId}-title`}>
      <CardHeader
        icon={FilePlus2}
        title={<span id={`${askId}-title`}>Changes drafted in the call</span>}
        subtitle="Say “Concord, propose that…” in the call, or ask here. Concord drafts the edits; a facilitator opens a draft as a change request."
      />
      <form
        className="space-y-2 border-b border-line px-5 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          void request.run();
        }}
      >
        <label htmlFor={askId} className="block text-sm font-medium">
          Ask Concord to draft a change
        </label>
        <Textarea
          id={askId}
          value={ask}
          onChange={(e) => setAsk(e.target.value)}
          placeholder="For example: add a class Shift as a subclass of Session"
          maxLength={1000}
          className="min-h-16"
        />
        <Button
          type="submit"
          size="sm"
          variant="secondary"
          icon={FilePlus2}
          loading={request.pending}
          disabled={ask.trim().length < 3}
        >
          Draft it
        </Button>
        <InlineError error={request.error} />
      </form>
      <ul className="divide-y divide-line" aria-label="Drafted changes">
        {drafts.map((d) => (
          <DraftItem
            key={d.id}
            m={m}
            d={d}
            ontologyId={ontologyId}
            mayOpen={mayOpen}
            onChange={onChange}
          />
        ))}
        {!drafts.length && (
          <li className="px-5 py-4 text-sm text-muted">
            No changes drafted yet.
          </li>
        )}
      </ul>
    </Card>
  );
}

function DraftItem({
  m,
  d,
  ontologyId,
  mayOpen,
  onChange,
}: {
  m: Meeting;
  d: CallDraft;
  ontologyId: string;
  mayOpen: boolean;
  onChange: (m: Meeting) => void;
}) {
  const [instruction, setInstruction] = useState("");
  const reviseId = useId();
  const revise = useAction(async () => {
    onChange(await api.reviseCallDraft(m.id, d.id, instruction.trim()));
    setInstruction("");
  });
  const open = useAction(async () =>
    onChange((await api.openCallDraft(m.id, d.id)).meeting),
  );
  const name = d.title || d.request;
  return (
    <li
      className="space-y-2 px-5 py-3 text-sm"
      data-testid="call-draft"
      aria-label={`Draft: ${name}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 flex-1 font-medium">{name}</p>
        <DraftState d={d} ontologyId={ontologyId} />
      </div>
      <p className="text-xs text-subtle">
        Asked by {d.askedBy}
        {d.t !== undefined && <> at {fmtT(d.t)}</>}: “{d.request}”
      </p>
      {d.summary && <p className="text-muted">{d.summary}</p>}
      {!!d.edits?.length && (
        <ul className="list-disc space-y-0.5 pl-5" aria-label="Edits">
          {d.edits.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      )}
      {d.status === "ready" && !d.edits?.length && (
        <p className="text-muted">
          Concord couldn’t work out any edits from this. Ask for a change to it,
          or open it and let an editor draft them.
        </p>
      )}
      {!!d.warnings?.length && (
        <ul className="space-y-0.5 text-xs text-warn">
          {d.warnings.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}
      {!!d.revisions.length && (
        <ul
          className="space-y-0.5 text-xs text-subtle"
          aria-label="Changes asked for"
        >
          {d.revisions.map((r, i) => (
            <li key={i}>
              {r.by} asked: “{r.text}”
            </li>
          ))}
        </ul>
      )}
      {d.error && <p className="text-xs text-danger">{d.error}</p>}
      {d.status === "drafting" && !callDraftRunning(d) && (
        <p className="text-xs text-danger">
          Concord stopped drafting this. Ask for a change to it to try again.
        </p>
      )}
      {d.status !== "opened" && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void revise.run();
          }}
        >
          <label htmlFor={reviseId} className="sr-only">
            Ask for a change to “{name}”
          </label>
          <Input
            id={reviseId}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="Ask for a change to this draft"
            maxLength={1000}
            className="min-w-0 flex-1"
          />
          <Button
            type="submit"
            size="sm"
            variant="ghost"
            loading={revise.pending}
            disabled={instruction.trim().length < 3}
          >
            Revise
          </Button>
        </form>
      )}
      {mayOpen && d.status === "ready" && (
        <div className="space-y-1">
          <Button
            size="sm"
            variant="primary"
            icon={GitPullRequestArrow}
            loading={open.pending}
            onClick={() => void open.run()}
          >
            Open change request
          </Button>
          <p className="text-xs text-muted">
            Change requests are public: it says who asked for it in the call, in
            their words. From then on it follows the usual review.
          </p>
        </div>
      )}
      <InlineError error={revise.error || open.error} />
    </li>
  );
}

function DraftState({ d, ontologyId }: { d: CallDraft; ontologyId: string }) {
  if (d.status === "drafting" && !callDraftRunning(d))
    return <Badge tone="danger">Drafting stopped</Badge>;
  if (d.status === "drafting")
    return (
      <Badge tone="outline">
        <Spinner className="size-3" /> Drafting…
      </Badge>
    );
  if (d.status === "failed") return <Badge tone="danger">Couldn’t draft</Badge>;
  if (d.status === "opened" && d.changeRequest)
    return (
      <Link
        to={`/o/${ontologyId}/changes/${d.changeRequest.id}`}
        className="text-sm text-accent hover:underline"
      >
        Change request #{d.changeRequest.number}
      </Link>
    );
  return <Badge tone="warn">Waiting for a facilitator to open it</Badge>;
}
