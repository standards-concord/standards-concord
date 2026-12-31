# The Concord GitHub App

People who connect an app on **Changes → App checks** can connect it through the Concord GitHub App instead of copying a token into a repository secret. Concord then opens the pull request that adds the workflow, starts the workflow whenever there is something new to test, and the run signs in with GitHub's own proof that it runs in that repository. The token route keeps working alongside, for CI that isn't GitHub Actions.

Code: `apps/server/src/services/githubApp.ts` (talking to GitHub), `apps/server/src/services/appGithub.ts` (linking, starting runs, the workflow pull request, webhooks), `apps/server/src/routes/githubApp.ts`. Tests: `apps/server/test/githubApp.test.ts` and `e2e/app-checks-github.spec.ts`, both against the stand-in GitHub in `e2e/github-stub.mjs`.

## Registering the App

Register **one** App for all consumer repositories. The publishing and minutes Apps below have different jobs. For an existing installation, check that it has **Checks** write access. If you add a permission, the account owner must [approve the change](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration#changing-the-permissions-of-a-github-app).

Owned by the standards-concord organisation: in its Settings on GitHub, Developer settings → GitHub Apps → **New GitHub App**.

| Setting | Value |
| --- | --- |
| Name | Concord app checks |
| Homepage URL | `https://standards-concord.vercel.app` |
| Callback URL | `https://standards-concord.vercel.app/api/github-app/setup` |
| Expire user authorization tokens | On |
| Request user authorization (OAuth) during installation | **On** (Concord uses the one-time code to check who installed; without it, linking fails) |
| Setup URL | Blank (with OAuth on, GitHub sends installers to the callback) |
| Redirect on update | Leave off. GitHub ignores it when the setup URL is blank. |
| Webhook | Active, URL `https://standards-concord.vercel.app/api/github-app/webhook`, secret = `GITHUB_APP_WEBHOOK_SECRET` |
| Repository permissions | Actions: read and write. Checks: read and write. Contents: read and write. Pull requests: read and write. Workflows: read and write. Metadata: read (mandatory). |
| Organisation and account permissions | None |
| Subscribe to events | Pull request. GitHub sends installation and installation_repositories automatically. |
| Where can it be installed | Any account |

Each installation token is limited to one repository. Concord asks for Actions to start a run, Contents, Pull requests and Workflows to add the workflow, or Checks to post results on the tested commit. A release notice also needs Contents read to find the default branch’s latest commit.

## Server settings

All six, or the App is off and the App checks page shows only the token route.

| Variable | What |
| --- | --- |
| `GITHUB_APP_ID` | The App's number (on its settings page). Not secret. |
| `GITHUB_APP_SLUG` | Its URL name: `github.com/apps/<slug>`. Not secret. |
| `GITHUB_APP_PRIVATE_KEY` | The `.pem` from "Generate a private key". Raw, with escaped `\n` newlines, or base64 of the file. |
| `GITHUB_APP_WEBHOOK_SECRET` | A long random string, also typed into the App's webhook settings. Generate it ourselves (`openssl rand -hex 32`). |
| `GITHUB_APP_CLIENT_ID` | On the App's settings page. Not secret. |
| `GITHUB_APP_CLIENT_SECRET` | From "Generate a new client secret". |

`GITHUB_APP_API_URL` and `GITHUB_APP_WEB_URL` point it at another GitHub (the tests' stand-in). Secrets go in Vercel's environment (Production, Sensitive). Never in the repository, a repository secret or a chat. If the private key leaks, generate a new one on the App's page and delete the old one: installation tokens last an hour.

## Install and try it

You can [rehearse the connection on your machine](github-app-rehearsal.md) without registering anything.

1. Save the six settings in the production environment, redeploy Concord and open **Changes → App checks** on the model. Check that **Connect with GitHub** is available after you add an app. For a different host change both URLs above, the webhook and Concord’s public and web URLs together.
2. Make sure the maintainer has released the action in this checkout to [standards-concord/app-check@v1](https://github.com/standards-concord/app-check/tree/v1). The pinned-model workflow requires its `config` input. Review [the action](../actions/app-check) and [the release script](../scripts/publish-action.sh) before moving the tag. The local rehearsal uses the checked-out source.
3. For pinned models, review and merge the [model list](#one-file-for-pinned-models) in the consuming repository first. Enable Actions, including [scheduled workflows on a fork](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows). Check that the repository’s Actions policy allows the three actions in the workflow.
4. Add the app on one of its models. Give the GitHub repository as `owner/name`. Choose **Connect with GitHub**, sign in, choose the account, select only the repositories you want and authorise. You need permission to push. An organisation owner may have to approve. Come back to Concord and connect again after approval. Keep the token for other CI out of GitHub. The GitHub connection needs no repository secret.
5. For a model list, choose **Connect models from .github/concord.json**. Check the count. Choose **Open a pull request that adds it**, review `.github/workflows/concord.yml` and merge. Repeat the connection for each repository. One installation can cover several repositories in the same account.
6. Open **Actions → Concord model checks** on GitHub. Check the working draft job and the matching check on the commit. If the webhook was missed, choose **Start a run now** on Concord. For a first trial submit a harmless change for review. Look under its **App checks** on Concord and under the tested commit’s **Checks** on GitHub. A deliberately incompatible proposal should give a red result in both places. Withdraw the trial changes after checking.

Already using the standard token workflow? Connect the existing app through GitHub and open the workflow pull request. Your old workflow stays on the default branch until you merge. Keep any custom install and test steps when reviewing the change. Once the new workflow works, remove the old repository secret if nothing else uses it. The token route remains available for other CI.

On a fork look at the commit in the fork itself. GitHub [does not link checks on a fork to pull requests in the upstream repository](https://docs.github.com/en/rest/checks/runs#create-a-check-run). A red check informs the group. The group’s own governance rules decide whether a proposal can merge.

## One file for pinned models

Add `.github/concord.json` to the default branch. Use the ontology **IRI** from the release pin, including any trailing slash. A small example for a repository with two packages follows. Replace the command with the repository’s own install, pin, generate and test commands.

```json
{
  "test": "node scripts/test-model.mjs",
  "models": [
    {
      "ontology": "https://example.org/journal",
      "directory": "packages/journal",
      "pin": "packages/journal/codegen/concord.json"
    },
    {
      "ontology": "https://example.org/mortgage",
      "directory": "packages/data-model",
      "pin": "vocab/concord.json",
      "test": "node scripts/test-mortgage.mjs"
    }
  ]
}
```

- Give each IRI once. Include the model you started from. The limit is [256 jobs in one matrix](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idstrategymatrix). Concord checks all entries before connecting them. You join each group as a contributor if needed. Each new app starts with autopilot off.
- `pin` and `directory` are optional paths from the root. Use letters, numbers, dots, underscores, hyphens and slashes. A model’s `test` overrides the shared command. The command runs from the root of a clean checkout for each draft and proposal. It must install what it needs and exit non-zero on failure. Concord reads the list with Contents read access. Only the runner executes commands from the reviewed commit.
- The [action](../actions/app-check/README.md) sets `CONCORD_DIRECTORY` (default `.`), `CONCORD_PIN` and `CONCORD_MODEL`. The last is an absolute path without the ending. The files are `$CONCORD_MODEL.ttl` and `$CONCORD_MODEL.shacl.ttl`. Use the same release tool you use for published versions. The preview pin and generated files are discarded after each test.
- After adding or removing entries, merge the list, choose **Read the model list again** from a model that remains and update the workflow pull request. Removed entries stop using GitHub and their run tokens stop working. The app records and older reports remain. A change to just a command needs no new workflow.

The shared workflow uses [checkout](https://github.com/actions/checkout/blob/v6/action.yml) without saved credentials, [setup-node](https://github.com/actions/setup-node/blob/v6/action.yml) with Node 24 and [Corepack](https://github.com/nodejs/corepack) for the pinned package manager. A [matrix](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/run-job-variations) runs up to two jobs together. A failure leaves the other jobs running. Concord sends the affected app ids in the `apps` input. [fromJSON](https://docs.github.com/en/actions/reference/workflows-and-actions/expressions#fromjson) reads that list. A scheduled run or a manual run with a blank input checks every model.

## How it works

The workflow uses the action from its public home, `standards-concord/app-check@v1` (published from `actions/app-check` with `scripts/publish-action.sh`), so it works in any repository whether or not Concord's own repository is public.

1. **Connecting.** Give the repository as `owner/name` and choose **Connect with GitHub**. Concord checks for an existing installation and offers either installation or sign-in. The signed state ties the callback to this app, ontology and person for 15 minutes. GitHub sends back the state and a code. If it omits the installation id, Concord looks it up by repository or uses the only installation the person can see. Concord trades the code for a user token, checks the person can push to the repository in that installation, then revokes the token. It pins the numeric repository id. Connecting elsewhere drops the old repository’s run tokens. If an organisation owner needs to approve the installation, connect again after approval.
2. **The workflow.** `workflowYaml(url, { app })` in `@concord/shared`: no secret, `app: <id>`, `id-token: write`, a daily schedule as a backstop. **Open a pull request** puts it on the `concord/app-checks` branch and opens (or updates) the pull request.
3. **Starting runs.** When a change is submitted or its edits change, or a merge moves the working draft, Concord compares a fingerprint of what there is to test (the draft and every open change's revision) with what it last started a run for, and starts `concord.yml` on the default branch with `workflow_dispatch`. At most one run per app every two minutes, and none once the app's owner has left the ontology. A claim is recorded before GitHub is asked, so two processes can't both start one; only a run GitHub accepted counts as done, and a claim whose process stopped halfway runs out after five minutes. A refusal (no workflow yet, App removed) is shown on the page and retried after 15 minutes. A server checks for missed runs every minute. On Vercel, requests trigger due work and a daily cron catches up on quiet days. **Start a run now** skips the wait. When the workflow pull request is merged, GitHub's `pull_request` webhook makes Concord start a run straight away, once per merge (a redelivered webhook is ignored), and a run that was being started for the old workflow at the time doesn’t count as the run for the new one.
4. **Signing in.** With no token, the action asks GitHub for an OIDC token with audience `concord-app-check:<app id>` and sends it to `POST /api/app-checks/session`. If it comes from the pinned repository (by id), Concord uses it up and returns a run token (`cnr_…`, six hours) that works like the app token for the rest of the run, while the app stays linked to that repository. Each try asks GitHub for a fresh OIDC token, since each can be used once. Live run tokens are never dropped to make room for new ones; past 500 at once, new runs are asked to wait. The working-draft result still carries a fresh OIDC token, so these runs are verified for autopilot exactly as token runs are.
5. **Results.** An authenticated run posts a check on the commit GitHub vouched for. Each model has a working draft check and one per tested change. A failed test is red. A test that could not run needs attention. Open **Details** to see the change on Concord. Concord sends the model slug, change number, revision and verdict. It keeps test output and change titles out of the check. A result from a person, a token alone or an old revision cannot post a check. Concord saves a failed delivery for retry and checks for a lost reply first.
6. **New releases.** Publishing a model queues a neutral check for every linked app, even if its workflow has yet to be added. A version held for review waits for approval. Look on the latest commit of the default branch at delivery time. The check links to the version, its Turtle file and its SHACL shapes. Update the pin, regenerate the code and review the changes in a pull request. The notice itself changes no files and says nothing about whether the tests passed.
7. **Unlinking.** Uninstalling the App, removing the repository from it, or **Stop using GitHub** on the page unlinks the app and drops its run tokens. Suspending the App pauses runs until it is unsuspended. Results already reported stay.

### Previewing a pinned model

The run asks `GET /api/app-checks/preview?target=baseline&revision=…` for the working draft. For a proposed change it uses the change request id as `target`. Use the revision from the pending checks and the run’s bearer token. A newer revision gives HTTP 409. A closed change or one on another model gives 404. A version held for review waits for approval.

The JSON reply contains `revision`, `version`, `turtle` and `shacl`. Both files come from the same graph. They share a temporary version ending in `-concord.r<revision>`, so a pin tool can check that the shapes belong to the ontology without accepting new bytes under an existing version. These files are only for CI. The published version, the draft and the repository’s pin stay as they were.

### GitHub references for connecting

- [Register the App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app), [send state with the installation link](https://docs.github.com/en/apps/sharing-github-apps/sharing-your-github-app) and [handle requests for approval](https://docs.github.com/en/apps/using-github-apps/requesting-a-github-app-from-your-organization-owner).
- [Sign the App JWT](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app) for [GET /repos/{owner}/{repo}/installation](https://docs.github.com/en/rest/apps/apps#get-a-repository-installation-for-the-authenticated-app).
- [GET /login/oauth/authorize and POST /login/oauth/access_token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) give the person’s token. [GET /user/installations](https://docs.github.com/en/rest/apps/installations#list-app-installations-accessible-to-the-user-access-token) and [GET /user/installations/{id}/repositories](https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-user-access-token) establish access. The second needs Metadata read. [DELETE /applications/{client_id}/token](https://docs.github.com/en/rest/apps/oauth-applications#delete-an-app-token) uses HTTP Basic with the client id and secret.

### GitHub references for checks and the workflow

The local stand-in in `e2e/github-stub.mjs` implements the requests below for [REST version 2022-11-28](https://docs.github.com/en/rest/about-the-rest-api/api-versions). Its `/__app` and `/__oidc` controls are fixtures.

- [POST /app/installations/{id}/access_tokens](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app) takes an App JWT, repository ids and a subset of the granted permissions. [GET /installation/repositories](https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-app-installation) uses that token to find the pinned id, current name and default branch.
- Under `/repos/{owner}/{repo}`, [GET git/ref/heads/{branch}](https://docs.github.com/en/rest/git/refs#get-a-reference) reads the commit and [POST git/refs](https://docs.github.com/en/rest/git/refs#create-a-reference) creates the branch. [GET contents/{path}](https://docs.github.com/en/rest/repos/contents#get-repository-content) reads a file and its blob id. [PUT contents/{path}](https://docs.github.com/en/rest/repos/contents#create-or-update-file-contents) creates or updates the file. These need Contents read or write respectively, with Workflows write for the workflow.
- [GET pulls](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests) looks for an open pull request from the branch. [POST pulls](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request) opens one. These need Pull requests read and write respectively.
- [POST actions/workflows/concord.yml/dispatches](https://docs.github.com/en/rest/actions/workflows?apiVersion=2022-11-28#create-a-workflow-dispatch-event) needs Actions write and a [workflow on the default branch](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch). The [workflow permissions](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#permissions) allow checkout and [requesting a signed OIDC token](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-cloud-providers). Concord checks the [issuer, audience and run claims](https://docs.github.com/en/actions/reference/security/oidc) with the [signing keys listed by the issuer](https://token.actions.githubusercontent.com/.well-known/openid-configuration).
- [POST check-runs](https://docs.github.com/en/rest/checks/runs#create-a-check-run) needs Checks write and a commit SHA. On retry, [GET commits/{sha}/check-runs](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference) needs Checks read. Concord looks for its own App id and delivery id.
- GitHub signs the [exact webhook body](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) with HMAC-SHA256 in `X-Hub-Signature-256`. Concord handles [installation](https://docs.github.com/en/webhooks/webhook-events-and-payloads#installation), [installation_repositories](https://docs.github.com/en/webhooks/webhook-events-and-payloads#installation_repositories) and a [closed pull_request](https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request) with `merged` true.
- GitHub expects a [reply within ten seconds](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks#respond-within-10-seconds). Concord records a merge before replying and waits up to three seconds for the dispatch, which can finish afterwards. [Workflow events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows) accepted for run proofs are `workflow_dispatch`, `schedule`, `push` and `repository_dispatch`.

# Concord publishing (an ontology's home on GitHub)

A separate App lets an ontology's owner give it a repository on GitHub from its Overview (**Ontology details → On GitHub → Give it a home on GitHub**). Connecting a consumer for checks does not require this publishing App.

Code: `apps/server/src/services/githubRepo.ts` (connecting, webhooks), `apps/server/src/routes/githubRepo.ts`, the publishing App's settings in `githubApp.ts` (`publishAppSettings`), publishing itself in `githubOutbox.ts` and `githubPublisher.ts`, the page in `apps/web/src/components/GithubHome.tsx`. Tests: `apps/server/test/githubRepo.test.ts`, `githubPublisher.test.ts` and `e2e/github-home.spec.ts`, against the same stand-in GitHub.

## Registering it

In the standards-concord organisation's Settings on GitHub: Developer settings → GitHub Apps → **New GitHub App**, or open this link, which fills in everything below except the webhook secret (GitHub doesn't let a link set it) and "Expire user authorization tokens" (on by default):

<https://github.com/organizations/standards-concord/settings/apps/new?name=Concord%20publishing&description=Publishes%20ontologies%20from%20Concord%20to%20their%20own%20repositories&url=https://standards-concord.vercel.app&callback_urls[]=https://standards-concord.vercel.app/api/github-publish/setup&request_oauth_on_install=true&setup_on_update=true&public=true&webhook_active=true&webhook_url=https://standards-concord.vercel.app/api/github-publish/webhook&events[]=repository&events[]=installation_target&contents=write&repository_creation=write&metadata=read>

| Setting | Value |
| --- | --- |
| Name | Concord publishing (its URL name, the slug, must then be `concord-publishing`, or set `GITHUB_PUBLISH_APP_SLUG` to what GitHub gives) |
| Homepage URL | `https://standards-concord.vercel.app` |
| Callback URL | `https://standards-concord.vercel.app/api/github-publish/setup` |
| Expire user authorization tokens | On |
| Request user authorization (OAuth) during installation | **On** (Concord creates the repository with the installer's own one-time token, so GitHub checks they may) |
| Setup URL | Blank |
| Redirect on update | On |
| Webhook | Active, URL `https://standards-concord.vercel.app/api/github-publish/webhook`, secret = `GITHUB_PUBLISH_APP_WEBHOOK_SECRET` |
| Repository permissions | Contents: read and write. Repository creation: read and write (if it isn't offered, Administration: read and write). Metadata: read (mandatory). |
| Organisation and account permissions | None |
| Subscribe to events | Installation target, Repository (installation and installation repository events are always sent) |
| Where can it be installed | Any account |

Then six variables in Vercel (Production; Sensitive for the key and the two secrets): `GITHUB_PUBLISH_APP_ID`, `GITHUB_PUBLISH_APP_SLUG`, `GITHUB_PUBLISH_APP_PRIVATE_KEY`, `GITHUB_PUBLISH_APP_WEBHOOK_SECRET` (`openssl rand -hex 32`), `GITHUB_PUBLISH_APP_CLIENT_ID`, `GITHUB_PUBLISH_APP_CLIENT_SECRET`, read the same ways as the app-checks ones. All six, or the Overview doesn't offer it. `GITHUB_APP_API_URL` and `GITHUB_APP_WEB_URL` apply to both Apps.

## How it works

1. **Connecting.** The owner picks a new repository (its name, by default the ontology's slug) or an empty one they already have, and presses **Continue on GitHub**. Concord signs a state (ontology, person, choice, 15 minutes) and sends them to the App's install page, where they pick the account: their own, or an organisation. GitHub has no way for an app to create an organisation, so the dialog links to GitHub's free-organisation page for anyone who wants one. Back at the callback, Concord checks the state and the person, trades the one-time code for their token, finds the installation's account, and with that token creates the repository there (public, described with the ontology's title) or checks they can push to the one they named; then revokes the token. An organisation whose owner must approve the App first comes back with a message saying so.
2. **The first commit.** GitHub's API can't add history to an empty repository, so Concord puts one placeholder README in it and keeps that commit's id as `github.seed`. The first publish replaces exactly that commit, once, by compare-and-swap; after that the branch is refused as before if anyone else's commit is on it. An existing repository is accepted only if it is empty, holds only that placeholder, or already holds Concord's history.
3. **Publishing.** Each release is published by the outbox (the database store; the git store, used only in development, doesn't publish these) with an installation token minted for that run, narrowed to the one repository and `contents: write`, and never stored; tokens are scrubbed from logs. Each version also gets a GitHub Release (which is what Zenodo archives). The write budget is counted per installation.
4. **Changes on GitHub.** Matched by GitHub's ids: a renamed or transferred repository, or a renamed account (`installation_target`), keeps its home, and a publish waiting for it follows it; a deleted one, a repository taken off the App, or the App uninstalled marks the home as lost, the Overview says why, and publishing stops. **Stop publishing there** (owners) removes the link and leaves the repository on GitHub. **Try again** (owners and stewards) retries a publish that failed. If GitHub won't give Concord a token for the repository (the App suspended, or removed without the news reaching Concord), the publish stops with that reason rather than retrying every few minutes.

## DOIs through Zenodo

Zenodo archives every GitHub release of a repository its owner switched on at <https://zenodo.org/account/settings/github/>, with their own Zenodo account, and gives each release a DOI and the repository an all-versions ("concept") DOI. Concord can't switch it on for them, so **Ontology details → DOI → Get a DOI** shows an owner how, and **I’ve switched it on** records it (`PUT /api/ontologies/:id/zenodo`, owners only, needs a home on GitHub). Code: `apps/server/src/services/zenodo.ts`, `apps/web/src/components/Doi.tsx`; tests `apps/server/test/zenodo.test.ts`, `e2e/doi.spec.ts`.

- Each release commit carries `.zenodo.json` (`services/repoFiles.ts`) when the ontology's licence is one Zenodo knows by name (CC BY 4.0, CC0 1.0, MIT), so Zenodo files the version as a dataset with the ontology's title, description, creators and licence. It uses only fields Concord's own `.zenodo.json` uses, which Zenodo accepted. With another licence or none, there is no `.zenodo.json` and Zenodo reads the repository itself.
- Concord finds each DOI at DataCite (`api.datacite.org`, where Zenodo registers them), by the release's tag URL `https://github.com/<repo>/tree/v<version>`, which Zenodo records as `IsSupplementTo`; the version's record `IsVersionOf` the concept DOI. Anyone can upload a Zenodo record naming any tag, so once the repository's concept DOI is known (from the first version found) only versions of it count, and before that a tag matched by records of two different concepts counts as none. The repository is taken from the version's GitHub link, so a rename after publishing doesn't lose it. A sweep looks every 30 minutes per ontology, for three days after each version is published after it was switched on; **Look for new DOIs** (owners and stewards) looks at once. `DATACITE_API_URL` points it at the tests' stand-in.
- A version's own DOI can't be inside its own files (it is minted afterwards), so the repository's README and CITATION.cff carry the all-versions DOI from the next release on. The served `CITATION.cff`, the public page's citation and BibTeX, and its JSON-LD (`sameAs`) carry the version's own.
- Owners and stewards can add, change or remove a version's DOI by hand on its page, for versions Zenodo didn't archive; each change is in the activity feed.
- Stopping publishing to GitHub, or moving to another repository, turns DOIs off: Zenodo was switched on for that repository. Versions keep the DOIs they have.

# Concord minutes (comments on issues)

A third App posts a meeting's comments on the GitHub issues it discussed ([docs/w3c-minutes.md](w3c-minutes.md#posting-the-comments)). It is separate so that it asks for issues only: a working group's repository can install it without giving Concord its code.

Code: `apps/server/src/services/issueComments.ts`, `apps/server/src/routes/githubMinutes.ts`, the App's settings in `githubApp.ts` (`minutesAppSettings`), the page in `apps/web/src/components/IssueComments.tsx`. Tests: `apps/server/test/issueComments.test.ts` and `e2e/issue-comments.spec.ts`, against the same stand-in GitHub.

## Registering it

| Setting | Value |
| --- | --- |
| Name | Concord minutes (slug `concord-minutes`, or set `GITHUB_MINUTES_APP_SLUG`) |
| Homepage URL | `https://standards-concord.vercel.app` |
| Callback URL | `https://standards-concord.vercel.app/api/github-minutes/setup` |
| Request user authorization (OAuth) during installation | **On** (Concord checks, with the person's one-time token, that they can triage the repository) |
| Expire user authorization tokens | On |
| Setup URL | Blank |
| Webhook | **Off** (Concord asks GitHub when it needs to; nothing is sent to it) |
| Repository permissions | Issues: read and write. Metadata: read (mandatory). Nothing else. |
| Organisation and account permissions | None |
| Where can it be installed | Any account |

Then five variables (Production; Sensitive for the key and secret): `GITHUB_MINUTES_APP_ID`, `GITHUB_MINUTES_APP_SLUG`, `GITHUB_MINUTES_APP_PRIVATE_KEY`, `GITHUB_MINUTES_APP_CLIENT_ID`, `GITHUB_MINUTES_APP_CLIENT_SECRET`, and `MINUTES_COMMENTS=on`. Without all of them every route answers 404 and the meeting page doesn't offer it.

## How it works

1. **Connecting.** `GET /repos/{repo}/installation` with the App's JWT says whether it is installed there and with what permissions. Not installed: the install page; installed: the App's sign-in (`/login/oauth/authorize`). Both come back to the callback with a signed state (ontology, person, repository, meeting; 15 minutes). Concord trades the code for the person's token, lists the installation's repositories as they see them, requires `triage` or `push` on the named one, revokes the token, and keeps `{repo, repoId, installationId}` on the ontology.
2. **Posting.** For each post Concord mints an installation token narrowed to that one repository and `issues: write`, never stored. It reads the issue first (pull requests and locked issues are refused), then posts. A claim is saved under the meeting's lock before GitHub is asked, so two presses can't post twice; an answer that never came leaves the comment "may be posted" until a person says.
3. **Lost access.** If GitHub won't give a token for the repository (the App removed, or its permissions taken away), the repository is marked lost and an owner or steward connects it again.
