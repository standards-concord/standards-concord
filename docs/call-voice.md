# Concord speaking in a call

Concord's co-lead bot can answer out loud in a call, and stops as soon as someone talks over it. This is step 5 of the in-call design (see [call-board.md](call-board.md), [call-drafts.md](call-drafts.md) and [call-votes.md](call-votes.md)). Groups that don't want a speaking bot leave it off: the bot then only shares its board and posts in the chat, as before.

## Turning it on

A call's page has a **Speak in the call** switch, under **Share the call board in the call**, for the people who run calls (owners, stewards and editors). Concord speaks through the board it shares, so the board has to be shared first, and turning the board off turns the voice off too. Real calls need an OpenAI key on the server (below); without one the switch says so and stays off. A simulated call always has the stand-in voice (below).

Going quieter is always allowed, from anyone in the call, by saying so at the start of a sentence:

- **“Concord, be quiet”** (or “quiet”, “stop talking”, “that's enough”, “mute”) turns it down one step: first its voice, then its shared board, then its posts in the chat.
- **“Concord, chat only”** turns off its voice and its board at once.

Each time, the chat is told (while posting there is on), and the call's page says who asked. Going louder again takes a facilitator, on the call's page. Talk about Concord (“the Concord board says…”) and Concord's own words in the captions never count.

## When it speaks, and when it stops

- It answers when someone says its name at the start of a sentence (“Concord, what does the ontology say a session is?”) or at the end of a question (“…what do you think, Concord?”), and takes a follow-up question from the same person for 15 seconds after it answered, without its name. Otherwise it listens.
- Answers are one to three sentences. Anything longer it posts in the chat, and says so.
- It looks terms up in the ontology before saying what they mean, and says when one isn't there.
- It can't change the ontology, open change requests or take votes: those stay a signed-in click (“Concord, propose that…” drafts a change on the board; votes are cast on the change request's page).
- **Stopping.** The board watches the call's live captions, which show what someone is saying before they have finished. When anyone's words arrive while Concord is talking, the board silences it at once, tells the model to stop and drop what it hadn't said, and tells it where it was cut off. Acknowledgements (“mm-hm”, “yeah”, “right”) don't stop it; “stop”, “wait”, “hang on”, “sorry” and its name always do. The model also listens for itself (OpenAI's own turn-taking), but that is slower, so the board doesn't wait for it.
- After being cut off it doesn't pick up where it left off: it answers the person who cut in if they were talking to it, and offers to put the rest in the chat.

The board shows what the voice is doing in a **Concord's voice** panel (listening, what it is saying, or who it stopped for), so everyone can see it is listening, and its footer says how to stop it.

## How it works

The voice runs in the call board the bot shares (Recall.ai's Output Media). The bot's browser gives the page the call's sound as its microphone and sends the page's sound into the call as the bot's voice. The page holds a WebRTC link to OpenAI's realtime model, so the sound goes straight between the call, the bot's browser and OpenAI, never through Concord's server. Only the bot's own copy of the board speaks: its address carries `voice=1`, which the copy facilitators open from **See what Concord shares** doesn't.

Concord's server only:

- opens each session: the board sends its WebRTC offer to `POST /api/call-board/:id/voice` (with the call's board key), and the server passes it to OpenAI's `POST /v1/realtime/calls` with its own key and the session's instructions and tools, so the key never reaches a browser;
- answers the tools the model may call (`POST /api/call-board/:id/voice/tool`): **look_up_term** (the ontology's working draft, unless it is held back from anyone signed out, as the board's terms are), **post_in_chat** (at most 20 posts a call) and **go_quiet**;
- counts each session against the voice's own spending limits, and hangs it up when the voice is turned off, the call ends or the session runs out (`DELETE /api/call-board/:id/voice` when the board closes it).

The model is told to answer only when the board asks it to (its own turn detection doesn't start answers), and the board sends it the captions as text with speakers' names, so it knows who asked what.

### The stand-in voice

A simulated call has no sound, so its board uses a stand-in that follows the same rules: when someone addresses Concord it asks the server what to say (`POST /api/call-board/:id/voice/reply`: what the ontology says about a term the line names, or that it is only a stand-in), shows it on the board for as long as saying it would take, and stops when someone talks over it. That is what the browser tests drive.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `OPENAI_API_KEY` | unset | Turns on the voice for real calls. |
| `VOICE_MODEL` | `gpt-realtime` | The realtime model, such as `gpt-realtime` or `gpt-live-1.2`. |
| `VOICE_NAME` | `marin` | OpenAI's voice. |
| `VOICE_SESSION_MINUTES` | 15 | How long one session lasts; the board opens a new one as it runs out. |
| `VOICE_USD_PER_MINUTE` | 0.30 | What a minute is taken to cost: deliberately high, so the limits err low. |
| `VOICE_DAILY_BUDGET_USD` / `VOICE_MONTHLY_BUDGET_USD` | 5 / 20 | The most the voice may spend per UTC day and month. 0 turns it off. |

Each session reserves its whole length's cost when it opens and is settled to the time it was actually open when it ends; one nobody ends stays counted in full, which errs on the side of spending less. Past a limit the board says the voice couldn't start and Concord keeps to the chat. OpenAI's own project spending limit stays the hard stop.

## Not yet checked in a real call

The design's biggest unknowns need a test call with a Recall.ai bot before groups use the voice:

- whether Output Media sends the page's sound as the bot's voice when the board is shared as a screen (Recall.ai's voice examples show the page as the bot's camera);
- the live captions feed (`wss://meeting-data.bot.recall.ai/api/v1/transcript`, as Recall.ai's examples read it) and its message shape;
- whether the bot hears its own voice in the call's sound (which could make the model stop itself);
- how quickly it stops, and how often it talks over someone, with several people talking;
- OpenAI's hang-up address for a session, and the GA realtime events the board listens for.

These came from Recall.ai's and OpenAI's example code; their documentation sites couldn't be reached when this was built.

## Not yet

- **May raise points**: speaking unprompted into a pause. For now it only answers.
- Choosing a group's default mode in its governance settings. Facilitators switch it per call.
- A spoken “Concord, call a vote on this”.

## For developers

Server: `apps/server/src/services/callVoice.ts` (sessions, tools, the stand-in, and “be quiet”), with spending in `apps/server/src/llm/budget.ts` (`VOICE_SPEND`). Board: `apps/web/src/lib/callVoice.ts` (the WebRTC link, the stand-in and the captions) and `apps/web/src/lib/voiceFloor.ts` (when to speak and when to stop). Tests: `apps/server/test/callVoice.test.ts`, `apps/web/src/lib/voiceFloor.test.ts` and `e2e/call-voice.spec.ts`. A simulated call can be given its own lines (`lines` on `POST /api/ontologies/:id/meetings/simulate`, at most 40), which the browser test uses to speak to Concord.
