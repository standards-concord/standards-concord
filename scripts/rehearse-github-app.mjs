// From apps/server, run node --import tsx ../../scripts/rehearse-github-app.mjs SDK MORTGAGE CONFIGS
// with trusted local checkouts and reviewed model lists. See docs/github-app.md.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createGithubStub } from '../e2e/github-stub.mjs';

const [sdk, mortgage, configs, focus] = process.argv.slice(2);
assert(sdk && mortgage && configs, 'Give paths to solid-sdk, solid-mortgage and the folder containing their model lists');
const root = resolve(import.meta.dirname, '..');
const { parse } = createRequire(join(root, 'apps/server/package.json'))('yaml');
const temp = fs.mkdtempSync(join(os.tmpdir(), 'concord-rehearsal-'));
const origin = 'http://127.0.0.1:3170';
const configPath = '.github/concord.json';
const workflowPath = '.github/workflows/concord.yml';
const runner = join(root, 'actions/app-check');
const action = parse(fs.readFileSync(join(runner, 'action.yml'), 'utf8'));

// Neither the local server nor the checked-out commands inherit GitHub, database or pod settings.
const { PATH, npm_config_offline, SDK_STORE, MORTGAGE_STORE } = process.env;
for (const key of Object.keys(process.env)) delete process.env[key];
const clean = {
  PATH, HOME: temp, LANG: 'C.UTF-8', CI: 'true', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  TURBO_TELEMETRY_DISABLED: '1', GOMAXPROCS: '2', RAYON_NUM_THREADS: '2', ...(npm_config_offline && { npm_config_offline }),
};
const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const clientSecret = randomUUID();
const stub = createGithubStub({ appId: '77', clientId: 'Iv1.local', publicKey, clientSecret, callbackUrl: `${origin}/api/github-app/setup` });
const github = await stub.listen(3176);
const webhook = randomUUID();
Object.assign(process.env, {
  ...clean, PORT: '3170', WEB_URL: origin, PUBLIC_URL: origin, CONCORD_DATA_DIR: join(temp, 'data'),
  SESSION_SECRET: randomUUID(), DEMO_MODE: 'true', LLM_PROVIDER: 'simulated', ONTOLOGY_STORE: 'db',
  GITHUB_APP_ID: '77', GITHUB_APP_SLUG: 'concord-app-checks', GITHUB_APP_CLIENT_ID: 'Iv1.local',
  GITHUB_APP_CLIENT_SECRET: clientSecret, GITHUB_APP_PRIVATE_KEY: privateKey, GITHUB_APP_WEBHOOK_SECRET: webhook,
  GITHUB_APP_API_URL: github, GITHUB_APP_WEB_URL: github, GITHUB_OIDC_ISSUER: github,
});
const localFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  assert([origin, github].includes(new URL(url).origin), 'Only the two loopback servers are allowed');
  return localFetch(url, { redirect: 'error', ...options });
};
const { createApp } = await import('../apps/server/src/app.ts');
const { openDb, closeDb } = await import('../apps/server/src/db.ts');
const { dispatchIfNeeded } = await import('../apps/server/src/services/appGithub.ts');
const { getAppDoc } = await import('../apps/server/src/services/appChecks.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: clean, encoding: 'utf8', maxBuffer: 8_000_000 });
const readConfig = (name) => JSON.parse(fs.readFileSync(join(configs, name, configPath), 'utf8'));
const sdkList = readConfig('solid-sdk');
const creative = sdkList.models.find((m) => m.directory === 'packages/solid-creative-assets');
const journal = sdkList.models.find((m) => m.directory === 'packages/solid-journal');
const loanList = readConfig('solid-mortgage');
const repositories = [
  { name: 'jeswr/solid-sdk', source: sdk, config: sdkList, affected: [creative, journal] },
  { name: 'jeswr/solid-mortgage', source: mortgage, config: loanList, affected: loanList.models },
  // A separate checkout of a real SDK consumer. This does not run the ArtCraft fork.
  { name: 'example/pod-media-store', source: sdk, affected: [creative], config: {
    models: [creative],
    test: [
      'pnpm --filter @jeswr/solid-sdk-workspace --filter @jeswr/pod-media-store... install --frozen-lockfile --ignore-scripts --child-concurrency=1 --network-concurrency=2',
      'pnpm exec turbo run build --filter="@jeswr/solid-creative-assets^..." --concurrency=2',
      'cd "$CONCORD_DIRECTORY"', 'pnpm run concord pull "$CONCORD_MODEL"', 'pnpm run codegen --update-lock', 'pnpm run concord check',
      'cd ../..', 'pnpm exec turbo run build --filter="@jeswr/pod-media-store^..." --concurrency=2',
      'cd packages/pod-media-store', 'pnpm run typecheck', 'pnpm run test --maxWorkers=1',
    ].join(' && '),
  } },
];
const projects = new Map();
let cookie;
async function json(url, body, headers = {}) {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', connection: 'close', ...headers },
  });
  if (!response.ok) throw new Error(`${new URL(url).pathname} gave HTTP ${response.status}`);
  if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
  return response.json();
}
const api = (path, body) => json(`${origin}/api/${path}`, body, cookie ? { cookie } : {});
const control = (path = '', body) => json(`${github}/__app${path}`, body);
async function waitFor(read) {
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    const found = await read();
    if (found) return found;
    await delay(200);
  }
  throw new Error('Timed out waiting for a local delivery');
}

function verifyHashes(pin, read) {
  assert.equal(Object.keys(pin.sha256).length, 2);
  for (const [file, hash] of Object.entries(pin.sha256)) {
    assert.equal(createHash('sha256').update(read(file)).digest('hex'), hash, file);
  }
}

async function prepare(repo) {
  const { name, source, config } = repo;
  const cwd = join(temp, basename(name));
  repo.cwd = cwd;
  // Like a shared local clone, use the existing objects without touching the original repository.
  // git clone ignores --shared for a shallow source and repacks the whole SDK for each app.
  git(temp, 'init', '--quiet', '-b', 'main', cwd);
  const objects = git(source, 'rev-parse', '--path-format=absolute', '--git-path', 'objects').trim();
  fs.writeFileSync(join(cwd, '.git/objects/info/alternates'), `${objects}\n`);
  const commit = git(source, 'rev-parse', 'HEAD').trim();
  fs.writeFileSync(join(cwd, '.git/shallow'), `${commit}\n`);
  git(cwd, 'update-ref', 'HEAD', commit);
  git(cwd, 'read-tree', 'HEAD');
  repo.commit = (file, text) => {
    fs.mkdirSync(join(cwd, dirname(file)), { recursive: true });
    fs.writeFileSync(join(cwd, file), text);
    git(cwd, 'add', '--', file);
    git(cwd, '-c', 'user.name=Local test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', `Test ${file}`);
    return git(cwd, 'rev-parse', 'HEAD').trim();
  };
  console.log(name, git(cwd, 'rev-parse', 'HEAD').trim(), config.models.length, 'models');
  for (const { ontology, pin, directory } of config.models) {
    const raw = JSON.parse(git(cwd, 'show', `HEAD:${pin}`));
    const record = raw.release ?? raw;
    const folder = raw.release ? join(directory, 'codegen/concord') : 'vocab';
    const read = (file) => git(cwd, 'show', `HEAD:${folder}/${file}`);
    verifyHashes(record, read);
    assert.equal(record.ontology, ontology);
    if (projects.has(ontology)) continue;
    const turtle = read(raw.release ? 'ontology.ttl' : 'mort.ttl');
    const project = await api('ontologies', {
      title: basename(directory), description: 'Test the pinned release', turtle,
      prefix: turtle.match(/vann:preferredNamespacePrefix "([^"]+)"/)?.[1],
      namespace: turtle.match(/vann:preferredNamespaceUri "([^"]+)"/)?.[1],
      governanceTemplate: 'solo-maintainer', license: 'https://creativecommons.org/licenses/by/4.0/',
    });
    assert.equal(project.ontologyIRI, ontology);
    assert.equal(project.importedVersion, record.version);
    projects.set(ontology, project);
  }
  const text = `${JSON.stringify(config, null, 2)}\n`;
  const head = repo.commit(configPath, text);
  repo.branch = git(cwd, 'branch', '--show-current').trim();
  await control('/next-install', { repos: [name], head, defaultBranch: repo.branch, files: { [configPath]: text } });
}

async function connect(repo) {
  const { name, config, branch } = repo;
  const account = name.split('/')[0];
  const repos = repositories.filter((r) => r.name.startsWith(`${account}/`)).map((r) => r.name);
  await control('/next-install', { repos, account: { login: account, type: 'User' }, permissions: {
    contents: 'write', checks: 'write', actions: 'write', pull_requests: 'write', workflows: 'write', metadata: 'read',
  } });
  const seed = projects.get(config.models[0].ontology);
  const { id } = await api(`ontologies/${seed.id}/apps`, { name: basename(name), repo: name });
  const route = `apps/${id}/github`;
  const start = await api(`${route}/install`, {});
  const auth = await fetch(start.url, { redirect: 'manual' });
  assert.equal(auth.status, 302);
  const callback = await fetch(auth.headers.get('location'), { redirect: 'manual', headers: { cookie } });
  assert.equal(callback.status, 303);
  const back = new URL(callback.headers.get('location'));
  assert.equal(back.searchParams.get('github'), 'connected', back.searchParams.get('message'));
  const { github: { models } } = await api(`${route}/models`, {});
  assert.equal(models.length, config.models.length);
  repo.ids = new Map(config.models.map((m, i) => [m.ontology, models[i]]));
  const pr = await api(`${route}/workflow-pr`, {});
  const number = pr.app.github.workflowPr.number;
  const state = await control();
  const remote = state.repos.find((r) => r.full_name === name);
  const installation = state.installations.find((i) => i.repos.includes(name));
  assert.equal(remote.pulls.length, 1);
  const yaml = remote.files['concord/app-checks'][workflowPath];
  assert(!yaml.includes('secrets.') && !yaml.includes(config.test));
  const job = parse(yaml).jobs.concord;
  assert.deepEqual(job.permissions, { contents: 'read', 'id-token': 'write' });
  assert.equal(job.strategy.matrix.app, `\${{ fromJSON(inputs.apps || '${JSON.stringify(models)}') }}`);
  const step = job.steps.at(-1);
  assert.equal(step.uses, 'standards-concord/app-check@v1');
  assert.equal(step.with.config, configPath);
  assert.equal(step.with['concord-url'], origin);
  assert.equal(step.with.app, `\${{ matrix.app }}`);
  assert.equal(step.with['fail-on-break'], true);
  repo.inputs = step.with;
  const head = repo.commit(workflowPath, yaml);
  repo.head = head;
  await control('/merge', { repo: name, number, head });
  const event = {
    action: 'closed', installation: { id: Number(installation.id) }, repository: { id: Number(remote.id) },
    pull_request: { number, merged: true, merge_commit_sha: head, head: { ref: 'concord/app-checks' } },
  };
  const signature = createHmac('sha256', webhook).update(JSON.stringify(event)).digest('hex');
  const result = await json(`${origin}/api/github-app/webhook`, event, { 'X-GitHub-Event': 'pull_request', 'X-Hub-Signature-256': `sha256=${signature}` });
  assert.equal(result.apps, models.length);
  await waitFor(async () => (await getAppDoc(models.at(-1))).github?.lastDispatch?.ok);
  const runs = (await control()).dispatches.filter((d) => d.repo === name);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].sha, head);
  assert.equal(runs[0].ref, branch);
  assert.deepEqual(JSON.parse(runs[0].inputs.apps), models);
  console.log(name, 'one workflow PR, signed merge and matrix of', models.length, 'at', head);
}

let server;
try {
  await openDb();
  server = createApp().listen(3170, '127.0.0.1');
  await once(server, 'listening');
  await api('auth/demo', { name: 'Local rehearsal', role: 'steward' });
  for (const repo of repositories) await prepare(repo);
  assert.equal(projects.size, 30);
  for (const repo of repositories) await connect(repo);
  const state = await control();
  assert.equal(state.installations.length, 2);
  assert.equal(state.revoked.length, 3);
  assert(state.tokenRequests.every((t) => t.repoIds.length === 1));
  if (focus !== 'setup') await exercise();
  console.log('Rehearsal passed', focus ?? 'all affected apps');
} finally {
  server?.close();
  stub.server.close();
  await closeDb();
  fs.rmSync(temp, { recursive: true, force: true });
}

async function propose(model) {
  const { ontology } = model;
  const p = projects.get(ontology);
  const loan = model.directory === 'packages/data-model';
  const classIri = model === creative ? 'https://schema.org/ImageObject' : ontology + (loan ? '#AccessAgreement' : '#Entry');
  const property = model === creative ? 'https://schema.org/name' : loan ? 'http://purl.org/dc/terms/description' : 'http://schema.org/headline';
  const edits = loan ? [
    { op: 'removeRestriction', classIri, restriction: { property, kind: 'exactly', cardinality: 1 } },
    { op: 'addRestriction', classIri, restriction: { property, kind: 'exactly', cardinality: 2 } },
  ] : [{ op: 'addRestriction', classIri, restriction: { property, kind: 'min', cardinality: 1 } }];
  if (model === creative) edits.push({
    op: 'addRestriction', classIri: 'https://schema.org/CreativeWork',
    restriction: { property: 'https://schema.org/encodingFormat', kind: 'min', cardinality: 1 },
  });
  const submit = (title, ops) => api(`ontologies/${p.id}/change-requests`, {
    title, description: 'Check compatibility with existing readers.', ops, submit: true,
  });
  const safe = await submit('Clarify the class', [{ op: 'updateAnnotations', iri: classIri, set: { comment: 'Extra documentation for the reader.' } }]);
  const broken = await submit(loan ? 'Require two descriptions' : 'Require previously optional fields', edits);
  assert.equal(safe.status, 'review');
  assert.equal(broken.status, 'review');
  assert.equal(broken.classification.level, 'major');
  return [safe, broken];
}

function runnerEnv(repo) {
  const store = repo.source === mortgage ? MORTGAGE_STORE : SDK_STORE;
  return { ...clean, ...(store && { npm_config_store_dir: store }) };
}

async function runApp(repo, model, changes) {
  const { name, ids, inputs, head } = repo;
  const project = projects.get(model.ontology);
  const id = ids.get(model.ontology);
  // Advance only the dispatcher's gap, as in its server tests. No changes to the model clock.
  await dispatchIfNeeded(id, Date.now() + 180_000);
  const runs = (await control()).dispatches.filter((d) => d.repo === name).slice(1);
  const dispatch = runs.findLast((d) => d.inputs.apps === JSON.stringify([id]));
  assert(dispatch, `No single-model dispatch for ${name} ${project.slug}`);
  assert.equal(dispatch.sha, head);
  const job = stub.issueJob(dispatch.runId);
  const env = {
    ...runnerEnv(repo), GITHUB_REPOSITORY: name, GITHUB_SHA: head, GITHUB_RUN_ID: String(dispatch.runId),
    ACTIONS_ID_TOKEN_REQUEST_URL: job.url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: job.token,
  };
  // Use the composite action's actual input names, defaults and environment mapping.
  const [step] = action.runs.steps;
  assert.equal(step.run, 'node "$GITHUB_ACTION_PATH/run.mjs"');
  for (const [key, value] of Object.entries(step.env)) {
    const input = value.match(/^\$\{\{ inputs\.([\w-]+) \}\}$/)[1];
    env[key] = input === 'app' ? id : String(inputs[input] ?? action.inputs[input].default);
  }
  console.log('Running', name, project.slug, head, 'job', dispatch.runId);
  const child = spawn(process.execPath, [join(runner, 'run.mjs')], { cwd: repo.cwd, env, stdio: 'inherit' });
  const [code] = await once(child, 'exit');
  const draft = (await getAppDoc(id)).baseline;
  assert.equal(draft?.outcome, 'passed', 'Working draft failed');
  assert.equal(draft.verified, true);
  assert.equal(draft.commit, head);
  for (const [index, change] of changes.entries()) {
    const detail = await api(`change-requests/${change.id}`);
    const check = detail.appChecks.find((c) => c.appId === id && c.current);
    assert.equal(check?.verified, true);
    assert.equal(check.commit, head);
    assert.equal(check.revision, detail.revision);
    assert.equal(check.outcome, index ? 'failed' : 'passed');
    assert.equal(check.runUrl, `https://github.com/${name}/actions/runs/${dispatch.runId}`);
  }
  assert.equal(code, 1, 'The incompatible model should fail the job');
  const expected = ['success', 'success', 'failure'];
  for (const [i, label] of ['Working draft', ...changes.map((c) => `Change #${c.number}`)].entries()) {
    const result = await waitFor(async () => (await control()).checks.find((c) => c.repo === name && c.name === `Concord / ${project.slug} / ${label}`));
    assert.equal(result.head_sha, head);
    assert.equal(result.status, 'completed');
    assert.equal(result.conclusion, expected[i]);
    if (i) assert(result.details_url.includes(changes[i - 1].id));
    console.log('Concord and GitHub agree', name, result.name, result.conclusion, result.head_sha);
  }
}

async function publish(model, [safe, broken]) {
  const project = projects.get(model.ontology);
  const approved = await api(`change-requests/${safe.id}/reviews`, { decision: 'approve', round: safe.round ?? 1 });
  assert.equal(approved.status, 'merged');
  assert.notEqual((await api(`change-requests/${broken.id}`)).status, 'merged');
  const draft = await api(`ontologies/${project.id}/releases`, { notes: 'Documentation update' });
  const release = await api(`releases/${draft.id}/publish`, {});
  const version = release.version;
  const url = `${origin}/def/${project.slug}/${version}`;
  const stem = join(temp, project.slug);
  for (const ending of ['.ttl', '.shacl.ttl']) {
    const response = await fetch(url + ending);
    assert.equal(response.status, 200);
    const text = await response.text();
    if (ending === '.ttl') assert(text.includes('Extra documentation for the reader.'));
    fs.writeFileSync(stem + ending, text);
  }
  for (const repo of repositories.filter((r) => r.ids.has(model.ontology))) {
    const notice = await waitFor(async () => (await control()).checks.find((c) => c.repo === repo.name && c.details_url === url));
    assert.equal(notice.head_sha, repo.head);
    assert.equal(notice.conclusion, 'neutral');
    for (const part of [version, 'regenerate', model.pin, `${url}.ttl`, `${url}.shacl.ttl`]) assert(notice.output.summary.includes(part));
    console.log('Release check', repo.name, version, model.pin, repo.head);
  }
  return { version, stem };
}

// Exercise the maintainer's next step on a disposable branch, using the actual public release files.
async function takeRelease(repo, model, { version, stem }) {
  const { directory, pin, ontology } = model;
  const cwd = join(temp, 'take-release');
  git(repo.cwd, 'worktree', 'add', '--detach', '--quiet', cwd, repo.head);
  try {
    const readPin = () => JSON.parse(fs.readFileSync(join(cwd, pin), 'utf8'));
    const before = readPin();
    const env = { ...runnerEnv(repo), CONCORD_MODEL: stem, CONCORD_DIRECTORY: directory, CONCORD_PIN: pin };
    const command = model.test ?? repo.config.test;
    const [code] = await once(spawn('sh', ['-ec', command], { cwd, env, stdio: 'inherit' }), 'exit');
    assert.equal(code, 0, `${repo.name} could not take ${version}`);
    const after = readPin();
    const release = after.release ?? after;
    assert.equal(release.version, version);
    assert.notEqual(release.version, (before.release ?? before).version);
    assert.equal(release.ontology, ontology);
    assert.deepEqual(after.olderTypes, before.olderTypes);
    assert.deepEqual(after.fields, before.fields);
    verifyHashes(release, (name) => fs.readFileSync(stem + (name.includes('.shacl.') ? '.shacl.ttl' : '.ttl')));
    assert(git(cwd, 'diff', '--name-only').split('\n').includes(pin));
    console.log('Regenerated and verified both pins', repo.name, pin, version, git(cwd, 'diff', '--shortstat').trim());
  } finally {
    git(repo.cwd, 'worktree', 'remove', '--force', cwd);
  }
}

async function exercise() {
  const affected = new Map();
  for (const repo of repositories) {
    for (const model of repo.affected) {
      const target = repo.name.startsWith('example/') ? 'pod-media-store' : basename(model.directory);
      if (focus && !focus.split(',').includes(target)) continue;
      if (!affected.has(model)) affected.set(model, []);
      affected.get(model).push(repo);
    }
  }
  assert(affected.size > 0, 'No affected package selected');
  for (const [model, repos] of affected) {
    const changes = await propose(model);
    for (const repo of repos) await runApp(repo, model, changes);
    const release = await publish(model, changes);
    for (const repo of repos) await takeRelease(repo, model, release);
  }
}
