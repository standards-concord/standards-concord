import type { OntologyProject, Release, User } from '@concord/shared';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { get, HttpError, list, put, transaction } from '../db.js';
import { gh, GithubError, installationToken, installerRepos, publishAppSettings, readLabelled, signLabelled, withInstallerToken, type GithubAppSettings } from './githubApp.js';
import { enqueueGitHubPublish, followRename, githubPublishJob, restartGitHubPublish } from './githubOutbox.js';
import { isAncestor, readObject } from './gitdb.js';
import { requireRole } from './ontologies.js';
import { ontologyStore } from './ontologyStore.js';
import { logActivity } from './users.js';

/**
 * A home on GitHub for an ontology, through the "Concord publishing" App: an owner picks an account (their own, or
 * an organisation they can create repositories in) on GitHub's install page, and Concord either creates a new
 * repository there, with the owner's own one-time token so GitHub checks they may, or takes one they already have
 * and can push to. Concord then keeps it: each release is published there (githubOutbox.ts) with an installation
 * token narrowed to that one repository and `contents: write`, minted for each run and never stored.
 *
 * GitHub's API can't add history to an empty repository, so a new one gets one placeholder README commit, whose id
 * is kept as `github.seed`: the first publish replaces exactly that commit, once (githubPublisher.ts).
 */

const LABEL = 'concord-github-publish-state';
/** A repository name GitHub accepts. */
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;

interface PublishState {
  /** Ontology id. */
  o: string;
  /** The signed-in person who started it. */
  u: string;
  /** A new repository, or one they already have. */
  m: 'new' | 'existing';
  /** The repository's name. */
  r: string;
}

export const githubPublishStatus = () => {
  const s = publishAppSettings();
  return s ? { enabled: true, url: `${s.webUrl}/apps/${s.slug}`, newOrganisation: `${s.webUrl}/account/organizations/new?plan=free` } : { enabled: false };
};

function mustPublishApp(): GithubAppSettings {
  const s = publishAppSettings();
  if (!s) throw new HttpError(404, 'This Concord isn’t set up to give ontologies a home on GitHub.');
  return s;
}

/** The README a new repository starts with, until the first version replaces it. The same bytes every time. */
export const placeholderReadme = (project: Pick<OntologyProject, 'title' | 'id'>) =>
  `# ${project.title.replace(/\s+/g, ' ').trim()}\n\nThis ontology is being developed on Concord: ${config.webUrl}/o/${project.id}\n\nIts first version will appear here once it is published.\n`;

async function mayConnect(ontologyId: string, actor: User | undefined): Promise<OntologyProject> {
  await requireRole(ontologyId, actor, ['owner'], 'give this ontology a home on GitHub');
  if (actor!.simulated) throw new HttpError(403, 'Sign in as yourself to set this up.');
  const project = await get<OntologyProject>('ontologies', ontologyId);
  if (!project) throw new HttpError(404, 'Ontology not found');
  if (project.demo) throw new HttpError(403, 'The demo ontology can’t be given a home on GitHub. Make an ontology of your own to try it.');
  if (project.archivedAt) throw new HttpError(409, 'This ontology is archived. Restore it first.');
  return project;
}

/** Where to send an owner to choose the account on GitHub, with a signed state that brings them back. */
export async function startConnect(ontologyId: string, actor: User | undefined, input: { mode?: unknown; name?: unknown }): Promise<{ url: string }> {
  const s = mustPublishApp();
  const project = await mayConnect(ontologyId, actor);
  const mode = input.mode === 'existing' ? 'existing' : 'new';
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : project.slug;
  if (!REPO_NAME.test(name) || name === '.' || name === '..') throw new HttpError(400, 'A repository name can have letters, digits, ., - and _ only.');
  const state = signLabelled<PublishState>(s, LABEL, { o: project.id, u: actor!.id, m: mode, r: name });
  return { url: `${s.webUrl}/apps/${encodeURIComponent(s.slug)}/installations/new?state=${encodeURIComponent(state)}` };
}

const overview = (ontologyId: string, query: string) => `${config.webUrl}/o/${encodeURIComponent(ontologyId)}?${query}`;

interface RepoInfo {
  id: number;
  full_name: string;
  default_branch?: string;
  private?: boolean;
}

/**
 * GitHub sends the owner back here (the App's callback URL) with the signed state, a one-time code that proves who
 * they are, and the installation. Returns where to send them next.
 */
export async function finishConnect(query: Record<string, unknown>, actor: User | undefined): Promise<string> {
  const s = mustPublishApp();
  // "Redirect on update": someone changed the installation on GitHub. Nothing to link.
  if (query.state === undefined) return `${config.webUrl}/`;
  const state = readLabelled<PublishState>(s, LABEL, query.state);
  if (!state || typeof state.o !== 'string' || typeof state.u !== 'string' || !REPO_NAME.test(state.r)) throw new HttpError(400, 'This link to finish setting up has expired or wasn’t made by Concord. Start again from the ontology’s Overview.');
  const fail = (message: string) => overview(state.o, `github_error=${encodeURIComponent(message)}`);
  if (!actor) return fail('Sign in to Concord in this browser first, then set up the home on GitHub again.');
  if (actor.id !== state.u) return fail('You were signed in as someone else when you started. Start again.');
  if (query.setup_action === 'request') return fail('An owner of that organisation has to approve Concord on GitHub. Press Set up again once they have.');
  const installationId = typeof query.installation_id === 'string' && /^\d{1,20}$/.test(query.installation_id) ? query.installation_id : undefined;
  const code = typeof query.code === 'string' && query.code.length < 256 ? query.code : undefined;
  if (!installationId) return fail('GitHub didn’t say where Concord was installed. Try again.');
  if (!code) return fail('GitHub didn’t confirm who you are. In the App’s settings, “Request user authorization (OAuth) during installation” must be on.');
  try {
    const project = await mayConnect(state.o, actor);
    // The person's own token decides what they may do: create a repository in that account, or push to one there.
    const repo = await withInstallerToken(s, code, async (userToken) => {
      const installs = await gh<{ installations?: { id: number; account?: { login: string; type: string } }[] }>(s, '/user/installations?per_page=100', { token: userToken });
      const account = installs.installations?.find((i) => String(i.id) === installationId)?.account;
      if (!account) throw new HttpError(403, 'That installation isn’t one your GitHub account can see, so Concord can’t use it.');
      const fullName = `${account.login}/${state.r}`;
      // GitHub makes a personal repository for whoever the token is, so a personal installation must be theirs.
      if (account.type !== 'Organization' && state.m === 'new') {
        const me = await gh<{ login: string }>(s, '/user', { token: userToken });
        if (me.login.toLowerCase() !== account.login.toLowerCase()) throw new HttpError(403, `Concord can only create a repository in your own account or an organisation, not in ${account.login}.`);
      }
      if (state.m === 'new') {
        try {
          const made = await gh<RepoInfo>(s, account.type === 'Organization' ? `/orgs/${encodeURIComponent(account.login)}/repos` : '/user/repos', {
            token: userToken,
            method: 'POST',
            body: { name: state.r, description: project.title.slice(0, 300), homepage: `${config.publicUrl}/def/${project.slug}`, private: false, has_issues: true, has_wiki: false, has_projects: false, auto_init: false },
          });
          return { id: String(made.id), fullName: made.full_name };
        } catch (err) {
          if (err instanceof GithubError && err.githubStatus === 422) throw new HttpError(409, `There is already a repository called ${fullName}. Choose another name, or choose “An empty one I already have”.`);
          if (err instanceof GithubError && (err.githubStatus === 403 || err.githubStatus === 404)) throw new HttpError(403, `GitHub didn’t let you create a repository in ${account.login}.`);
          throw err;
        }
      }
      const found = (await installerRepos(s, userToken, installationId)).find((r) => r.fullName.toLowerCase() === fullName.toLowerCase());
      if (!found) throw new HttpError(404, `The installation doesn’t include ${fullName}. On GitHub, add that repository to Concord publishing, then set up again.`);
      if (!found.canWrite) throw new HttpError(403, `You can see ${found.fullName} but can’t push to it, so you can’t connect it.`);
      return found;
    });
    // From here on, as the App: one repository, contents only.
    const token = await installationToken(s, installationId, repo.id, { contents: 'write' });
    const info = await gh<RepoInfo>(s, `/repositories/${repo.id}`, { token });
    const branch = info.default_branch || 'main';
    // Another ontology's home is refused before anything is written to it (and again when saving, below).
    // By GitHub's id; by name only for a home set by hand, which has no id (an App-linked one's name can be stale).
    const held = (x: OntologyProject) => x.id !== project.id && (x.github?.repoId === repo.id || (!x.github?.repoId && x.github?.repo.toLowerCase() === info.full_name.toLowerCase()));
    if ((await list<OntologyProject>('ontologies')).some(held)) throw new HttpError(409, `${info.full_name} is already the home of another ontology on Concord.`);
    const seed = await firstCommit(s, token, info.full_name, branch, project);
    const linked = await transaction(async () => {
      await requireRole(project.id, actor, ['owner'], 'give this ontology a home on GitHub');
      const p = (await get<OntologyProject>('ontologies', project.id))!;
      if ((await list<OntologyProject>('ontologies')).some(held)) throw new HttpError(409, `${info.full_name} is already the home of another ontology on Concord.`);
      const same = p.github?.repoId === repo.id;
      const github: NonNullable<OntologyProject['github']> = { repo: info.full_name, branch, path: '', repoId: repo.id, installationId, seed: seed ?? (same ? p.github?.seed : undefined), connectedBy: actor.id, connectedAt: clock.iso() };
      // Zenodo is switched on for a repository, so another repository starts without it.
      return await put('ontologies', { ...p, github, zenodo: same ? p.zenodo : undefined, updatedAt: clock.iso() });
    });
    await logActivity({ ontologyId: linked.id, actorId: actor.id, type: 'ontology.github', message: `gave ${linked.title} a home on GitHub: ${linked.github!.repo}`, link: `/o/${linked.id}` });
    await publishLatest(linked);
    return overview(linked.id, 'github=connected');
  } catch (err) {
    if (err instanceof HttpError) return fail(err.message);
    throw err;
  }
}

/**
 * The repository's first commit, when it has none: the placeholder README, through the Contents API (which, unlike
 * the Git Data API, works on an empty repository). Returns that commit's id, the seed. A repository with history
 * must already be Concord's (connecting again) or hold only this ontology's placeholder (a setup that stopped half
 * way); anything else is someone else's work, which Concord won't publish over.
 */
async function firstCommit(s: GithubAppSettings, token: string, repo: string, branch: string, project: OntologyProject): Promise<string | undefined> {
  let head: string | undefined;
  try {
    head = (await gh<{ object: { sha: string } }>(s, `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`, { token })).object.sha;
  } catch (err) {
    // 409: the repository is empty. 404: no such branch yet.
    if (!(err instanceof GithubError && (err.githubStatus === 409 || err.githubStatus === 404))) throw err;
  }
  if (!head) {
    const made = await gh<{ commit: { sha: string } }>(s, `/repos/${repo}/contents/README.md`, {
      token,
      method: 'PUT',
      body: { message: 'Start the repository for Concord', content: Buffer.from(placeholderReadme(project)).toString('base64'), branch },
    });
    return made.commit.sha;
  }
  // Connecting again to a repository holding Concord's history: nothing to replace.
  if ((await readObject(head))?.type === 'commit' && (await isAncestor(head, await ontologyStore.head(project)).catch(() => false))) return undefined;
  // Only the placeholder, from a setup that stopped half way: it becomes the seed.
  const commit = await gh<{ parents: unknown[]; tree: { sha: string } }>(s, `/repos/${repo}/git/commits/${head}`, { token });
  if (commit.parents.length === 0) {
    const tree = await gh<{ tree: { path: string; type: string }[] }>(s, `/repos/${repo}/git/trees/${commit.tree.sha}`, { token });
    if (tree.tree.length === 1 && tree.tree[0].path === 'README.md') {
      const readme = await gh<{ content?: string }>(s, `/repos/${repo}/contents/README.md?ref=${encodeURIComponent(branch)}`, { token });
      if (Buffer.from(readme.content ?? '', 'base64').toString('utf8') === placeholderReadme(project)) return head;
    }
  }
  throw new HttpError(409, `${repo} has files Concord didn’t put there. Choose an empty repository, or let Concord create a new one.`);
}

/** Queues publishing up to the newest published version, if there is one (connecting, and Try again). */
async function publishLatest(project: OntologyProject) {
  const latest = (await list<Release>('releases', project.id)).filter((r) => r.status === 'published' && r.commit).sort((a, b) => (a.publishedAt! < b.publishedAt! ? 1 : -1))[0];
  if (latest) await transaction(async () => await enqueueGitHubPublish(project, latest));
}

/** Owners and stewards start publishing again, after fixing what stopped it. */
export async function retryPublish(ontologyId: string, actor: User | undefined) {
  await requireRole(ontologyId, actor, ['owner', 'steward'], 'publish this ontology to GitHub again');
  const project = (await get<OntologyProject>('ontologies', ontologyId))!;
  if (!project.github) throw new HttpError(409, 'This ontology has no home on GitHub.');
  // A stopped job starts again where it was; with none, the latest version is published.
  if (!(await restartGitHubPublish(project))) await publishLatest(project);
  return await githubPublishJob(ontologyId);
}

/** Stops publishing to GitHub. The repository stays there: Concord can't delete it. */
export async function disconnectGithub(ontologyId: string, actor: User | undefined): Promise<OntologyProject> {
  await requireRole(ontologyId, actor, ['owner'], 'stop publishing this ontology to GitHub');
  const saved = await transaction(async () => {
    const p = (await get<OntologyProject>('ontologies', ontologyId))!;
    // DOIs come from that repository's GitHub releases, so they stop with it (versions keep the DOIs they have).
    return await put('ontologies', { ...p, github: undefined, zenodo: undefined, updatedAt: clock.iso() });
  });
  await logActivity({ ontologyId, actorId: actor!.id, type: 'ontology.github', message: `stopped publishing ${saved.title} to GitHub`, link: `/o/${ontologyId}` });
  return saved;
}

/** What a member sees about the ontology's home on GitHub. */
export async function githubHome(ontologyId: string) {
  const project = await get<OntologyProject>('ontologies', ontologyId);
  if (!project) throw new HttpError(404, 'Ontology not found');
  const job = project.github ? await githubPublishJob(ontologyId) : undefined;
  const current = job && job.repo === project.github?.repo ? job : undefined;
  return {
    ...githubPublishStatus(),
    repo: project.github ? { name: project.github.repo, url: `https://github.com/${project.github.repo}`, lost: project.github.lost, throughApp: !!project.github.installationId } : undefined,
    job: current ? { status: current.status, reason: current.reason } : undefined,
    zenodo: project.zenodo ? { on: project.zenodo.on, since: project.zenodo.since, conceptDoi: project.zenodo.conceptDoi } : undefined,
  };
}

/**
 * GitHub's own news about installations and repositories, signed with the publishing App's secret. Matched by
 * GitHub's ids, so a repository renamed or moved keeps its home (and its publish job follows it); one Concord can no
 * longer reach says why.
 */
export async function onPublishWebhook(event: string, payload: Record<string, unknown>): Promise<void> {
  const installation = String((payload.installation as { id?: number } | undefined)?.id ?? '');
  const action = payload.action;
  const repo = payload.repository as { id?: number; full_name?: string } | undefined;
  const removed = ((payload.repositories_removed as { id: number }[] | undefined) ?? []).map((r) => String(r?.id));
  // An account renamed: its repositories' names start with the new login.
  const account = payload.account as { login?: string } | undefined;
  const oldLogin = (payload.changes as { login?: { from?: string } } | undefined)?.login?.from;
  for (const p of await list<OntologyProject>('ontologies')) {
    const g = p.github;
    if (!g?.installationId || !g.repoId) continue;
    // Only what changed, applied to the home as it is when written.
    let change: ((now: NonNullable<OntologyProject['github']>) => Partial<NonNullable<OntologyProject['github']>> | undefined) | undefined;
    if (event === 'installation' && action === 'deleted' && g.installationId === installation) change = () => ({ lost: 'uninstalled' });
    else if (event === 'installation_repositories' && action === 'removed' && g.installationId === installation && removed.includes(g.repoId)) change = () => ({ lost: 'removed' });
    else if (event === 'installation_target' && action === 'renamed' && g.installationId === installation && account?.login && oldLogin) {
      const login = account.login;
      // From the name as it is when written: a rename of the repository may have come meanwhile.
      change = (now) => (now.repo.toLowerCase().startsWith(`${oldLogin.toLowerCase()}/`) ? { repo: `${login}/${now.repo.slice(oldLogin.length + 1)}` } : undefined);
    }
    // A repository's id is GitHub's own and never reused, so its events match by id alone: a transfer to another
    // account with the App installed comes from that installation.
    else if (event === 'repository' && repo?.id !== undefined && String(repo.id) === g.repoId) {
      const fullName = repo.full_name;
      if (action === 'deleted') change = () => ({ lost: 'deleted' });
      else if ((action === 'renamed' || action === 'transferred') && fullName) change = () => ({ repo: fullName, ...(action === 'transferred' && installation ? { installationId: installation } : {}) });
    }
    if (!change) continue;
    const changeOf = change;
    await transaction(async () => {
      const now = await get<OntologyProject>('ontologies', p.id);
      if (!now?.github || now.github.repoId !== g.repoId || now.github.installationId !== g.installationId) return;
      const delta = changeOf(now.github);
      if (!delta) return;
      if (delta.repo && delta.repo !== now.github.repo) await followRename(p.id, now.github.repo, delta.repo);
      await put<OntologyProject>('ontologies', { ...now, github: { ...now.github, ...delta } });
    });
  }
}
