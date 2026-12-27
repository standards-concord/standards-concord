# Changes drafted in a call

People in a call can ask Concord to draft a change to the ontology while they talk, see it on the call board, have it revised, and have a facilitator open it as a change request. This is step 3 of the in-call design (see [call-board.md](call-board.md) for the board and its screen share).

## Asking for a draft

- **Out loud,** in a call Concord's bot is in: "Concord, propose that we add a Purpose class under Processing". The sentence must start with Concord's name (after at most a word like *hey* or *OK*, and with or without *please*, *can you* or *could you*), then either *propose*, *draft* or *suggest* followed by *that*, *to*, *we*, *a* or *adding…*, or *add*, *create*, *introduce* or *define* followed by *a*, *an*, *the* or *new*. So "Concord, add a class called Rota" is an ask, but "the Concord draft looks good" and "does Concord make these public?" are not. An ask after another sentence in the same caption line ("Yeah, I agree. Concord, propose…") is heard; one split over two caption lines isn't.
- **Typed,** on the call's page, in **Ask Concord to draft a change**. Anyone in the ontology's working group, or who runs or started the call, can ask; the draft says who asked.

Concord drafts it the same way it drafts any change from a sentence, with the AI if it is available and the offline assistant otherwise. The draft shows:

- on the call's page, under **Changes drafted in the call**, with who asked, when in the call, the edits and any warnings;
- on the call board (and so in the bot's shared screen), as **Draft change**, with its title, up to three edits and whether it is waiting for a facilitator;
- in the call's chat, while the call is on, as one short line with a link to the call's page, when the call has chat posting on. The board doesn't repeat that line among its points; with a draft showing, it shows one point.

## Revising it

"Concord, make the definition shorter" (or *make it/the…*, *change it/the…*, *revise*, *rename*, *shorten*, *reword*, *drop* or *remove it/the…*, *also add/make/change…*) revises the newest draft that hasn't been opened yet. Each draft also has its own **Revise** box on the call's page. Concord redrafts from the first ask plus every change asked for since, in order, and the draft lists who asked for what. When the AI isn't available, the offline assistant keeps the edits it already had and adds what it understood of the new asks, and says so in a warning.

A draft has one drafting run at a time: asks made while Concord is drafting are listed straight away and taken up by that run when it finishes, so the answer kept always has every ask in it. If a change asked for can't be drafted (the AI failed, say), a draft that was ready stays as it was, without that ask, and says which ask it couldn't take. A run that goes quiet for five minutes (its server went away) counts as stopped: the draft says so, can't be opened, and asking for a change to it starts it again. If the old run does finish later, its answer is ignored.

A draft that has been opened as a change request can't be revised; change the change request instead.

## Opening it as a change request

Nothing said in a call opens a change request. A facilitator (the ontology's owners, stewards and editors, as for running calls) presses **Open change request** on the call's page. The change request says it was drafted by Concord in the call, who asked for it and what they asked, in their words, and who opened it. It then follows the ontology's usual review. Pressing it twice, or two facilitators at once, still opens only one.

Change requests are public in the ontology, so the button says so: the asker's words go into it. A spoken ask is credited to the name the call's captions gave the speaker, which whoever joins the call chooses, and the change request says so.

## Limits

- At most 20 drafts waiting (drafting or ready) per call, and 60 kept in all. Past that, typed asks are refused and spoken ones are ignored. Opening one as a change request makes room.
- At most 10 asks to change one draft, typed or spoken.
- A typed ask that starts a drafting run counts against the asker's drafting allowance, as drafting a change request does, and is refused straight away when it is used up, or while Concord is still working on the last change that person asked for (a draft, or a change request being checked). A typed change to a draft that is already being drafted joins that run and doesn't count again. Spoken asks can't be tied to a signed-in person, so only the limits above cap them.
- Drafts nobody opens stay on the call's page after the call, so they can be opened later. Asked for then, they are drafted but nothing is said in the call.
- Removing or correcting a transcript line after the call removes a draft asked for in it, and an ask to change a draft heard in it (that draft is then drafted again from what is left, when someone asks for a change to it). A draft already opened keeps what its change request quoted.
- The call board shows only the newest draft, and never the raw edits data.
- Drafting costs the same as drafting any change from a sentence, and counts against the same AI budget.

## For developers

`apps/server/src/services/callDrafts.ts` holds it. Live transcript lines reach it from `onLiveLine` in `meetings.ts`. The routes are `POST /api/meetings/:id/call-drafts` (`{request}`), `…/call-drafts/:draftId/revise` (`{instruction}`) and `…/call-drafts/:draftId/open`. Tests: `apps/server/test/callDrafts.test.ts` (spoken asks, revisions, roles, double opens) and `e2e/call-drafts.spec.ts`.
