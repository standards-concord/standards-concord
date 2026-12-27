# W3C-style minutes

Many standards groups minute their calls the W3C way: a scribe types into an IRC channel, Zakim keeps the queue and the
attendance, RRSAgent keeps the log, and scribe.perl turns the log into an HTML minutes page. Concord reads those minutes
as the scribe wrote them. What the scribe marked is kept exactly, without AI; the AI then looks only for what was said
but never marked.

## Adding them

On an ontology's **Meetings** page, **Add meeting**, **Upload a transcript or minutes**:

- **From a file**: an IRC log (`-irc.txt`, mIRC, irssi, Bip, Quassel, IRCCloud), scribe.perl's text, or the minutes page itself (`.html`).
- **Paste text**: the same, pasted.
- **From a link**: the address of the minutes or the IRC log. Concord fetches it only from `www.w3.org` (and `w3.org`), `w3id.org`, `raw.githubusercontent.com`, `github.com/<owner>/<repo>/blob/…` (read as the raw file) and `*.github.io`. Anything else is refused: paste the text instead. Redirects are followed four times at most, each to an address on the same list. Pages over 2 MB are refused. Each person may add 20 an hour this way, and 60 an hour may come from one address.

Leave the title and date empty and Concord takes them from the minutes (`Meeting:` and `Date:`, the page's heading, or the date in the address).

Minutes that don't follow the W3C conventions (no `Topic:`, `RESOLVED:`, `ACTION:` or `present+` lines, and not an IRC log) are read as ordinary minutes, as before.

## What is read

| Written | Kept as |
| --- | --- |
| `Meeting:`, `Date:` | the meeting's title and day |
| `Chair:`, `Scribe:` / `ScribeNick:` / `scribe+`, `Present:` / `present+` / `present-`, `Regrets:` / `regrets+` | who chaired, scribed, came and sent regrets |
| `Agenda:`, `Previous meeting:`, the persistent address of the minutes, RRSAgent's minutes address | links on the meeting page |
| `Repo:` / `Repository:` | the GitHub repositories the minutes discuss, so `#12` means an issue there |
| `Topic:`, `Subtopic:`, Zakim's "agendum N -- … -- taken up" | topics |
| `RESOLVED:` / `RESOLUTION:` | decisions |
| `ACTION:`, `action nick: …`, `ACTION: … - Name` (with `- due …` or "by Friday") | actions, with who and by when |
| `Issue:` | issues raised |
| `PROPOSED:` / `PROPOSAL:` | proposals (not decisions) |
| gb / ghurlbot lines naming an issue | links to that issue under the current topic |
| `s/old/new/`, `s/old/new/g`, `i/before/insert/`, `v/…/` | the corrections applied, as scribe.perl does |
| `Name: text`, `... continued` | what each person said |

Left out: the bots' own lines (except Zakim's `Meeting:` and `Date:` and agendabot's `agenda:`), joins and parts, queue commands (`q+`, `ack nick`), `/me` lines, and "+1" from anyone but the scribe. `action … to …` without a colon counts only from the scribe. A ` - Name` at the end of an action is its owner only when that person is listed as present.

At most 20,000 lines of 4,000 characters, 500 names in a list and 500 corrections are read, so very large or hostile input can't hold up the server.

## On the meeting page

- **From the minutes**: chair, scribe, who came and who sent regrets, links to the published minutes, agenda and previous meeting, and the topics with their issues. Whoever added the minutes, and the ontology's owners, stewards and editors, can change the link to the published minutes.
- **Decisions** and **Actions**: those in the minutes first, marked **In the minutes**, then "Concord also found these", each with **Copy as minutes line** (`RESOLVED: …` or `ACTION: Name to …`).
- **Issues discussed**: each GitHub issue the minutes linked, with a comment to copy into it (Markdown, linking to the minutes, with what was resolved and actioned under that topic) and a `Note owner/repo#N: …` line for W3C's gb bot to post from IRC. Nothing is posted by Concord.
- **Transcript**: marked lines carry a badge (Topic, Decision, Action, Issue, Proposal, Issue link).

## Listening to the IRC channel

Concord can follow a call in the group's IRC channel as it happens, and keep the minutes from it.

- **Setting the channel.** An owner or steward sets the group's channel (such as `#dpvcg`), once, in **Add meeting → Listen to the IRC channel**. It is kept for the group's next calls.
- **Starting.** An owner, steward or editor chooses **Start listening**. Concord joins the channel as `concord` and says one line: who it is, that it only listens, and how to make it leave. It writes nothing else there: not the minutes, not summaries, nothing it heard. One call per group listens at a time.
- **During the call.** What is said shows on the call's page as it is said. The minutes (what the scribe marked, and what nobody marked) are worked out when the call ends, so that the scribe's corrections can change any line.
- **Stopping.** It leaves when someone who runs calls chooses **Stop listening**, when **anyone in the channel** says `concord, bye` (or leave, stop, quit), when it is removed from the channel, when the channel has been quiet for 20 minutes, or after four hours. The page says why it left.
- **Afterwards.** The whole log is read again as one IRC log, with the scribe's `s/old/new/` corrections applied, and the call is written up as for minutes added any other way: what the scribe marked first, then what Concord found that nobody marked. The raw log is then dropped: the call's transcript is the record, so a line removed from it stays removed. A call can't be written up by hand while Concord is still listening.

Where the connection runs:

- In a long-running Concord server (Docker, your own machine), inside the server.
- On Vercel, a function can't hold a connection open, so Concord starts a [Vercel Sandbox](https://vercel.com/docs/sandbox) for the call, which runs the relay (`apps/server/src/irc/relay.mjs`) and reports to Concord every two seconds. The sandbox may reach only the IRC server and Concord. It signs in with the deployment's own token, so there is no key to set. A sandbox lasts at most 45 minutes on Vercel's free plan, so for a longer call a second one joins as `concord_` before the first leaves, then takes the nick `concord`: the channel sees one join, one quit and one nick change, and no line is lost or kept twice. If someone else holds the nick, Concord stays `concord_`, asks for the nick back three times at most, a minute apart, and keeps that person's lines like anyone's. A sandbox isn't kept after the call, and is stopped when the call ends. Over plain `irc://` a sandbox can reach the IRC server only by its address (its allow-list matches names by TLS), so use `ircs://` with a server name.

It is **off** unless the operator switches it on (`IRC_LISTEN`), and on the hosted site it stays off until W3C's systems team has agreed to a bot connecting to `irc.w3.org`.

## Not yet

- Scribing: writing the minutes into the channel.
- Posting the comments to GitHub, finding the minutes after a call, or carrying actions to the next agenda.

## Settings

- `MINUTES_IMPORT_ORIGINS`: more addresses to fetch minutes from, comma-separated https origins, with a port if needed (for example a group's own site).
- `IRC_LISTEN`: `on` lets owners, stewards and editors have Concord listen to the group's IRC channel. Off by default.
- `IRC_SERVER`: the one IRC server Concord connects to, `ircs://host:port` (TLS) or `irc://host:port`. Default `ircs://irc.w3.org:6697`.
- `IRC_RELAY`: `in-process` (the default for a long-running server) or `vercel-sandbox` (the default on Vercel). Anything else stops the server at start-up.
- `IRC_SANDBOX_MAX_MINUTES`: how long one sandbox may run, Vercel's limit for the plan. Default 45. A longer call hands over before it.
- `IRC_RELAY_MAX_MINUTES`: optional; hand an in-process connection over to a fresh one this often. Unset: never.
- `IRC_NICK`: the nick Concord uses. Default `concord`. Up to 29 characters, since a handover adds `_`. People can always say `concord, bye`, whatever it is.
- `MINUTES_IMPORT_TEST_ORIGIN`: one `http://localhost:<port>` (or `127.0.0.1`) origin, allowed over plain HTTP, for tests only. It is ignored when `NODE_ENV` is `production`.

The reader is `apps/server/src/services/w3cMinutes.ts`, the fetching `apps/server/src/services/minutesImport.ts`, the listening `apps/server/src/services/ircListen.ts` and `apps/server/src/irc/relay.mjs`.
