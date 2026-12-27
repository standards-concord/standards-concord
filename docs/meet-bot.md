# The Google Meet co-lead bot

The co-lead bot joins a Google Meet as a participant, transcribes it, and raises gaps and follow-up questions while people talk. Afterwards Concord turns the transcript into use cases, terms and a draft change request.

There are three ways to bring it into a call, all from the **Meetings** tab of an ontology. Only the ontology's owners, stewards and editors can use them, or change a call afterwards; every change is recorded in the activity log.

- **Schedule through Google Calendar.** Add the bot's address to the calendar invite, for one call or a whole recurring series. The bot is booked shortly before each call. Moving or cancelling the invite, or taking the bot off it, moves or cancels the bot.
- **Join a call now.** Paste a Meet link and the bot is sent straight away.
- **Import calendar occurrences.** Upload an .ics file to book the calls in it that fall in the next two weeks. This is a one-off import: later weeks of a series, and later changes to the invite, are not picked up unless you import it again (importing a cancellation cancels those calls). Use the email address for anything ongoing.

## Approving calls that arrive by invite

The bot's calendar accepts invites from anyone, and an invite can't prove who sent it: its organiser is just text that anyone can write. So a call that arrives by invite shows under *Upcoming calls* as **Needs approval**, and no bot is booked until one of the ontology's owners, stewards or editors approves it.

- One approval covers a whole recurring series, including weeks that appear later, for as long as the series keeps the same organiser and Meet link. If either changes, any booked bot is cancelled and the call needs approving again. If it changes while the bot is already in the call, the bot leaves and what it heard is analysed; later calls with the new details need approving again.
- Sending the invite, or being its organiser, gives nobody any say over the call. Only the ontology's owners, stewards and editors can approve, skip, end or post in it.
- Declined invites, and invites the bot isn't on, are ignored. The ontology tag only says where the call is filed; it never grants permission.
- Importing an .ics file counts as the importer's approval (for a call already waiting, too), because only facilitators can import.

Meetings, and the activity about them, are visible to signed-in people only. Calls waiting for approval, Meet links and organisers' addresses are shown to facilitators only.

## Which ontology a call belongs to

A call that arrives by email is filed under, in this order:

1. the ontology named in a plus-address, such as `concord.bot+volunteering@gmail.com`;
2. a tag in the invite's title or description, such as `#volunteering` or `concord: volunteering`;
3. the one ontology whose name or slug the title or description mentions;
4. `MEET_BOT_DEFAULT_ONTOLOGY`, or the demo ontology.

Prefer the plain address with a tag. We haven't yet confirmed with a real Gmail or Workspace account that invites to a plus-address land on the bot's calendar and keep the address, so treat it as a fallback until it has been tried.

Upcoming calls are listed at the top of the Meetings tab, refreshed every 30 seconds, with when the calendar was last checked and whether each bot is booked. Facilitators can tell the bot to skip a call there. If cancelling a booked bot fails, the call says so, the list says how many bots are still being cancelled, and Concord keeps retrying.

## Posting prompts in the Meet chat

By default the bot's prompts only show on the meeting's page in Concord, for the facilitator to raise. Each call has a **Post prompts in the Meet chat automatically** switch (also offered when inviting the bot), and each prompt has a **Post in the Meet chat** button for posting just that one. The bot transcribes either way. When it joins, it says in the chat which of the two it will do, and it posts a short notice whenever a facilitator changes the setting during the call. Agree with the people in the call before switching automatic posting on. `MEET_BOT_POST_TO_CHAT=true` makes posting the default for calls that arrive by invite. Google Meet limits chat messages to 500 characters, so longer prompts are shortened.

## What a bot costs

Recall.ai charges for every hour a bot spends in a call, including time in the waiting room, on the account whose key Concord uses (about $0.65 an hour on its pay-as-you-go plan at the time of writing, after a one-off 5 free hours for a new account, not 5 a month; a bigger bot variant may cost more). So Concord limits it:

- **A monthly limit.** `MEET_BOT_MONTHLY_HOURS` (4 by default: about $2.60 a month at most once the free hours are used) is the most bot time Concord books in a UTC month. Each booking holds the most its bot could cost against the month the call is in: 20 minutes in the waiting room plus its longest stay. A booking that doesn't fit is refused, and the call says why; Concord tries again each minute, so it books once an earlier call finishes or is cancelled. Once a bot has gone, only the time it was actually there counts, and a bot cancelled before its start time counts nothing. `0` books no bots.
- **A limit per call.** Recall.ai makes each bot leave half an hour after its invite's end time, or after `MEET_BOT_MAX_CALL_HOURS` (2 by default) for calls with no end time or a longer one. A call that runs on past that loses its bot.
- The hours used this month, and the limit, show when bringing the bot in and above upcoming calls.

The count errs on the side of caution. A booking let go (skipped, moved, cancelled) counts from its start time until Concord had it cancelled, which is nothing for one let go in time; one Recall.ai hasn't confirmed cancelling, or that Concord gave up cancelling, keeps its whole holding, since its bot may still join. Totals are kept in the database, so they survive restarts and demo resets, and use real time, not the demo clock. Recall.ai's dashboard shows what was actually billed.

Known limits: bots booked before this limit existed (before 0.80.0) aren't counted and keep the old six-hour stay, so check the dashboard after upgrading, or skip and re-enable their calls to book them afresh. A call that runs past the end of a month counts wholly in the month it started.

Each call also has a **Share the call board in the call** switch: the bot shows the [call board](call-board.md) as its screen. `MEET_BOT_SHARE_BOARD=true` makes that the default for calls that arrive by invite, and `RECALL_BOT_VARIANT` (such as `web_4_core`) books the bigger bot Recall.ai suggests for showing a page.

## Setting it up

1. **Create the bot's Google account**, for example `concord.odi@gmail.com` (a Google Workspace account works too). In its Google Calendar settings, under *Event settings > Add invitations to my calendar*, choose **From everyone**, so invites from people it hasn't met appear on its calendar.
2. **Copy the calendar's secret iCal address.** In Google Calendar settings, open the bot's calendar under *Settings for my calendars*, then *Integrate calendar > Secret address in iCal format*. Anyone with this address can read the bot's calendar, so treat it like a password. (Workspace admins can switch this address off; if it's missing, ask them to allow it.)
3. **Get a Recall.ai API key** from the Recall.ai dashboard, and note its region (`us-west-2` unless you chose another).
4. **Add the keys** to Vercel's Production environment variables as Sensitive, then redeploy ([deploy.md](deploy.md#adding-keys-later)):

   ```sh
   vercel env add RECALL_API_KEY production
   vercel env add MEET_BOT_EMAIL production      # concord.odi@gmail.com
   vercel env add MEET_BOT_ICS_URL production    # the secret iCal address
   ```

   Optional: `RECALL_REGION`, `MEET_BOT_NAME` (the name shown in the call, "Concord co-facilitator" by default), `MEET_BOT_DEFAULT_ONTOLOGY`, `MEET_BOT_POST_TO_CHAT`, `MEET_BOT_SHARE_BOARD`, `RECALL_BOT_VARIANT`, `MEET_BOT_MONTHLY_HOURS` and `MEET_BOT_MAX_CALL_HOURS` (see [What a bot costs](#what-a-bot-costs)).

   `PUBLIC_URL` must be the server's public HTTPS address, because Recall.ai sends the live transcript to `PUBLIC_URL/api/webhooks/recall`.

5. **Know what joins the call.** The Google account is only the bot's calendar. The participant that joins is Recall.ai's bot, which is not signed in to that account, so it joins as a guest named `MEET_BOT_NAME`. The host may have to admit it, and meetings restricted to people in an organisation can turn it away. Recall.ai's Google Meet FAQ covers signed-in bots if that becomes a problem.

6. **Check it end to end.** As a facilitator, invite the address to a test call 20 minutes or more ahead, tagged `#<ontology>`. Then check that:
   - the call appears under *Upcoming calls* on the Meetings tab as **Needs approval** (Google can take several minutes to update the feed);
   - after you approve it, it shows **Bot booked** within a minute or two;
   - the bot asks to join at the start, and you admit it;
   - transcript lines appear on the meeting's page as people talk (if not, Recall.ai can't reach `PUBLIC_URL`);
   - the bot's intro message, and a prompt you post with **Post in the Meet chat**, show in the Meet chat.

## How it works

Every minute the server reads the bot's calendar feed, lists the calls in the next two weeks that have a Meet link and include the bot as an attendee (each week of a recurring series separately, with moved, skipped and cancelled weeks handled), and keeps a scheduled meeting for each. As soon as a call is approved it books a Recall.ai bot to join at the start time. Recall.ai only guarantees a bot booked more than ten minutes ahead, and recommends booking as early as possible (a booked bot costs nothing until it joins), so missed minutes close to the start can't cost the call its bot. A moved call has its bot released and booked again for the new time. Without a Recall.ai key, an approved call says it can't have a bot fifteen minutes before it starts.

Each meeting has one bot record with one state machine (`apps/server/src/services/botLifecycle.ts`): **idle** (nothing booked), **booking** (a booking recorded and sent, not yet answered), **booked** (Recall.ai named the bot), **releasing** (getting rid of the bot, until Recall.ai confirms) and **done**. The rules:

- Every change is one compare-and-set on the latest stored copy, under the meeting's lock. A change decided from an earlier copy checks the record's generation; an answer from Recall.ai checks the bot's identity (its booking id or bot id), so a late answer can only ever affect the booking it is about. Nothing waits on Recall.ai while the lock is held.
- A booking is recorded before it is sent. Its booking id is both its idempotency key and the metadata the bot carries. A meeting books only from idle, and only once every other bot of its own is confirmed gone: never while a booking is out, unanswered, or still being released. So there is never a second bot for one meeting, including after a restart, a lost or garbled reply, or a moved call (the old bot is confirmed gone before a new one is booked).
- An unanswered booking is looked up and sent again under the same key while Recall.ai still honours it (50 minutes of its one hour), which returns the bot it made or a definite refusal. Only a request Recall.ai read and rejected (400 or 422) is a definite refusal; anything else (401 or 403 for a disabled key, 404, 409, 429, 5xx) says nothing about the earlier send, so the booking stays unconfirmed. After that it is only looked up, backing off to every six hours, however long it takes; the bot's first transcript line also identifies it. A facilitator can confirm that such a booking has gone ("It has gone: let the booking go"), which is the only way one is let go without Recall.ai's word. A dismissed booking is still looked for every six hours, and its bot cancelled as soon as it turns up (by a lookup or its own transcript line), whatever else the call is waiting for. A sweep looks up at most five Meet links per call (once per link, however many bookings share it, the longest-waiting first), and cancels a bot it finds before the next lookup. A call can have at most 50 dismissed bookings being looked for; past that a booking can't be dismissed, and stays unconfirmed (and looked for).
- Releasing (a skip, a cancellation, a move, a lost approval, End call, or a call ending by itself) ends only when Recall.ai confirms: it removed the bot, says the bot has finished or doesn't exist, or definitively refused the booking. Until then the call says so, End call reports that the bot hasn't left, and the call isn't analysed. The same goes for any other bot of the call's that turned up and refuses to leave.
- A cancelled call is withdrawn: hidden from everyone but facilitators, and deleted (with its webhook secret) only once its bot is confirmed gone and no dismissed booking of its is still being looked for. If the call comes back on the calendar meanwhile, it is the same record again, still getting rid of its old bot before it books a new one.
- Requests for one meeting go one at a time, in that meeting's lane, each with a deadline; lanes run side by side, beside the clock, so a slow request for one call (End call, a call ending by itself, a cancellation, including one from an imported invite) never holds up another. Reading the calendar only records decisions; the requests run after it. Failures are retried at the next minute, then backing off to every 30 minutes.
- Anything a bot sends is heard only while it is the meeting's own bot and wanted. A line from another bot of this meeting's gets that bot cancelled (once), unless Recall.ai later says it is the booking's own bot, which is then adopted instead. A newly found stray gets its first removal attempt straight away. One that refuses to go is retried on its own schedule (next minute, backing off to every 30 minutes), apart from the booking's, and again whenever it speaks (at most once a minute). A stray speaking only ever sets off its own removal, never the booking's lookups. A removal run tries every stray recorded while it is under way, and a stray that speaks after the run's last check is tried in a follow-up straight after it. A stray waits out the shared backoff only once it has had its own first try.
- Records from before the state machine are read as one (booked, releasing and so on) before anything else touches them, including the checks before analysis. An unanswered booking someone had already asked to remove stays on its way out.

Every booking also caps the bot's life (it leaves a waiting room or an empty call after 20 minutes, and stops after six hours in a call). Recall.ai's error messages are scrubbed of links and meeting codes, and only facilitators see bot errors at all. A call cancelled after the bot has joined has the bot taken out, even if the call is overrunning its slot, and what it heard so far is analysed. Recall.ai sends the live transcript to `/api/webhooks/recall`, which the co-lead bot reads as it arrives. Ten minutes after the call's slot ends and the transcript has gone quiet (or three hours after the end at the latest), the bot leaves and Concord analyses the call.

Reading the calendar as an iCal feed needs no Google sign-in or OAuth app, only the secret address. The server never shows that address: errors reading the feed are reported with the address removed. How quickly Google updates the feed isn't guaranteed and can be several minutes or more, so send invites well ahead of a call. If that proves too slow, the next step is reading the calendar through the Google Calendar API instead.

Without `RECALL_API_KEY`, invites are still picked up and listed, but no bot joins, and the meeting says so when the call starts. **Run a simulated live meeting** on the Meetings tab shows what the bot does.
