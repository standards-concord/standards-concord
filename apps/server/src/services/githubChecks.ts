import type { AppCheckOutcome, ChangeRequest, OntologyProject, Release } from '@concord/shared';
import { config } from '../config.js';
import { get, HttpError, list, put, remove, transaction } from '../db.js';
import { keepAlive } from '../keepAlive.js';
import { isHeld } from '../public/holds.js';
import { publishedRelease } from '../public/published.js';
import { versionUrl } from '../public/w3id.js';
import { baselineRevision, checksFor, openForChecks, saveApp, stillConnected, type AppDoc, type GithubLink } from './appChecks.js';
import { gh, GithubError, githubAppSettings, installationToken, installedRepo } from './githubApp.js';
import { getProject } from './ontologies.js';

// Save the delivery with the result. Neither a GitHub outage nor a process stopping after
// the commit should lose a result or make the action report it again.
const QUEUE = 'github-checks';
interface Result {
  attempt: number;
  revision: string;
  outcome: AppCheckOutcome;
  sha: string;
  change?: { id: string; number: number };
}

interface Job {
  id: string;
  appId: string;
  installationId: string;
  repoId: string;
  result: Result | { releaseId: string; version: string; sha?: string };
  after?: number;
}

export async function queueGithubResult(app: AppDoc, result: Result) {
  const link = app.github;
  if (!link || link.suspended || !/^[0-9a-f]{40}$/i.test(result.sha)) return;
  return queue(app, link, `${result.attempt}:${result.change?.id ?? 'draft'}`, result);
}

/** Record the intended recipients in the same transaction as publication, even without a workflow. */
export async function queueGithubRelease(release: Release) {
  const ids: string[] = [];
  for (const app of await list<AppDoc>('apps', release.ontologyId)) {
    if (!app.github) continue;
    ids.push(await queue(app, app.github, release.id, { releaseId: release.id, version: release.version }));
  }
  return ids;
}

async function queue(app: AppDoc, link: GithubLink, key: string, result: Job['result']) {
  const id = `github-check:${app.id}:${key}`;
  await put<Job>('kv', { id, appId: app.id, installationId: link.installationId, repoId: link.repoId, result }, QUEUE);
  link.lastCheckId = id;
  await saveApp(app);
  return id;
}

const sameLink = (app: AppDoc | undefined, job: Job) => app?.github?.installationId === job.installationId && app.github.repoId === job.repoId;

/** A retry must not bring a superseded result back, even on the same commit. */
async function current(app: AppDoc, result: Job['result']) {
  try {
    await stillConnected(app);
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) return false;
    throw error;
  }
  if ('releaseId' in result) return (await publishedRelease(app.ontologyId, result.version))?.id === result.releaseId;
  if (!result.change) return app.baseline?.attempt === result.attempt && await baselineRevision(await getProject(app.ontologyId)) === result.revision;
  const cr = await get<ChangeRequest>('changeRequests', result.change.id);
  return cr && openForChecks(cr) && (await checksFor(cr)).some((c) => c.appId === app.id && c.attempt === result.attempt && c.current && c.verified);
}

function checkDetails(project: OntologyProject, result: Job['result'], pin?: string) {
  const { slug } = project;
  if ('version' in result) {
    const url = versionUrl(project, result.version);
    return {
      name: `Concord / ${slug} / Release ${result.version}`,
      details_url: url,
      conclusion: 'neutral',
      output: {
        title: `${slug} ${result.version} is available`,
        summary: `Update the pinned release${pin ? ` in \`${pin}\`` : ''} to **${result.version}** and regenerate the code. Check both SHA-256 hashes and run the app tests.\n\n[Ontology](${url}.ttl) · [SHACL shapes](${url}.shacl.ttl)`,
      },
    };
  }
  const { change, outcome } = result;
  const label = change ? `Change #${change.number}` : 'Working draft';
  const page = change ? `changes/${change.id}?view=checks` : 'apps';
  const verdict = { passed: 'Passed', failed: 'Failed', error: 'Could not test' }[outcome];
  // No change title, logs or caller-supplied links go to a possibly public repository.
  return {
    name: `Concord / ${slug} / ${label}`,
    conclusion: { passed: 'success', failed: 'failure', error: 'action_required' }[outcome],
    details_url: `${config.webUrl}/o/${project.id}/${page}`,
    output: { title: `${verdict} · ${slug} · ${label}`, summary: `${label} at revision \`${result.revision}\`. See the app checks on Concord for details.` },
  };
}

interface CheckRun {
  external_id: string;
  html_url: string;
  app: { id: number };
}

async function send(id: string, now: number) {
  const settings = githubAppSettings();
  if (!settings) return;
  const claim = await transaction(async () => {
    const job = await get<Job>('kv', id);
    if (!job || (job.after && now < job.after)) return;
    const app = await get<AppDoc>('apps', job.appId);
    if (!app || !sameLink(app, job)) return remove('kv', id);
    if (app.github?.suspended) return;
    // A second sweep waits. An unfinished claim expires even if its process died.
    const until = now + 5 * 60_000;
    await put<Job>('kv', { ...job, after: until }, QUEUE);
    return { job, app, until };
  });
  if (!claim) return;
  const { job, app, until } = claim;
  const { result } = job;
  let url: string | undefined;
  let retryAfter: number | undefined;
  try {
    if (await current(app, result)) {
      const project = await getProject(app.ontologyId);
      // Wait for a steward to approve this version before announcing it.
      if ('version' in result && await isHeld(project, result.version)) return;
      const token = await installationToken(settings, job.installationId, job.repoId, { checks: 'write', ...('version' in result && { contents: 'read' }) });
      const repo = await installedRepo(settings, job.repoId, token);
      const path = `/repos/${repo.full_name}`;
      if (!result.sha) {
        const ref = await gh<{ object: { sha: string } }>(settings, `${path}/git/ref/heads/${encodeURIComponent(repo.default_branch)}`, { token });
        result.sha = ref.object.sha;
        // Pin the commit before posting. The branch may move before we can retry.
        const saved = await transaction(async () => {
          if ((await get<Job>('kv', id))?.after !== until) return false;
          await put<Job>('kv', { ...job, after: until }, QUEUE);
          return true;
        });
        if (!saved) return;
      }
      const details = checkDetails(project, result, app.github?.pin);
      const { sha } = result;
      if (job.after) {
        // The previous POST may have succeeded even though its response never reached us.
        const query = new URLSearchParams({ check_name: details.name, filter: 'all', per_page: '100' });
        const runs = await gh<{ check_runs: CheckRun[] }>(settings, `${path}/commits/${sha}/check-runs?${query}`, { token });
        url = runs.check_runs.find((c) => String(c.app.id) === settings.appId && c.external_id === id)?.html_url;
      }
      if (!url) {
        const body = { ...details, head_sha: sha, external_id: id, status: 'completed' };
        url = (await gh<CheckRun>(settings, `${path}/check-runs`, { method: 'POST', token, body })).html_url;
      }
    }
  } catch (error) {
    retryAfter = error instanceof GithubError && error.rateLimited ? error.rateLimited.retryAfter : 900;
  }
  await transaction(async () => {
    if ((await get<Job>('kv', id))?.after !== until) return;
    const fresh = await get<AppDoc>('apps', job.appId);
    if (fresh?.github && sameLink(fresh, job)) {
      if (fresh.github.lastCheckId === id && (retryAfter || url)) {
        fresh.github.lastCheck = retryAfter ? { message: 'Could not post a check on GitHub. Concord will retry.' } : { url };
        await saveApp(fresh);
      }
      if (retryAfter) {
        await put<Job>('kv', { ...job, after: now + retryAfter * 1000 }, QUEUE);
        return;
      }
    }
    await remove('kv', id);
  });
}

export const sendGithubCheckSoon = (id: string) => void keepAlive(send(id, Date.now())).catch(() => console.warn('[github-app] Check delivery will be retried.'));

export async function sweepGithubChecks(now = Date.now()) {
  for (const job of await list<Job>('kv', QUEUE)) if (!job.after || job.after <= now) await send(job.id, now);
}
