# Concord speaking in a call

Concord's co-lead bot can answer out loud in a call, and is built to stop as soon as someone talks over it. It is a trial: it has been tested with a simulated call's stand-in voice, but not yet in a real call (see the end of this page). This is step 5 of the in-call design (see [call-board.md](call-board.md), [call-drafts.md](call-drafts.md) and [call-votes.md](call-votes.md)). Groups that don't want a speaking bot leave it off: the bot then only shares its board and posts in the chat, as before.

## Turning it on

A call's page has a **Speak in the call** switch, under **Share the call board in the call**, for the people who run calls (owners, stewards and editors). Concord speaks through the board it shares, so the board has to be shared first, and turning the board off turns the voice off too. Real calls need the voice turned on for the server, with `VOICE_ENABLED=true` and an OpenAI key (below); without both the switch says so and stays off. The key alone isn't enough, because `OPENAI_API_KEY` is also the speech-to-text key. A simulated call always has the stand-in voice (below).

Going quieter is always allowed, from anyone in the call, by saying so at the start of a sentence:

- **“Concord, be quiet”** (or “quiet”, “stop talking”, “that's enough”, “mute”) turns it down one step: first its voice, then its shared board, then its posts in the chat. The ask has to end there (“Concord, quiet please.”), so “Concord, quiet period is next” doesn't count. A second ask within 20 seconds of the voice going quiet is taken as the same one, because the model and the transcript can both hear a single “be quiet”.
- **“Concord, chat only”** turns off its voice and its board at once.

Each time, the chat is told (while posting there is on), and the call's page says who asked. Going louder again takes a facilitator, on the call's page. Talk about Concord (“the Concord board says…”) and Concord's own words in the captions never count. Concord doesn't answer an ask to be quiet.

## When it speaks, and when it stops

- It answers when someone says its name at the start of a sentence, followed by a comma or straight into a question or request (“Concord, what does the ontology say a session is?”, “Concord what is a session”), or after a comma at the end (“…what do you think, Concord?”). Talk about it (“Concord is down again”, “let's put that in Concord”) isn't said to it. It takes a follow-up question from the same person for 15 seconds after it answered, without its name. Otherwise it listens.
- Answers are one to three sentences. Anything longer it posts in the chat, and says so.
- It looks terms up in the ontology before saying what they mean, and says when one isn't there.
- It can't change the ontology, open change requests or take votes: those stay a signed-in click (“Concord, propose that…” drafts a change on the board; votes are cast on the change request's page).
- **Stopping.** Two things stop it. OpenAI's own turn-taking stops it as soon as it hears anyone speak (`interrupt_response`), including a short “mm-hm”: that is the quickest stop, and it errs on the side of giving way. The board also watches the call's live captions: when anyone's words arrive while Concord is talking, it silences it at once, tells the model to stop and drop what it hadn't said, and tells it where it was cut off. On the board's side, acknowledgements (“mm-hm”, “yeah”, “right”) don't stop it; “stop”, “wait”, “hang on”, “sorry” and its name always do. How quickly the captions arrive depends on Recall.ai: the bot asks for final transcript lines, which come a second or more after someone stops, so in a real call OpenAI's stop is likely to come first.
- A tool answer that arrives after it was stopped doesn't start it speaking again; it waits to be asked.
- After being cut off it doesn't pick up where it left off: it answers the person who cut in if they were talking to it, and offers to put the rest in the chat.

The board shows what the voice is doing in a **Concord's voice** panel (listening, what it is saying, or who it stopped for), so everyone can see it is listening, and its footer says how to stop it.

## How it works

The voice runs in the call board the bot shares (Recall.ai's Output Media). The bot's browser gives the page the call's sound as its microphone and sends the page's sound into the call as the bot's voice. The page holds a WebRTC link to OpenAI's realtime model, so the sound goes straight between the call, the bot's browser and OpenAI, never through Concord's server. Only the bot's own copy of the board speaks: its address carries the call's voice key (`voice=…`), a second secret that the voice's routes ask for (`X-Voice-Key`). The copy facilitators open from **See what Concord shares** has only the board key, so it can't start a voice, speak as Concord or post as it. (A simulated call has no bot, so its facilitators get the bot's copy too: its stand-in voice costs nothing.)

Concord's server only:

- opens each session: the board sends its WebRTC offer to `POST /api/call-board/:id/voice` (with the call's board key and voice key), and the server passes it to OpenAI's `POST /v1/realtime/calls` with its own key and the session's instructions and tools, so the key never reaches a browser;
- answers the tools the model may call (`POST /api/call-board/:id/voice/tool`): **look_up_term** (the ontology's working draft, unless it is held back from anyone signed out, as the board's terms are), **post_in_chat** (at most 20 posts a call) and **go_quiet**;
- counts each session against the voice's own spending limits, and hangs it up when the voice is turned off, the call ends or the session runs out (`DELETE /api/call-board/:id/voice` when the board closes it). A session past its time is ended when the board next asks for updates (every few seconds), even if nobody speaks. If two sessions start at once, the one stored second ends the other.

The board opens a new session 20 seconds before one runs out, or, if Concord is mid-sentence, as soon as it finishes. If the link to OpenAI drops, the board says so and reconnects after 5 seconds.

The model is told to answer only when the board asks it to (its own turn detection doesn't start answers), and the board sends it the captions as text with speakers' names, so it knows who asked what.

### The stand-in voice

A simulated call has no sound, so its board uses a stand-in that follows the same rules: when someone addresses Concord it asks the server what to say (`POST /api/call-board/:id/voice/reply`: what the ontology says about a term the line names, or that it is only a stand-in), shows it on the board for as long as saying it would take, and stops when someone talks over it. That is what the browser tests drive.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `VOICE_ENABLED` | unset | `true` turns on the voice for real calls, with the key below. |
| `OPENAI_API_KEY` | unset | Concord's OpenAI key (also used for speech-to-text). |
| `VOICE_MODEL` | `gpt-realtime` | The realtime model, such as `gpt-realtime` or `gpt-live-1.2`. Check that it is still offered: some sources say OpenAI retires `gpt-realtime` in January 2027. |
| `VOICE_NAME` | `marin` | OpenAI's voice. |
| `VOICE_SESSION_MINUTES` | 10 | How long one session lasts; the board opens a new one as it runs out. |
| `VOICE_USD_PER_MINUTE` | 0.15 | What a minute is taken to cost. OpenAI charges by the token, and estimates for `gpt-realtime` run from about $0.06 to $0.11 a minute, so this errs high and the limits err low. |
| `VOICE_DAILY_BUDGET_USD` / `VOICE_MONTHLY_BUDGET_USD` | 10 / 40 | The most the voice may spend per UTC day and month. 0 turns it off. At the default rate that is about an hour a day and four and a half hours a month. |

Each session reserves its whole length's cost when it opens and is settled to the time it was actually open when it ends; one nobody ends stays counted in full, which errs on the side of spending less. With the defaults, a session reserves $1.50, so an hour's call fits within a day's limit. Past a limit the board says the voice couldn't start and Concord keeps to the chat. OpenAI's own project spending limit stays the hard stop.

## Not yet checked in a real call

The design's biggest unknowns need a test call with a Recall.ai bot before groups use the voice:

- whether Output Media sends the page's sound as the bot's voice when the board is shared as a screen (Recall.ai's voice examples show the page as the bot's camera);
- the live captions feed (`wss://meeting-data.bot.recall.ai/api/v1/transcript`, as Recall.ai's examples read it) and its message shape;
- whether the bot hears its own voice in the call's sound (which could make the model stop itself);
- how quickly it stops, and how often it talks over someone, with several people talking;
- OpenAI's hang-up address for a session (the realtime events the board listens for match OpenAI's published SDK types);
- whether the captions feed sends words before someone has finished (the bot asks for final lines only), and whether a caption without `is_final` is final, as the board assumes;
- whether OpenAI's own stop on any speech makes Concord give way too often (to every “mm-hm”) in a real call;
- the realtime models' real cost a minute, and whether a ChatGPT plan's API credit covers them.

These came from Recall.ai's and OpenAI's example code; their documentation sites couldn't be reached when this was built.

## Not yet

- **May raise points**: speaking unprompted into a pause. For now it only answers.
- Choosing a group's default mode in its governance settings. Facilitators switch it per call.
- A spoken “Concord, call a vote on this”.
- Spoken asks to be quiet aren't yet written to the call's activity log (the call's page shows the last one).

## For developers

Server: `apps/server/src/services/callVoice.ts` (sessions, tools, the stand-in, and “be quiet”), with spending in `apps/server/src/llm/budget.ts` (`VOICE_SPEND`). Board: `apps/web/src/lib/callVoice.ts` (the WebRTC link, the stand-in and the captions) and `apps/web/src/lib/voiceFloor.ts` (when to speak and when to stop). Tests: `apps/server/test/callVoice.test.ts`, `apps/web/src/lib/voiceFloor.test.ts` and `e2e/call-voice.spec.ts`. A simulated call can be given its own lines (`lines` on `POST /api/ontologies/:id/meetings/simulate`, at most 40), which the browser test uses to speak to Concord.
