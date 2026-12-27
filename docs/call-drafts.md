# Changes drafted in a call

People in a call can ask Concord to draft a change to the ontology while they talk, see it on the call board, have it revised, and have a facilitator open it as a change request. This is step 3 of the in-call design (see [call-board.md](call-board.md) for the board and its screen share).

## Asking for a draft

- **Out loud,** in a call Concord's bot is in: "Concord, propose that we add a Purpose class under Processing". The ask must start with Concord's name, then *propose*, *draft* or *suggest* (with or without *please*, *can you* or *could you*). The rest of the line is the request.
- **Typed,** on the call's page, in **Ask Concord to draft a change**. Anyone in the ontology's working group, or who runs or started the call, can ask; the draft says who asked.

Concord drafts it the same way it drafts any change from a sentence, with the AI if it is available and the offline assistant otherwise. The draft shows:

- on the call's page, under **Changes drafted in the call**, with who asked, when in the call, the edits and any warnings;
- on the call board (and so in the bot's shared screen), as **Draft change**, with its title, up to three edits and whether it is waiting for a facilitator;
- in the call's chat, as one short line with a link to the call's page, when the call has chat posting on.

## Revising it

"Concord, make the definition shorter" (or *change*, *rename*, *reword*, *remove*, *also…*) revises the newest draft that hasn't been opened yet. Each draft also has its own **Revise** box on the call's page. Concord redrafts from the first ask plus every change asked for since, in order, and the draft lists who asked for what. When the AI isn't available, the offline assistant keeps the edits it already had and adds what it understood of the new ask, and says so in a warning.

A draft that has been opened as a change request can't be revised; change the change request instead.

## Opening it as a change request

Nothing said in a call opens a change request. A facilitator (the ontology's owners, stewards and editors, as for running calls) presses **Open change request** on the call's page. The change request says it was drafted by Concord in the call, who asked for it and what they asked, in their words, and who opened it. It then follows the ontology's usual review. Pressing it twice, or two facilitators at once, still opens only one.

Change requests are public in the ontology, so the button says so: the asker's words go into it.

## Limits

- At most 20 drafts per call. After that, typed asks are refused and spoken ones are ignored.
- Drafts nobody opens stay on the call's page after the call, so they can be opened later.
- The call board shows only the newest draft, and never the raw edits data.
- Drafting costs the same as drafting any change from a sentence, and counts against the same AI budget.

## For developers

`apps/server/src/services/callDrafts.ts` holds it. Live transcript lines reach it from `onLiveLine` in `meetings.ts`. The routes are `POST /api/meetings/:id/call-drafts` (`{request}`), `…/call-drafts/:draftId/revise` (`{instruction}`) and `…/call-drafts/:draftId/open`. Tests: `apps/server/test/callDrafts.test.ts` (spoken asks, revisions, roles, double opens) and `e2e/call-drafts.spec.ts`.
