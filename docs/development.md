# Run, test and deploy Concord

## Run it

Requires Node 22.13+ and pnpm 10. Git must be on the PATH.

```sh
pnpm install
pnpm dev            # API on :8787, web app on :5173
```

Open http://localhost:5173/alpha. With no configuration it runs entirely offline: the AI steps use deterministic fallbacks, private data is stored on local disk, and sign-in is by demo account.

OWL 2 DL reasoning (consistency, unsatisfiable classes, the inferred hierarchy) runs on [sparq](https://github.com/sparq-org/sparq) compiled to WebAssembly, the same code on the server (in a worker thread) and in the browser (in a Web Worker), so there is nothing extra to install. sparq decides most of OWL 2 DL. When it can't decide an ontology, or runs out of its step budget, it says so, and validation doesn't pass until it can. `./toolkit/setup.sh` only installs LinkML, which one of the core tests uses.

To use Claude, set `ANTHROPIC_API_KEY` (see [.env.example](../.env.example) for every setting). The default model is `claude-opus-5-5`.

## Docker

```sh
cp .env.example .env
docker compose up --build   # Concord on :8787, Community Solid Server on :3000
```

## Deploy (Vercel and Neon)

Concord runs on Vercel: the web app as static files and the API (sign-in, the MCP endpoint, live meeting streams, the governance clock) as one function, with its data in a Neon Postgres database. GitHub Actions tests every push and deploys each merge to `main`. Step by step: [deploy.md](deploy.md).

## Optional services

| Feature | Configure |
| --- | --- |
| Sign in with Google / GitHub | `GOOGLE_CLIENT_ID/SECRET`, `GITHUB_CLIENT_ID/SECRET` |
| Solid pods for private data | `SOLID_SERVER_URL` (Community Solid Server v7+) |
| Live Google Meet bot | `RECALL_API_KEY` (Recall.ai). The Google Meet Media API is still a closed preview. Add `MEET_BOT_EMAIL` and `MEET_BOT_ICS_URL` so inviting the bot's address to a call (or a recurring series) brings it in: [meet-bot.md](meet-bot.md). |
| Publish releases to GitHub | `GITHUB_PUBLISH_TOKEN`, and set the repository on the ontology |
| Opt-in public feedback summaries as GitHub issues | `FEEDBACK_GITHUB_TOKEN` (Issues: read and write). See [feedback-issues.md](feedback-issues.md) |
| Voice input on Firefox | `STT_PROVIDER=openai`, `OPENAI_API_KEY` |

## Layout

```
packages/core     OWL engine: parsing, edit operations, diff, change classification, versioning,
                  lint, FAIR checks, reasoners, competency-question tests, LinkML/Manchester/SHACL
packages/shared   Domain types and the HTTP API contract
apps/server       Express API, MCP endpoint, governance engine, AI prompts, Solid, meeting bot
apps/web          React app
toolkit           Python virtualenv with LinkML, used by tests
docs              How-tos, research and the alpha walkthrough script
```

## Bundles

Login, Hub, NotFound and the shell are eager. Other pages use one `lazy()` declaration per page in `App.tsx`; the ontology layout has its own content boundary so its masthead and navigation stay mounted while tabs load. Loading is announced politely after 150 ms. Failed page imports offer Retry, with one automatic online reload per app version and commit through the existing service worker update lifecycle.

Rollup shares CodeMirror, SPARQL, markdown and diagram code between the pages that need them. The Solid provider dialog and walkthrough content load when opened; release history loads after first paint. A single manual UI runtime chunk consolidates the many tiny icon chunks produced by automatic splitting. The hub warms the ontology layout and Overview on idle, and tab links warm their page on pointer entry or focus; Save-Data disables warming.

Build and inspect sizes (raw and gzip bytes):

```sh
pnpm --filter @concord/web build
node scripts/check-bundles.mjs
node scripts/check-bundles.mjs --sizes
```

The quick CI job runs the check against its existing build. Budgets are 175,000 bytes for the entry, 535,000 bytes for the entry plus every static JS import, and 800,000 bytes per JS chunk. The first two allow about 15% growth over this build. Vite warns at 500 KB. The check also verifies every JS, CSS and WebAssembly asset is in the service worker's install list and every relative static module import resolves, including worker imports. `dist/.vite/manifest.json` records the page/module graph. The worker installs after the window load event, caches all split chunks in the background and does not gate rendering.

Use `E2E_MODE=preview pnpm test:e2e code-splitting.spec.ts offline.spec.ts` to exercise production chunk loading and offline navigation. The full preview suite covers the other tabs and workers; dev mode deliberately serves source modules instead of built chunks.

## Tests

```sh
pnpm test            # unit and API tests
pnpm test:e2e        # browser tests (Playwright): the alpha walkthrough and every page
pnpm test:e2e:live   # read-only smoke tests against the deployed site (LIVE_URL)
```

The browser tests start their own API server (on port 8797, with a throwaway data directory) and web app (port 5183), so they don't disturb a running `pnpm dev`. Set `E2E_MODE=preview` to test the production build instead of the dev server; run `pnpm --filter @concord/web build` first. CI runs both modes on every push, and the live tests after every Vercel production deploy. Add new specs as `e2e/<feature>.spec.ts`, using the `test` from `e2e/fixtures.ts`: it fails any test whose page logs a console error or crashes.

Every feature comes with Playwright tests, and **every bug fix comes with a Playwright test that reproduces the bug**, so it can't come back. [docs/e2e-coverage.md](e2e-coverage.md) maps each page, role and flow to the spec that covers it. More in [CLAUDE.md](../CLAUDE.md).

## Build a Solid SDK model

For a trusted Solid SDK checkout, Concord can make the JavaScript, types, model,
shapes, manifest and lock that a package ships. Use Node 24, install both
workspaces and build `@jeswr/federation-codegen` in the SDK first.

```sh
pkg=/path/to/solid-sdk/packages/solid-journal
pnpm --filter @concord/core run solid-model --package "$pkg" --out /tmp/journal-model
pnpm --filter @concord/core run solid-model --package "$pkg" --check
```

This local command derives fresh SHACL from the pinned ontology. To check a
release from elsewhere, add `--ontology /path/to/release.ttl`. The SDK checks
both files against the pin before running its installed generator. It supplies
the field names, older addresses and rules for nested records. `--check`
compares every file in `src/generated` without changing it. The public
JavaScript classes at the ontology address stay independent of the SDK.

## More docs

- [What Concord does](features.md)
- [Connect a coding agent, development forks and app checks](agents.md)
- [CI and deploy budgets](ci.md), [deploying](deploy.md), [browser test coverage](e2e-coverage.md)
- [Alpha walkthrough](alpha-walkthrough.md)
- [Narrated walkthrough video](../walkthrough/README.md): `pnpm walkthrough` records it from an editable script
- Research: [ontology practice, requirements, versioning and governance](research/ontology-practice.md), [visual views of an ontology](research/ontology-visualisation.md), [technical options](research/tech.md), [ODI playbooks](research/playbooks.md)
## Licence

Concord's code is open source under the [MIT licence](../LICENSE), and its documentation is licensed under [CC BY 4.0](../LICENSE-docs.md). The vendored packages in `packages/pod-auth` and `packages/suite-ui` carry their own MIT licences. The Open Data Institute's name and logo (used by the `odi` look) and the third-party logos listed in [third-party-marks.md](third-party-marks.md) are trademarks of their owners and aren't covered by either licence. A fork should pick one of the unbranded looks.
