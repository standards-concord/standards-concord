# Coding agents, forks and app checks

## Connect a coding agent

Open `/connect` on any Concord site for install buttons. In short, with nothing but the URL:

```sh
claude mcp add --transport http concord https://standards-concord.vercel.app/mcp   # Claude Code, then /mcp → Authenticate
codex mcp add concord --url https://standards-concord.vercel.app/mcp && codex mcp login concord
```

In Claude (web, desktop, mobile, and Claude Code when signed in with a Claude account), the *Add to Claude* button opens the prefilled custom connector dialog. ChatGPT connects the same way, as a custom MCP server with OAuth (the page has the steps). The first connection opens a browser so the person signs in to Concord and clicks Allow: the MCP endpoint implements the [MCP authorization spec](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) (OAuth 2.1 with PKCE, protected resource metadata, dynamic client registration and client ID metadata documents), so there is no token to copy. Personal tokens (on the same *Connect an agent* page, under the list of connected agents) remain for headless agents such as CI.

This repo is also a plugin marketplace for Claude Code (`/plugin marketplace add standards-concord/standards-concord`) and Codex (`codex plugin marketplace add standards-concord/standards-concord`), and `server.json` is its [MCP Registry](https://registry.modelcontextprotocol.io) entry. **When Concord moves domain**, run `node scripts/public-url.mjs https://<new-origin>` and merge: that updates every listing and republishes the registry entry. The site itself needs no change: every URL it shows and every OAuth endpoint is derived from the address it is served on (set `CONCORD_PROXY_SECRET` in Vercel and on the backend so the backend trusts the forwarded address; see [deploy.md](deploy.md)). Installed plugins follow when they update, and agents sign in again at the new address, so keep the old one working for a while. Listing details and what to submit where: [mcp-listings.md](mcp-listings.md).

## Give an agent a standard as a skill

Each version of a standard publishes an agent skill at `https://<host>/def/<ontology>/<version>/SKILL.md` (`latest` and `draft` work too), linked from the *Use with AI agents* section of its public page. To add it to Claude Code:

```sh
mkdir -p .claude/skills/<ontology>-data && curl -fsSL https://<host>/def/<ontology>/latest/SKILL.md -o .claude/skills/<ontology>-data/SKILL.md
```

It is generated from what the version's public page publishes and nothing else, so it never goes beyond the standard, and the data it helps produce is still checked against the standard (the skill tells the agent how).

## Propose changes from an agent

An agent proposes a change to a standard in one of two ways. Both open an ordinary change request, made by the agent for the person who connected it: that person's roles, the group's votes and approvals, the same checks, and the same limit on how many changes can be checked in ten minutes.

- **In words.** `propose_change` takes a title and a description, and Concord drafts the edits.
- **Exactly.** `propose_exact_change` takes the edits themselves, as the operations a change request is made of, and nothing redrafts them. `get_change_operations` lists every operation with its fields, or gives the JSON Schema of the ones you name (the resource `concord://change-operations` has them all).

```json
{
  "ontology": "volunteering",
  "title": "Record shifts",
  "description": "Our rota app needs them.",
  "operations": [
    { "op": "addClass", "localName": "Shift", "label": "shift", "definition": "A period of work one volunteer agrees to do.", "subClassOf": ["vol:Session"] },
    { "op": "addDatatypeProperty", "localName": "startsAt", "label": "starts at", "definition": "When a shift begins.", "domain": ["vol:Shift"], "range": ["xsd:dateTime"] }
  ],
  "dryRun": true
}
```

- Operations apply in order, so a later one can use a term an earlier one adds. If any is wrong, the answer says which and why, and nothing is saved.
- `addFieldRule` says what holds between two or more properties of the same record, such as `{ "kind": "compare", "property": "vol:startsAt", "compare": "lessThan", "other": "vol:endsAt" }` ([all of them](rules-between-fields.md#what-can-be-said)). It also says which values go together in one property, and which types a record has to state: `{ "kind": "types", "is": "includes", "types": ["cred:VerifiableCredential"] }`. A rule can follow one link to another record: `{ "kind": "compare", "link": "v:appraisal", "property": "v:completedOn", "compare": "lessThan", "other": "v:closingOn" }`, where `property` is the linked record's and `other` is this one's, or `{ "kind": "linked", "link": "v:application", "property": "v:status", "values": ["v:approved"] }`.
- `dryRun: true` saves nothing. It returns the resulting diff, warnings, the results of the checks, whether the change is a patch, minor or major one, and the lowest version number the next release would then have.
- The change goes straight to review, as with `propose_change`. With `submit: false` it stays a draft.
- The change request says its edits were drafted by "AI (connected agent)" and names the agent. Releases count it as AI-drafted.

`revise_change` works on a change request an agent opened for the same person, until it is decided. It adds operations at the end, removes some (`remove: [3, 4]`, or `"all"` to replace them), rewords the title or description, and sends a draft for review (`submit: true`). `get_change_request` with `operations: true` numbers what is there. Every answer carries a `version`, and `revise_change` needs the latest: if anyone has changed the request since, it is refused and nothing is overwritten. New edits to a change under review mean earlier approvals no longer count, as in the app. An agent can't revise a change request someone wrote by hand, or anyone else's, even if its person is an owner.

### How large a change can be

A change request holds at most 1,000 edits, and a fork 500. Its rules can list at most 10,000 codes between them. To enter a large data model, open a draft with the first few hundred operations and add the rest with `revise_change`. For a model of more than 1,000, propose the classes and code lists first, then the properties and rules once those are merged: a change can only use terms that are in the working draft or in the change itself.

Checking and merging run partly on the server's main thread, and that server answers nothing else during a stall. Measured on a 4-core machine that was busy with other work, with generated models (a mix of classes, properties, rules and codes, and one of classes alone, which is the slowest):

| Edits | Open and check | Approve and merge | Longest stall | Review page opens | A dialog on it opens | Stored size |
| --- | --- | --- | --- | --- | --- | --- |
| 500 | 3.4–4.1 s | 3.0–3.4 s | 1.5 s | 2.4 s | 0.9 s | 0.6 MB |
| 1,000 | 5.1–5.9 s | 4.2–5.0 s | 2.8 s | 3.2 s | 1.5 s | 1.1 MB |
| 1,000 on top of 1,000 | 5.9 s | 9.3 s | 3.7 s | | | |
| 2,000 | 8.5–8.6 s | 10–17 s | 5.9 s | 4.2 s | 5.4 s | 2.1 MB |

The page and size columns are for the mixed model, with the page timed on the development build while the machine was idle. A fork replays its edits to see which still matter. On an ontology of 1,000 classes, 200 edits took 3.3 s to add and 3.9 s to propose, and 500 took 4.9 s and 9 s.

After changing the `ChangeOp` type in `packages/core/src/types.ts`, run `node scripts/change-op-schema.mjs`. It regenerates the schema agents are shown and checked against, and a server test fails until it is up to date.

## Development forks

Need a term the standard doesn't have yet? Fork it, add the term, and keep building while the change is reviewed. A fork is your own pre-release of the ontology:

- It resolves at `https://<host>/def/<ontology>/forks/<fork>` (content negotiated, Turtle unless the client asks for HTML, or by extension: `.ttl`, `.jsonld`, `.owl`, `.nt`, `.omn`, `.linkml.yaml`, `.shacl.ttl`, `.schema.json`, `.context.jsonld`, `.rs`), so applications can import it directly. It always serves the fork's latest revision, with CORS open.
- New terms keep the standard's namespace (`vol:VolunteeringActivity`, not a fork-specific IRI), so data written against the fork stays valid when the term lands. Moving back to the main ontology means changing the import URL.
- It is stamped as a pre-release: `owl:versionIRI` is the fork's URL, `owl:versionInfo` is like `1.0.0-fork.volunteer-hours.2`, and `owl:priorVersion` is the release it came from.
- Proposing the fork opens one change request with all its edits, which goes through the ontology's normal governance. Proposing again after more edits updates that request.
- Each fork is a git branch, `forks/<fork>`, in the ontology's repository; it never touches `main`. Every change to a fork (closing included) moves the branch with a compare-and-swap and saves the fork record with an atomic conditional write on its version; if the save loses, the commit is undone.
- Whether a change has landed is decided by content, three ways: for each term the fork touches, Concord compares what the fork's base, the fork, the working draft and the latest release say about it (ignoring provenance such as `dcterms:created`). A term counts as merged or released only when upstream has it exactly as the fork does, so a term renamed or reworded in review never triggers a migration.
- Syncing moves the fork onto the latest draft and replays only the edits that haven't landed. If upstream changed a term the fork also changes (directly, or through a change such as a removal reaching a term upstream added), or the result would be inconsistent, nothing changes and the conflicts are listed; discard the fork's change to take upstream's version, then sync and redo it if needed.
- Fork edits are checked for consistency with HermiT. With `CONCORD_REQUIRE_REASONER` on (the default when `NODE_ENV=production`), a fork change is refused if the reasoner can't run, rather than checked structurally only.
- Migration plans point to `/def/<ontology>/<version>` (or `/def/<ontology>/draft`), with the same extensions. Version IRIs give their HTML page to clients that don't ask for RDF, so code that fetches with no Accept header should switch to the `.ttl` URL; the plan says so.

In the app, forks are under *Changes → Forks*. Over MCP: `create_fork`, `edit_fork`, `propose_fork`, `check_forks`, `sync_fork`, `discard_fork_changes`, `list_forks`, `get_fork` and `close_fork`. Agents are told to call `check_forks` at the start of every development session: it says whether to keep using the fork, sync it, resolve conflicts, or switch to the draft or release, with the import URLs to replace.

## Test an app against proposed changes

Connect the app under *Changes → App checks* in any ontology, then add the [Concord app check action](../actions/app-check) to its CI. Results appear on each change request, and autopilot can approve or vote for you when your apps pass.

For GitHub, [connect the repository once](github-app.md#install-and-try-it). A single [model list](github-app.md#one-file-for-pinned-models) can cover several packages. GitHub shows a check for each tested change and a notice when a new release is available. No repository secret is needed.
