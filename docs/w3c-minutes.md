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
- **Issues discussed**: each GitHub issue the minutes linked, with a comment to copy into it (Markdown, linking to the minutes, with what was resolved and actioned under that topic) and a `Note owner/repo#N: …` line for W3C's gb bot to post from IRC. A comment that was posted shows its link, for everyone in the group.
- **Post comments on GitHub**: for owners, stewards and editors, where the server has it switched on (see below).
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

**Each group's channel must also be allowed by a Concord administrator** (someone in `ADMIN_WEBIDS`), so that the channel's operators can be asked first. An administrator chooses **Allow Concord in #channel** on the group's Meetings page (or ticks it in the Listen dialog); until then Concord refuses to join, and changing the group's channel needs allowing again. **No longer allow** makes a Concord that is there for the group leave. `IRC_CHANNEL_APPROVAL=none` drops this, for a private IRC server. Concord is in a channel for one call at a time across the whole server, whichever group asks.

### Reading the channel during a call Concord's bot is in

When Concord's bot is in the group's call (or in a simulated call), whoever runs the call can also choose **Read #channel** on the call's page. Concord joins the channel in the same way and says the same one line (each time it joins), and only listens.

- **During the call.** What is typed in the channel shows with what is said, marked **in #channel**. It is not taken for speech: it doesn't keep a calendar call going once nobody speaks, doesn't bring the co-lead's prompts forward, and Concord's voice never answers it. The channel going quiet is no reason to leave, since the call goes on.
- **Leaving** (**Stop reading #channel**, `concord, bye`, being removed, or the connection lost) doesn't end the call. It can read the channel again; what it heard before is kept.
- **When the call ends,** before it is analysed, Concord leaves the channel and merges the two: the channel's whole log is read as one IRC log, with corrections applied, and each line read goes into the transcript after the spoken lines that came before it was typed. The minutes are what the channel marked (Topic, RESOLVED, ACTION, issues), pointing at their own lines, so the analysis looks only for what nobody marked.

## Posting the comments

Concord can post each issue's comment itself, through a GitHub App of its own, **Concord minutes**, which may touch issues and nothing else (Issues: read and write; Metadata: read). Nothing is posted until a person presses **Post** for that text.

- **Connecting a repository.** An owner or steward types the repository (`owner/name`) under **Post comments on GitHub** on a meeting page and presses **Connect on GitHub**. If the App isn't installed there, GitHub's install page opens (an organisation's owner may have to approve it); if it is, GitHub only asks who they are. Concord then checks that the installation may write to issues and that **their own GitHub account can triage or push** to that repository, and keeps the repository's and installation's ids (never a token). Up to 10 repositories per ontology. **Disconnect** (owners and stewards) removes it from Concord and leaves the App installed. When connecting doesn't work, the page says why (not installed, no issues permission, can't see or can't triage the repository, an organisation's approval needed, signed in as someone else).
- **Preparing.** Once the call is over, **Prepare comments** drafts one per issue: what the minutes marked under that issue's topic (as in the comment to copy), and a short **summary of the discussion** written by AI from the unmarked lines under that topic (up to 200), headed "(drafted by AI)". The summary can be edited, or taken out with **Take out the AI summary** (once it has been edited, it is taken out by hand). If the model gives no answer, the comment has only what the minutes marked, and says so. Ten prepares per meeting per hour.
- **Checking and posting.** Each comment can be edited (4000 characters at most) and saved; an empty text goes back to the minutes. **Post on GitHub** shows the exact text and what Concord adds to it, and posts it once confirmed; **Post all (N)** does the same for every comment that is ready, after one confirmation, and stops at the first that doesn't go. The server posts only the text the person was shown: if the minutes changed in between, it refuses and the page shows the new text. The posted comment ends with who approved it, a link back to the meeting in Concord, and a hidden mark (`<!-- concord-minutes MEETING -->`). Wherever an AI summary went into it, it says so: the heading becomes "drafted by AI, checked by NAME", or, if the heading was edited away, a line says part of it was drafted by AI. A comment that hasn't been edited follows the minutes until it is posted. Pull requests and locked issues are refused before anything is sent.
- **Limits.** At most 30 comments (and updates) an hour per repository, one a second. If GitHub asks Concord to slow down, the comment is not posted (and says so), and nothing more goes to that repository until GitHub said to come back.
- **When GitHub doesn't answer.** Concord records that it is posting before it asks GitHub. If GitHub refuses (for example the issue is gone), the comment says why and can be posted again. If there is no answer, GitHub fails, or the server stops mid-post, the comment is **May be posted**: Concord never posts it again by itself. **Look for it on GitHub** lists the App's comments on that issue with this meeting's mark, from just before the post (up to 1,000 comments; it says if there were more), and **This is it** records one; **It isn't there: post it again** posts it.
- **Afterwards.** If the minutes change after a comment was posted (say the link to the published minutes moved), the comment offers **Update the comment**, which edits it on GitHub; one edited by hand offers **Use the new text and update it**, which drops the edit. A comment someone deleted on GitHub becomes a draft again. If lines are taken out of the transcript, comments not yet posted and not edited are dropped (Prepare writes them again from what is left), and edited ones are flagged to check.
- **Who sees what.** Drafts are for those who run calls. Everyone else in the group sees only which comments were posted, where, and who approved them; the server refuses them everything else, and the ontology doesn't say which repositories are connected. A simulated persona, the demo ontology and a live call can't post.

It is **off** unless the operator switches it on (`MINUTES_COMMENTS`) and registers the App ([docs/github-app.md](github-app.md#concord-minutes-comments-on-issues)).

Known limits, accepted: an answer from GitHub that arrives after Concord stopped waiting (two minutes) is not used, so a comment that did go is shown as "may be posted" until someone finds it. A connected repository is found by its name; if it is renamed on GitHub, connect it again (the token is always narrowed to the repository's id, so nothing can be posted on another).

## Not yet

- Scribing: writing the minutes into the channel.
- Finding the minutes after a call, or carrying actions to the next agenda.
- Comments on pull requests.

## Settings

- `MINUTES_IMPORT_ORIGINS`: more addresses to fetch minutes from, comma-separated https origins, with a port if needed (for example a group's own site).
- `IRC_LISTEN`: `on` lets owners, stewards and editors have Concord listen to the group's IRC channel. Off by default.
- `IRC_SERVER`: the one IRC server Concord connects to, `ircs://host:port` (TLS) or `irc://host:port`. Default `ircs://irc.w3.org:6697`.
- `IRC_RELAY`: `in-process` (the default for a long-running server) or `vercel-sandbox` (the default on Vercel). Anything else stops the server at start-up.
- `IRC_SANDBOX_MAX_MINUTES`: how long one sandbox may run, Vercel's limit for the plan. Default 45. A longer call hands over before it.
- `IRC_RELAY_MAX_MINUTES`: optional; hand an in-process connection over to a fresh one this often. Unset: never.
- `IRC_CHANNEL_APPROVAL`: `admin` (the default): Concord joins a group's channel only once a Concord administrator has allowed it for the group. `none`: no approval, for a private IRC server.
- `IRC_NICK`: the nick Concord uses. Default `concord`. Up to 29 characters, since a handover adds `_`. People can always say `concord, bye`, whatever it is.
- `MINUTES_COMMENTS`: `on` lets owners, stewards and editors post meeting comments on GitHub issues, once the Concord minutes App is set up (`GITHUB_MINUTES_APP_*`). Off by default.
- `MINUTES_IMPORT_TEST_ORIGIN`: one `http://localhost:<port>` (or `127.0.0.1`) origin, allowed over plain HTTP, for tests only. It is ignored when `NODE_ENV` is `production`.

The reader is `apps/server/src/services/w3cMinutes.ts`, the fetching `apps/server/src/services/minutesImport.ts`, the listening `apps/server/src/services/ircListen.ts` and `apps/server/src/irc/relay.mjs`, the posting `apps/server/src/services/issueComments.ts` (and `issueCommentView.ts`, what each viewer sees).
