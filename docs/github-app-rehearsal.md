# Rehearse GitHub checks locally

This exercise uses the [Concord server](../apps/server), the [GitHub stand-in](../e2e/github-stub.mjs) and the [action in this checkout](../actions/app-check). It needs no GitHub account, personal token, App registration or deployment. Both HTTP servers bind to loopback. App keys and job credentials are made in memory. Nothing is pushed.

## Before running

Use Node 24, pnpm and local Git clones of `jeswr/solid-sdk` and `jeswr/solid-mortgage`. Install Concord’s locked dependencies first. Check that the source commits, package scripts and model lists are ones you trust. The exercise runs real commands, which can install the packages in the lockfiles. Use the same version of pnpm as the consumer repositories, 10.4.1 in the tested commits.

Set `SDK`, `MORTGAGE` and `CONFIGS` to absolute paths. The script reads the committed files at HEAD. It prepares disposable Git repositories that read the source clones’ objects and have their own refs and working trees. It leaves the source directories alone. Keep them available for the whole run.

The two [model lists](github-app.md#one-file-for-pinned-models) go under `$CONFIGS/solid-sdk/.github/concord.json` and `$CONFIGS/solid-mortgage/.github/concord.json`. If you do not already have them, this example makes them in a new temporary directory.

```sh
export SDK=/absolute/path/to/solid-sdk
export MORTGAGE=/absolute/path/to/solid-mortgage
export CONFIGS="$(mktemp -d)"
node --input-type=module <<'JS'
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const { SDK, MORTGAGE, CONFIGS } = process.env;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const read = (cwd, pin) => JSON.parse(git(cwd, 'show', `HEAD:${pin}`));
const save = (repo, models, test) => {
  const dir = join(CONFIGS, repo, '.github');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'concord.json'), JSON.stringify({ test: test.join(' && '), models }, null, 2) + '\n', { flag: 'wx' });
};
const pins = git(SDK, 'ls-tree', '-r', '--name-only', 'HEAD', 'packages').split('\n')
  .filter((path) => /^packages\/[^/]+\/codegen\/concord\.json$/.test(path));
save('solid-sdk', pins.map((pin) => ({
  ontology: read(SDK, pin).release.ontology, pin, directory: pin.split('/codegen/')[0],
})), [
  'pnpm --filter @jeswr/solid-sdk-workspace --filter "{$CONCORD_DIRECTORY}..." install --frozen-lockfile --ignore-scripts --child-concurrency=1 --network-concurrency=2',
  'pnpm exec turbo run build --filter="{$CONCORD_DIRECTORY}^..." --concurrency=2',
  'cd "$CONCORD_DIRECTORY"', 'pnpm run concord pull "$CONCORD_MODEL"', 'pnpm run codegen --update-lock',
  'pnpm run concord check', 'pnpm run typecheck', 'pnpm run test --maxWorkers=1',
]);
const pin = 'vocab/concord.json';
save('solid-mortgage', [{ ontology: read(MORTGAGE, pin).ontology, pin, directory: 'packages/data-model' }], [
  'pnpm --filter @mortgage/data-model install --config.include-workspace-root=false --frozen-lockfile --ignore-scripts --child-concurrency=1 --network-concurrency=2',
  'cd "$CONCORD_DIRECTORY"', 'node scripts/release.mjs pull "$CONCORD_MODEL"', 'pnpm run generate',
  'pnpm run check:shapes', 'pnpm run typecheck', 'pnpm run test --maxWorkers=1',
]);
JS
```

## Run it

From the Concord root, with ports 3170 and 3176 free, run

```sh
cd apps/server
node --import tsx ../../scripts/rehearse-github-app.mjs "$SDK" "$MORTGAGE" "$CONFIGS"
```

To work offline with warm pnpm stores, set `npm_config_offline=true`, `SDK_STORE` and `MORTGAGE_STORE` to use the existing packages. Put the pinned pnpm on PATH first. Each checkout installs its own locked dependencies. The script gives commands a fresh home directory.

For setup alone, append `setup`. To focus the full exercise, append one or more comma-separated names from `solid-creative-assets`, `solid-journal`, `data-model` and `pod-media-store`. A full run can take a while. It runs the selected packages in sequence.

## What to look for

1. Each version and both original hashes match the files in the clone. Concord imports 29 SDK ontologies and the mortgage ontology. Two real repository names share one simulated installation. A separate example installation tests a second consumer of creative assets.
2. Each repository gets one pull request on the stand-in. The exercise commits that exact workflow in a local copy, signs the merge webhook and checks the matrix on the dispatched commit. The SDK matrix has 29 jobs. Only the selected packages run locally.
3. The runner reads the generated YAML and the composite action’s input mapping. The stand-in signs fresh OIDC proofs for the dispatched repository and commit. The draft and a change to a comment should pass. A new requirement should break a real reader or fixture. The action then exits with status 1. The script checks the verdicts in Concord and the check runs on the same SHA, including links back to the changes.
4. The local owner approves only the harmless change. Each linked repository gets a neutral release check with the pin path. The script downloads the public Turtle and SHACL files, regenerates in another clean copy, checks the hashes and verifies the package tests. Only the local copy takes the release. The App leaves the pin update for a maintainer to review and commit.

The [stand-in covers the documented calls](github-app.md#github-references-for-connecting). It does not run GitHub’s hosted scheduler, checkout or Node setup actions. A live installation still needs the [owner’s checks](github-app.md#install-and-try-it). The example `pod-media-store` repository uses a second checkout of the SDK’s real project-document consumer. This does not test ArtCraft itself. In the fork, build the candidate `@jeswr/solid-creative-assets`, make the app resolve that build and run its own reader and save tests. A test against the unchanged published package cannot detect a proposed model change.
