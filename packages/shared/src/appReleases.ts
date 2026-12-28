/**
 * Concord's own release history: the version of the app an alpha tester is
 * using, and what changed in each release. This is about the app, not the
 * ontologies it hosts (those have their own releases).
 *
 * Versions follow semantic-release conventions: nobody picks the number. Each
 * release lists its changes with a Conventional Commits type, and the version
 * is the previous one bumped by the biggest change (breaking → major, feat →
 * minor, fix/perf → patch). `pnpm --filter @concord/server test` checks every
 * entry against that rule and tells you the number to use.
 *
 * To ship a user-facing change, add a release at the top of APP_RELEASES (one
 * per merged pull request, like semantic-release cutting a release per merge).
 * Say which tester roles it matters to and where to try it, so the walkthrough
 * can send returning testers there and the feedback chat can ask about it.
 */

/** The five roles a tester can pick in the walkthrough (see TESTER_ROLES in the web app). */
export type TesterRoleKey = 'steward' | 'contributor' | 'member' | 'odi' | 'agent';
export const TESTER_ROLE_KEYS: TesterRoleKey[] = ['steward', 'contributor', 'member', 'odi', 'agent'];

/** Conventional Commits types that cut a release. */
export type AppChangeType = 'feat' | 'fix' | 'perf' | 'breaking';

export interface AppChange {
  /** Stable id, unique across all releases (used in feedback answers, so never reuse one). */
  id: string;
  type: AppChangeType;
  /** Short, plain-English title a tester would recognise. */
  title: string;
  /** One or two sentences on what's different. */
  detail: string;
  /** Tester roles this matters most to. Empty means everyone. */
  roles: TesterRoleKey[];
  /** Where to try it. `{o}` stands for the demo ontology's path (/o/<id>). */
  to?: string;
  /** Walkthrough tasks (ids from tasksFor in the web app) this change touches. */
  tasks?: string[];
  /** A specific feedback question about this change. Features get a generic one if this is missing. */
  ask?: string;
}

export interface AppRelease {
  version: string;
  /** Release date (YYYY-MM-DD). */
  date: string;
  title: string;
  /** Pull request in standards-concord/standards-concord, if there was one. */
  pr?: number;
  changes: AppChange[];
}

/** Newest first. */
export const APP_RELEASES: AppRelease[] = [
  {
    version: '0.93.0',
    date: '2026-12-28',
    pr: 77,
    title: 'IRC minutes say who took part',
    changes: [
      {
        id: 'irc-took-part',
        type: 'feat',
        title: 'Minutes from a call with an IRC channel say who took part',
        detail: 'When nobody typed present+ in the channel, the minutes list who took part instead: the people heard on the call, then anyone else who typed in the channel. A nick like "rosa" is taken as Rosa Lind when she spoke on the call, so nobody is listed twice.',
        roles: ['steward', 'contributor', 'member'],
        to: '{o}/meetings',
        ask: 'After a call that followed your IRC channel, is everyone who took part listed, and nobody twice?',
      },
    ],
  },
  {
    version: '0.92.1',
    date: '2026-12-28',
    pr: 76,
    title: 'Concord keeps taking notes after a dropped connection',
    changes: [
      {
        id: 'irc-reconnect',
        type: 'fix',
        title: 'A lost connection to the IRC channel no longer ends Concord’s notes',
        detail: 'If the network drops or the IRC server restarts during a call, Concord joins the channel again after a few seconds and carries on, up to five times a call. During a handover to a fresh connection it now waits a moment for its own nick, so every line it writes comes from the same nick and the channel’s own minutes take them all as the scribe’s.',
        roles: ['steward'],
        to: '{o}/meetings',
        ask: 'If your connection dropped during a call, did Concord come back?',
      },
    ],
  },
  {
    version: '0.92.0',
    date: '2026-12-28',
    pr: 75,
    title: 'Concord can write the minutes in the group’s IRC channel',
    changes: [
      {
        id: 'irc-scribe',
        type: 'feat',
        title: 'Short summaries of each turn in the channel, and decisions when you put them in',
        detail: 'When Concord’s bot is in a call, whoever runs it can have Concord write the minutes in the group’s IRC channel, after saying they know it is public. Concord writes a short AI summary of what each person says, as a W3C scribe would. Decisions, actions and topics go in only when you click. It stops writing when someone else starts scribing, when anyone says “concord, stop” in the channel, or “off the record” in the call. Off on a server until its operator switches it on, and not on the hosted site until W3C has agreed.',
        roles: ['steward'],
        to: '{o}/meetings',
        ask: 'Did the summaries read like a scribe’s, and did the minutes keep what you put in?',
      },
    ],
  },
  {
    version: '0.91.0',
    date: '2026-12-28',
    pr: 74,
    title: 'Read the group’s IRC channel during a call Concord’s bot is in',
    changes: [
      {
        id: 'irc-read-beside-call',
        type: 'feat',
        title: 'What is typed in the channel goes into the minutes with what is said',
        detail: 'When Concord’s bot is in a call, whoever runs it can have Concord read the group’s IRC channel too. It only listens. What the scribe types (topics, RESOLVED, ACTION, issues) shows beside what is said, and when the call ends the two are merged, so the analysis looks only for what nobody marked. A Concord administrator allows each group’s channel first. Off on a server until its operator switches it on, and not on the hosted site until W3C has agreed.',
        roles: ['steward'],
        to: '{o}/meetings',
        ask: 'Did the minutes put what was typed in the right places next to what was said?',
      },
    ],
  },
  {
    version: '0.90.0',
    date: '2026-12-28',
    pr: 73,
    title: 'Post a meeting’s comments on the GitHub issues it discussed',
    changes: [
      {
        id: 'issue-comments-post',
        type: 'feat',
        title: 'Check each issue’s comment, then post it from the meeting page',
        detail: 'Owners and stewards connect the group’s repository through a GitHub App that may only touch issues. After a call, whoever runs calls prepares a comment for each issue the minutes linked: what was resolved and actioned, and a short summary of the discussion drafted by AI, which they can edit or take out. Nothing goes to GitHub until they press Post, and Concord never posts the same comment twice. Off on a server until its operator switches it on.',
        roles: ['steward'],
        to: '{o}/meetings',
        ask: 'Would you post these comments as they were drafted, or did you have to rewrite them? Was the summary of the discussion right?',
      },
    ],
  },
  {
    version: '0.89.0',
    date: '2026-12-28',
    pr: 72,
    title: 'Concord can listen to a group’s IRC channel',
    changes: [
      {
        id: 'irc-listen',
        type: 'feat',
        title: 'Keep the minutes from the IRC channel as the call happens',
        detail: 'Owners and stewards set the group’s IRC channel; whoever runs calls has Concord listen there during a call. It says once who it is, writes nothing else in the channel, and leaves when anyone says “concord, bye”. What is said shows on the call’s page as it is said, and the call is then written up from what the scribe marked. Off on a server until its operator switches it on.',
        roles: ['steward'],
        to: '{o}/meetings',
        ask: 'Did listening in the channel save you writing up the minutes? Did Concord miss or garble anything the scribe wrote?',
      },
    ],
  },
  {
    version: '0.88.0',
    date: '2026-12-28',
    pr: 71,
    title: 'Concord can speak in a call (a trial)',
    changes: [
      {
        id: 'call-voice',
        type: 'feat',
        title: 'Let Concord answer out loud in a call',
        detail: 'A trial, not yet tried in a real call. With the call board shared, a facilitator can turn on Speak in the call. Concord then answers when someone starts with “Concord,”, keeps it short, looks terms up in the ontology, and is built to stop as soon as someone talks over it. Anyone can say “Concord, be quiet” or “Concord, chat only” to turn it down. In a simulated call, the board shows what it would say instead. Real calls need the voice turned on for the server.',
        roles: ['steward'],
        to: '{o}/meetings',
        ask: 'Did Concord stop quickly enough when someone talked over it? Did it speak when it shouldn’t have?',
      },
    ],
  },
  {
    version: '0.87.0',
    date: '2026-12-27',
    pr: 70,
    title: 'A DOI for each version',
    changes: [
      {
        id: 'zenodo-doi',
        type: 'feat',
        title: 'Get a DOI for each version through Zenodo',
        detail: 'An ontology with a home on GitHub can now get a DOI for each version: switch its repository on at Zenodo, press I’ve switched it on, and Concord finds each new version’s DOI and puts it in the version’s citation, its CITATION.cff and its public page. A DOI can also be added to a version by hand.',
        roles: ['steward'],
        ask: 'Were the steps on Zenodo clear?',
      },
    ],
  },
  {
    version: '0.86.0',
    date: '2026-12-27',
    pr: 69,
    title: 'Vote on a change request during a call',
    changes: [
      {
        id: 'call-votes',
        type: 'feat',
        title: 'Put a change request to the call for a vote',
        detail: 'During a call with Concord’s bot, a facilitator can put a change request that is in review or voting to the call. The call board and the call’s chat show it with a link, and people vote on its page, signed in as themselves, so a vote said aloud or typed in the chat doesn’t count. The board shows only how many have voted, not who voted which way, and the usual rules decide when the vote closes.',
        roles: ['steward', 'contributor'],
        to: '{o}/meetings',
        ask: 'Did voting during the call work for your group? Was it clear where to vote?',
      },
    ],
  },
  {
    version: '0.85.0',
    date: '2026-12-27',
    pr: 65,
    title: 'Reads W3C minutes as the scribe marked them',
    changes: [
      {
        id: 'w3c-minutes',
        type: 'feat',
        title: 'Minutes in the W3C style are read as written',
        detail: 'Paste or upload minutes or an IRC log written the W3C way and Concord keeps what the scribe marked, exactly: topics, RESOLVED and ACTION lines, who chaired and who was there. It then lists separately the decisions and actions that were said but never marked, which is where things get lost.',
        roles: ['steward', 'contributor'],
        to: '{o}/meetings',
        ask: 'Did Concord find a decision or action your minutes had missed? Was anything it found wrong?',
      },
      {
        id: 'minutes-by-link',
        type: 'feat',
        title: 'Add minutes with a link',
        detail: 'Give the address of minutes or an IRC log on w3.org, w3id.org or GitHub and Concord fetches it. Other sites aren’t fetched: paste the text instead.',
        roles: ['steward'],
        to: '{o}/meetings',
      },
      {
        id: 'issue-comments-to-copy',
        type: 'feat',
        title: 'A comment to copy for each issue discussed',
        detail: 'When minutes mention GitHub issues, the meeting page lists them with a short comment for each, linking to the minutes. Copy it into the issue, or copy one line for W3C’s gb bot to post from IRC.',
        roles: ['steward'],
        to: '{o}/meetings',
      },
    ],
  },
  {
    version: '0.84.0',
    date: '2026-12-27',
    pr: 68,
    title: 'A home on GitHub for your ontology',
    changes: [
      {
        id: 'github-home',
        type: 'feat',
        title: 'Give an ontology a repository on GitHub',
        detail: 'An owner can now give an ontology its own repository on GitHub from its Overview: pick a name, choose your account or an organisation on GitHub, and Concord makes the repository and publishes each released version there, with a GitHub release for each.',
        roles: ['steward'],
        ask: 'Was it clear which GitHub account the repository would go in?',
      },
    ],
  },
  {
    version: '0.83.0',
    date: '2026-12-27',
    pr: 66,
    title: 'Propose changes from inside a call',
    changes: [
      {
        id: 'call-drafts',
        type: 'feat',
        title: 'Ask Concord to draft a change during a call',
        detail: 'In a call with Concord’s bot, say “Concord, propose that we add…”, or type it on the call’s page. Concord drafts the edits and shows them on the call board and the page; “Concord, make the definition shorter” revises the draft. A facilitator opens it as a change request with one click, and it then follows the usual review. Nothing said in the call opens one by itself.',
        roles: ['steward', 'contributor'],
        to: '{o}/meetings',
        ask: 'Did drafting a change in the call save you time afterwards? What did it get wrong?',
      },
    ],
  },
  {
    version: '0.82.0',
    date: '2026-12-27',
    pr: 67,
    title: 'Cite an ontology, and a repository that explains itself',
    changes: [
      {
        id: 'cite-bibtex',
        type: 'feat',
        title: 'Cite a version as BibTeX or CITATION.cff',
        detail: 'On a version’s public page, the Download and cite tab now gives the citation as BibTeX too, and a CITATION.cff file that reference managers read.',
        roles: [],
        to: '/def/volunteering#tab-download',
        ask: 'Did the citation have the right authors and version?',
      },
      {
        id: 'repo-files',
        type: 'feat',
        title: 'A README, licence and issue forms in the ontology’s repository',
        detail: 'Each release now writes the files people look for at the top of the ontology’s repository: a README that says what it is and where to take part, the licence’s full text, CITATION.cff, and forms for reporting a problem or suggesting a term.',
        roles: ['steward'],
      },
    ],
  },
  {
    version: '0.81.0',
    date: '2026-12-27',
    pr: 64,
    title: 'A w3id.org name of your own',
    changes: [
      {
        id: 'w3id-own-name',
        type: 'feat',
        title: 'Give a new ontology a w3id.org name of its own',
        detail: 'When you start an ontology, its web address can be a Concord address, which works straight away, a w3id.org name of its own, such as w3id.org/plots, or an address you control. Concord checks the name is free. On the ontology’s Overview, Ask w3id.org fills in the request for you on GitHub, so you only press two buttons there, and Concord says once the address works.',
        roles: ['steward'],
        to: '/',
        ask: 'Was asking w3id.org for a name clear? Did the request on GitHub go through?',
      },
    ],
  },
  {
    version: '0.80.0',
    date: '2026-12-27',
    pr: 63,
    title: 'Concord shares the call board in the call',
    changes: [
      {
        id: 'call-board-shared',
        type: 'feat',
        title: 'Concord can share the call board in the call itself',
        detail: 'A call’s page has a Share the call board in the call switch, before or during the call. With it on, Concord’s bot shows the board as its screen, so everyone in the call sees the term being discussed, the last few lines and the bot’s points without anyone sharing a tab. Switch it off at any time.',
        roles: ['steward'],
        to: '{o}/meetings',
        ask: 'Did the shared board help the call, or get in the way? What should it show?',
      },
    ],
  },
  {
    version: '0.79.1',
    date: '2026-12-27',
    pr: 62,
    title: 'New ontologies get an address that works',
    changes: [
      {
        id: 'concord-iris',
        type: 'fix',
        title: 'New ontologies get an address under w3id.org/concord',
        detail: 'A new ontology’s IRI is now https://w3id.org/concord/ followed by its short name, which already leads to its public page here, so there is nothing to register. The old default pointed at an address that never reached Concord. Ontologies you already have keep their IRIs.',
        roles: ['steward'],
        to: '/',
      },
      {
        id: 'w3id-rules',
        type: 'fix',
        title: 'Redirect rules that w3id.org accepts',
        detail: 'For an ontology with its own w3id.org address, the redirect rules on the public page’s Download and cite tab now follow w3id.org’s rules: no Options line, and a place for the maintainer’s name and GitHub username, which w3id.org asks for.',
        roles: ['steward'],
        to: '/',
      },
    ],
  },
  {
    version: '0.79.0',
    date: '2026-12-26',
    pr: 60,
    title: 'A call board to share in calls',
    changes: [
      {
        id: 'call-board',
        type: 'feat',
        title: 'A call board you can share in a call',
        detail: 'A live call’s page has an Open the call board button. The board fills one screen with the term just mentioned and its definition, the last few lines heard and the points the co-lead bot raised, and turns to what the call agreed when it ends. Share its tab in the call; Concord will share it itself later.',
        roles: ['steward', 'contributor'],
        to: '{o}/meetings',
        ask: 'Would the call board help your group follow a call? What would you want on it?',
      },
    ],
  },
  {
    version: '0.78.0',
    date: '2026-12-26',
    pr: 61,
    title: 'How Concord works, and minutes that give back their actions',
    changes: [
      {
        id: 'how-it-works-page',
        type: 'feat',
        title: 'A five-minute page on how Concord works',
        detail: 'How it works, linked from every page’s footer and the sign-in page, walks from a call’s minutes to a new version: what you do and what Concord does at each step, a made-up example of what comes back, what runs where, and what each step costs. It opens even when the rest of the site is down.',
        roles: ['steward', 'contributor'],
        to: '/how-it-works',
        ask: 'After reading it, could you say what you would do first?',
      },
      {
        id: 'meeting-actions',
        type: 'feat',
        title: 'Minutes give back their actions',
        detail: 'Analysing an uploaded call or minutes now lists its actions as well as its decisions: who said they would do what, and by when, under Actions in the meeting’s summary.',
        roles: ['steward', 'contributor'],
        to: '{o}/meetings',
        ask: 'Did the actions match what was agreed?',
      },
      {
        id: 'skos-style-terms',
        type: 'feat',
        title: 'New terms in an RDFS and SKOS vocabulary are written its way',
        detail: 'In a vocabulary like DPV, a new class is written as rdfs:Class and skos:Concept with skos:prefLabel and skos:broader, and a new property as rdf:Property and skos:Concept with the domainIncludes and rangeIncludes the vocabulary uses, instead of as OWL. A term that is a class or property and a concept but in no scheme is now a warning, not an error.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse',
      },
      {
        id: 'large-vocabulary-terms',
        type: 'fix',
        title: 'The AI sees the terms of a large vocabulary',
        detail: 'When reading a call or drafting a change, the AI was shown only a vocabulary’s first 150 or 400 terms, so in one the size of DPV it could propose a term that already existed. It is now also given the names and labels of about 1,000 more terms, enough for every term of DPV’s core.',
        roles: ['steward', 'contributor'],
      },
    ],
  },
  {
    version: '0.77.0',
    date: '2026-12-26',
    title: 'Vocabularies written in RDFS and SKOS',
    pr: 54,
    changes: [
      {
        id: 'skos-rdfs-vocabularies',
        type: 'feat',
        title: 'Vocabularies written in RDFS and SKOS read as they are meant',
        detail: 'An ontology started from a vocabulary like the Data Privacy Vocabulary (DPV), where each term is a class or property and a SKOS concept, now shows its hierarchy from skos:broader, its rdf:Property terms as properties, and its skos:prefLabel names, in Browse and on the public page.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse',
        ask: 'Does a SKOS or RDFS vocabulary you know look right in Browse?',
      },
      {
        id: 'skos-rdfs-checks',
        type: 'fix',
        title: 'No false errors on SKOS and RDFS vocabularies',
        detail: 'The quality checks no longer fault a term named only by skos:prefLabel, a taxonomy term whose broader term is in another list, or a property described with domainIncludes and rangeIncludes, and asking for them on such a vocabulary no longer fails.',
        roles: ['steward'],
        to: '{o}',
      },
      {
        id: 'report-form-token-wait',
        type: 'fix',
        title: 'A report sent before the form loads is no longer refused as expired',
        detail: 'On an ontology’s public page, a report sent from the “Report a problem” dialog before the form had finished loading was refused with “This form has expired. Reload the page”, losing what was typed. It now waits for the form, then gets the usual “That was quick” reply for a report sent within a few seconds, so sending again goes through.',
        roles: ['contributor'],
      },
    ],
  },
  {
    version: '0.76.0',
    date: '2026-12-25',
    title: 'Rules about linked records, and lists whose order matters',
    changes: [
      {
        id: 'linked-record-rules',
        type: 'feat',
        title: 'A rule can look at a linked record',
        detail: 'A rule of a class can compare a value of a linked record with one of its own, such as an appraisal’s completion date before the closing date. It can also say which values a linked record may have, such as an approved application. A file you import that already says so in OWL now gets this check too.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse',
        ask: 'Is there a rule across two records that you still can’t write?',
      },
      {
        id: 'ordered-lists',
        type: 'feat',
        title: 'Say that the order of values matters',
        detail: 'Tick a box on a property when its values have an order, such as the steps of a recipe or the authors of a paper. The rules, downloads and data checks then expect one list, which can hold a value twice.',
        roles: ['steward', 'contributor', 'agent'],
        to: '{o}/browse',
        ask: 'Do any of your properties have values whose order matters?',
      },
      {
        id: 'inherited-type-rules',
        type: 'fix',
        title: 'Rules about types that contradict a broader class are reported',
        detail: 'If a class asks for a type that a broader class forbids, no record could follow both rules. The checks now say so.',
        roles: ['steward'],
        to: '{o}',
      },
    ],
  },
  {
    version: '0.75.0',
    date: '2026-12-25',
    title: 'Rust types, and rules about lists and types',
    changes: [
      {
        id: 'rust-types',
        type: 'feat',
        title: 'Download an ontology as Rust types',
        detail: 'Every version, draft and fork can be downloaded as one Rust file. Its types read and write JSON, and its check says in plain English what is wrong with a record, keeping what must be fixed apart from advice.',
        roles: ['steward', 'odi', 'agent'],
        to: '{o}/source?format=rust',
        ask: 'Would you use these types in a Rust project?',
      },
      {
        id: 'list-and-type-rules',
        type: 'feat',
        title: 'Rules about what a list includes, and about a record’s types',
        detail: 'A rule can now say that when a list includes one value it must, or must not, include another. Another new rule asks records of a class to state a second type, or never to state one.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse',
        ask: 'Is there a rule about your data that you still can’t write?',
      },
      {
        id: 'json-schema-real-dates',
        type: 'fix',
        title: 'The JSON Schema refuses days that don’t exist',
        detail: 'A date with a time on 29 February in an ordinary year used to pass the JSON Schema. It is now refused, as it already was in Concord’s own check.',
        roles: ['agent'],
        to: '{o}/source?format=jsonschema',
      },
    ],
  },
  {
    version: '0.74.0',
    date: '2026-12-25',
    title: 'Check plain JSON, and ask for an exact value',
    changes: [
      {
        id: 'json-schema',
        type: 'feat',
        title: 'Check plain JSON data without RDF tools',
        detail: 'Every version now has a JSON Schema, which checks JSON data in any programming language, and a context that says what its short names mean. The schema knows the rules between properties, properties that take a link or text, and the order of your codes.',
        roles: ['steward', 'odi', 'agent'],
        to: '{o}/source?format=jsonschema',
        ask: 'Would the people who send you data use it?',
      },
      {
        id: 'exact-value-rules',
        type: 'fix',
        title: 'A rule can ask for a number, a date or yes or no',
        detail: 'A rule that a property has a given value, such as 4, refused all data unless the property held text. It now takes the value as the property holds it. Ontologies that already have such a rule are put right too.',
        roles: ['steward', 'agent'],
        to: '{o}/validate',
      },
      {
        id: 'address-and-code-rules',
        type: 'feat',
        title: 'More rules without code',
        detail: 'A rule can now say how web addresses must start, that a yes or no must always be yes, and how many codes of one list a record needs. The list of allowed values can also name properties.',
        roles: ['steward'],
        to: '{o}/browse',
        ask: 'Is there a rule you still have to write by hand?',
      },
    ],
  },
  {
    version: '0.73.0',
    date: '2026-12-24',
    title: 'Clearer decisions, and nothing left waiting unseen',
    changes: [
      {
        id: 'votes-keep-rules',
        type: 'feat',
        title: 'Votes keep the rules they opened with',
        detail: 'Changing the policy no longer moves a vote that is already open on a change. Before you save, Concord lists what is open and what will happen to it: votes keep their rules, and changes in review follow the new ones.',
        roles: ['steward', 'member'],
        to: '{o}/governance',
      },
      {
        id: 'decision-record',
        type: 'fix',
        title: 'What was decided stays as it was decided',
        detail: 'A decided change keeps its result, tally, sign-offs and rules, even if people leave or the policy changes later. A rejected one says what was missing, such as too few votes or oversight’s approval.',
        roles: ['steward', 'contributor', 'member'],
        to: '{o}/changes',
      },
      {
        id: 'reasons-quoted',
        type: 'feat',
        title: 'Say why, and see why',
        detail: 'Objecting, asking for changes or vetoing now asks for a reason, which is quoted with your name beside the decision. Each button says what it does under your group’s rules, and “Next” names who a change is waiting for.',
        roles: ['member', 'steward', 'odi', 'contributor'],
        to: '{o}/changes',
        ask: 'Was it clear what each button would do?',
      },
      {
        id: 'propose-again',
        type: 'feat',
        title: 'Propose a change again, or close it with an answer',
        detail: 'A rejected or withdrawn change can be copied into a new draft. A request with no edits can be closed with an answer, and can’t be approved or merged by mistake. You can comment on a change at any stage.',
        roles: ['contributor', 'steward'],
        to: '{o}/changes',
      },
      {
        id: 'news-of-your-work',
        type: 'feat',
        title: 'Hear what became of your work',
        detail: 'The home page tells you when your change was merged or published, what was decided about your use case, and when someone answers on a change you took part in. It also lists use cases to decide on and problems people have reported.',
        roles: [],
        to: '/#waiting',
        ask: 'Is anything missing from the list, or in it for no reason?',
      },
      {
        id: 'activity-members-rules',
        type: 'feat',
        title: 'Activity shows who changed members and rules',
        detail: 'Activity shows who added or removed someone, whose roles changed from what to what, and what a new policy changed. People who have left keep their names in the history. Only someone with oversight can give others oversight; while nobody has it, an owner names the first person.',
        roles: ['steward', 'odi'],
        to: '{o}/governance',
      },
      {
        id: 'meetings-corrected',
        type: 'feat',
        title: 'Correct, date or delete a meeting',
        detail: 'Whoever uploaded a meeting, and editors, can rename it, give its date, correct or remove lines, or delete it. You can upload ordinary minutes too, and notes with no named speaker are kept.',
        roles: ['member', 'steward'],
        to: '{o}/meetings',
      },
      {
        id: 'use-case-quotes',
        type: 'feat',
        title: 'Know when a use case quotes you',
        detail: 'A use case made from a meeting says who it quotes. If that is you, you can withdraw your words. Sharing one more widely asks first and offers an anonymised version, and you can edit a use case after you finish it.',
        roles: ['member', 'contributor'],
        to: '{o}/use-cases',
      },
      {
        id: 'full-release-notes',
        type: 'feat',
        title: 'Release notes that list everything, what breaks first',
        detail: 'A drafted release lists every change in plain sentences, starting with what can break existing data. The migration script for a major version can be downloaded from the release and its public page.',
        roles: ['steward', 'contributor'],
        to: '{o}/releases',
      },
      {
        id: 'report-followed',
        type: 'feat',
        title: 'Follow a problem you reported',
        detail: 'Someone who reports a problem from a public page without an account gets a private link that shows where it stands, and the reason if it is dismissed.',
        roles: [],
      },
      {
        id: 'whose-standard',
        type: 'feat',
        title: 'Say whose standard it is',
        detail: 'Under Ontology details, propose the publisher, creators and contributors. The group agrees them like any other change, and they show on the public page and in every file.',
        roles: ['steward'],
        to: '{o}',
      },
      {
        id: 'clearer-start',
        type: 'fix',
        title: 'Starting a group is clearer',
        detail: 'New ontology says whom each policy suits, an invitation explains the group and each role, and first steps says who is still needed. Governance says what a release really waits for. A link to something you can’t see says so.',
        roles: ['steward'],
        to: '/',
      },
      {
        id: 'first-hour-dead-ends',
        type: 'fix',
        title: 'Fewer dead ends in the first hour',
        detail: 'A revision that no edit came of keeps the edits you had. Two people rewording the same term can both finish. Checking data says when nothing in it was checked, and writes an example record to start from. Property boxes in the diagram can take a code list.',
        roles: ['steward', 'contributor'],
        to: '{o}/validate',
      },
    ],
  },
  {
    version: '0.72.0',
    date: '2026-12-24',
    title: 'Rules between properties, and links or text',
    changes: [
      {
        id: 'field-rules',
        type: 'feat',
        title: 'Say how the properties of a record go together',
        detail: 'A rule on a class can now be about several properties: one date comes before another, an email or a phone is needed, or a closed loan needs a closing date. Data checks and public pages say these rules in plain words, with your own message if you give one, and agents can propose them.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse',
        ask: 'Could you say the rule you had in mind?',
      },
      {
        id: 'link-or-text',
        type: 'feat',
        title: 'A property can take a link or text',
        detail: 'A location can be a place on one class and an address in words on another. You can add such a property, or change one you have and change it back. A file that declares a property as both kinds now opens, with an explanation.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse?new=link-or-text',
      },
      {
        id: 'code-order-and-datatypes',
        type: 'feat',
        title: 'Put a code list in order, and allow datatypes as values',
        detail: 'Codes can have an order of their own, which pages and rules then follow. A rule can also list the datatypes that a link may point to. Two codes with the same label in one list now give a warning.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse',
      },
      {
        id: 'licence-and-reuse',
        type: 'feat',
        title: 'Start without a licence, and stop reusing a term',
        detail: 'You can start from a file that has no licence, and pages say so until you add one. A term you reuse can be let go once nothing uses it, and Dublin Core’s contributor can now be used in your own data.',
        roles: ['steward', 'contributor'],
        to: '/',
      },
      {
        id: 'typo-and-large-forks',
        type: 'fix',
        title: 'Better help with misspelt names, and faster large forks',
        detail: 'A misspelt class in your data is now met with the class you meant, not with a property. Forks of large ontologies open and update much faster.',
        roles: ['contributor', 'agent'],
        to: '{o}/validate',
      },
    ],
  },
  {
    version: '0.71.0',
    date: '2026-12-24',
    title: 'Say more with a rule, and propose exact edits',
    changes: [
      {
        id: 'allowed-codes',
        type: 'feat',
        title: 'Allow just some codes of a list',
        detail: 'A class rule can now allow just some codes of a code list, and a code can be in several lists.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse',
        ask: 'Could you limit a class to the codes you wanted?',
      },
      {
        id: 'rule-messages',
        type: 'feat',
        title: 'Give a rule its own message',
        detail: 'A rule on a class can now carry its own message, in any language, for people whose data breaks it, and a rule about a link can ask for values with a web address of their own.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse',
      },
      {
        id: 'exact-agent-edits',
        type: 'feat',
        title: 'Agents can propose the exact edits they want',
        detail: 'Connected agents can now propose the exact edits they want, try them out first without saving anything, and build up a large model as a draft over several steps. A change request can hold up to 1,000 edits instead of 500.',
        roles: ['agent', 'steward'],
        to: '/connect',
      },
    ],
  },
  {
    version: '0.70.1',
    date: '2026-12-24',
    title: 'Held versions are waiting for you',
    changes: [
      {
        id: 'waiting-held-versions',
        type: 'fix',
        title: 'Versions held from the public are listed as waiting for you',
        detail: 'A version published before Concord asked for approval stays closed to the public until an owner or steward approves it. Only Governance said so. Now it is also on the home page, on the ontology’s Overview and in your feed.',
        roles: ['steward'],
        to: '/#waiting',
      },
      {
        id: 'overview-new-owner',
        type: 'fix',
        title: 'Overview names the owner you are asked about',
        detail: 'When a proposed owner was all that waited for you, an ontology’s Overview said “0 changes are waiting for you” and listed nothing. Now it links to the decision.',
        roles: ['steward', 'odi', 'member'],
        to: '{o}',
      },
    ],
  },
  {
    version: '0.70.0',
    date: '2026-12-23',
    title: 'Choose a new ontology’s web address',
    changes: [
      {
        id: 'ontology-address',
        type: 'feat',
        title: 'Give a new ontology an address of your own',
        detail: 'When you start an ontology you can say where its terms live, such as https://example.org/vol#. Before, only a file could bring its own address. Leave it empty and Concord makes one, as before.',
        roles: ['steward'],
        to: '/',
      },
    ],
  },
  {
    version: '0.69.0',
    date: '2026-12-23',
    title: 'Archive an ontology',
    changes: [
      {
        id: 'archive-ontology',
        type: 'feat',
        title: 'Set a finished ontology aside',
        detail: 'An owner can archive an ontology at the bottom of Governance. Everything stays readable and published addresses keep working, but nothing new can be added until an owner restores it. The home page lists archived ontologies separately.',
        roles: ['steward'],
        to: '{o}/governance',
      },
    ],
  },
  {
    version: '0.68.1',
    date: '2026-12-23',
    title: 'Oversight is asked about every major release',
    changes: [
      {
        id: 'oversight-asked-on-majors',
        type: 'fix',
        title: 'Major releases no longer skip oversight',
        detail: 'Where oversight has the final say, a major release needs its approval. Under a policy with no vote on releases nobody asked for it, and a steward could publish. Now oversight gets a vote of its own, open for 7 days. It can also still approve a release after a call for consensus has ended.',
        roles: ['steward', 'odi'],
        to: '{o}/releases',
      },
    ],
  },
  {
    version: '0.68.0',
    date: '2026-12-23',
    title: 'A veto can stop a release',
    changes: [
      {
        id: 'release-veto',
        type: 'feat',
        title: 'Veto a release',
        detail: 'A role with a veto can now stop a release until it is published, with a reason everyone sees. The policy page always said so, but there was no way to do it. The same changes can’t be drafted again until the veto is lifted or something else merges. A No vote is still only a vote.',
        roles: ['steward', 'odi'],
        to: '{o}/releases',
      },
    ],
  },
  {
    version: '0.67.0',
    date: '2026-12-23',
    title: 'Profiles, advice and rules on a class page, and releases by an agent',
    changes: [
      {
        id: 'profiles',
        type: 'feat',
        title: 'Make an ontology a profile of others',
        detail: 'A profile’s rules about another vocabulary’s classes hold only for data that follows it, so publishing them says nothing about everyone else’s. Choose it when you start an ontology, or later on its overview page as a change request.',
        roles: ['steward', 'contributor'],
        to: '{o}',
      },
      {
        id: 'advice-rules',
        type: 'feat',
        title: 'Give advice as well as rules',
        detail: 'A rule on a class can now be a “should” or a “may” as well as a “must”. Data that breaks only advice is valid and gets a warning or a note.',
        roles: ['steward', 'contributor', 'member'],
        to: '{o}/browse',
      },
      {
        id: 'class-rules',
        type: 'feat',
        title: 'Add and remove rules on a class page',
        detail: 'A class page in Browse has “Add a rule”: how many values a property has, and of which type. A rule can also be about a thing’s name or description (rdfs:label and rdfs:comment), which the logic check leaves out and the shapes keep.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse',
      },
      {
        id: 'agent-release',
        type: 'feat',
        title: 'An agent can release your ontology',
        detail: 'A connected agent can say what the next release would be and, when you agree, publish it. Your role and the voting policy apply as they do on the website.',
        roles: ['agent', 'steward'],
        to: '/connect',
      },
      {
        id: 'profile-files',
        type: 'fix',
        title: 'Start from a file that only sets rules for other vocabularies’ terms',
        detail: 'Such a profile, including one Concord published, used to be refused because none of the terms were its own.',
        roles: ['steward'],
      },
      {
        id: 'large-numbers',
        type: 'fix',
        title: 'Rules with large numbers no longer stop the logic check',
        detail: 'With “at most 100”, the check used to refuse the whole ontology. It now leaves out or relaxes the number, says so, and the shapes keep it. “At least 0” and names with an underscore no longer lose the compact SHACL file.',
        roles: ['steward', 'contributor'],
      },
    ],
  },
  {
    version: '0.66.0',
    date: '2026-12-23',
    title: 'Ready for groups to run on their own',
    changes: [
      {
        id: 'waiting-for-you',
        type: 'feat',
        title: 'See everything waiting for you in one place',
        detail: 'The home page lists what needs you in every ontology you take part in, soonest to close first: reviews, votes, changes sent back to you, new owners to decide on, releases to publish, and answers to your own changes. The count is in the header on every page.',
        roles: ['steward', 'contributor', 'member', 'odi'],
        to: '/',
      },
      {
        id: 'waiting-feed',
        type: 'feat',
        title: 'Reminders in your feed reader, Slack or Teams',
        detail: 'Concord sends no email. In your profile you can create a private feed address that gets an entry when something starts waiting for you, and another before it closes. The “Nudge reviewers” setting in a policy used to do nothing; it now controls that second entry.',
        roles: ['steward', 'member', 'odi'],
        to: '/settings',
      },
      {
        id: 'download-everything',
        type: 'feat',
        title: 'Keep a copy of your group’s whole record',
        detail: 'Under Source & export, download one file with every release, change request, review, vote, use case and decision that you may see.',
        roles: ['steward', 'odi'],
        to: '{o}/source',
      },
      {
        id: 'policy-gaps',
        type: 'feat',
        title: 'See which rules your group can’t meet',
        detail: 'Governance lists rules the present members can’t meet, such as two approvals in a group with one reviewer, and says what would fix each. A change held up by one says so, where it used to wait for ever.',
        roles: ['steward', 'odi'],
        to: '{o}/governance',
      },
      {
        id: 'leave-a-group',
        type: 'feat',
        title: 'Leave a group',
        detail: 'You can take yourself out of a group, under Members and roles. The only owner has to hand ownership over first.',
        roles: ['contributor', 'member', 'odi'],
        to: '{o}/governance#roles',
      },
      {
        id: 'demo-account-warnings',
        type: 'feat',
        title: 'Demo accounts say what they can lose',
        detail: 'A demo account lives in one browser. Joining a group, starting an ontology and signing out now say so before you lose anything, and offer a lasting sign-in where there is one.',
        roles: ['steward', 'contributor'],
        to: '/',
      },
      {
        id: 'own-clock',
        type: 'fix',
        title: 'Fast-forwarding moves one ontology only',
        detail: 'Every ontology now has its own clock. Fast-forwarding the demo used to move the whole site, which ended other groups’ reviews and votes early and dated their releases in the future. A group whose owner signs in with their own account can’t be fast-forwarded at all.',
        roles: ['steward', 'member'],
        to: '{o}',
      },
      {
        id: 'member-emails',
        type: 'fix',
        title: 'Email addresses are private',
        detail: 'The list of an ontology’s members showed their email addresses and sign-in account numbers to anyone signed in. Other people now get only names, pictures and organisations.',
        roles: [],
        to: '{o}/governance#roles',
      },
      {
        id: 'always-an-owner',
        type: 'fix',
        title: 'An ontology always has an owner',
        detail: 'A steward could remove the only owner, after which nobody could change the policy. Only an owner can change another owner now, and the last one can’t be removed.',
        roles: ['steward'],
        to: '{o}/governance#roles',
      },
      {
        id: 'owner-votes',
        type: 'fix',
        title: 'Votes on a new owner are decided',
        detail: 'Where the policy puts a new owner to the members or to oversight, the proposal now opens on Governance with a deadline and takes effect when it passes. It used to be saved and never decided.',
        roles: ['steward', 'member', 'odi'],
        to: '{o}/governance',
      },
      {
        id: 'oversight-major-release',
        type: 'fix',
        title: 'Oversight can approve major releases',
        detail: 'Where oversight has the final say, its yes vote on a major release is now the approval the policy asks for. No such release could be published before.',
        roles: ['odi', 'steward'],
        to: '{o}/releases',
      },
      {
        id: 'reset-demo-only',
        type: 'fix',
        title: 'Resetting the demo leaves everything else alone',
        detail: 'A reset used to clear every ontology and account on the site. It now replaces the demo ontology only, and only administrators can do it on a shared site.',
        roles: ['steward'],
        to: '/alpha',
      },
      {
        id: 'simulated-members-real-groups',
        type: 'fix',
        title: 'Simulated members stay out of real groups',
        detail: 'Anyone trying the demo can act as a simulated member, so a group whose owner signs in with their own account can no longer give one a role. Any already in such a group have left it, and their say on changes still open is withdrawn.',
        roles: ['steward'],
        to: '{o}/governance#roles',
      },
      {
        id: 'merge-without-validation',
        type: 'fix',
        title: 'Turning validation off works',
        detail: 'With validation not required by the policy, a change with failing checks could be approved but never merged. It can now be merged.',
        roles: ['steward'],
        to: '{o}/governance',
      },
    ],
  },
  {
    version: '0.65.0',
    date: '2026-12-23',
    title: 'An agent can start an ontology for you',
    changes: [
      {
        id: 'agent-create-ontology',
        type: 'feat',
        title: 'An agent can start an ontology for you',
        detail: 'A connected coding agent can start an ontology that you own, empty or from an OWL file, and choose whether you approve your own changes. Later changes still go through change requests.',
        roles: ['agent', 'steward'],
        to: '/connect',
      },
      {
        id: 'reuse-codes',
        type: 'feat',
        title: 'Code lists can hold terms other vocabularies define',
        detail: 'When you add a code, choose “Use a term another vocabulary defines” and give its address, such as https://schema.org/EventCancelled. Data that uses that address then passes the checks, and nothing new is minted.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse?new=code-list',
      },
      {
        id: 'one-address-one-ontology',
        type: 'fix',
        title: 'Two ontologies can’t claim the same address',
        detail: 'Starting an empty ontology with a namespace another one on Concord already uses is now refused, as it already was for one started from a file. So is a namespace that isn’t a full address: one with a space in it used to stop the list of ontologies from loading.',
        roles: ['steward'],
        to: '/',
      },
      {
        id: 'reuse-dublin-core',
        type: 'fix',
        title: 'Your data can use Dublin Core dates and titles',
        detail: 'Reusing dcterms:created, dcterms:modified or dcterms:title was refused, because Concord writes them about the ontology itself. They can now be reused as datatype properties and required, limited or typed like any other.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse?new=reuse',
      },
      {
        id: 'reused-term-prefixes',
        type: 'fix',
        title: 'Reused terms are written with their usual prefix',
        detail: 'A term reused from a well-known vocabulary, such as Dublin Core or schema.org, is written as dcterms:title or schema:Place rather than by its whole address.',
        roles: ['contributor'],
        to: '{o}/browse?new=reuse',
      },
      {
        id: 'code-list-on-class',
        type: 'feat',
        title: 'Say which records a code list is for',
        detail: 'When you use a code list for a property you can now choose a class, such as event status on Event. For a property that another vocabulary defines you have to: a rule on the property itself would be a claim about everyone’s data, not only yours.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse?new=code-list',
      },
      {
        id: 'imported-class-code-lists',
        type: 'fix',
        title: 'Imported ontologies: class rules that name a code list are now checked',
        detail: 'If an ontology you imported limits a property to a code list on one class, its shapes used to check only that the value was a link. They now check that it is one of the codes, in released versions too, so data with other values stops passing.',
        roles: ['steward'],
        to: '{o}/validate',
      },
      {
        id: 'release-imported-file',
        type: 'feat',
        title: 'Release an ontology straight from its file',
        detail: 'An ontology you started from a file can have its first release before any change is merged. It is approved the way new terms are, and its number follows on from the version the file says it is.',
        roles: ['steward'],
        to: '{o}/releases',
      },
      {
        id: 'rdfs-class-reasoning',
        type: 'fix',
        title: 'Vocabularies written in RDFS can be reasoned over',
        detail: 'An ontology with even one class typed only rdfs:Class or property typed only rdf:Property, as many published vocabularies have, could not be checked by the reasoner, so changes to it could not merge. A property like that takes no part in the reasoning, and the result says so.',
        roles: ['steward', 'contributor'],
        to: '{o}/validate',
      },
      {
        id: 'compact-shapes-shacl-terms',
        type: 'fix',
        title: 'Compact shapes for ontologies about shapes',
        detail: 'If a property’s values were SHACL shapes, the shapes could not be written in compact syntax and that download was missing from the release.',
        roles: ['steward'],
        to: '{o}/releases',
      },
    ],
  },
  {
    version: '0.64.0',
    date: '2026-12-23',
    title: 'Look after an ontology on your own, starting from a file you have',
    changes: [
      {
        id: 'start-from-file',
        type: 'feat',
        title: 'Start from an ontology you already have',
        detail: 'New ontology can take an OWL file, in Turtle or RDF/XML. Its terms, addresses and metadata are kept, and the form fills in what the file leaves out. A file with no licence is asked for one, and a file with SHACL shapes in it is refused, because Concord writes the shapes from the ontology.',
        roles: ['steward'],
        to: '/',
        ask: 'Did your own ontology file import cleanly, and was anything lost?',
      },
      {
        id: 'define-datatypes',
        type: 'feat',
        title: 'Define datatypes',
        detail: 'Browse has a New datatype form: a list of allowed values, a range of numbers, or text of a certain length or pattern, which properties can then use. They reach the generated shapes, LinkML, the public page and the agent skill, and changes that stop existing data passing are major.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse?new=datatype',
        ask: 'Could you say what your data allows with a list, a range or a pattern?',
      },
      {
        id: 'reuse-terms',
        type: 'feat',
        title: 'Reuse terms from other vocabularies',
        detail: 'Reuse a term, on Browse, adds a class or property that another vocabulary defines, such as schema:Place, under its own address. Rules this ontology puts on a reused class now appear in the shapes, LinkML and agent skill it generates. The shapes also now refuse text or a number where a property links to another thing.',
        roles: ['steward', 'contributor'],
        to: '{o}/browse?new=reuse',
      },
      {
        id: 'solo-maintainer',
        type: 'feat',
        title: 'A governance policy for one person',
        detail: 'Under the new Solo maintainer policy the owner can approve their own changes, once the checks pass. Other people’s changes still wait for the owner, and changes an AI drafted still say when nobody but the author reviewed them. Any policy can now let approvers approve what they wrote, one level at a time.',
        roles: ['steward'],
        to: '{o}/governance',
        ask: 'Is it clear who can approve what under Solo maintainer?',
      },
    ],
  },
  {
    version: '0.63.0',
    date: '2026-12-17',
    title: 'Change and release levels follow what the reasoner entails',
    changes: [{
      id: 'entailment-versioning',
      type: 'feat',
      title: 'Change and release levels follow what the reasoner entails',
      detail: 'Edits that are each minor can together change what existing classes mean: a new class under Place, with Person placed under it, makes every person a place. When the rules find nothing major, Concord now asks the reasoner what the ontology entails before and after, over the classes that already existed. If a subclass relation between them appears or disappears, or a class can no longer have members, the change or release is major, and the level badge, the Draft a release dialog and the release page say which classes changed and through which new class.',
      roles: ['steward', 'contributor'],
      to: '{o}/releases',
      ask: 'Did a change or release come out major because of what the reasoner found, and did the reason make sense?',
    }],
  },
  {
    version: '0.62.0',
    date: '2026-12-17',
    title: 'Choose whether problems in imported ontologies block a change',
    changes: [{
      id: 'import-checks-policy',
      type: 'feat',
      title: 'Choose whether problems in imported ontologies block a change',
      detail: "Every change is checked together with the ontologies it imports, and by default only this ontology's own problems fail it. An owner can now make two more things fail validation in the governance policy: an import that can't be loaded, and a class that an imported ontology makes impossible. A change that fails can't be approved or merged, and the checks say which rule it fails. Turning a rule on or off counts at once for open changes already checked; merged changes keep their verdict.",
      roles: ['steward'],
      to: '{o}/governance',
      ask: 'Would you want problems in the ontologies you import to block your own changes?',
    }],
  },
  {
    version: '0.61.0',
    date: '2026-12-17',
    title: 'W3C template: the Working Group decides releases, and they publish themselves',
    changes: [{
      id: 'w3c-releases-in-working-group',
      type: 'feat',
      title: 'W3C template: the Working Group decides releases, and they publish themselves',
      detail: 'Under the W3C Working Group template, Concord now drafts a release when approved changes merge and publishes it as soon as the Working Group agrees, so nobody has to press Publish. A patch or minor release passes if nobody objects within a week, and a No turns it into a vote. A major release goes to a 14-day Working Group vote instead of a 28-day Advisory Committee ballot. Ontologies that already use the template keep their current rules.',
      roles: ['steward', 'member'],
      to: '{o}/releases',
    }],
  },
  {
    version: '0.60.0',
    date: '2026-12-17',
    title: 'Votes close as soon as the result is certain',
    changes: [{
      id: 'vote-early-close',
      type: 'feat',
      title: 'Votes close as soon as the result is certain',
      detail: "A vote on a change or a release now closes the moment the votes still to come can't change the result, instead of waiting for its closing date or for everyone to vote. It passes once quorum is met and yes would still win if everyone left voted no; it fails once yes couldn't win even if everyone left voted yes. Abstentions count towards quorum only. Vetoes and oversight approval still apply, and nobody can vote once it has closed.",
      roles: ['steward', 'member', 'odi'],
      to: '{o}/changes',
      ask: 'Did a vote closing early ever surprise you, or cut off someone who still wanted to have their say?',
    }],
  },
  {
    version: '0.59.0',
    date: '2026-12-17',
    title: 'Check competency questions against expected answers',
    changes: [{
      id: 'cq-expected-answers',
      type: 'feat',
      title: 'Check competency questions against expected answers',
      detail: "A competency question's test used to pass whenever it returned any answer. Its author or an editor can now say what it should return: yes or no for an ASK query, or rows for a SELECT query, either exactly these rows or at least these. The question then passes only when the answer matches, and the use case page and the ontology's health show the rows that were missing or not expected. Questions without an expected answer work as before. Agents can do the same over MCP.",
      roles: ['steward', 'contributor', 'agent'],
      to: '{o}/use-cases',
      ask: 'Did setting an expected answer catch a question that looked answered but was wrong?',
    }],
  },
  {
    version: '0.58.1',
    date: '2026-12-16',
    title: 'Release numbers match the changes published',
    changes: [{
      id: 'release-version-accuracy',
      type: 'fix',
      title: 'Release numbers match the changes published',
      detail: 'Releases count changes merged after drafting. By default, merges wait during a release vote. Owners can turn this off on the Governance page. If another change merges, the release needs a fresh decision. Downloads use the same version address as the release page, first releases no longer point to an unpublished draft, and failed checks clear the old change level.',
      roles: ['steward', 'contributor', 'member'],
      to: '{o}/releases',
    }],
  },
  {
    version: '0.58.0',
    date: '2026-12-16',
    title: 'Draft changes from new use cases without being asked',
    changes: [{
      id: 'auto-draft-changes',
      type: 'feat',
      title: 'Draft changes from new use cases without being asked',
      detail: "An ontology's governance policy can now have Concord draft a change request on its own when use cases from interviews, calls, agents or forms become public and ready. It waits until new ones stop arriving so they are drafted together, tries at most three times a day, and never drafts from the same use case twice. As with any change drafted from use cases, nothing is published until an editor, steward or owner approves it. It is off unless an owner turns it on.",
      roles: ['steward'],
      to: '{o}/governance',
      ask: 'Would you turn on automatic drafting for a standard you look after? What would make you trust it?',
    }],
  },
  {
    version: '0.57.0',
    date: '2026-12-16',
    title: 'A W3C Working Group governance template',
    changes: [{
      id: 'w3c-process-template',
      type: 'feat',
      title: 'A W3C Working Group governance template',
      detail: "A new template follows the W3C Process, using the Dataset Exchange Working Group as its example. Roles are named Chair, Editor, Participant, AC representative and Team Contact. New terms are accepted if nobody objects during a Call for Consensus, breaking changes also need the Chair's sign-off, an objection leads to a vote called by the Chair, and versions with new or changed terms go to a 28-day ballot of AC representatives. Templates are examples. Start from one and change any rule.",
      roles: ['steward'],
      to: '{o}/governance',
    }],
  },
  {
    version: '0.56.0',
    date: '2026-12-16',
    title: 'New to Concord? Start with the walkthrough',
    changes: [{
      id: 'newcomer-walkthrough-prompt',
      type: 'feat',
      title: 'New to Concord? Start with the walkthrough',
      detail: 'The first time you open Concord’s home page in a browser, a pop-up offers the walkthrough videos. If you’ve used Concord before, close it and it won’t ask again.',
      roles: [],
      to: '/welcome',
    }],
  },
  {
    version: '0.55.0',
    date: '2026-12-10',
    title: 'A plain, unbranded Concord',
    changes: [{
      id: 'unbranded',
      type: 'feat',
      title: 'A plain, unbranded Concord',
      detail: 'The default look is now simply called Concord and shows only Concord’s own mark, and the app no longer names an organisation behind it. The governance role for an outside body is now called Oversight, and its policy template Independent oversight; they work as before.',
      roles: [],
      to: '/appearance',
    }],
  },
  {
    version: '0.54.1',
    date: '2026-12-08',
    title: 'Up-to-date descriptions of the demo’s people',
    changes: [{
      id: 'demo-wording-refresh',
      type: 'fix',
      title: 'Up-to-date descriptions of the demo’s people',
      detail: 'The simulated working group’s profiles and the demo standard’s description now follow the latest wording, also on servers that were set up before it changed.',
      roles: [],
      to: '/welcome',
    }],
  },
  {
    version: '0.54.0',
    date: '2026-12-01',
    title: 'Say where AI drafted the edits, and what only you can say about your data',
    changes: [{
      id: 'ai-drafting-disclosure',
      type: 'feat',
      title: 'Say where AI drafted the edits',
      detail: 'A change request whose edits were drafted by AI says so, and once merged says whether someone other than its author approved them themselves (not through autopilot). Each published version says how many of its changes were drafted with AI, in Concord and on its public page.',
      roles: ['steward', 'contributor', 'member'],
      to: '{o}/changes',
      ask: 'Did the note on AI-drafted edits help you decide how closely to check them?',
    }, {
      id: 'dataset-metadata-advice',
      type: 'feat',
      title: 'Validate data asks for a dataset’s licence, publisher and source',
      detail: 'When the data describes a dataset, Validate data now says whether it gives its licence, publisher, contact point, how current it is and where it came from, with the property to add. No tool can work these out from the data. It is advice, so it never changes whether the data conforms; the validation API and agents get it too.',
      roles: ['contributor', 'member', 'agent'],
      to: '{o}/validate',
      ask: 'Was the advice about licence, publisher and source useful, or did it get in the way?',
    }],
  },
  {
    version: '0.53.0',
    date: '2026-11-30',
    title: 'An agent skill for every version',
    changes: [{
      id: 'agent-skill-per-version',
      type: 'feat',
      title: 'Give a coding agent the standard as a skill',
      detail: 'Every version\'s public page now has Use with AI agents on its Download and cite tab: a SKILL.md generated from that version, with its terms, an example, how to check data against it, the questions conforming data should answer, and rules such as never inventing terms. Each release also stores it beside its page.',
      roles: ['agent', 'member'],
      to: '/def/volunteering#tab-download',
      ask: 'Did the agent skill help an agent produce data that passed the check, and was anything in it missing or confusing?',
    }],
  },
  {
    version: '0.52.3',
    date: '2026-11-13',
    title: 'Pages load faster',
    changes: [{
      id: 'faster-first-load',
      type: 'perf',
      title: 'Pages load faster',
      detail: 'Pages download when you open them, so signing in and opening the hub need less JavaScript. The page you are on stays in view while the next one downloads, and pages kept on this device still open offline.',
      roles: [],
      to: '/',
    }],
  },
  {
    version: '0.52.2',
    date: '2026-11-13',
    title: 'Tidier demo, clearer outcomes and a compact walkthrough button',
    changes: [
      {
        id: 'tidier-demo-lists', type: 'fix', title: 'Less clutter in the demo',
        detail: 'Deployment checks withdraw their sample work. Open use cases hide other people’s drafts, and the first interview answer gives an untitled use case a short title.',
        roles: ['contributor', 'steward', 'agent'], to: '{o}/use-cases',
      },
      {
        id: 'searchable-member-list', type: 'fix', title: 'Find a member in a large working group',
        detail: 'Governance summarises up to eight members, with role holders and recently active people first. Larger groups have a member search.',
        roles: ['steward', 'member', 'odi'], to: '{o}/governance#roles',
      },
      {
        id: 'consistent-open-change-count', type: 'fix', title: 'Open change counts agree',
        detail: 'The header counts submitted changes. Overview shows those changes and your own drafts, marked Your draft; the Changes list still includes all drafts.',
        roles: ['steward', 'contributor', 'member'], to: '{o}',
      },
      {
        id: 'activity-future-calendar-date', type: 'fix', title: 'Clear dates on future activity',
        detail: 'Activity recorded after your governance clock shows a calendar date and stays in date order.',
        roles: ['steward', 'contributor', 'member', 'odi', 'agent'], to: '/',
      },
      {
        id: 'compact-walkthrough-control', type: 'fix', title: 'A compact walkthrough button',
        detail: 'The corner guide shows just its step, becoming a small compass button on phones. Space below the footer keeps it clear of page content.',
        roles: ['steward', 'contributor', 'member', 'odi', 'agent'], to: '{o}',
      },
      {
        id: 'phone-ontology-navigation', type: 'fix', title: 'Clearer navigation on phones',
        detail: 'Active section tabs stay in view and faded edges show when more tabs are available. The persona banner keeps the role list in its accessible name on small screens.',
        roles: ['steward', 'contributor', 'member', 'odi', 'agent'], to: '{o}/governance',
      },
      {
        id: 'closed-change-outcomes', type: 'fix', title: 'Closed changes explain the decision',
        detail: 'Decision cards name the outcome, date and available vote tally, veto, sign-offs or withdrawal actor. Approval details remain one click away.',
        roles: ['steward', 'contributor', 'member', 'odi'], to: '{o}/changes?status=all',
      },
      {
        id: 'import-secondary-control', type: 'fix', title: 'Import an ontology looks like a button',
        detail: 'The Overview import control uses the same secondary button style as other actions.',
        roles: ['steward', 'contributor', 'agent'], to: '{o}',
      },
      {
        id: 'browse-starting-summary', type: 'fix', title: 'Browse starts with a useful summary',
        detail: 'Browse opens with class and property counts and up to twelve linked top-level classes, each with its definition below. Larger lists show how many remain, and the diagram is one click away.',
        roles: ['steward', 'contributor', 'member', 'odi', 'agent'], to: '{o}/browse',
      },
      {
        id: 'waiting-release-prompt', type: 'fix', title: 'Draft releases appear in your waiting work',
        detail: 'Stewards and owners see nonempty draft releases in the Overview’s waiting list, with a link to review and publish them.',
        roles: ['steward'], to: '{o}',
      },
      {
        id: 'health-question-total', type: 'fix', title: 'Health distinguishes questions from tests',
        detail: 'Overview counts the questions you can see and says how many have been tested, including when none have executable tests yet.',
        roles: ['steward', 'contributor', 'member', 'odi', 'agent'], to: '{o}#health',
      },
    ],
  },
  {
    version: '0.52.1',
    date: '2026-11-13',
    title: 'Signing in straight after signing out',
    changes: [{
      id: 'sign-in-after-sign-out',
      type: 'fix',
      title: 'Signing in straight after signing out keeps you signed in',
      detail: 'Signing in again in the moment after signing out could leave you back at the sign-in page. The new sign-in now waits until the old session has ended, and a slow connection no longer undoes it. Signing out also opens plain sign-in now, so the next person on this browser starts on their own first page, not the page the last person had open.',
      roles: [],
      to: '/',
    }],
  },
  {
    version: '0.52.0',
    date: '2026-11-13',
    title: 'Invite people to a working group',
    changes: [{
      id: 'invite-people', type: 'feat', title: 'Invite people to a working group',
      detail: 'Create a private invitation link with chosen roles, an expiry and a use limit. People sign in to join your group; revoke a link whenever you need to.',
      roles: ['steward'], to: '{o}/governance#roles',
    }],
  },
  {
    version: '0.51.0',
    date: '2026-11-13',
    title: 'A public list of standards',
    changes: [
      {
        id: 'public-catalogue',
        type: 'feat',
        title: 'A public list of standards',
        detail: 'Discover standards before signing in, with public pages, release details and machine-readable catalogues.',
        roles: ['member'],
        to: '/def',
      },
    ],
  },
  {
    version: '0.50.0',
    date: '2026-11-13',
    title: 'Edit a change request by hand',
    changes: [{
      id: 'edit-change-request-by-hand', type: 'feat', title: 'Edit a change request by hand',
      detail: 'Correct a request’s title and reason, reword or rename drafted terms, and remove individual edits before or during review. Renaming keeps references together, and saving new edits asks reviewers to look again.',
      roles: ['steward', 'contributor', 'member'], to: '{o}/changes',
    }],
  },
  {
    version: '0.49.0',
    date: '2026-11-13',
    title: 'First steps for a new standard, and editing its details',
    changes: [
      {
        id: 'new-standard-first-steps', type: 'feat', title: 'First steps for a new standard',
        detail: 'Follow four steps from a use case to a first release. Address checks wait until a version is published.',
        roles: ['steward'], to: '/',
      },
      {
        id: 'edit-standard-details', type: 'feat', title: 'Edit a standard’s details',
        detail: 'Owners and stewards can update the title, description and subject area used in Concord’s listing.',
        roles: ['steward'], to: '{o}',
      },
      {
        id: 'empty-browse-diagram', type: 'fix', title: 'A useful start in Browse and Diagram',
        detail: 'Empty views explain how to add the first terms. An empty Diagram stays at 100% zoom without an SVG error.',
        roles: [], to: '{o}/browse',
      },
      {
        id: 'new-standard-needs-description', type: 'fix', title: 'A new standard asks for its description',
        detail: 'Without a description in the ontology file, every change failed its checks. The New ontology dialog now requires one.',
        roles: ['steward'], to: '/',
      },
      {
        id: 'policy-edit-kept-on-refresh', type: 'fix', title: 'Policy edits survive a background refresh',
        detail: 'An edit made just after opening Governance could be dropped when the page refreshed, leaving Save policy disabled.',
        roles: ['steward'], to: '{o}/governance',
      },
    ],
  },
  {
    version: '0.48.2',
    date: '2026-11-13',
    title: "Public pages list only the standard's own terms, and smaller fixes",
    changes: [
      {
        id: 'public-own-terms',
        type: 'fix',
        title: "Public pages list only the standard's own terms",
        detail: 'Outside declarations are folded by vocabulary. Term search, counts and structured data list only terms the standard defines.',
        roles: ['steward', 'contributor', 'member', 'odi', 'agent'],
        to: '/def/volunteering',
      },
      {
        id: 'draft-release-next-step',
        type: 'fix',
        title: 'Draft releases explain when to publish',
        detail: 'The next step for a draft release is to publish when the version is ready.',
        roles: ['steward', 'odi'],
        to: '{o}/releases',
      },
      {
        id: 'held-version-example-availability',
        type: 'fix',
        title: 'Validate data opens cleanly for versions being reviewed',
        detail: 'Example data is offered only when its public file is available, including the approval and consent checks.',
        roles: ['steward', 'contributor', 'member', 'odi', 'agent'],
        to: '{o}/validate',
      },
      {
        id: 'changes-draft-wording',
        type: 'fix',
        title: 'The empty Changes list names Draft changes',
        detail: 'The hint uses the name of the action on Use cases.',
        roles: ['steward', 'contributor', 'member', 'odi', 'agent'],
        to: '{o}/changes',
      },
      {
        id: 'browse-and-code-keyboard-access',
        type: 'fix',
        title: 'Larger class tree controls and keyboard access to code views',
        detail: 'Expand and collapse controls have larger hit areas. Read-only code views have named keyboard focus and support scrolling with the arrow keys.',
        roles: ['steward', 'contributor', 'member', 'odi', 'agent'],
        to: '{o}/source',
      },
      {
        id: 'interview-storage-link',
        type: 'fix',
        title: 'The interview privacy note links the storage name',
        detail: "The note links to your Solid pod or Concord's private storage without printing the long address.",
        roles: ['steward', 'contributor', 'member', 'odi'],
        to: '{o}/use-cases',
      },
      {
        id: 'required-dialog-field-hints',
        type: 'fix',
        title: 'Creation dialogs explain what is required',
        detail: 'New ontology and New change request mark required fields and explain what is missing before their buttons can be used.',
        roles: ['steward', 'contributor', 'member', 'odi', 'agent'],
        to: '/',
      },
      {
        id: 'prefix-in-ontology-details',
        type: 'fix',
        title: 'The prefix appears with its namespace in Ontology details',
        detail: 'Hub cards focus on the title. Open Ontology details to read the prefix and namespace together.',
        roles: ['steward', 'contributor', 'member', 'odi', 'agent'],
        to: '/',
      },
    ],
  },
  {
    version: '0.48.1',
    date: '2026-11-11',
    title: 'Simpler Concord name in the header, page title and footer',
    changes: [
      {
        id: 'simpler-concord-name',
        type: 'fix',
        title: 'Simpler Concord name in the header, page title and footer',
        detail: 'The header, browser tab, home page and welcome page now just say Concord. The ODI logo still appears in the ODI look.',
        roles: [],
        to: '/',
      },
    ],
  },
  {
    version: '0.48.0',
    date: '2026-11-11',
    title: 'Code lists',
    changes: [{
      id: 'governed-code-lists', type: 'feat', title: 'Code lists',
      detail: "Ontologies can now hold code lists: controlled lists of codes such as activity types. Codes are proposed and approved like terms, and data checks reject codes that aren't in the list.",
      roles: ['steward', 'contributor', 'agent'], to: '{o}/browse',
      ask: 'Was proposing a code as easy as editing a term?',
    }],
    pr: 134,
  },
  {
    version: '0.47.0',
    date: '2026-11-11',
    title: 'Check data in a SPARQL endpoint',
    changes: [{
      id: 'validate-sparql-endpoint',
      type: 'feat',
      title: 'Check a live sample from your triplestore',
      detail: 'On Validate data, open Check data in a SPARQL endpoint to sample classes from the selected version. Your browser fetches the data directly, checks it here, and shows undefined terms and classes with no instances in the sample.',
      roles: [],
      to: '{o}/validate',
    }],
    pr: 131,
  },
  {
    version: '0.46.0',
    date: '2026-11-11',
    title: 'Propose changes from the Diagram',
    pr: 130,
    changes: [
      {
        id: 'diagram-proposals',
        type: 'feat',
        title: 'Propose changes from the Diagram: add classes, attributes, relationships and superclasses, then open one change request',
        detail: 'Build a proposal on the Diagram and review the proposed terms and links before opening one change request. Nothing changes until it is approved and merged. Unsent proposals stay on this device until sent, discarded or signed out.',
        roles: ['contributor', 'member', 'steward'],
        to: '{o}/browse?view=diagram',
        ask: 'Could you propose the classes and relationships you needed, and was it clear what would change?',
      },
    ],
  },
  {
    version: '0.45.0',
    date: '2026-11-10',
    title: 'Worked examples in every release',
    pr: 132,
    changes: [
      {
        id: 'worked-examples',
        type: 'feat',
        title: 'See the questions a standard can answer',
        detail: 'Public pages show worked examples with answers, queries and downloadable data, frozen with each release. On Validate data, use the version’s example data as a starting point.',
        roles: [],
        to: '/def/volunteering#tab-examples',
      },
    ],
  },
  {
    version: '0.44.2',
    date: '2026-11-10',
    title: 'The welcome page keeps its videos',
    changes: [
      {
        id: 'welcome-videos-kept',
        type: 'fix',
        title: 'The welcome page no longer says its videos are being recorded when they just couldn’t be loaded',
        detail:
          'When Concord couldn’t reach the place its videos are kept, the welcome page said they were being recorded for the next release, though nothing was. It now keeps showing the last videos it found, and if it has none, says plainly that they can’t be loaded right now.',
        roles: [],
        to: '/welcome',
      },
    ],
  },
  {
    version: '0.44.1',
    date: '2026-11-07',
    title: 'Validate data takes every value the ontology allows',
    pr: 117,
    changes: [
      {
        id: 'derived-datatypes-validate',
        type: 'fix',
        title: 'Numbers and dates written as a narrower type now pass Validate data',
        detail: 'A minimum age written as "16"^^xsd:unsignedByte, or a time written as an xsd:dateTimeStamp, was reported as the wrong type although the ontology allows it. Datatypes an ontology defines itself are now checked as the type they are based on, with their limits.',
        roles: ['agent', 'contributor'],
        to: '{o}/validate',
      },
    ],
  },
  {
    version: '0.44.0',
    date: '2026-11-07',
    title: 'Read Concord with no connection',
    pr: 116,
    changes: [
      {
        id: 'offline-reading',
        type: 'feat',
        title: 'Pages you have opened work offline',
        detail:
          'Concord now saves the app and the pages you open while signed in on this device. With no connection, or after a reload on a train, it opens as you and shows what it saved: lists, change requests, releases, use cases, meetings, the ontology itself. A notice says you’re offline. Changes still need a connection for now. Only your account can see what was saved, and signing out deletes it.',
        roles: [],
        to: '{o}/changes',
        ask: 'Did Concord show what you expected when you were offline? Was anything missing that you needed?',
      },
    ],
  },
  {
    version: '0.43.0',
    date: '2026-11-07',
    title: 'Fewer words on the welcome page and around the hub',
    changes: [
      {
        id: 'shorter-welcome',
        type: 'feat',
        title: 'A shorter welcome page and walkthrough start',
        detail:
          'The welcome page keeps one paragraph on what Concord is for, the videos and the note not to enter anything confidential; the aim cards, the numbered steps and the closing box are gone. On the walkthrough page, the version picker and the sign-in prompt fold into one “What’s new since you last tested?” link.',
        roles: [],
        to: '/welcome',
        ask: 'Did the welcome page tell you enough to get started?',
      },
      {
        id: 'less-repetition',
        type: 'feat',
        title: 'Less repetition on the overview, use cases, governance and Validate data',
        detail:
          'The overview line just counts classes, properties and use cases. Use case rows say who and when, with the rest on each use case’s page. Governance shows the policy template only while you edit the policy, and Validate data drops its standing line about size limits (an error says when data goes over one).',
        roles: [],
        to: '{o}',
      },
      {
        id: 'drafted-automatically',
        type: 'fix',
        title: 'A release the policy drafted says “Drafted automatically”',
        detail: 'It used to say “Drafted by someone”. FAIR check messages also count properly now (“1 keyword”, not “1 keyword(s)”).',
        roles: ['steward'],
        to: '{o}/releases',
      },
    ],
  },
  {
    version: '0.42.0',
    date: '2026-11-07',
    title: 'Ontologies checked with what they import, and federations',
    pr: 109,
    changes: [
      {
        id: 'import-checks',
        type: 'feat',
        title: 'Every change is checked together with the ontologies it imports',
        detail:
          'An ontology that imports another is now reasoned over with that ontology loaded, so a change that contradicts it is caught, and the checks say which import the problem comes from. Imports that aren’t on Concord are listed as not checked. The Overview shows what an ontology builds on, and anyone signed in can propose importing another.',
        roles: ['steward', 'contributor'],
        to: '{o}#imports-title',
        ask: 'When an import causes a problem, is it clear what to change?',
      },
      {
        id: 'federations',
        type: 'feat',
        title: 'Federations: check that ontologies work together (Advanced features)',
        detail:
          'With Advanced features on, the hub links to Federations: sets of ontologies, each at a chosen release or following its working draft, that are meant to be used together. Concord checks them alone and together and says which pair conflicts. A change to an ontology that follows its draft is checked against each federation it is in; if the ontology’s owners committed it to the federation, a change that breaks it fails.',
        roles: ['steward'],
        to: '/f',
        ask: 'Would you use a federation to keep related standards consistent?',
      },
      {
        id: 'federation-releases',
        type: 'feat',
        title: 'Federation releases pin every ontology to its content hash',
        detail:
          'A federation’s owners can publish a release once every ontology in it is at a release and they work together. It pins each ontology, and everything they import, to its version and an RDFC-1.0 content hash, with the hash of the SHACL shapes derived from them, and is published as an ontology anyone can import at /def/fed/<name>/<version>. The next version is suggested from how the ontologies moved.',
        roles: ['steward'],
        to: '/f',
      },
      {
        id: 'federation-compare',
        type: 'feat',
        title: 'Sub-federations, and comparing two federations term by term',
        detail:
          'A federation can extend another, such as financial services building on government concepts. Compare shows, for every term, whether it is the same, means the same, is refined, loosened or contradicted, or exists on one side only, and how many shared terms the two agree on.',
        roles: ['steward'],
        to: '/f',
        ask: 'Does the comparison tell you whether one federation is safe to use with another?',
      },
      {
        id: 'federation-forks',
        type: 'feat',
        title: 'Fork a federation, propose it back, and hand settled terms upstream',
        detail:
          'Anyone can fork a federation: a development fork tries changes (including an ontology’s development fork as a member) and proposes them back for the original’s owners to accept or decline; a divergent fork goes its own way. A federation that extends another can hand its settled terms upstream: each becomes a change request on an ontology of the federation it extends, re-created there and linked back to the original term.',
        roles: ['steward'],
        to: '/f',
        ask: 'Would handing terms upstream this way work for your standard?',
      },
    ],
  },
  {
    version: '0.41.4',
    date: '2026-11-07',
    title: 'Tidier “Validate from your own code”',
    pr: 104,
    changes: [
      {
        id: 'validate-api-help-tidy',
        type: 'fix',
        title: 'The curl examples on Validate data are highlighted and line up',
        detail:
          'In Validate data’s “Validate from your own code” section, the curl examples are now syntax-highlighted like the rest of Concord’s code, each in one box with its own copy button, and the section no longer runs into the card’s edges. The key facts (address, body, answer, status, limits) are a short list instead of one long paragraph.',
        roles: ['contributor', 'member', 'agent'],
        to: '{o}/validate',
        ask: 'Are the examples easy to read and copy?',
      },
    ],
  },
  {
    version: '0.41.3',
    date: '2026-11-07',
    title: 'Sections you have opened come back at once',
    pr: 102,
    changes: [
      {
        id: 'instant-sections',
        type: 'perf',
        title: 'Moving between sections is instant',
        detail: 'Change requests, releases, meetings, forks, use cases, app checks, agent reports and the overview show what they showed last time straight away when you come back to them, and quietly bring it up to date. The main lists are also fetched in the background once you open an ontology, so even the first visit to Change requests, Releases, Forks, Use cases or Meetings is instant. Nothing is kept for the next person after you sign out.',
        roles: [],
        to: '{o}/changes',
        ask: 'Does moving between sections feel instant now? Did you ever see out-of-date information that confused you?',
      },
    ],
  },
  {
    version: '0.41.2',
    date: '2026-11-06',
    title: 'Concord’s own icon on the connector and in the tab',
    pr: 106,
    changes: [
      {
        id: 'concord-app-icon',
        type: 'fix',
        title: 'Concord’s icon on the MCP connector and the browser tab',
        detail: 'Claude and other agents now show Concord’s plane for the Concord connector instead of a generic plug, and the browser tab shows it in every look, the ODI look included. The ODI logo stays in the ODI look’s header.',
        roles: ['agent'],
        to: '/connect',
      },
    ],
  },
  {
    version: '0.41.1',
    date: '2026-11-06',
    title: 'App checks work from any repository',
    pr: 108,
    changes: [
      {
        id: 'app-check-action-public',
        type: 'fix',
        title: 'The app check workflow uses a public action',
        detail:
          'The workflow on App checks now uses standards-concord/app-check@v1, the action’s own public home. Before, it pointed inside Concord’s repository, which only repositories in the standards-concord organisation can use while that repository is private. If you added the workflow before today, change its uses: line to standards-concord/app-check@v1.',
        roles: ['contributor', 'member', 'steward'],
        to: '{o}/apps',
      },
    ],
  },
  {
    version: '0.41.0',
    date: '2026-11-06',
    title: 'Logos for your connected agents',
    pr: 105,
    changes: [
      {
        id: 'connected-agent-logos',
        type: 'feat',
        title: 'Each connected agent shows its app’s logo',
        detail:
          'Under Connected agents, Claude, Claude Code, ChatGPT, Codex, Cursor and VS Code now show their logos beside their names, so you can see at a glance what you’ve connected. Other apps get a plain agent icon.',
        roles: ['agent'],
        to: '/connect#agents',
      },
    ],
  },
  {
    version: '0.40.0',
    date: '2026-11-06',
    title: 'One picture of the ontology, and a simpler Query',
    changes: [
      {
        id: 'diagram-only',
        type: 'feat',
        title: 'Browse has List and Diagram; the Graph view is gone',
        detail:
          'The Graph view drew the same classes as the Diagram, in a layout that was harder to read. Browse now has two views: List, to find a term, and Diagram, to see what data each class has and how the classes connect. Old links to the Graph open the Diagram.',
        roles: [],
        to: '{o}/browse?view=diagram',
        ask: 'Did you use the Graph view for anything the Diagram doesn’t do?',
      },
      {
        id: 'query-no-dataset-choice',
        type: 'feat',
        title: 'Query runs over your sample data without asking',
        detail:
          'There is no “Run against” choice any more: when your sample data has records, queries run over the ontology plus those records, and the results say so. The keyboard hints moved into a Keyboard shortcuts pop-up beside the editor; “Tab moves to the next control” stays in view.',
        roles: [],
        to: '{o}/query',
        ask: 'Did you ever need to run a query over the ontology alone while you had sample data?',
      },
    ],
  },
  {
    version: '0.39.0',
    date: '2026-11-06',
    title: 'Instant term browsing, and data checked in your browser',
    pr: 92,
    changes: [
      {
        id: 'validate-in-browser',
        type: 'feat',
        title: 'Validate data runs in your browser',
        detail: 'Validate data now checks your data on your own device with sparq, as you type or as soon as you pick a file, in a few milliseconds. There is no Validate button, your data never leaves your device, and it keeps working if the connection drops once the page has loaded. The POST API at the ontology address still runs the same check for tools and agents.',
        roles: ['contributor', 'member', 'agent'],
        to: '{o}/validate',
        ask: 'Does checking as you type feel instant, and is it clear that your data stays on your device?',
      },
      {
        id: 'check-data-merged',
        type: 'feat',
        title: 'Check data is now part of Validate data',
        detail: 'Query no longer has a Check data tab. Validate data starts with the sample records Query runs over, and in Turtle it underlines problems in the editor, lists them with their line (click one to jump there), autocompletes the ontology’s terms and can tidy the layout with Format. Query’s Edit sample data link opens it.',
        roles: ['contributor', 'member'],
        to: '{o}/validate',
        ask: 'Is it clear where to check your data now, and do you miss anything from the old Check data tab?',
      },
      {
        id: 'instant-term-browsing',
        type: 'perf',
        title: 'Clicking between terms is instant',
        detail: 'Term details, what uses each term, and search now come from the ontology the page already holds, so following a link in Browse shows the term at once instead of waiting for the server.',
        roles: [],
        to: '{o}/browse',
      },
    ],
  },
  {
    version: '0.38.0',
    date: '2026-11-06',
    title: 'Connect your app with GitHub, no token needed',
    pr: 98,
    changes: [
      {
        id: 'app-checks-github-app',
        type: 'feat',
        title: 'Connect an app for app checks with GitHub',
        detail:
          'On App checks, Connect with GitHub installs the Concord app on your app’s repository. There’s no token to store: Concord opens the pull request that adds the workflow, and starts a run as soon as a change is proposed or edited instead of every 30 minutes. The token route is still there for other CI.',
        roles: ['contributor', 'member', 'steward'],
        to: '{o}/apps',
        ask: 'Was connecting with GitHub clearer than copying a token and a workflow? Would you install a Concord app on your repository?',
      },
    ],
  },
  {
    version: '0.37.0',
    date: '2026-11-06',
    title: 'Tidier Browse pages and plain type names',
    pr: 93,
    changes: [
      {
        id: 'browse-list-view',
        type: 'feat',
        title: 'Fold away the class list',
        detail: 'In Browse, the class list now folds away like the property lists, and the view is called List (beside Diagram and Graph) instead of Classes.',
        roles: [],
        to: '{o}/browse',
      },
      {
        id: 'plain-datatype-names',
        type: 'fix',
        title: 'Types like Boolean and String, not xsd:boolean',
        detail: 'Property types now read as plain names (Boolean, String, Non-negative integer, Date and time). Hover over one to see the exact XSD type.',
        roles: [],
        to: '{o}/browse',
      },
      {
        id: 'alignment-sweep',
        type: 'fix',
        title: 'Things line up again',
        detail:
          'A long property name that wraps onto two lines stays left-aligned instead of centring. The governance rules start in one column, every governance section has an icon, system events in the activity feed get a round icon, and the Concord name is no longer cut short on a phone.',
        roles: [],
        to: '{o}/browse',
      },
    ],
  },
  {
    version: '0.36.0',
    date: '2026-11-06',
    title: 'Fewer technical details, everywhere',
    changes: [
      {
        id: 'fewer-details',
        type: 'feat',
        title: 'Less about how Concord works, more about the standard',
        detail:
          'Lint is now "Quality checks", and style suggestions only show with Advanced features on. Only editors can open a competency question to its SPARQL. Change requests no longer restate their edits in the AI analysis, and say where they came from only when it isn’t the default. Fork pages lose the MCP tool names and list two formats up front. Source & export keeps Turtle, JSON-LD and SHACL up front, with the rest under More formats. "How many" on a class reads "Optional", "At least one" and so on. The ontology IRI moves into Ontology details, and meeting summaries count only what the call produced.',
        roles: [],
        to: '{o}',
        ask: 'Is there anything you used to rely on that you can no longer find?',
      },
    ],
  },
  {
    version: '0.35.1',
    date: '2026-11-06',
    title: 'Governance is always in the ontology nav',
    pr: 95,
    changes: [
      {
        id: 'governance-always-shown',
        type: 'fix',
        title: 'No more “Show all sections” toggle',
        detail:
          'Governance used to be hidden from the ontology nav unless you were an owner, steward or ODI oversight, with a “Show all sections (Governance)” button to bring it back. Every role now sees Governance, so anyone can read the policy and who holds which role. Only owners can still edit the policy.',
        roles: [],
        to: '{o}/governance',
      },
    ],
  },
  {
    version: '0.35.0',
    date: '2026-11-06',
    title: 'Advanced features, and a diff on every change',
    pr: 94,
    changes: [
      {
        id: 'turtle-diff',
        type: 'feat',
        title: 'See a change as a diff of the Turtle file',
        detail:
          'Each change request has a Diff tab showing the ontology file before and after, line by line, like a code review on GitHub. It replaces the raw Triples view.',
        roles: [],
        to: '{o}/changes',
        ask: 'Does the diff make it clearer what a change really does to the file?',
      },
      {
        id: 'advanced-features',
        type: 'feat',
        title: 'Query is now an advanced feature',
        detail:
          'Settings has a new Advanced features switch, off by default. Turn it on to see Query under Explore. Links straight to a query page still work.',
        roles: [],
        to: '/settings',
        ask: 'Is there anything else you would rather see only when you ask for it?',
      },
      {
        id: 'fewer-geeky-details',
        type: 'feat',
        title: 'Fewer under-the-hood details',
        detail:
          'Reasoner details and Check again in this browser are gone. FAIR and quality check codes now appear when you hover over a tick or cross. Commit hashes on releases and forks, and the canned SPARQL examples menu, have been removed.',
        roles: [],
        to: '{o}#health',
      },
    ],
  },
  {
    version: '0.34.0',
    date: '2026-11-06',
    title: 'See who runs an ontology at a glance',
    pr: 91,
    changes: [
      {
        id: 'role-rings',
        type: 'feat',
        title: 'Coloured rings for owners, stewards and ODI oversight',
        detail:
          'In the members list, owners, the steward (who chairs) and ODI oversight have a coloured ring round their picture, with a small key underneath. Hover over a picture to see their roles. Role chips on the Governance page use the same colours.',
        roles: [],
        to: '{o}',
        ask: 'Could you tell who runs the working group from the rings? Are the colours clear in the look you use?',
      },
    ],
  },
  {
    version: '0.33.0',
    date: '2026-11-06',
    title: 'Coloured workflow file for app checks',
    pr: 90,
    changes: [
      {
        id: 'app-checks-yaml-highlight',
        type: 'feat',
        title: 'The app checks workflow file is colour-coded',
        detail:
          'When you connect an app, the workflow file to add to its repository is now syntax-highlighted like the rest of Concord’s code, so its settings, values and comments are easier to tell apart.',
        roles: ['contributor', 'member', 'steward'],
        to: '{o}/apps',
      },
    ],
  },
  {
    version: '0.32.0',
    date: '2026-11-05',
    title: 'Less to read on every page',
    pr: 86,
    changes: [
      {
        id: 'simpler-wording',
        type: 'feat',
        title: 'Less text, and only what needs your attention',
        detail:
          'FAIR checks list only the failing ones until you choose Show all. Engine names and timings (which reasoner ran, how many milliseconds) are tucked under Reasoner details, and several page introductions are shorter.',
        roles: [],
        to: '{o}#health',
        ask: 'Is there anything on the page you now miss, or anything else that still feels like too much to read?',
      },
    ],
  },
  {
    version: '0.31.0',
    date: '2026-11-05',
    title: 'Profile pictures in the demo',
    pr: 82,
    changes: [
      {
        id: 'demo-avatars',
        type: 'feat',
        title: 'Profile pictures for everyone in the demo',
        detail: 'The simulated working group and your demo account now have profile pictures instead of initials.',
        roles: [],
      },
    ],
  },
  {
    version: '0.30.0',
    date: '2026-11-05',
    title: 'Feature clips on the welcome page',
    pr: 81,
    changes: [
      {
        id: 'welcome-feature-clips',
        type: 'feat',
        title: 'Short clips of single features on the welcome page',
        detail:
          'The welcome page has a playlist of short narrated clips, one feature each: validating data, the use-case interview, meetings, agent reports, voting, and setting the rules. Pick one from the list, or let them play in turn.',
        roles: [],
        to: '/welcome#clips',
        ask: 'Did the clips help you understand features you hadn’t tried yet? Which feature would you most like a clip of next?',
      },
    ],
  },
  {
    version: '0.29.0',
    date: '2026-11-05',
    title: 'App checks and autopilot',
    pr: 17,
    changes: [
      {
        id: 'app-checks',
        type: 'feat',
        title: 'Test your app against every proposed change',
        detail:
          'Connect your app under Changes → App checks, and its CI tests it against every proposed change before the change merges. Results show in each change request’s Checks tab.',
        roles: ['contributor', 'member', 'steward'],
        to: '{o}/apps',
        ask: 'Was it clear how to connect your app’s CI, and would its results on a change request help you decide on the change?',
      },
      {
        id: 'app-autopilot',
        type: 'feat',
        title: 'Autopilot votes yes when your app passes',
        detail:
          'Turn on autopilot for a connected app and Concord approves or votes yes for you when the app passes a change, then takes the yes back if it later fails. Anything you say yourself always wins.',
        roles: ['contributor', 'member', 'steward'],
        to: '{o}/apps',
        ask: 'Would you trust autopilot to approve or vote for you when your app passes? What would you want to see first?',
      },
    ],
  },
  {
    version: '0.28.0',
    date: '2026-11-05',
    title: 'Forks you can build against today',
    pr: 19,
    changes: [
      {
        id: 'development-forks',
        type: 'feat',
        title: 'Fork an ontology and use your new terms straight away',
        detail:
          'Make a personal fork, add the terms your application needs and import it from its own URL in any format (Turtle, JSON-LD, JavaScript classes, an npm package and more) while the terms go through review. Propose the fork upstream in one step; Concord tells you when everything has landed and which URL to switch to. Coding agents can do all of this over MCP.',
        roles: ['contributor', 'agent'],
        to: '{o}/forks',
        ask: 'Would a fork like this let you keep building while a term is reviewed? What would stop you using it?',
      },
    ],
  },
  {
    version: '0.27.0',
    date: '2026-11-05',
    title: 'Review rounds: Resubmit asks reviewers again',
    pr: 47,
    changes: [
      {
        id: 'review-rounds',
        type: 'feat',
        title: 'Resubmitting or changing the edits starts a new review round',
        detail:
          'Approvals and requests for changes from an earlier round are marked as such and no longer count, and reviewers are asked to look again. Objections, and votes against, stand until the person changes them. Reviewers can approve straight from Needs work.',
        roles: ['steward', 'member'],
        to: '{o}/changes',
        ask: 'When a change request came back to you after being resubmitted or edited, was it clear that you needed to review it again?',
      },
      {
        id: 'resubmit-works',
        type: 'fix',
        title: 'Resubmit no longer bounces straight back to Needs work',
        detail: 'After a reviewer asked for changes, Resubmit used to do nothing because the old request for changes still counted. Now the request goes back to review.',
        roles: ['contributor'],
        to: '{o}/changes',
      },
    ],
  },
  {
    version: '0.26.1',
    date: '2026-11-05',
    title: 'Links that look like buttons take one Tab',
    pr: 71,
    changes: [
      {
        id: 'single-link-buttons',
        type: 'fix',
        title: 'One tab stop for each link that looks like a button',
        detail:
          'Sign in, Give feedback, Back to the hub, the walkthrough’s Go and the download buttons were a button inside a link, so the keyboard stopped on them twice and screen readers announced them inconsistently. Each is now a single link.',
        roles: [],
      },
    ],
  },
  {
    version: '0.26.0',
    date: '2026-11-05',
    title: 'Edit a term where you read it',
    pr: 28,
    changes: [
      {
        id: 'inline-term-edit',
        type: 'feat',
        title: 'Edit a term from Browse',
        detail:
          'Next to “Report a problem”, Edit lets you change a term’s label, definition, comment, other names, examples and editorial note in place. Saving opens a change request; nothing changes until it is reviewed and merged.',
        roles: [],
        to: '{o}/browse',
        ask: 'Was it easy to propose a change to a term from Browse, and to find your change request afterwards?',
      },
      {
        id: 'safer-merges',
        type: 'fix',
        title: 'Merges and releases no longer clash',
        detail:
          'A change request or release that two people act on at once is now handled one at a time, so a merge can’t be lost, applied twice, or go out without the approval it was checked against.',
        roles: ['steward'],
        to: '{o}/changes',
      },
    ],
  },
  {
    version: '0.25.0',
    date: '2026-11-05',
    title: 'Ask for a query in plain words',
    pr: 38,
    changes: [
      {
        id: 'query-chat',
        type: 'feat',
        title: 'Describe what you want and the assistant writes the SPARQL',
        detail:
          'The visual query builder is replaced by a chat beside the SPARQL editor: describe what you want to find, and each message writes or refines the query. Read it, then press Run. Start over clears the chat and puts the starting query back.',
        roles: [],
        to: '{o}/query',
        ask: 'Did the assistant write the query you meant? Where did you have to rephrase or fix it by hand?',
      },
      {
        id: 'query-runs-safely',
        type: 'fix',
        title: 'Big or slow queries can be cancelled and no longer freeze the page',
        detail: 'Queries run in the background with a Cancel button, a time limit and a memory cap. Queries that would build enormous values are refused before they run, and very long values are shortened in the results.',
        roles: [],
        to: '{o}/query',
      },
    ],
  },
  {
    version: '0.24.0',
    date: '2026-11-05',
    title: 'Each role sees what it needs, and agents live in one place',
    pr: 37,
    changes: [
      {
        id: 'role-based-views',
        type: 'feat',
        title: 'Your role in brackets, and a nav that fits it',
        detail:
          'The account button shows the role you’re trying Concord as. Governance appears in the ontology nav for stewards, owners and ODI oversight; everyone else gets “Show all sections”, and the policy is summarised where you review and vote.',
        roles: [],
        to: '{o}',
        ask: 'Did the sections you saw fit the role you picked, and could you find the governance rules when you needed them?',
      },
      {
        id: 'connect-agent-hub',
        type: 'feat',
        title: 'Connect an agent, connected agents and tokens on one page',
        detail:
          'The account menu has one “Connect an agent” item. Its page sets up an app and, once you’re signed in, lists the agents you’ve connected and your personal tokens. Appearance has its own page, and the WebID and pod are folded away on Profile.',
        roles: ['agent'],
        to: '/connect',
      },
      {
        id: 'release-approval-record',
        type: 'feat',
        title: 'Releases keep a record of how they were approved',
        detail:
          'A published or rejected release shows the rules, approvals and vote as they stood when it was decided, and says why a rejected one failed. Changing the policy later no longer rewrites that history.',
        roles: ['steward', 'member', 'odi'],
        to: '{o}/releases',
      },
    ],
  },
  {
    version: '0.23.0',
    date: '2026-11-05',
    title: 'Choose who sees your use cases',
    pr: 15,
    changes: [
      {
        id: 'use-case-sharing',
        type: 'feat',
        title: 'Private, working group or public use cases',
        detail:
          'Each use case says who can see it. Interviews start private, calls are shared with the working group, and only public ones can be drafted into changes. You can withdraw one at any time, and whatever came from it is hidden again.',
        roles: ['contributor', 'member', 'steward'],
        to: '{o}/use-cases',
        tasks: ['interview', 'synthesise'],
        ask: 'Was it clear who could see your use case, and how to change that?',
      },
      {
        id: 'use-case-anonymised',
        type: 'feat',
        title: 'Publish an anonymised version of a private use case',
        detail: 'For a private use case, Concord can draft a version without names or details that identify anyone. It is only published if you approve it.',
        roles: ['contributor'],
        to: '{o}/use-cases',
        tasks: ['interview'],
      },
      {
        id: 'use-case-traceability',
        type: 'feat',
        title: 'Follow a use case from a call to a release',
        detail:
          'Calls, use cases, change requests and releases link to each other. A use case moves from triage to closed as the changes made from it ship, and each release has a use cases and requirements document.',
        roles: ['member', 'steward', 'odi'],
        to: '{o}/use-cases',
        tasks: ['meeting', 'merge'],
        ask: 'Could you tell which release addressed a use case, and why?',
      },
    ],
  },
  {
    version: '0.22.0',
    date: '2026-11-05',
    title: 'A new Concord logo',
    pr: 52,
    changes: [
      {
        id: 'concorde-logo',
        type: 'feat',
        title: 'A new Concord logo',
        detail:
          'Concord’s mark is now a supersonic plane in two halves that meet, climbing with a slipstream behind it. It sits beside the ODI logo in the ODI look, on its own in the other looks, and (without the slipstream) in the browser tab.',
        roles: [],
        ask: 'Does the new logo feel right for Concord? Is it clear at the size it appears in the header?',
      },
    ],
  },
  {
    version: '0.21.0',
    date: '2026-11-05',
    title: 'OWL reasoning with sparq, also in your browser',
    pr: 51,
    changes: [
      {
        id: 'sparq-reasoning',
        type: 'perf',
        title: 'Faster, stricter OWL reasoning',
        detail:
          'Consistency and class checks now use sparq’s OWL 2 DL reasoner instead of HermiT, and take milliseconds rather than about a second. When the reasoner can’t finish a check, validation says so and doesn’t pass.',
        roles: [],
        to: '{o}#health',
      },
      {
        id: 'reasoner-in-browser',
        type: 'feat',
        title: 'Check the draft again in your own browser',
        detail:
          'The health panel on an ontology’s overview has a “Check again in this browser” button. It runs the same reasoner on your device and tells you whether it agrees with the server.',
        roles: [],
        to: '{o}#health',
        ask: 'Did the in-browser check agree with the server, and was it clear what it did?',
      },
    ],
  },
  {
    version: '0.20.0',
    date: '2026-11-05',
    title: 'The ODI look, and an overview that reads like a report',
    pr: 42,
    changes: [
      {
        id: 'odi-look',
        type: 'feat',
        title: 'Concord now looks like the ODI',
        detail:
          'The default look follows the ODI brand: Helvetica, black on white, ODI blue and the ODI logo, with no all-caps labels. Settings, Appearance still lets you switch to the other looks.',
        roles: [],
        to: '/settings#appearance',
        ask: 'Does Concord feel like an ODI tool now? Is anything harder to read or find?',
      },
      {
        id: 'overview-report',
        type: 'feat',
        title: 'The ontology overview shows what’s waiting for you',
        detail:
          'Each ontology’s front page opens with one plain sentence of counts, a panel listing the changes waiting for you (review, vote, approve, merge or revise), a table of changes in progress and the draft’s health.',
        roles: ['steward', 'member', 'odi'],
        to: '{o}',
        ask: 'When you open an ontology, can you tell straight away what needs you?',
      },
    ],
  },
  {
    version: '0.19.0',
    date: '2026-11-05',
    title: 'Sign in with Solid',
    pr: 66,
    changes: [
      {
        id: 'solid-provider-picker',
        type: 'feat',
        title: 'Sign in with Solid, choosing your provider',
        detail:
          'The login page now says “Sign in with Solid”, with the Solid logo. It opens the same sign-in window as the other Solid Suite apps: pick solidcommunity.net or another provider, enter your WebID, or type your provider’s address.',
        roles: [],
        to: '/',
        ask: 'Could you find your provider, and was it clear what to choose if you don’t have a pod yet?',
      },
    ],
  },
  {
    version: '0.18.0',
    date: '2026-11-05',
    title: 'A welcome page for testers, with two short videos',
    pr: 60,
    changes: [
      {
        id: 'welcome-page',
        type: 'feat',
        title: 'A welcome page that explains Concord and how to take part',
        detail:
          'The page to start from: what Concord is for, a narrated tour of the platform, a short video on how to take part and give feedback, and the four steps of the alpha. “Alpha tester? Start here” on the sign-in page leads to it.',
        roles: [],
        to: '/welcome',
        ask: 'Did the welcome page and its videos tell you what you needed before you started?',
      },
    ],
  },
  {
    version: '0.17.1',
    date: '2026-11-05',
    title: 'Every app on the Connect page has its logo',
    pr: 65,
    changes: [
      {
        id: 'connect-agent-logos',
        type: 'fix',
        title: 'Every app on the Connect page shows its own logo',
        detail:
          'ChatGPT, Claude Code, Codex, Cursor and VS Code now show their real logos beside Claude’s, instead of lettered placeholders, so you can spot your app at a glance.',
        roles: ['agent'],
        to: '/connect',
      },
    ],
  },
  {
    version: '0.17.0',
    date: '2026-11-05',
    title: 'A privacy policy',
    pr: 63,
    changes: [
      {
        id: 'privacy-policy',
        type: 'feat',
        title: 'A privacy policy explains what Concord keeps about you',
        detail:
          'A new Privacy policy page, linked from the footer of every page and from the sign-in card, says what Google, GitHub and WebID sign-in share, where your contributions are kept, which services process them, and how to have your data deleted.',
        roles: [],
        to: '/privacy',
        ask: 'Does the privacy policy tell you what you’d want to know before signing in?',
      },
    ],
  },
  {
    version: '0.16.0',
    date: '2026-11-05',
    title: 'Share a public summary of your feedback',
    pr: 44,
    changes: [
      {
        id: 'feedback-public-summary',
        type: 'feat',
        title: 'Optionally post a short public summary of your feedback',
        detail:
          'When you send feedback you can tick “Also post a short public summary as a GitHub issue” and write one. Only that summary is posted, exactly as previewed, with no name or answers. You can withdraw it from the thank-you screen right after sending, or email the alpha team later.',
        roles: [],
        to: '/feedback',
        ask: 'Was it clear what would be made public, and would you tick the box?',
      },
    ],
  },
  {
    version: '0.15.0',
    date: '2026-11-05',
    title: 'Sign in with your WebID',
    pr: 46,
    changes: [
      {
        id: 'solid-signin',
        type: 'feat',
        title: 'Sign in with your own WebID (Solid)',
        detail:
          'Already have a Solid pod? Choose “Sign in with your WebID” on the login page. You sign in with your own Solid provider, and Concord checks that your WebID names that provider.',
        roles: [],
        to: '/',
        ask: 'If you have a WebID, how easy was it to sign in with it?',
      },
      {
        id: 'feedback-readers',
        type: 'feat',
        title: 'See who can read your feedback',
        detail:
          'The feedback page says who can read what you send: the alpha team. The copy saved in your pod is shared read-only with the team’s WebID, and they read it there as that WebID.',
        roles: [],
        to: '/feedback',
        ask: 'Is it clear who can read your feedback?',
      },
    ],
  },
  {
    version: '0.14.0',
    date: '2026-11-05',
    title: 'Check data explains what’s wrong and where',
    pr: 50,
    changes: [
      {
        id: 'check-data-explained',
        type: 'feat',
        title: 'Check data explains problems and shows where they are',
        detail:
          'Problems read as plain sentences using your own prefixes, are underlined in the editor (hover to read), and clicking one jumps to it. Typos and syntax errors are underlined as you type, and Format tidies the Turtle.',
        roles: [],
        to: '{o}/validate',
        ask: 'When Check data finds a problem, can you tell what’s wrong and where to fix it?',
      },
    ],
  },
  {
    version: '0.13.0',
    date: '2026-11-04',
    title: 'Returning testers see what changed',
    changes: [
      {
        id: 'tester-versions',
        type: 'feat',
        title: 'See what’s new since you last tested',
        detail:
          'The alpha pages show which version you’re testing. Sign in and Concord saves the version and your feedback to your own pod; next time it shows what changed, points your role at the new parts and asks about those rather than everything.',
        roles: [],
        ask: 'How useful is seeing what’s changed since your last visit, rather than starting over?',
      },
    ],
  },
  {
    version: '0.12.2',
    date: '2026-11-04',
    title: 'Fixes found by testing every flow',
    pr: 45,
    changes: [
      {
        id: 'a11y-names',
        type: 'fix',
        title: 'Dialogs, switches and answer boxes are properly named',
        detail:
          'Screen readers now announce each dialog by its title, and policy switches, the new-owner picker, the chat box and feedback answers have names. Chips say whether they’re on.',
        roles: [],
      },
      {
        id: 'review-comment-once',
        type: 'fix',
        title: 'A review comment shows once in the Discussion tab',
        detail: 'A review comment on a change request no longer appears twice in its discussion.',
        roles: ['steward', 'member'],
      },
    ],
  },
  {
    version: '0.12.1',
    date: '2026-11-04',
    title: 'Clearer, safer agent connections',
    pr: 34,
    changes: [
      {
        id: 'oauth-consent',
        type: 'fix',
        title: 'The connect screen says who an app is and where access goes',
        detail:
          'When an agent asks to connect, Concord says whether it can confirm who made the app (an unverified app’s name and website are only its own claims) and exactly where access will be sent, including apps on this device.',
        roles: ['agent'],
        to: '/connect',
      },
      {
        id: 'chatgpt-steps',
        type: 'fix',
        title: 'Up-to-date steps for connecting ChatGPT',
        detail: 'The ChatGPT instructions match ChatGPT’s current screens: create Concord as a plugin, install it, then pick it with @ in a chat.',
        roles: ['agent'],
        to: '/connect',
      },
    ],
  },
  {
    version: '0.12.0',
    date: '2026-11-04',
    title: 'SHACL compact syntax and classes for apps',
    pr: 18,
    changes: [
      {
        id: 'shaclc-classes',
        type: 'feat',
        title: 'Shapes in SHACL compact syntax, and generated classes',
        detail:
          'Source & export adds the SHACL shapes in compact syntax, which is much easier to read, and a JavaScript/TypeScript class for every shape so apps can work with the data as objects. Both are also served at the ontology’s URI.',
        roles: ['agent', 'contributor'],
        to: '{o}/source',
        ask: 'How useful are the compact SHACL view and the generated classes for building against the standard?',
      },
      {
        id: 'value-checks',
        type: 'fix',
        title: 'Data checks handle decimals, string types and patterns exactly',
        detail: 'Validating data now checks exact decimal bounds, string subtypes and XSD patterns, and several datatypes on one property.',
        roles: ['agent'],
      },
    ],
  },
  {
    version: '0.11.3',
    date: '2026-11-04',
    title: 'Room under the ontology header',
    pr: 41,
    changes: [
      {
        id: 'header-gap',
        type: 'fix',
        title: 'A clear gap between the ontology header and the page',
        detail: 'Each ontology page has breathing room between its header and the content below.',
        roles: [],
      },
    ],
  },
  {
    version: '0.11.2',
    date: '2026-11-04',
    title: 'Safer sign-in, and feedback for administrators only',
    pr: 40,
    changes: [
      {
        id: 'signin-hardening',
        type: 'fix',
        title: 'Signing in with Google or GitHub is safer',
        detail:
          'Each Google or GitHub identity has its own account: signing in never joins an account just because the email address matches, and a sign-in that didn’t start in your browser is refused.',
        roles: [],
      },
      {
        id: 'feedback-admins',
        type: 'fix',
        title: 'Only administrators can read testers’ feedback',
        detail:
          'Everyone’s feedback is readable only by this deployment’s administrators, signed in with Google or GitHub. Ontology roles and demo personas no longer count, and Feedback admin is gone from everyone else’s menu.',
        roles: ['odi'],
      },
    ],
  },
  {
    version: '0.11.1',
    date: '2026-11-04',
    title: 'Tidier ontology header',
    pr: 33,
    changes: [
      {
        id: 'header-alignment',
        type: 'fix',
        title: 'Header chips and the health breakdown line up',
        detail: 'The chips in each ontology’s header and the breakdown behind its health status are aligned.',
        roles: [],
      },
    ],
  },
  {
    version: '0.11.0',
    date: '2026-11-04',
    title: 'Source & export, and Query & validate',
    pr: 13,
    changes: [
      {
        id: 'source-export',
        type: 'feat',
        title: 'Pick a format from one dropdown on Source & export',
        detail: 'The Source page is now Source & export, with every format (Turtle, LinkML, JSON-LD, SHACL and the rest) in one dropdown.',
        roles: ['steward', 'contributor', 'agent', 'odi'],
        to: '{o}/source',
        tasks: ['linkml'],
        ask: 'Could you find the format you wanted on Source & export?',
      },
      {
        id: 'query-workspace',
        type: 'feat',
        title: 'Query & validate shows one workspace at a time',
        detail: 'Query & validate puts the query builder, the SPARQL editor and SHACL validation one at a time, and long results are paginated.',
        roles: ['steward', 'agent', 'contributor'],
        to: '{o}/query',
      },
      {
        id: 'query-builder-fixes',
        type: 'fix',
        title: 'Query builder fixes',
        detail: 'Number filters accept every number format, and the builder’s queries match what it shows.',
        roles: [],
      },
    ],
  },
  {
    version: '0.10.0',
    date: '2026-11-04',
    title: 'Clearer change requests and governance',
    pr: 22,
    changes: [
      {
        id: 'cr-decision',
        type: 'feat',
        title: 'Change requests lead with the decision',
        detail:
          'Each change request has Changes, Checks and Discussion views and one Decision card with the next step, what’s blocking it and what you can do. The patch, minor or major level explains itself.',
        roles: ['steward', 'member', 'odi', 'contributor'],
        to: '{o}/changes',
        tasks: ['review', 'vote'],
        ask: 'Could you tell what a change request needed next, and what you could do about it?',
      },
      {
        id: 'governance-edit',
        type: 'feat',
        title: 'Governance policies are easier to read and edit',
        detail: 'Summaries follow the rules that actually apply. Editing is a separate mode with a preview, Save and Discard, and you can compare every level side by side.',
        roles: ['steward', 'odi'],
        to: '{o}/governance',
        tasks: ['governance'],
        ask: 'Did the governance summary match how you expected decisions to be made?',
      },
      {
        id: 'interview-first',
        type: 'feat',
        title: 'Interviews put the conversation first',
        detail: 'The use case interview shows the chat with a progress strip; the document view and side-by-side are there when you want them.',
        roles: ['contributor'],
        to: '{o}/use-cases',
        tasks: ['interview'],
      },
      {
        id: 'checks-incomplete',
        type: 'fix',
        title: '“Checks incomplete” instead of “Healthy” when the reasoner didn’t run',
        detail: 'An ontology is no longer shown as healthy when a required check could not run.',
        roles: [],
      },
    ],
  },
  {
    version: '0.9.1',
    date: '2026-11-04',
    title: 'More private details behind sign-in',
    pr: 31,
    changes: [
      {
        id: 'private-reads-2',
        type: 'fix',
        title: 'Validation, the simulation and member details need sign-in',
        detail: 'Validation reports, the simulation and owner and count details are no longer readable without signing in.',
        roles: [],
      },
    ],
  },
  {
    version: '0.9.0',
    date: '2026-11-04',
    title: 'Connect ChatGPT',
    pr: 30,
    changes: [
      {
        id: 'chatgpt',
        type: 'feat',
        title: 'Connect ChatGPT as well as Claude and Codex',
        detail: 'The Connect page shows how to add Concord to ChatGPT as a custom connector, with the same OAuth sign-in.',
        roles: ['agent'],
        to: '/connect',
        tasks: ['agent'],
        ask: 'If you use ChatGPT, could you connect it to Concord?',
      },
    ],
  },
  {
    version: '0.8.1',
    date: '2026-11-04',
    title: 'Public pages: privacy and accuracy fixes',
    pr: 24,
    changes: [
      {
        id: 'public-pages-rereview',
        type: 'fix',
        title: 'Public pages keep use case drafts private',
        detail: 'Public ontology pages no longer show drafted changes that came from private use cases, and stored release pages and their dates are right.',
        roles: [],
      },
    ],
  },
  {
    version: '0.8.0',
    date: '2026-11-04',
    title: 'Agent reports get their own page',
    pr: 25,
    changes: [
      {
        id: 'agent-pages',
        type: 'feat',
        title: 'Agent reports and “Connect an agent” are separate',
        detail: 'Each ontology now has one page for the gaps agents have reported and another for connecting your own agent.',
        roles: ['agent', 'steward'],
        to: '{o}/agents',
        tasks: ['agent'],
        ask: 'Is it clear where to connect an agent and where to read what agents have reported?',
      },
      {
        id: 'private-reads',
        type: 'fix',
        title: 'Private material stays behind sign-in',
        detail: 'Use cases, meeting transcripts and other non-public material can no longer be read without signing in.',
        roles: [],
      },
    ],
  },
  {
    version: '0.7.0',
    date: '2026-11-04',
    title: 'One-click agent connections',
    pr: 6,
    changes: [
      {
        id: 'mcp-oauth',
        type: 'feat',
        title: 'Connect a coding agent in one click',
        detail: 'The MCP connector signs you in with OAuth, so there are no tokens to copy. The Connect page has install links for Claude, Claude Code and Codex.',
        roles: ['agent'],
        to: '/connect',
        tasks: ['agent'],
        ask: 'How easy was it to connect your coding agent?',
      },
    ],
  },
  {
    version: '0.6.1',
    date: '2026-11-04',
    title: 'Public pages: safety fixes',
    pr: 21,
    changes: [
      {
        id: 'public-pages-safety',
        type: 'fix',
        title: 'Public pages are safer and serve the right format',
        detail: 'Text on public pages is escaped, private material stays out, and asking for RDF gets RDF.',
        roles: [],
      },
    ],
  },
  {
    version: '0.6.0',
    date: '2026-11-04',
    title: 'A new look',
    pr: 16,
    changes: [
      {
        id: 'looks',
        type: 'feat',
        title: 'A new look, with three to choose from',
        detail: 'Concord now looks like a specification rather than a generic AI app. You can switch between the Specification, Civic grid and Workbench looks under Settings, Appearance.',
        roles: [],
        to: '/settings',
        ask: 'Which look would you want to use day to day, and why?',
      },
    ],
  },
  {
    version: '0.5.0',
    date: '2026-11-04',
    title: 'Public ontology pages',
    pr: 14,
    changes: [
      {
        id: 'public-pages',
        type: 'feat',
        title: 'Public pages at each ontology and version IRI',
        detail: 'Every ontology and released version has a public page at its IRI that anyone can read without signing in. Tools that ask for Turtle or JSON-LD get that instead.',
        roles: ['steward', 'odi', 'member', 'agent'],
        to: '{o}/releases',
        tasks: ['merge'],
        ask: 'Would the public page work as the place you point people to for a released standard?',
      },
    ],
  },
  {
    version: '0.4.0',
    date: '2026-11-04',
    title: 'Simpler navigation',
    pr: 10,
    changes: [
      {
        id: 'ia-sections',
        type: 'feat',
        title: 'Simpler navigation inside each ontology',
        detail: 'Ontology pages are grouped into a few sections that follow the lifecycle, and each page starts with a summary before the detail.',
        roles: [],
        to: '{o}',
        ask: 'How easy is it to find your way around an ontology now?',
      },
    ],
  },
  {
    version: '0.3.0',
    date: '2026-11-04',
    title: 'A principled FAIR score',
    pr: 12,
    changes: [
      {
        id: 'fair-score',
        type: 'feat',
        title: 'FAIR score with a breakdown by principle',
        detail: 'The FAIR score is now worked out per principle (Findable, Accessible, Interoperable, Reusable), and shows what to fix to raise it.',
        roles: ['steward', 'odi', 'member'],
        to: '{o}',
        tasks: ['review'],
        ask: 'Does the FAIR breakdown tell you what to fix?',
      },
    ],
  },
  {
    version: '0.2.0',
    date: '2026-11-04',
    title: 'Highlighting and a query builder',
    pr: 8,
    changes: [
      {
        id: 'syntax-highlighting',
        type: 'feat',
        title: 'Syntax highlighting in every format',
        detail: 'Turtle, JSON-LD, RDF/XML, LinkML, YAML-LD, SHACL and the other views are now highlighted.',
        roles: ['steward', 'contributor', 'agent', 'odi'],
        to: '{o}/source',
        tasks: ['linkml'],
      },
      {
        id: 'query-builder',
        type: 'feat',
        title: 'SPARQL highlighting and a visual query builder',
        detail: 'The Query page highlights SPARQL and can build a query for you from the classes and properties you pick.',
        roles: ['steward', 'agent', 'contributor'],
        to: '{o}/query',
        ask: 'Could you get the answer you wanted out of the Query page?',
      },
      {
        id: 'query-wasm',
        type: 'fix',
        title: 'The Query page loads again',
        detail: 'Fixed the WebAssembly error that stopped queries running in the browser.',
        roles: [],
        to: '{o}/query',
      },
    ],
  },
  {
    version: '0.1.0',
    date: '2026-10-14',
    title: 'First prototype',
    pr: 1,
    changes: [
      {
        id: 'prototype',
        type: 'feat',
        title: 'The first Concord prototype',
        detail:
          'Use case interviews by chat or voice, meeting transcripts, change requests classified as patch, minor or major, governance policies, releases, coding agents over MCP, and this guided walkthrough.',
        roles: [],
        to: '/alpha',
      },
    ],
  },
];

/** The version of the app this code is. */
export const APP_VERSION = APP_RELEASES[0].version;

/* ------------------------------------------------------------------ semver */

export function parseVersion(v: string): [number, number, number] | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** Negative if a < b, 0 if equal, positive if a > b. Unparseable versions sort first. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a) ?? [-1, -1, -1];
  const pb = parseVersion(b) ?? [-1, -1, -1];
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

export type BumpLevel = 'major' | 'minor' | 'patch';

/** The bump semantic-release would make for these changes. */
export function bumpFor(changes: Pick<AppChange, 'type'>[]): BumpLevel {
  if (changes.some((c) => c.type === 'breaking')) return 'major';
  if (changes.some((c) => c.type === 'feat')) return 'minor';
  return 'patch';
}

export function bumpVersion(v: string, level: BumpLevel): string {
  const [ma, mi, pa] = parseVersion(v) ?? [0, 0, 0];
  if (level === 'major') return `${ma + 1}.0.0`;
  if (level === 'minor') return `${ma}.${mi + 1}.0`;
  return `${ma}.${mi}.${pa + 1}`;
}

/* ----------------------------------------------------------------- queries */

export const findRelease = (version: string) => APP_RELEASES.find((r) => compareVersions(r.version, version) === 0 && parseVersion(version));

/** Releases after `since` up to and including `upTo` (default: this version), newest first. */
export function releasesSince(since: string, upTo: string = APP_VERSION): AppRelease[] {
  if (!parseVersion(since)) return [];
  return APP_RELEASES.filter((r) => compareVersions(r.version, since) > 0 && compareVersions(r.version, upTo) <= 0);
}

export interface ChangeWithRelease extends AppChange {
  version: string;
  date: string;
}

export function changesSince(since: string, upTo: string = APP_VERSION): ChangeWithRelease[] {
  return releasesSince(since, upTo).flatMap((r) => r.changes.map((c) => ({ ...c, version: r.version, date: r.date })));
}

/** Does this change matter to someone testing as this role? Changes with no roles matter to everyone. */
export const changeIsFor = (c: Pick<AppChange, 'roles'>, role?: TesterRoleKey) => !c.roles.length || !role || c.roles.includes(role);

/** Changes a tester in this role should look at first: features before fixes, and within each, their role's, then everyone's, then other roles'. */
export function changesFor(changes: ChangeWithRelease[], role?: TesterRoleKey): ChangeWithRelease[] {
  const rank = (c: ChangeWithRelease) => (c.type === 'fix' ? 10 : 0) + (role && c.roles.includes(role) ? 0 : !c.roles.length ? 1 : 2);
  return changes
    .map((c, i) => ({ c, i }))
    .sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i)
    .map((x) => x.c);
}

/* -------------------------------------------------------- tester records */

/** One version a tester has used, as saved in their pod (concord/alpha/testing.jsonld). */
export interface TestedVersion {
  version: string;
  /** Git commit of the web build, when known. */
  commit?: string;
  firstAt: string;
  lastAt: string;
  /** Feedback submitted while on this version. */
  feedbackIds: string[];
  /** Tester roles tried on this version. */
  roles?: TesterRoleKey[];
}

export interface AlphaTesterInfo {
  id: string;
  name: string;
  avatarUrl?: string;
  /** Signed in with Google or GitHub, so they can come back from any browser. */
  lasting: boolean;
  providers: string[];
  podUrl?: string;
}

export interface AlphaMe {
  /** The tester's own account (not the persona they are playing). Undefined when nobody is signed in. */
  tester?: AlphaTesterInfo;
  versions: TestedVersion[];
  /** Where the record lives: their Solid pod, or this server's private store when no Solid server is configured. */
  storedIn?: 'solid' | 'local';
  recordUrl?: string;
  /** The copy in their pod is behind (the pod couldn't be written to); it catches up on a later visit. The history here is complete. */
  podBehind?: boolean;
}

/** The newest version a tester used before `current`, if any. */
export function lastTestedBefore(versions: Pick<TestedVersion, 'version'>[], current: string = APP_VERSION): string | undefined {
  return versions
    .map((v) => v.version)
    .filter((v) => parseVersion(v) && compareVersions(v, current) < 0)
    .sort(compareVersions)
    .at(-1);
}
