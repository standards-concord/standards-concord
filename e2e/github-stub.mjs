// A stand-in for the parts of GitHub Concord talks to, so the e2e server (and the server's unit
// tests) work offline:
//
// - the issues API, for public feedback summaries: POST /repos/:owner/:repo/issues creates, GET
//   lists, PATCH /repos/:owner/:repo/issues/:n edits; GET /__issues lists everything received;
// - the Concord GitHub App: installing (the install page sends the browser straight back to
//   Concord's callback), the installer's one-time code, installation tokens (checking the App's
//   JWT against its public key), starting workflows, branches, files, pull requests and check runs;
//   GET /__app shows what happened, POST /__app/next-install sets up the next installation,
//   POST /__app/merge merges a pull request, POST /__app/hold and /__app/release keep workflow
//   dispatches unanswered until released, POST /__app/reset forgets everything;
// - GitHub Actions' OIDC issuer: GET /.well-known/jwks, and GET /__oidc/token mints a run's token;
// - a page of published minutes: GET /minutes/:file serves e2e/fixtures/minutes/:file, for adding minutes by link.
// - w3id.org: /__w3id/raw/ids/<name>/.htaccess (perma-id/w3id.org's files; `dpv` is taken) and /__w3id/r/<name>
//   (the resolver), with POST /__w3id/taken and /__w3id/merge to change them.
//
// Run as a script (`node e2e/github-stub.mjs`, PORT, GITHUB_APP_ID, GITHUB_APP_PUBLIC_KEY,
// GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET, CALLBACK_URL) or imported (createGithubStub).
import { createHash, createPublicKey, createSign, generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { parse: parseYaml } = createRequire(new URL('../apps/server/package.json', import.meta.url))('yaml');
const b64url = (v) => Buffer.from(v).toString('base64url');

/**
 * @param {{ appId?: string, publicKey?: string, clientId?: string, clientSecret?: string, callbackUrl?: string }} opts
 */
export function createGithubStub(opts = {}) {
  const issues = [];
  const oidcKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const oidcJwk = { ...oidcKeys.publicKey.export({ format: 'jwk' }), kid: 'stub-key', alg: 'RS256', use: 'sig' };
  let base = '';
  let app;
  const w3id = { taken: new Set(['dpv']), live: new Map() };
  const resetApp = () => {
    app = {
      nextRepoId: 9000,
      nextInstallation: 4200,
      nextPr: 1,
      /** What the next install covers: repositories by full name, and those the installer may only read. */
      nextInstall: { repos: ['example/family-finder'], readOnly: [] },
      /** id -> { repos: repo ids, readOnly: repo ids the installer can't push to } */
      installations: new Map(),
      /** full name -> { id, full_name, default_branch, branches: Map<branch, Map<path, text>>, pulls: [] } */
      repos: new Map(),
      /** one-time code -> installation id; user tokens likewise */
      codes: new Map(),
      userTokens: new Map(),
      /** installation token -> { installationId, repoIds, permissions } */
      tokens: new Map(),
      dispatches: [],
      jobs: new Map(),
      /** While `holdDispatches`, workflow dispatches wait here (unanswered) until POST /__app/release. */
      holdDispatches: false,
      held: [],
      revoked: [],
      tokenRequests: [],
      repositoryLookups: [],
      checks: [],
      /** Comments the minutes App posted: { id, repo, number, body, created_at, html_url, appId } */
      comments: [],
      nextComment: 7000,
      /** What the next comment POST or PATCH does: { fail: status, create: also make it first } */
      nextCommentFail: undefined,
      /** The query strings of comment listings, to check how Concord looked. */
      commentQueries: [],
      /** While `holdComments`, new comments wait here (unanswered) until POST /__app/release-comments. */
      holdComments: false,
      heldComments: [],
      /** "owner/name#n" -> { pull_request, locked } */
      issueState: new Map(),
    };
  };
  resetApp();

  const datacite = { records: [], concepts: new Map(), next: 9000000, queries: [] };
  const repoNamed = (fullName) => {
    let r = app.repos.get(fullName.toLowerCase());
    if (!r) {
      r = { id: String(++app.nextRepoId), full_name: fullName, default_branch: 'main', branches: new Map([['main', new Map([['README.md', '# app\n']])]]), pulls: [] };
      app.repos.set(fullName.toLowerCase(), r);
    }
    return r;
  };
  const repoById = (id) => [...app.repos.values()].find((r) => r.id === String(id));
  const sha = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
  const headOf = (r, branch) => r.single === branch ? `${branch}-head` : r.head && branch === r.default_branch ? r.head : sha(JSON.stringify([...r.branches.get(branch)]));

  /** Is this the App's JWT, signed with its key and still valid? */
  const appJwtOk = (auth) => {
    if (!opts.publicKey || !auth?.startsWith('Bearer ')) return false;
    const [h, p, s] = auth.slice(7).split('.');
    if (!h || !p || !s) return false;
    if (!verify('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey(opts.publicKey), Buffer.from(s, 'base64url'))) return false;
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    const now = Date.now() / 1000;
    return JSON.parse(Buffer.from(h, 'base64url')).alg === 'RS256' && [opts.appId, opts.clientId].includes(String(claims.iss)) && claims.iat <= now && claims.exp > now && claims.exp <= now + 600;
  };

  const mintOidc = (claims) => {
    const now = Math.floor(Date.now() / 1000);
    const h = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'stub-key' }));
    const repository = claims.repository ?? 'example/app';
    const body = b64url(
      JSON.stringify({
        iss: base,
        iat: now,
        nbf: now,
        exp: now + 300,
        jti: randomUUID(),
        run_id: 1,
        event_name: 'workflow_dispatch',
        sha: 'f00dfeed',
        repository_id: app.repos.get(String(repository).toLowerCase())?.id ?? '1',
        job_workflow_ref: `${repository}/.github/workflows/concord.yml@refs/heads/main`,
        ...claims,
      }),
    );
    return `${h}.${body}.${createSign('RSA-SHA256').update(`${h}.${body}`).sign(oidcKeys.privateKey).toString('base64url')}`;
  };

  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? '' : JSON.stringify(body));
      const url = new URL(req.url ?? '/', 'http://stub');
      const p = url.pathname;
      const m = (re) => p.match(re);
      const json = () => (data ? JSON.parse(data) : {});
      const auth = req.headers.authorization;
      let mm;

      if (req.method === 'GET' && p === '/healthz') return send(200, { ok: true });

      /* ---------------- published minutes (W3C style) ---------------- */
      const minutesFile = m(/^\/minutes\/([\w.-]+\.(?:html|txt))$/);
      if (req.method === 'GET' && minutesFile) {
        try {
          const body = readFileSync(fileURLToPath(new URL(`./fixtures/minutes/${minutesFile[1]}`, import.meta.url)));
          return res.writeHead(200, { 'content-type': minutesFile[1].endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8' }).end(body);
        } catch {
          return send(404, { message: 'Not Found' });
        }
      }
      /* ---------------- w3id.org: perma-id/w3id.org's files and the resolver ---------------- */
      // POST /__w3id/taken { name } registers a name; POST /__w3id/merge { name, target } makes w3id.org/<name>
      // redirect (303) to target, as a merged pull request would.
      if (req.method === 'POST' && p === '/__w3id/taken') {
        w3id.taken.add(json().name);
        return send(200, {});
      }
      if (req.method === 'POST' && p === '/__w3id/merge') {
        const { name, target } = json();
        w3id.taken.add(name);
        w3id.live.set(name, target);
        return send(200, {});
      }
      if ((mm = m(/^\/__w3id\/raw\/ids\/([^/]+)\/\.htaccess$/))) return send(w3id.taken.has(mm[1]) ? 200 : 404);
      if ((mm = m(/^\/__w3id\/r\/([^/]+)(\/.*)?$/))) {
        const target = w3id.live.get(mm[1]);
        if (!target) return send(404);
        // Like w3id.org's web server: /<name> goes first to /<name>/, and only that goes on to the ontology.
        if (!mm[2]) return res.writeHead(301, { location: `/__w3id/r/${mm[1]}/` }).end();
        const rest = mm[2].slice(1);
        return res.writeHead(303, { location: rest ? `${target}/${rest}` : target }).end();
      }

      /* ---------------- DataCite (where Zenodo registers its DOIs) ---------------- */
      // POST /__datacite/mint { repo, version } plays Zenodo archiving that GitHub release: a version DOI, and the
      // repository's concept DOI (made once), shaped like Zenodo's own records at DataCite.
      if (req.method === 'POST' && p === '/__datacite/mint') {
        // tagOf: another repository's tag, for a record someone uploaded naming it.
        const { repo, version, tagOf } = json();
        const tag = `https://github.com/${tagOf ?? repo}/tree/v${version}`;
        let concept = datacite.concepts.get(repo.toLowerCase());
        if (!concept) datacite.concepts.set(repo.toLowerCase(), (concept = `10.5281/zenodo.${++datacite.next}`));
        const doi = `10.5281/zenodo.${++datacite.next}`;
        datacite.records.push({ id: doi, attributes: { version: `v${version}`, relatedIdentifiers: [{ relationType: 'IsSupplementTo', relatedIdentifier: tag, relatedIdentifierType: 'URL' }, { relationType: 'IsVersionOf', relatedIdentifier: concept, relatedIdentifierType: 'DOI' }] } });
        // The concept record names the newest tag, like Zenodo's.
        datacite.records = datacite.records.filter((r) => r.id !== concept);
        datacite.records.push({ id: concept, attributes: { version: `v${version}`, relatedIdentifiers: [{ relationType: 'IsSupplementTo', relatedIdentifier: tag, relatedIdentifierType: 'URL' }, { relationType: 'HasVersion', relatedIdentifier: doi, relatedIdentifierType: 'DOI' }] } });
        return send(200, { doi, conceptDoi: concept });
      }
      if (req.method === 'GET' && p === '/__datacite/dois') {
        datacite.queries.push(url.searchParams.get('query'));
        const wanted = /relatedIdentifiers\.relatedIdentifier:"([^"]+)"/.exec(url.searchParams.get('query') ?? '')?.[1];
        return send(200, { data: datacite.records.filter((r) => r.attributes.relatedIdentifiers.some((x) => x.relatedIdentifier === wanted)) });
      }
      if (req.method === 'GET' && p === '/__datacite') return send(200, { queries: datacite.queries });

      /* ---------------- the "Concord minutes" App: issues, as an installation ---------------- */
      // Which installation covers a repository (the App's JWT), and what it was granted.
      if (req.method === 'GET' && (mm = m(/^\/repos\/([^/]+)\/([^/]+)\/installation$/))) {
        if (!appJwtOk(auth)) return send(401, { message: 'A JSON web token could not be decoded' });
        const r = app.repos.get(`${decodeURIComponent(mm[1])}/${decodeURIComponent(mm[2])}`.toLowerCase());
        const found = r && [...app.installations].reverse().find(([, i]) => i.repos.includes(r.id));
        if (!found) return send(404, { message: 'Not Found' });
        return send(200, { id: Number(found[0]), permissions: found[1].permissions ?? { issues: 'write', contents: 'write', pull_requests: 'write', metadata: 'read' } });
      }
      // The App's own sign-in, when it is installed already: back to Concord with a code for the newest installation.
      if (req.method === 'GET' && p === '/login/oauth/authorize') {
        if (url.searchParams.get('client_id') !== opts.clientId) return send(404, { message: 'Not Found' });
        // A sign-in that isn't part of an install: the person, who can see every installation (as '*').
        const code = `stub-code-${randomUUID()}`;
        app.codes.set(code, '*');
        const callback = opts.callbackUrl ?? 'http://localhost/api/github-app/setup';
        const redirect = url.searchParams.get('redirect_uri');
        if (redirect && redirect !== callback) return send(400, { message: 'Redirect URI mismatch' });
        const back = new URL(redirect ?? callback.replace('/api/github-app/setup', '/api/github-minutes/setup'));
        back.searchParams.set('code', code);
        if (url.searchParams.get('state')) back.searchParams.set('state', url.searchParams.get('state'));
        return res.writeHead(302, { location: back.toString() }).end();
      }
      // A repository as the signed-in person sees it through the App, with what they may do there.
      if (req.method === 'GET' && (mm = m(/^\/repos\/([^/]+)\/([^/]+)$/)) && app.userTokens.has(auth?.replace(/^Bearer /, '') ?? '')) {
        const who = app.userTokens.get(auth.replace(/^Bearer /, ''));
        const r = app.repos.get(`${decodeURIComponent(mm[1])}/${decodeURIComponent(mm[2])}`.toLowerCase());
        const inst = r && [...app.installations].reverse().find(([id, i]) => (who === '*' || who === id) && i.repos.includes(r.id));
        if (!inst) return send(404, { message: 'Not Found' });
        const readOnly = inst[1].readOnly?.includes(r.id);
        return send(200, { id: Number(r.id), full_name: r.full_name, permissions: readOnly ? { admin: false, maintain: false, push: false, triage: false, pull: true } : { admin: false, maintain: false, push: true, triage: true, pull: true } });
      }
      {
        const token = app.tokens.get(auth?.replace(/^Bearer /, '') ?? '');
        const im = m(/^\/repos\/([^/]+)\/([^/]+)\/issues(?:\/(\d+)(\/comments)?|\/comments\/(\d+))$/);
        if (token && im) {
          const repo = repoNamed(`${decodeURIComponent(im[1])}/${decodeURIComponent(im[2])}`);
          if (!token.repoIds.includes(repo.id)) return send(404, { message: 'Not Found' });
          const writes = token.permissions.issues === 'write';
          const shape = (c) => ({ id: c.id, html_url: c.html_url, body: c.body, created_at: c.created_at, issue_url: `${base}/repos/${c.repo}/issues/${c.number}`, user: { login: 'concord-minutes[bot]', type: 'Bot' }, performed_via_github_app: { id: c.appId } });
          const failNext = () => {
            const f = app.nextCommentFail;
            app.nextCommentFail = undefined;
            return f;
          };
          // rateLimit: answered as GitHub's secondary rate limit does.
          const failWith = (f) => (f.rateLimit ? res.writeHead(f.fail, { 'content-type': 'application/json', 'retry-after': '60' }).end(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' })) : send(f.fail, { message: `Stub failure ${f.fail}` }));
          if (im[3] && !im[4] && req.method === 'GET') {
            const st = app.issueState.get(`${repo.full_name.toLowerCase()}#${im[3]}`) ?? {};
            return send(200, { number: Number(im[3]), locked: !!st.locked, ...(st.pull_request ? { pull_request: { url: 'x' } } : {}) });
          }
          if (im[3] && im[4] && req.method === 'GET') {
            const since = url.searchParams.get('since');
            const per = Number(url.searchParams.get('per_page') ?? 30);
            const page = Number(url.searchParams.get('page') ?? 1);
            app.commentQueries.push(url.search);
            const all = app.comments.filter((c) => c.repo.toLowerCase() === repo.full_name.toLowerCase() && c.number === Number(im[3]) && (!since || c.created_at >= since));
            return send(200, all.slice((page - 1) * per, page * per).map(shape));
          }
          if (im[3] && im[4] && req.method === 'POST') {
            if (!writes) return send(403, { message: 'Resource not accessible by integration' });
            const f = failNext();
            if (f && !f.create) return failWith(f);
            const body = json().body;
            const create = () => {
            const id = ++app.nextComment;
            const c = { id, repo: repo.full_name, number: Number(im[3]), body, created_at: new Date(Date.now() + (app.commentClockMs ?? 0)).toISOString(), html_url: `https://github.com/${repo.full_name}/issues/${im[3]}#issuecomment-${id}`, appId: Number(opts.appId) };
            app.comments.push(c);
            if (f) return failWith(f);
            return send(201, shape(c));
            };
            if (app.holdComments) return void app.heldComments.push(create);
            return create();
          }
          if (im[5]) {
            const c = app.comments.find((x) => x.id === Number(im[5]) && x.repo.toLowerCase() === repo.full_name.toLowerCase());
            if (!c) return send(404, { message: 'Not Found' });
            if (req.method === 'GET') return send(200, shape(c));
            if (req.method === 'PATCH') {
              if (!writes) return send(403, { message: 'Resource not accessible by integration' });
              const f = failNext();
              if (f) return failWith(f);
              c.body = json().body;
              return send(200, shape(c));
            }
            if (req.method === 'DELETE') {
              app.comments = app.comments.filter((x) => x !== c);
              return send(204);
            }
          }
        }
      }

      /* ---------------- issues (feedback summaries) ---------------- */
      if (req.method === 'GET' && p === '/__issues') return send(200, issues);
      if (req.method === 'GET' && p === '/user') {
        // A person's own token (from an App installation) is them: the installation's account, for a personal one.
        const installed = app.userTokens.get(auth?.replace(/^Bearer /, ''));
        if (installed === '*') return send(200, { login: 'stub-person' });
        if (installed) return send(200, { login: app.installations.get(installed).installer ?? app.installations.get(installed).account.login });
        return send(200, { login: 'concord-e2e-bot' });
      }
      // No triage comments in e2e: an empty list, so withdrawal has none to delete.
      if (req.method === 'GET' && /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/.test(p)) return send(200, []);
      const list = m(/^\/repos\/([^/]+)\/([^/]+)\/issues$/);
      const one = m(/^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/);
      if (list && req.method === 'GET') return send(200, [...issues].reverse().map((i) => ({ number: i.number, html_url: i.html_url, title: i.title, body: i.body, created_at: i.created_at, user: { login: 'concord-e2e-bot' } })));
      if (list && req.method === 'POST') {
        const number = issues.length + 1;
        const html_url = `https://github.com/${list[1]}/${list[2]}/issues/${number}`;
        issues.push({ number, html_url, state: 'open', created_at: new Date().toISOString(), repo: `${list[1]}/${list[2]}`, authorized: auth === 'Bearer e2e-feedback-token', ...json() });
        return send(201, { number, html_url });
      }
      if (one && req.method === 'PATCH' && issues[Number(one[3]) - 1]) {
        Object.assign(issues[Number(one[3]) - 1], json());
        return send(200, {});
      }

      /* ---------------- OIDC issuer (GitHub Actions) ---------------- */
      if (req.method === 'GET' && p === '/.well-known/jwks') return send(200, { keys: [oidcJwk] });
      if (req.method === 'GET' && p === '/__oidc/job') {
        const job = app.jobs.get(auth);
        if (!job) return send(401, { message: 'Bad credentials' });
        const aud = url.searchParams.get('audience') ?? `https://github.com/${job.repo.split('/')[0]}`;
        return send(200, { value: mintOidc({
          aud, repository: job.repo, repository_id: job.repoId, sha: job.sha, run_id: String(job.runId),
          workflow_ref: `${job.repo}/.github/workflows/${job.workflow}@refs/heads/${job.ref}`, job_workflow_ref: undefined,
        }) });
      }
      if (req.method === 'GET' && p === '/__oidc/token') {
        const claims = Object.fromEntries(url.searchParams);
        if (claims.audience) claims.aud = claims.audience;
        delete claims.audience;
        return send(200, { value: mintOidc(claims) });
      }

      /* ---------------- the GitHub App: test controls ---------------- */
      if (req.method === 'GET' && p === '/__app')
        return send(200, {
          dispatches: app.dispatches,
          held: app.held.length,
          revoked: app.revoked,
          tokenRequests: app.tokenRequests,
          repositoryLookups: app.repositoryLookups,
          checks: app.checks,
          comments: app.comments,
          commentQueries: app.commentQueries,
          installations: [...app.installations].map(([id, i]) => ({ id, account: i.account, repos: i.repos.map((r) => repoById(r)?.full_name) })),
          repos: [...app.repos.values()].map((r) => ({ id: r.id, full_name: r.full_name, description: r.description, homepage: r.homepage, private: r.private, files: Object.fromEntries([...r.branches].map(([b, f]) => [b, Object.fromEntries(f)])), pulls: r.pulls })),
        });
      if (req.method === 'POST' && p === '/__app/next-install') {
        const b = json();
        // account: whose installation it is ({ login, type }); cannotCreate: the person may not create repositories there;
        // empty: repositories (among repos) that exist with no commits yet.
        for (const name of b.empty ?? []) if (!app.repos.has(name.toLowerCase())) app.repos.set(name.toLowerCase(), { id: String(++app.nextRepoId), full_name: name, default_branch: 'main', branches: new Map(), pulls: [] });
        // installer: who installs it (their login), when not the account itself.
        // permissions: what the installation was granted, for GET /repos/{repo}/installation (issues: write by default).
        app.nextInstall = { repos: b.repos ?? ['example/family-finder'], readOnly: b.readOnly ?? [], account: b.account, cannotCreate: !!b.cannotCreate, installer: b.installer, permissions: b.permissions };
        for (const name of app.nextInstall.repos) {
          const r = repoNamed(name);
          if (b.defaultBranch && b.defaultBranch !== r.default_branch) {
            const files = r.branches.get(r.default_branch);
            r.branches.delete(r.default_branch);
            r.default_branch = b.defaultBranch;
            if (files) r.branches.set(r.default_branch, files);
          }
          if (b.head) r.head = b.head;
          for (const [path, text] of Object.entries(b.files ?? {})) r.branches.get(r.default_branch).set(path, text);
        }
        return send(200, { repos: app.nextInstall.repos.map((n) => ({ full_name: n, id: repoNamed(n).id })) });
      }
      if (req.method === 'POST' && p === '/__app/merge') {
        const { repo, number, head } = json();
        const r = repoNamed(repo);
        const pr = r.pulls.find((x) => x.number === number);
        if (!pr) return send(404, { message: 'Not Found' });
        for (const [path, text] of r.branches.get(pr.head) ?? []) r.branches.get(r.default_branch).set(path, text);
        if (head) r.head = head;
        pr.state = 'closed';
        pr.merged = true;
        return send(200, pr);
      }
      if (req.method === 'POST' && p === '/__app/next-check') {
        app.nextCheck = json();
        return send(200, {});
      }
      // { fail: status, create: true } makes the next comment POST (or PATCH) answer that status (after posting it, with create).
      if (req.method === 'POST' && p === '/__app/next-comment') {
        app.nextCommentFail = json();
        return send(200, {});
      }
      // { repo, number, pull_request, locked }: what GET /repos/{repo}/issues/{n} says.
      if (req.method === 'POST' && p === '/__app/issue') {
        const b = json();
        app.issueState.set(`${b.repo.toLowerCase()}#${b.number}`, { pull_request: !!b.pull_request, locked: !!b.locked });
        return send(200, {});
      }
      // { repo, count, before }: other people's comments on an issue, made `before` ms ago (to fill pages).
      if (req.method === 'POST' && p === '/__app/others-comments') {
        const b = json();
        for (let i = 0; i < b.count; i++) {
          const id = ++app.nextComment;
          app.comments.push({ id, repo: b.repo, number: b.number, body: `Someone else ${i}`, created_at: new Date(Date.now() - (b.before ?? 0)).toISOString(), html_url: `https://github.com/${b.repo}/issues/${b.number}#issuecomment-${id}`, appId: 1 });
        }
        return send(200, {});
      }
      // { repo }: the App taken off a repository, as its owner would on GitHub.
      if (req.method === 'POST' && p === '/__app/uninstall') {
        const r = repoNamed(json().repo);
        for (const i of app.installations.values()) i.repos = i.repos.filter((x) => x !== r.id);
        return send(200, {});
      }
      if (req.method === 'POST' && p === '/__app/hold-comments') {
        app.holdComments = !!json().hold;
        return send(200, { held: app.heldComments.length });
      }
      if (req.method === 'GET' && p === '/__app/held-comments') return send(200, { held: app.heldComments.length });
      if (req.method === 'POST' && p === '/__app/release-comments') {
        const held = app.heldComments.splice(0);
        for (const answer of held) answer();
        return send(200, { released: held.length });
      }
      // Deletes a comment, as someone on GitHub would.
      if (req.method === 'POST' && p === '/__app/delete-comment') {
        const id = Number(json().id);
        app.comments = app.comments.filter((c) => c.id !== id);
        return send(200, {});
      }
      if (req.method === 'POST' && p === '/__app/hold') {
        app.holdDispatches = !!json().hold;
        return send(200, {});
      }
      if (req.method === 'POST' && p === '/__app/release') {
        const held = app.held.splice(0);
        for (const answer of held) answer();
        return send(200, { released: held.length });
      }
      if (req.method === 'POST' && p === '/__app/reset') {
        resetApp();
        return send(200, {});
      }

      /* ---------------- the GitHub App: GitHub's side ---------------- */
      // The install page: install on what /__app/next-install set up, and send the browser back to Concord.
      if (req.method === 'GET' && (mm = m(/^\/apps\/([^/]+)\/installations\/new$/))) {
        const id = String(++app.nextInstallation);
        app.installations.set(id, { repos: app.nextInstall.repos.map((n) => repoNamed(n).id), readOnly: app.nextInstall.readOnly.map((n) => repoNamed(n).id), account: app.nextInstall.account ?? { login: 'example', type: 'Organization' }, installer: app.nextInstall.installer, permissions: app.nextInstall.permissions });
        const code = `stub-code-${randomUUID()}`;
        app.codes.set(code, id);
        // The publishing App ("Concord publishing") comes back to its own callback.
        const appChecksBack = opts.callbackUrl ?? 'http://localhost/api/github-app/setup';
        const back = new URL(
          mm[1] === (opts.publishSlug ?? 'concord-publishing')
            ? appChecksBack.replace('/api/github-app/setup', '/api/github-publish/setup')
            : mm[1] === (opts.minutesSlug ?? 'concord-minutes')
              ? appChecksBack.replace('/api/github-app/setup', '/api/github-minutes/setup')
              : appChecksBack,
        );
        back.searchParams.set('code', code);
        back.searchParams.set('installation_id', id);
        back.searchParams.set('setup_action', 'install');
        if (url.searchParams.get('state')) back.searchParams.set('state', url.searchParams.get('state'));
        return res.writeHead(302, { location: back.toString() }).end();
      }
      if (req.method === 'POST' && p === '/login/oauth/access_token') {
        const b = json();
        if (b.client_id !== opts.clientId || b.client_secret !== opts.clientSecret || !app.codes.has(b.code)) return send(200, { error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' });
        const token = `ghu_${randomUUID()}`;
        app.userTokens.set(token, app.codes.get(b.code));
        app.codes.delete(b.code);
        return send(200, { access_token: token, token_type: 'bearer' });
      }
      if (req.method === 'GET' && (mm = m(/^\/user\/installations\/(\d+)\/repositories$/))) {
        const token = auth?.replace(/^Bearer /, '');
        if (app.userTokens.get(token) !== mm[1] && !(app.userTokens.get(token) === '*' && app.installations.has(mm[1]))) return send(404, { message: 'Not Found' });
        const inst = app.installations.get(mm[1]);
        // As GitHub does, each repository says what the signed-in person may do with it.
        const permissions = (id) => (inst.readOnly?.includes(id) ? { admin: false, maintain: false, push: false, triage: false, pull: true } : { admin: false, maintain: false, push: true, triage: true, pull: true });
        const per = Math.min(100, Number(url.searchParams.get('per_page') ?? 30));
        const start = (Number(url.searchParams.get('page') ?? 1) - 1) * per;
        return send(200, { total_count: inst.repos.length, repositories: inst.repos.slice(start, start + per).map((id) => repoById(id)).map((r) => ({ id: Number(r.id), full_name: r.full_name, permissions: permissions(r.id) })) });
      }
      // The installations the signed-in person can see: theirs.
      if (req.method === 'GET' && p === '/user/installations') {
        const id = app.userTokens.get(auth?.replace(/^Bearer /, ''));
        if (!id) return send(401, { message: 'Bad credentials' });
        if (id === '*') return send(200, { total_count: app.installations.size, installations: [...app.installations].map(([i, x]) => ({ id: Number(i), account: x.account })) });
        return send(200, { total_count: 1, installations: [{ id: Number(id), account: app.installations.get(id).account }] });
      }
      // Creating a repository with the person's own token: GitHub gives the App access to repositories it creates.
      if (req.method === 'POST' && (mm = m(/^\/orgs\/([^/]+)\/repos$/) ?? m(/^\/user\/repos$/))) {
        const id = app.userTokens.get(auth?.replace(/^Bearer /, ''));
        if (!id || id === '*') return send(401, { message: 'Bad credentials' });
        const installation = app.installations.get(id);
        const owner = mm[1] ? decodeURIComponent(mm[1]) : installation.account.login;
        if (app.nextInstall.cannotCreate) return send(403, { message: 'You need admin access to the organization to create repositories' });
        const b = json();
        const fullName = `${owner}/${b.name}`;
        if (app.repos.has(fullName.toLowerCase())) return send(422, { message: 'Repository creation failed.', errors: [{ field: 'name', message: 'name already exists on this account' }] });
        const r = { id: String(++app.nextRepoId), full_name: fullName, default_branch: 'main', branches: new Map(), pulls: [], description: b.description, homepage: b.homepage, private: !!b.private };
        app.repos.set(fullName.toLowerCase(), r);
        installation.repos.push(r.id);
        return send(201, { id: Number(r.id), full_name: r.full_name, default_branch: r.default_branch, private: r.private });
      }
      if (req.method === 'DELETE' && m(/^\/applications\/[^/]+\/token$/)) {
        if (p !== `/applications/${opts.clientId}/token` || auth !== `Basic ${Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString('base64')}`) return send(401, { message: 'Bad credentials' });
        const token = json().access_token;
        if (!app.userTokens.has(token)) return send(404, { message: 'Not Found' });
        app.revoked.push(app.userTokens.get(token));
        app.userTokens.delete(token);
        return send(204);
      }
      if (req.method === 'POST' && (mm = m(/^\/app\/installations\/(\d+)\/access_tokens$/))) {
        if (!appJwtOk(auth)) return send(401, { message: 'A JSON web token could not be decoded' });
        const inst = app.installations.get(mm[1]);
        if (!inst) return send(404, { message: 'Not Found' });
        const b = json();
        const repoIds = (b.repository_ids ?? inst.repos).map(String);
        if (repoIds.some((id) => !inst.repos.includes(id))) return send(422, { message: 'There is at least one repository that does not exist or is not accessible to the parent installation.' });
        const granted = inst.permissions ?? { actions: 'write', checks: 'write', contents: 'write', pull_requests: 'write', workflows: 'write', issues: 'write', metadata: 'read' };
        const permissions = b.permissions ?? granted;
        if (Object.entries(permissions).some(([p, level]) => !['read', 'write'].includes(level) || (granted[p] !== 'write' && granted[p] !== level))) return send(422, { message: 'The permissions requested are not granted to this installation.' });
        const token = `ghs_${randomUUID()}`;
        const expires = Date.now() + 3600_000;
        app.tokens.set(token, { installationId: mm[1], repoIds, permissions, expires });
        app.tokenRequests.push({ installationId: mm[1], repoIds, permissions });
        return send(201, { token, permissions, expires_at: new Date(expires).toISOString() });
      }
      // Everything below acts as an installation, on the repositories and permissions its token has.
      const inst = app.tokens.get(auth?.replace(/^Bearer /, '') ?? '');
      if (inst && inst.expires <= Date.now()) return send(401, { message: 'Bad credentials' });
      const may = (r, perm, level = 'write') => inst && inst.repoIds.includes(r.id) && app.installations.get(inst.installationId)?.repos.includes(r.id) && (perm === undefined || inst.permissions[perm] === level || inst.permissions[perm] === 'write');
      if (req.method === 'GET' && p === '/installation/repositories') {
        if (!inst) return send(401, { message: 'Bad credentials' });
        const repos = inst.repoIds.map(repoById).filter((r) => may(r));
        app.repositoryLookups.push(repos.map((r) => r.id));
        return send(200, { total_count: repos.length, repositories: repos.map((r) => ({ id: Number(r.id), full_name: r.full_name, default_branch: r.default_branch })) });
      }
      if (req.method === 'GET' && (mm = m(/^\/repositories\/(\d+)$/))) {
        const r = repoById(mm[1]);
        if (!r || !may(r)) return send(404, { message: 'Not Found' });
        return send(200, { id: Number(r.id), full_name: r.full_name, default_branch: r.default_branch });
      }
      const repoPath = m(/^\/repos\/([^/]+)\/([^/]+)(\/.*)$/);
      if (repoPath) {
        const r = app.repos.get(`${decodeURIComponent(repoPath[1])}/${decodeURIComponent(repoPath[2])}`.toLowerCase());
        if (!r || !may(r)) return send(404, { message: 'Not Found' });
        const rest = repoPath[3];
        // Subset used by Concord. See the GitHub REST links in docs/github-app.md.
        if (req.method === 'POST' && rest === '/check-runs') {
          if (!may(r, 'checks')) return send(403, { message: 'Resource not accessible by integration' });
          const b = json();
          const invalid = () => send(422, { message: 'Validation Failed' });
          if (!b.name || !/^[0-9a-f]{40}$/i.test(b.head_sha)) return invalid();
          if (b.status && !['queued', 'in_progress', 'completed'].includes(b.status)) return invalid();
          if ((b.status === 'completed' || b.completed_at) && !b.conclusion) return invalid();
          if (b.conclusion && !['action_required', 'cancelled', 'failure', 'neutral', 'success', 'skipped', 'timed_out'].includes(b.conclusion)) return invalid();
          if (b.output && (!b.output.title || !b.output.summary || b.output.summary.length > 65535)) return invalid();
          const fail = app.nextCheck;
          app.nextCheck = undefined;
          const id = app.checks.length + 1;
          const check = { ...b, id, app: { id: Number(opts.appId) }, status: b.conclusion ? 'completed' : b.status ?? 'queued', html_url: `https://github.com/${r.full_name}/runs/${id}` };
          if (!fail || fail.create) app.checks.push({ ...check, repo: r.full_name });
          return fail ? send(fail.fail, { message: 'Check failed' }) : send(201, check);
        }
        const byCommit = rest.match(/^\/commits\/([0-9a-f]{40})\/check-runs$/);
        if (req.method === 'GET' && byCommit) {
          if (!may(r, 'checks', 'read')) return send(403, { message: 'Resource not accessible by integration' });
          const name = url.searchParams.get('check_name');
          const runs = app.checks.filter((c) => c.repo === r.full_name && c.head_sha === byCommit[1] && (!name || c.name === name)).reverse();
          const per = Math.min(100, Number(url.searchParams.get('per_page') ?? 30));
          const start = (Number(url.searchParams.get('page') ?? 1) - 1) * per;
          return send(200, { total_count: runs.length, check_runs: runs.slice(start, start + per) });
        }
        if (req.method === 'POST' && (mm = rest.match(/^\/actions\/workflows\/([^/]+)\/dispatches$/))) {
          if (!may(r, 'actions')) return send(403, { message: 'Resource not accessible by integration' });
          const { ref, inputs = {}, return_run_details } = json();
          const workflow = decodeURIComponent(mm[1]);
          const path = `.github/workflows/${workflow}`;
          if (!r.branches.get(r.default_branch)?.has(path)) return send(404, { message: 'Not Found' });
          const text = r.branches.get(ref)?.get(path);
          const invalid = () => send(422, { message: 'Invalid workflow dispatch' });
          if (!text) return invalid();
          let yaml;
          try {
            yaml = parseYaml(text);
          } catch {
            return invalid();
          }
          const on = yaml?.on;
          if (!(Array.isArray(on) ? on.includes('workflow_dispatch') : on === 'workflow_dispatch' || Object.hasOwn(on ?? {}, 'workflow_dispatch'))) return invalid();
          const declared = on.workflow_dispatch?.inputs ?? {};
          if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs) || Object.keys(inputs).length > 25 || Object.keys(inputs).some((key) => !Object.hasOwn(declared, key))) return invalid();
          for (const [key, input] of Object.entries(declared)) {
            if (inputs[key] === undefined && input.default !== undefined) inputs[key] = input.default;
            if (inputs[key] === undefined && input.required) return invalid();
          }
          const commit = headOf(r, ref);
          const oidc = (yaml.jobs?.concord?.permissions ?? yaml.permissions)?.['id-token'] === 'write';
          const accept = () => {
            const runId = app.dispatches.length + 1;
            app.dispatches.push({ runId, repo: r.full_name, repoId: r.id, workflow, ref, inputs, sha: commit, oidc, at: new Date().toISOString() });
            if (return_run_details) return send(200, { workflow_run_id: runId, run_url: `${base}/repos/${r.full_name}/actions/runs/${runId}`, html_url: `https://github.com/${r.full_name}/actions/runs/${runId}` });
            send(204);
          };
          if (app.holdDispatches) return void app.held.push(accept);
          return accept();
        }
        if ((mm = rest.match(/^\/contents\/(.+)$/))) {
          const path = decodeURIComponent(mm[1]);
          if (req.method === 'GET') {
            if (!may(r, 'contents', 'read')) return send(403, { message: 'Resource not accessible by integration' });
            const text = r.branches.get(url.searchParams.get('ref') ?? r.default_branch)?.get(path);
            return text === undefined ? send(404, { message: 'Not Found' }) : send(200, { type: 'file', encoding: 'base64', sha: sha(text), content: Buffer.from(text).toString('base64') });
          }
          if (req.method === 'PUT') {
            if (!may(r, 'contents') || (path.startsWith('.github/workflows/') && !may(r, 'workflows'))) return send(403, { message: 'Resource not accessible by integration' });
            const b = json();
            // On an empty repository, the first file makes the first commit, on the default branch.
            if (r.branches.size === 0) {
              r.branches.set(b.branch ?? r.default_branch, new Map());
              // Its only commit, so far: no parent.
              r.single = b.branch ?? r.default_branch;
            } else r.single = undefined;
            const files = r.branches.get(b.branch ?? r.default_branch);
            if (!files) return send(404, { message: 'Branch not found' });
            if (files.has(path) && b.sha !== sha(files.get(path))) return send(409, { message: 'sha does not match' });
            const status = files.has(path) ? 200 : 201;
            const text = Buffer.from(b.content, 'base64').toString('utf8');
            files.set(path, text);
            return send(status, { content: { sha: sha(text) }, commit: { sha: headOf(r, b.branch ?? r.default_branch) } });
          }
        }
        if (req.method === 'GET' && (mm = rest.match(/^\/git\/ref\/heads\/(.+)$/))) {
          if (!may(r, 'contents', 'read')) return send(403, { message: 'Resource not accessible by integration' });
          if (r.branches.size === 0) return send(409, { message: 'Git Repository is empty.' });
          const b = decodeURIComponent(mm[1]);
          return r.branches.has(b) ? send(200, { object: { sha: headOf(r, b) } }) : send(404, { message: 'Not Found' });
        }
        // Every branch here has history: a commit with a parent, so not a placeholder Concord made.
        // A branch whose only commit is the first file put in the empty repository has no parent; any other has one.
        if (req.method === 'GET' && (mm = rest.match(/^\/git\/commits\/(.+)$/))) {
          const only = r.single && mm[1] === `${r.single}-head`;
          return send(200, { sha: mm[1], parents: only ? [] : [{ sha: 'older' }], tree: { sha: only ? `tree-${r.single}` : 'tree' } });
        }
        if (req.method === 'GET' && (mm = rest.match(/^\/git\/trees\/tree-(.+)$/))) {
          const files = r.branches.get(decodeURIComponent(mm[1]));
          return files ? send(200, { tree: [...files.keys()].map((path) => ({ path, type: 'blob' })) }) : send(404, { message: 'Not Found' });
        }
        if (req.method === 'POST' && rest === '/git/refs') {
          if (!may(r, 'contents')) return send(403, { message: 'Resource not accessible by integration' });
          if (!json().ref?.startsWith('refs/heads/') || json().sha !== headOf(r, r.default_branch)) return send(422, { message: 'Invalid reference' });
          const b = json().ref.replace(/^refs\/heads\//, '');
          if (r.branches.has(b)) return send(422, { message: 'Reference already exists' });
          r.branches.set(b, new Map(r.branches.get(r.default_branch)));
          return send(201, { ref: `refs/heads/${b}` });
        }
        if (rest === '/pulls' && req.method === 'GET') {
          if (!may(r, 'pull_requests', 'read')) return send(403, { message: 'Resource not accessible by integration' });
          const head = url.searchParams.get('head')?.split(':')[1];
          return send(200, r.pulls.filter((x) => x.state === 'open' && (!head || x.head === head)));
        }
        if (rest === '/pulls' && req.method === 'POST') {
          if (!may(r, 'pull_requests')) return send(403, { message: 'Resource not accessible by integration' });
          const b = json();
          if (!b.title || !r.branches.has(b.head) || !r.branches.has(b.base) || r.pulls.some((pr) => pr.state === 'open' && pr.head === b.head && pr.base === b.base)) return send(422, { message: 'Validation Failed' });
          const pr = { number: app.nextPr++, html_url: `https://github.com/${r.full_name}/pull/${app.nextPr - 1}`, state: 'open', head: b.head, base: b.base, title: b.title, body: b.body };
          r.pulls.push(pr);
          return send(201, pr);
        }
      }
      send(404, { message: 'Not Found' });
    });
  });

  return {
    server,
    /** Start listening; resolves with the stand-in's base URL. */
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve) =>
        server.listen(port, host, () => {
          base = `http://${host === '0.0.0.0' ? 'localhost' : host}:${server.address().port}`;
          resolve(base);
        }),
      );
    },
    /** For a test that wants to set the callback after it knows its own port. */
    set callbackUrl(v) {
      opts.callbackUrl = v;
    },
    /** A runner can choose the audience, but the dispatch fixes its repository, workflow and commit. */
    issueJob(runId) {
      const run = app.dispatches.find((run) => run.runId === runId);
      if (!run?.oidc) throw new Error('No dispatched job with id-token write permission');
      const token = randomUUID();
      app.jobs.set(`Bearer ${token}`, run);
      return { url: `${base}/__oidc/job`, token };
    },
    mintOidc,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORT ?? 8799);
  const stub = createGithubStub({
    appId: process.env.GITHUB_APP_ID,
    publicKey: process.env.GITHUB_APP_PUBLIC_KEY,
    clientId: process.env.GITHUB_APP_CLIENT_ID,
    clientSecret: process.env.GITHUB_APP_CLIENT_SECRET,
    callbackUrl: process.env.CALLBACK_URL,
  });
  // The issuer in minted tokens must match what Concord expects (GITHUB_OIDC_ISSUER), so name the host as Concord does.
  stub.listen(port, 'localhost').then((url) => console.log(`GitHub stub on ${url}`));
}
