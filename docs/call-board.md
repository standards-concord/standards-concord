# The call board

The call board is one page that follows a live call, sized to be shared as a screen in the call. Open it from a live call's page with **Open the call board**; it opens in its own tab at `/o/<ontology>/meetings/<meeting>/board`, with none of Concord's header or footer, so it can be shared as it is.

It shows:

- **Now discussing:** the ontology term said most recently in the last six lines (by its name or another name, as whole words, plurals and hyphens too), with its definition. A one-word property name such as "person" is often just an everyday word, so a class, a code or a longer name said nearby wins over it.
- **Just said:** the last three lines heard, with who said them.
- **Points raised:** the co-lead bot's latest gaps and follow-up questions.
- **The mode:** whether the bot's points go only to the facilitator or also into the call's chat.

When the call ends it shows what the call agreed, once the analysis is done. It fits the window and never scrolls, because a shared screen only shows what fits; 1280 × 720 is the size it is designed for.

The board is shown to the same people as the call itself: the ontology's working group, and whoever runs or started the call. Others get "This isn't here, or isn't shared with you", as does a call opened under another ontology's address, and anyone signed out is asked to sign in. If the board loses access during a call, it says so instead of showing the last lines.

For now someone in the call shares the board's tab themselves. The plan is for the bot to share it itself through Recall.ai's Output Media, then to let people propose changes and vote from the call, and later to answer out loud and stop when someone talks over it, with a chat-only mode for groups that don't want it to speak. That design is kept outside the repository for now.
