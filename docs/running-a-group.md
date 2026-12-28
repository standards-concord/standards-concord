# Running a working group in Concord

This is for the person starting a standard: from choosing how decisions are made to handing the group on. The app shows the same path as **First steps** on a new ontology's Overview.

Before you start, sign in with Google, GitHub or a Solid WebID if the site offers it. A demo account lives only in one browser. Once it is signed out, nobody can sign in to it again, and a group it owns is left without an owner.

## 1. Create the ontology and choose a policy

On the home page, choose **New ontology**. It needs a title, a prefix and a description. You can start from an OWL file in Turtle or RDF/XML. Whoever creates an ontology is its owner, steward, editor and a voting member.

The policy says who must agree before something changes. Changes and releases each have three levels: patch (wording), minor (additions) and major (anything that can break existing data). Concord works out the level of each change. Where a vote needs at least half in favour, a tie passes.

| Policy | Good for | How a new term is agreed |
| --- | --- | --- |
| Solo maintainer | One person | The owner approves, their own changes included |
| Steward-led (the default) | A small team with early drafts | Two sign-offs, open for 2 days |
| Lazy consensus | A group that trusts silence | Accepted after 3 days unless someone objects |
| Working group (formal vote) | Several organisations | Two sign-offs, open for 7 days; breaking changes need a two-thirds vote |
| W3C Working Group | People used to the W3C Process | Accepted after 7 days unless someone objects, with a vote on objections |
| Membership vote | Groups where every member decides | One sign-off, open for 3 days, then a vote |
| Independent oversight | Standards an outside body watches | Two sign-offs, open for 3 days; oversight can veto |

**Governance** lists any rule your present members can't meet, and what would fix it.

Under every policy but Solo maintainer, your own approval of your own change doesn't count. So a group of one on Steward-led can't merge anything. Working alone, start with Solo maintainer and move when others join.

Owners can switch template or change any rule later under **Governance**, **Edit policy**. Votes already open on changes keep the rules they opened with. Changes in review follow the new rules, and so does an open release vote. Concord lists what is open, and what happens to it, before you save.

## 2. Invite people

Under **Governance**, open **Members and roles**, then **Invite people**. Choose the roles, how many days the link works (up to 30) and how many people can use it (up to 50). Copy the link and send it yourself: Concord sends no email. The page it opens says what the group is for and what each role does. Anyone already in the group is taken straight to it. Links can be revoked.

| Role | What it is for |
| --- | --- |
| Owner | Changes the policy and transfers ownership |
| Steward | Runs the process: members, roles, releases |
| Editor | Writes changes and merges approved ones |
| Reviewer | Signs off changes |
| Voting member | Votes when the policy asks for one |
| Contributor | Describes use cases and proposes changes |
| Oversight | An outside view, with the powers the policy gives it |

Only someone with oversight can give oversight to others, so that it stays independent of whoever runs the group. While nobody has it, an owner names the first one, under **Edit roles**.

If someone leaves or is removed, their name stays on what they did. Their approvals, requests for changes and votes stop counting on anything still open. An objection they made still stops a change passing on silence, but a vote then settles it. Activity shows who changed whose roles, and what changed in the policy.

People don't need an invitation to contribute. Anyone signed in who describes a use case or proposes a change becomes a contributor. Contributors' approvals and votes don't count.

If the owner signs in with an account of their own, simulated members can't be given roles in the group, because anyone trying the demo can act as them. Any who had roles before that leave the group when the owner signs in, or when ownership passes to someone who has. They can no longer propose anything there, and what they said about changes still open is withdrawn, so it holds nothing up.

## 3. Agree the first terms

1. **Describe a use case** under **Requirements**. An interviewer asks what the data has to do and which questions it must answer. A use case you describe this way starts private to you, and you choose who sees it. Change requests are open to read, so they can only be drafted from public use cases. You can publish an anonymised version of a private or group one instead. You can edit your answers and questions at any time, but a change already drafted from the use case doesn't change with it.
2. **Draft changes** turns the use cases you pick into a change request. You can also choose **New change request** under **Changes** and describe a change in plain language, or use **Propose changes** on the diagram.
3. Read the edits before you submit. AI may have drafted them, and the change says so when it did.

You can also upload a call's transcript, or your own minutes, under **Requirements**, **Meetings**, and turn it into use cases. They quote what people said: members who are quoted are told, and can withdraw their words. If something confidential was uploaded, whoever uploaded it, or an owner, steward or editor, can remove the line or delete the meeting. Copies already downloaded, and published versions, can't be recalled.

If your group minutes its calls the W3C way, on IRC with Zakim and RRSAgent or in minutes made by scribe.perl, add those minutes as they are: paste them, upload the `-irc.txt` log or the minutes page, or give the link to the page on w3.org, w3id.org or GitHub. Concord keeps what the scribe marked (topics, RESOLVED and ACTION lines, who chaired and who came) exactly as written, and lists separately the decisions and actions it heard that nobody marked, each ready to copy as a minutes line. Each GitHub issue the minutes link to gets a short comment to paste into the issue, or a line for W3C's gb bot to post from IRC. See [W3C-style minutes](w3c-minutes.md).

Every change is checked: that the edits apply, that the ontology is still consistent, that terms have definitions, and that the questions from the use cases still have answers.

## 4. Review and vote

Open a change to **Approve**, **Request changes** or **Object**. Each button says what it does under your group's rules, and the change says who it is waiting for. You can comment at any stage, even during a vote or after the decision.

- **Request changes** sends the change back to its author. Any member can do it, and must say what should change.
- **Object** records your reason for everyone to see. Whether it also leads to a vote or a sign-off depends on your rules.
- **Veto** replaces Object for a role with a veto. It rejects the change, whatever anyone else says, and needs a reason.

- New edits start a new round. Earlier approvals stop counting, and objections stand.
- A vote closes once the remaining votes can't alter the result, or on its closing date.
- A rejected change says why, and what was decided stays as it was recorded, whoever leaves later.
- Approved changes merge into the working draft by themselves, unless the policy says otherwise.
- A change drafted from use cases has one more step, because use cases can be private: an editor approves exactly what it publishes, then it merges. The button is in the change's Decision panel once the change is approved.
- A rejected or withdrawn change can be proposed again by its author or an editor. **Propose again** copies its edits into a new draft.
- A request with no edits, or a report that needs no change, can be closed with an answer by its author or an editor.
- By default a change that fails its checks can't be approved. An owner can switch that off. A change that can't be applied, or couldn't be checked, never merges.

## 5. Release

Merged changes collect in the working draft. By default Concord drafts a release from them. An owner or steward can also choose **Draft release** under **Changes**, **Releases**. The version number follows from the biggest change in it. The notes are drafted for you: every change, with what can break existing data first. The policy for releases is separate from the policy for changes. Releases have no sign-offs: where the policy asks for no vote, an owner or steward publishes when it is ready.

Anyone in a role with a veto can stop a release until it is published: open it and choose **Veto this release**, with a reason. The same changes can't be drafted again until they lift the veto, something else merges, or they no longer hold the role. Voting No is not a veto, whoever does it.

A published release can't be edited. To correct one, publish another. Merges wait while a release is being voted on, unless the policy says otherwise.

## 6. Use what you published

Each ontology has a public page at `/def/<slug>`, open to anyone without signing in. Each version has its own address, `/def/<slug>/<version>`, and `latest` and `draft` work in place of a version.

| You want | Where |
| --- | --- |
| The ontology as RDF | `/def/<slug>/<version>.ttl`, or ask the page's address for Turtle, JSON-LD, RDF/XML or N-Triples |
| A JavaScript package with types | `npm install https://<site>/def/<slug>/<version>.tgz` |
| SHACL shapes | `/def/<slug>/<version>.shacl.ttl` |
| Instructions for a coding agent | `/def/<slug>/<version>/SKILL.md` |
| To check some data | **Validate data** in the app, or `curl -X POST https://<site>/def/<slug>/<version> -H 'Content-Type: text/turtle' --data-binary @data.ttl` |

**Source & export** has the other formats. To have your own app tested against each proposed change, see [connecting a coding agent and app checks](agents.md).

## Keep a copy

**Download everything**, on **Source & export**, gives one zip with:

- the working draft and every release as published, which any RDF or OWL tool can open;
- `decisions.md`, a readable account of what was decided, by whom and why, in changes, releases and meetings;
- `record/`, the same as data: the policy, members, change requests with their reviews and votes, releases, use cases, requirement documents, invitations and activity.

Anyone with a role in the ontology can download it. It holds only what that person can already see, so a contributor's copy leaves out group-only use cases. An owner's or steward's copy is the fullest, but nobody's includes another person's private use cases. It has no email addresses, sign-ins or invitation links. It does have people's names, so think before passing it on.

A new ontology can be started from `ontology.ttl`. The rest of the record can be read, but not loaded back into Concord. Take a copy after each release: during the alpha, don't let Concord hold the only one.

## Hand over

The safest way is to have two owners before you need them. How you add one depends on **Ownership** in the policy:

- One owner (Solo maintainer, Steward-led, Independent oversight): change **Ownership model** to a group first, under **Edit policy**.
- A group of owners, where an owner decides: give the member the owner role under **Members and roles**, **Edit roles**.
- A group of owners, where members vote or oversight approves: use **Transfer ownership** in the same place to propose them. In a group, the present owners stay.

To step back completely, use **Transfer ownership**, then leave the group. When the policy says the owner decides, it happens at once. Under a policy that asks for a vote or for oversight's approval, the proposal opens at the top of **Governance** for the group to decide, with a deadline, and those who can decide see it under **Waiting for you**. The person must already be a member. Concord won't let the only owner leave or step down first.

If the group has finished its work, an owner can use **Archive this ontology** at the bottom of **Governance** instead. Everything stays readable at the same addresses, but nothing new is accepted until an owner restores it. Finish or withdraw open change requests first.

If the only owner has gone, ask the site's administrator, who can transfer ownership.

## Limits

- **Assume anything you write can be read.** Anyone signed in can read an ontology's change requests, discussions, votes, members and activity. The exceptions are use cases marked private (only their author) or shared with the group (members, but not contributors), changes that cite one the reader can't see, and calls (members and whoever recorded them). Published versions and the public use cases behind them are open to everyone.
- **No email.** Concord sends none. The hub lists what is waiting for you across every ontology, and what became of your own changes and use cases, and your **Profile** gives you a private feed address of the same list for a feed reader, Slack or Teams. Tell your group to set one up.
- **It is an alpha.** Things change and can break. Keep a copy.
- **AI drafts can be wrong.** People decide what merges.
