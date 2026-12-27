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

## Not yet

- Connecting to the IRC channel itself, to read a call as it happens or to scribe it.
- Posting the comments to GitHub, finding the minutes after a call, or carrying actions to the next agenda.

## Settings

- `MINUTES_IMPORT_ORIGINS`: more addresses to fetch minutes from, comma-separated https origins, with a port if needed (for example a group's own site).
- `MINUTES_IMPORT_TEST_ORIGIN`: one `http://localhost:<port>` (or `127.0.0.1`) origin, allowed over plain HTTP, for tests only. It is ignored when `NODE_ENV` is `production`.

The reader is `apps/server/src/services/w3cMinutes.ts`, the fetching `apps/server/src/services/minutesImport.ts`.
