import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Page } from '../components/Shell';

/**
 * How Concord works, at /how-it-works: what a group does and what Concord does, from a call's minutes to a release,
 * what runs where, and what it costs. Public, signed in or not, and it never calls the API, so it can be read while the
 * server is down (the API-down screen links here). docs/how-it-works.md says the same for people reading on GitHub:
 * change both together.
 */

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="border-t border-line pt-6">
      <h2 id={id} className="text-lg font-semibold">
        {title}
      </h2>
      <div className="mt-3 space-y-3 text-sm leading-relaxed text-muted [&_code]:font-mono [&_code]:text-[0.8125rem] [&_strong]:font-medium [&_strong]:text-fg [&_ul]:list-disc [&_ul]:space-y-1.5 [&_ul]:pl-5">
        {children}
      </div>
    </section>
  );
}

/** One step: what the person does, and what Concord does in return. */
const STEPS: { title: string; you: ReactNode; concord: ReactNode }[] = [
  {
    title: 'Upload the minutes',
    you: (
      <>
        After the call, open <strong>Meetings</strong>, choose <strong>Add meeting</strong>, then <strong>Upload a transcript</strong>, and paste your minutes or notes. A Google
        Meet transcript, Gemini notes, or a .vtt or .srt file work too.
      </>
    ),
    concord: <>Keeps who said what. Lines that name nobody, such as your own notes, are kept as notes.</>,
  },
  {
    title: 'Read what it found',
    you: (
      <>
        Nothing to press: Concord analyses the minutes as soon as you upload them. Read the result.
      </>
    ),
    concord: (
      <>
        Writes a summary and lists the decisions, actions (who said they would do what, and by when), unresolved disagreements, open questions, candidate terms (each with what was said about it), competency questions
        (what the vocabulary must be able to answer) and use cases. It is given the vocabulary’s existing terms, so it can tell a new term from one you already have.
      </>
    ),
  },
  {
    title: 'Turn it into a proposal',
    you: (
      <>
        Choose <strong>Turn into use cases</strong>. Open a use case, make it public, and choose <strong>Draft changes</strong>. Read the edits before you submit them.
      </>
    ),
    concord: (
      <>
        Drafts a change request: new terms with labels and definitions, where they sit in the hierarchy, and a test for each competency question. It checks that the
        edits apply, that the vocabulary is still consistent, that terms have definitions and that the tests pass. It also works out whether the change is a patch,
        minor or major.
      </>
    ),
  },
  {
    title: 'The group decides',
    you: <>Comment, review or vote, as your group’s rules ask.</>,
    concord: (
      <>
        Follows the rules the group chose. Under the W3C Working Group rules, for example, a new term is accepted after 7 days if nobody objects, and the Chair can put
        an objection to a vote. A fix needs an editor’s approval and no wait. A breaking change waits 14 days and needs the Chair’s approval.
      </>
    ),
  },
  {
    title: 'Release',
    you: (
      <>
        A steward opens <strong>Releases</strong> and publishes the next version.
      </>
    ),
    concord: <>Publishes it at the vocabulary’s address, with a web page for people and Turtle, JSON-LD, RDF/XML and SHACL for software, and release notes.</>,
  },
];

const MINUTES = [
  'Attendees: Ana (chair), Ben, Chloé',
  'Ana: Several laws we cover each name a “data controller”. Should each law’s extension define its own term, or reuse the one in the core vocabulary?',
  'Ben: I’d give each law its own term and say it means exactly the same as the core one.',
  'Ana: I’d rather reuse the core term and list which laws use it.',
  'Agreed: reuse core terms, with a table of which law uses which. How to say that in RDF is still open.',
  'Chloé: We have nothing for a request from someone to see the data held about them. Could we add “Data access request”, under “Rights request”?',
  'Action: Ben drafts the table before the next call.',
];

export function HowItWorksPage() {
  return (
    <Page>
      <article className="max-w-3xl space-y-8">
        <header>
          <h1 className="page-title text-2xl font-semibold tracking-tight">How Concord works</h1>
          <p className="mt-3 text-sm leading-relaxed text-muted">
            Concord helps a working group look after a vocabulary: an OWL ontology, or an RDFS and SKOS vocabulary such as the Data Privacy Vocabulary. Someone brings in
            what the group discussed, Concord turns it into a proposed change and checks it, the group decides under its own rules, and a steward releases a new version.
            Everything runs on the website. There is nothing to install.
          </p>
          <p className="mt-2 text-xs text-subtle">This page doesn’t need Concord’s server, so you can read it even when the rest of the site is down.</p>
        </header>

        <Section id="how-steps" title="From a call’s minutes to a new version">
          <ol className="space-y-4">
            {STEPS.map((s, i) => (
              <li key={s.title} className="rounded-lg border border-line p-4">
                <h3 className="font-medium text-fg">
                  {i + 1}. {s.title}
                </h3>
                <dl className="mt-2 grid gap-x-4 gap-y-1.5 sm:grid-cols-[7rem_1fr]">
                  <dt className="font-medium text-fg">You</dt>
                  <dd>{s.you}</dd>
                  <dt className="font-medium text-fg">Concord</dt>
                  <dd>{s.concord}</dd>
                </dl>
              </li>
            ))}
          </ol>
        </Section>

        <Section id="how-example" title="An example">
          <p role="note" className="rounded-md border border-line bg-subtle/5 px-3 py-2 text-fg">
            <strong>Made up for this page.</strong> These minutes and this result show the shape of what Concord gives back. They aren’t from a real call, and Concord
            didn’t write them.
          </p>
          <figure>
            <figcaption className="font-medium text-fg">The minutes you paste</figcaption>
            <pre className="mt-2 rounded-md border border-line p-3 text-xs leading-relaxed whitespace-pre-wrap text-fg">{MINUTES.join('\n')}</pre>
          </figure>
          <div>
            <h3 className="font-medium text-fg">What you get back</h3>
            <ul className="mt-2">
              <li>
                <strong>Summary:</strong> the group discussed whether each law’s extension needs its own “data controller” term, and a new term for requests to see
                personal data.
              </li>
              <li>
                <strong>Decision:</strong> each law’s extension reuses the core terms, with a table of which law uses which.
              </li>
              <li>
                <strong>Action:</strong> Ben drafts the table (Ben, before the next call).
              </li>
              <li>
                <strong>Open question:</strong> how to say in RDF which law uses a core term.
              </li>
              <li>
                <strong>Term, new:</strong> “Data access request”, a request from someone to see the data held about them. With what Chloé said about it.
              </li>
              <li>
                <strong>Term, already there:</strong> “Data controller”, marked as existing, so nobody proposes it again.
              </li>
              <li>
                <strong>Competency question:</strong> which requests can someone make about the data held about them?
              </li>
              <li>
                <strong>Use case:</strong> recording a request to see personal data, from what Chloé said, ready to turn into a change.
              </li>
            </ul>
          </div>
          <div>
            <h3 className="font-medium text-fg">The change it drafts</h3>
            <p>
              Add <code>ex:DataAccessRequest</code>, “Data access request”, with that definition, under “Rights request”. In a vocabulary written in RDFS and SKOS it
              is written the way the vocabulary’s other terms are: <code>rdfs:Class</code> and <code>skos:Concept</code>, with <code>skos:prefLabel</code>,{' '}
              <code>skos:definition</code>, and <code>skos:broader</code> beside <code>rdfs:subClassOf</code>. Its test is a SPARQL query asking for the kinds of rights request, which must now include it.
              You read the change, fix anything that’s wrong, and submit it to the group.
            </p>
          </div>
        </Section>

        <Section id="how-where" title="What runs where">
          <ul>
            <li>
              <strong>On the website, for everyone:</strong> uploading minutes, the analysis, drafting changes, the checks, reviews, votes and releases. You need a browser
              and a sign-in (Google, GitHub or a Solid WebID). No agent, harness or software runs on your computer.
            </li>
            <li>
              <strong>AI:</strong> Concord’s server asks Claude to read minutes, draft changes, interview people about their use cases, and write a short summary of
              each change request when it is made or edited (“AI triage”, which a group can turn off in its rules). Without Claude, those steps fall back to simpler
              built-in rules, which find much less.
            </li>
            <li>
              <strong>No AI:</strong> the checks that decide anything. Consistency (the sparq reasoner), quality checks, tests and working out the size of a change are
              ordinary code, with nothing to pay.
            </li>
            <li>
              <strong>Optional:</strong> a bot that joins a Google Meet call, takes the transcript and suggests follow-up questions as you talk. And coding agents, such as
              Claude Code or Codex, that can read the vocabulary and propose changes. You don’t need either.
            </li>
          </ul>
        </Section>

        <Section id="how-cost" title="What it costs">
          <p>
            These are estimates from the size of what Concord sends to Claude (Claude Opus 5.5, at $4 per million tokens in and $20 out) and the meeting-bot service’s list
            price, not measured bills. A vocabulary the size of the Data Privacy Vocabulary core (over 1,000 terms) is at the top of each range, and a long or
            unusual request can cost more.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <caption className="sr-only">Estimated cost of each step</caption>
              <thead>
                <tr className="border-b border-line text-fg">
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Step
                  </th>
                  <th scope="col" className="py-2 font-medium">
                    About
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                <tr>
                  <th scope="row" className="py-2 pr-4 font-normal">
                    Analysing one call’s minutes
                  </th>
                  <td className="py-2">$0.20 to $0.50</td>
                </tr>
                <tr>
                  <th scope="row" className="py-2 pr-4 font-normal">
                    Drafting one change request
                  </th>
                  <td className="py-2">$0.20 to $0.65</td>
                </tr>
                <tr>
                  <th scope="row" className="py-2 pr-4 font-normal">
                    AI triage, each time a change request is made or edited
                  </th>
                  <td className="py-2">$0.15 to $0.45</td>
                </tr>
                <tr>
                  <th scope="row" className="py-2 pr-4 font-normal">
                    Each turn of a use-case interview
                  </th>
                  <td className="py-2">$0.03 to $0.10</td>
                </tr>
                <tr>
                  <th scope="row" className="py-2 pr-4 font-normal">
                    The bot in a call (Claude, and $0.65 an hour for the bot service)
                  </th>
                  <td className="py-2">$2.50 to $4 an hour</td>
                </tr>
                <tr>
                  <th scope="row" className="py-2 pr-4 font-normal">
                    Reasoner, quality checks, tests, reviews, votes and releases
                  </th>
                  <td className="py-2">Nothing</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p>
            On the hosted site, whoever runs the site pays. Nobody using it needs an API key. Spending stops at a daily and a monthly limit ($5 and $40 unless the site
            sets others), and after that the AI steps use the built-in rules until the limit resets. If you run your own copy, you use your own Anthropic key and set your
            own limits.
          </p>
        </Section>

        <Section id="how-skos" title="Vocabularies written in RDFS and SKOS">
          <p>Concord doesn’t need OWL. For a vocabulary like the Data Privacy Vocabulary, where terms are RDFS classes or properties and SKOS concepts:</p>
          <ul>
            <li>
              The hierarchy comes from <code>skos:broader</code> where there is no <code>rdfs:subClassOf</code>, on Browse and on the public page.
            </li>
            <li>
              Terms typed only <code>rdf:Property</code> are shown and edited as properties. Their <code>domainIncludes</code> and <code>rangeIncludes</code> are shown
              as what they are meant for and usually take, tell Concord whether a property takes links or values, and count when it works out the size of a change. As
              hints, they constrain no data.
            </li>
            <li>
              <code>skos:prefLabel</code> counts as a label, and the checks don’t fault the RDFS and SKOS style.
            </li>
            <li>
              New terms are written in the vocabulary’s own style: <code>rdfs:Class</code> (or <code>rdf:Property</code>) and <code>skos:Concept</code>, with{' '}
              <code>skos:prefLabel</code>, <code>skos:broader</code> to parents that are concepts, and the parents’ concept scheme, and for properties the same{' '}
              <code>domainIncludes</code> and <code>rangeIncludes</code> the vocabulary uses. A new property keeps its OWL type as well, so the reasoner can read what is
              said of it.
            </li>
            <li>
              The OWL consistency check still gives an answer, and it names the properties it had to leave out of the reasoning because only <code>rdf:Property</code> says
              what they are, rather than skipping them silently. It leaves out with them a rule (such as “at most one”) on one of those, and its links to other
              properties; the SHACL shapes still check the rule.
            </li>
          </ul>
        </Section>

        <footer className="border-t border-line pt-6 text-sm text-muted">
          <Link to="/welcome" className="text-accent hover:underline">
            Watch the videos
          </Link>
          {' · '}
          <a href="https://github.com/standards-concord/standards-concord" className="text-accent hover:underline">
            Code on GitHub
          </a>
        </footer>
      </article>
    </Page>
  );
}
