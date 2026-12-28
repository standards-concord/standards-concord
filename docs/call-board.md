# The call board

The call board is one page that follows a live call, sized to be shared as a screen in the call. Open it from a live call's page with **Open the call board**; it opens in its own tab at `/o/<ontology>/meetings/<meeting>/board`, with none of Concord's header or footer, so it can be shared as it is.

It shows:

- **Now discussing:** the ontology term said most recently in the last six lines (by its name or another name, as whole words, plurals and hyphens too), with its definition. A one-word property name such as "person" is often just an everyday word, so a class, a code or a longer name said nearby wins over it.
- **Just said:** the last three lines heard, with who said them.
- **Points raised:** the co-lead bot's latest gaps and follow-up questions.
- **The mode:** whether the bot's points go only to the facilitator or also into the call's chat.

When the call ends it shows what the call agreed, once the analysis is done. It fits the window and never scrolls, because a shared screen only shows what fits; 1280 × 720 is the size it is designed for.

The board is shown to the same people as the call itself: the ontology's working group, and whoever runs or started the call. Others get "This isn't here, or isn't shared with you", as does a call opened under another ontology's address, and anyone signed out is asked to sign in. If the board loses access during a call, it says so instead of showing the last lines.

## Concord sharing the board in the call

A call's page has a **Share the call board in the call** switch, for the people who run calls (owners, stewards and editors), before or during the call. With it on, the co-lead bot shows the board as its screen through Recall.ai's Output Media, so nobody has to share a tab. Switched on before the call, the booking asks the bot to share it from the moment it joins; switched during the call, Concord starts or stops the bot's screen share (and says on the call's page if that failed, retrying as the call goes on). While it is sharing, **See what Concord shares** opens the same page the call sees. Calls that arrive by invite share the board when `MEET_BOT_SHARE_BOARD=true`.

The bot's browser isn't signed in, so it opens `/call-board#meeting=<id>&key=<key>`. The key is made for that one call and kept on the server; it sits in the address's `#fragment`, which browsers never send to a server, and the page sends it only in an `X-Board-Key` header. It opens only that call's board, read-only, and only while the call's bot is in the call or booked to join it; once the bot has gone it opens nothing (the key is forgotten), and the page says the board has finished. The shared board gets only what it shows: the call's title and status, the transcript, the bot's points and the summary, never the Meet link, calendar details, bot ids or who did what.

Recall.ai suggests a bigger bot for bots that show a web page. Set `RECALL_BOT_VARIANT` (for example `web_4_core`) to book one for Google Meet; it costs more per hour. Recall.ai's documentation was out of reach when this was built, so check the screen share and the variant in a first real call.

Changes asked for in the call show on the board as **Draft change** while it is on: see [call-drafts.md](call-drafts.md).

A change request put to the call for a vote shows as **Vote**, in the draft's place: see [call-votes.md](call-votes.md). When Concord speaks in the call, a **Concord's voice** panel shows what it is doing and takes one point's room: see [call-voice.md](call-voice.md).

Still to come: answering out loud and stopping when someone talks over it, with a chat-only mode for groups that don't want it to speak.
