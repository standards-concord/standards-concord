# Voting in a call

A facilitator can put one of the ontology's change requests to a live call, so the people in it vote on it while they talk. This is step 4 of the in-call design (see [call-board.md](call-board.md) and [call-drafts.md](call-drafts.md)).

## Putting a change request to the call

On a live call's page, **Vote in the call** lists the ontology's change requests that are being decided (in review or voting). A facilitator (the ontology's owners, stewards and editors, as for running calls) picks one and presses **Put to the call**. Putting another replaces it; putting the same one again changes nothing; **Take it off the call board** removes it. Either way the vote itself goes on as the governance policy says.

Then:

- the call board (and so the bot's shared screen) shows **Vote**, in place of a drafted change: the change request's number and title, where it stands, and its address to vote at;
- the call's chat gets one line with the change request's link, when the call has chat posting on: "Vote on change request #12 “Add Blossom”: sign in and vote at … Votes said in the call or typed here don't count.";
- everyone who can see the call sees the same on its page, with a link to the change request.

Only a change request of the call's ontology that anyone may see can be put to a call, because the board is shared with everyone in it, signed in or not. One that draws on a call or use case not everyone may see is refused, and isn't offered in the list. A change request withheld later, or deleted, drops off the board and the page, and the call's note of it is replaced by "A change request was put to the call for a vote. It is no longer shown here." on the page, on the board and in the ontology's downloaded record, and can't be posted to the chat. The vote is shown only while the call is on, and is let go when the call ends.

## Voting

People vote on the change request's page, signed in as themselves, exactly as they would outside the call. A vote cast during the call is the ontology's ordinary vote: who may vote, the quorum, the threshold and when it closes all come from the governance policy, and it closes early once its result is certain. Nothing said in the call or typed in its chat is a vote, because neither shows who someone is in Concord or what role they hold. Guests in the call who aren't members can't vote.

While the vote is open, the board and the page show how many of the people who may vote have voted ("2 of 5 who may vote have voted"), never how they voted, so the count doesn't sway anyone; the page also says when it closes. A change request still in review says its vote hasn't opened yet. Once it is decided, they say whether it was approved or rejected.

## Not yet

- Closing a vote in the call. Votes stay open for the period the policy sets, so members who weren't on the call can still vote. A governance setting to close a vote when the facilitator ends it is planned separately, since it changes how votes are decided.
- Saying "Concord, call a vote on this". A facilitator puts the vote to the call on its page.

## For developers

`apps/server/src/services/callVotes.ts` holds it: `putToCall`, `takeFromCall`, and `withVote`, which adds where the vote stands each time the call is read (meeting routes and the shared board's routes). The meeting keeps only `callVote: { changeRequestId, number, title, by, at }`. Routes: `PUT` and `DELETE /api/meetings/:id/call-vote`. Tests: `apps/server/test/callVotes.test.ts` and `e2e/call-votes.spec.ts`.
