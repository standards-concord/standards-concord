# How Concord works

Concord helps a working group look after a vocabulary: an OWL ontology, or an RDFS and SKOS vocabulary such as the [Data Privacy Vocabulary](https://w3id.org/dpv). Someone brings in what the group discussed, Concord turns it into a proposed change and checks it, the group decides under its own rules, and a steward releases a new version. Everything runs on the website. There is nothing to install.

The site shows the same page at [/how-it-works](https://standards-concord.vercel.app/how-it-works), and it loads even when the rest of the site is down.

## From a call's minutes to a new version

| | You | Concord |
| --- | --- | --- |
| 1. Upload the minutes | After the call, open **Meetings**, choose **Add meeting**, then **Upload a transcript**, and paste your minutes or notes. A Google Meet transcript, Gemini notes, or a .vtt or .srt file work too. | Keeps who said what. Lines that name nobody, such as your own notes, are kept as notes. |
| 2. Read what it found | Nothing to press: Concord analyses the minutes as soon as you upload them. Read the result. | Writes a summary and lists the decisions, actions (who said they would do what, and by when), unresolved disagreements, open questions, candidate terms (each with what was said about it), competency questions (what the vocabulary must be able to answer) and use cases. It is given the vocabulary's existing terms, so it can tell a new term from one you already have. |
| 3. Turn it into a proposal | Choose **Turn into use cases**. Open a use case, make it public, and choose **Draft changes**. Read the edits before you submit them. | Drafts a change request: new terms with labels and definitions, where they sit in the hierarchy, and a test for each competency question. It checks that the edits apply, that the vocabulary is still consistent, that terms have definitions and that the tests pass. It also works out whether the change is a patch, minor or major. |
| 4. The group decides | Comment, review or vote, as your group's rules ask. | Follows the rules the group chose. Under the W3C Working Group rules, for example, a new term is accepted after 7 days if nobody objects, and the Chair can put an objection to a vote. A fix needs an editor's approval and no wait. A breaking change waits 14 days and needs the Chair's approval. |
| 5. Release | A steward opens **Releases** and publishes the next version. | Publishes it at the vocabulary's address, with a web page for people and Turtle, JSON-LD, RDF/XML and SHACL for software, and release notes. |

## An example

> **Made up for this page.** These minutes and this result show the shape of what Concord gives back. They aren't from a real call, and Concord didn't write them.

The minutes you paste:

```text
Attendees: Ana (chair), Ben, Chloé
Ana: Several laws we cover each name a "data controller". Should each law's extension define its own term, or reuse the one in the core vocabulary?
Ben: I'd give each law its own term and say it means exactly the same as the core one.
Ana: I'd rather reuse the core term and list which laws use it.
Agreed: reuse core terms, with a table of which law uses which. How to say that in RDF is still open.
Chloé: We have nothing for a request from someone to see the data held about them. Could we add "Data access request", under "Rights request"?
Action: Ben drafts the table before the next call.
```

What you get back:

- **Summary:** the group discussed whether each law's extension needs its own "data controller" term, and a new term for requests to see personal data.
- **Decision:** each law's extension reuses the core terms, with a table of which law uses which.
- **Action:** Ben drafts the table (Ben, before the next call).
- **Open question:** how to say in RDF which law uses a core term.
- **Term, new:** "Data access request", a request from someone to see the data held about them. With what Chloé said about it.
- **Term, already there:** "Data controller", marked as existing, so nobody proposes it again.
- **Competency question:** which requests can someone make about the data held about them?
- **Use case:** recording a request to see personal data, from what Chloé said, ready to turn into a change.

The change it drafts: add `ex:DataAccessRequest`, "Data access request", with that definition, under "Rights request". In a vocabulary written in RDFS and SKOS it is written the way the vocabulary's other terms are: `rdfs:Class` and `skos:Concept`, with `skos:prefLabel`, `skos:definition`, and `skos:broader` beside `rdfs:subClassOf`. Its test is a SPARQL query asking for the kinds of rights request, which must now include it. You read the change, fix anything that's wrong, and submit it to the group.

## What runs where

- **On the website, for everyone:** uploading minutes, the analysis, drafting changes, the checks, reviews, votes and releases. You need a browser and a sign-in (Google, GitHub or a Solid WebID). No agent, harness or software runs on your computer.
- **AI:** Concord's server asks Claude to read minutes, draft changes, interview people about their use cases, and write a short summary of each change request when it is made or edited ("AI triage", which a group can turn off in its rules). Without Claude, those steps fall back to simpler built-in rules, which find much less.
- **No AI:** the checks that decide anything. Consistency (the [sparq](https://github.com/sparq-org/sparq) reasoner), quality checks, tests and working out the size of a change are ordinary code, with nothing to pay.
- **Optional:** a [bot that joins a Google Meet call](meet-bot.md), takes the transcript and suggests follow-up questions as you talk. And [coding agents](agents.md), such as Claude Code or Codex, that can read the vocabulary and propose changes. You don't need either.

## What it costs

These are estimates from the size of what Concord sends to Claude (Claude Opus 5.5, at $4 per million tokens in and $20 out) and the meeting-bot service's list price, not measured bills. A vocabulary the size of the Data Privacy Vocabulary core (over 1,000 terms) is at the top of each range, and a long or unusual request can cost more.

| Step | About |
| --- | --- |
| Analysing one call's minutes | $0.20 to $0.50 |
| Drafting one change request | $0.20 to $0.65 |
| AI triage, each time a change request is made or edited | $0.15 to $0.45 |
| Each turn of a use-case interview | $0.03 to $0.10 |
| The bot in a call (Claude, and $0.65 an hour for the bot service) | $2.50 to $4 an hour |
| Reasoner, quality checks, tests, reviews, votes and releases | Nothing |

On the hosted site, whoever runs the site pays. Nobody using it needs an API key. Spending stops at a daily and a monthly limit ($5 and $40 unless the site sets others, with `LLM_DAILY_BUDGET_USD` and `LLM_MONTHLY_BUDGET_USD`), and after that the AI steps use the built-in rules until the limit resets. If you run your own copy ([how](development.md)), you use your own Anthropic key and set your own limits.

## Vocabularies written in RDFS and SKOS

Concord doesn't need OWL. For a vocabulary like the Data Privacy Vocabulary, where terms are RDFS classes or properties and SKOS concepts:

- The hierarchy comes from `skos:broader` where there is no `rdfs:subClassOf`, on Browse and on the public page.
- Terms typed only `rdf:Property` are shown and edited as properties. Their `domainIncludes` and `rangeIncludes` are shown as what they are meant for and usually take, tell Concord whether a property takes links or values, and count when it works out the size of a change. As hints, they constrain no data.
- `skos:prefLabel` counts as a label, and the checks don't fault the RDFS and SKOS style.
- New terms are written in the vocabulary's own style: `rdfs:Class` (or `rdf:Property`) and `skos:Concept`, with `skos:prefLabel`, `skos:broader` to parents that are concepts, and the parents' concept scheme, and for properties the same `domainIncludes` and `rangeIncludes` the vocabulary uses. A new property keeps its OWL type as well, so the reasoner can read what is said of it.
- The OWL consistency check still gives an answer, and it names the properties it had to leave out of the reasoning because only `rdf:Property` says what they are, rather than skipping them silently. It leaves out with them a rule (such as "at most one") on one of those, and its links to other properties; the SHACL shapes still check the rule.
