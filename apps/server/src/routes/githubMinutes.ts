import type { Router } from 'express';
import { requireUser } from '../auth.js';
import { HttpError } from '../db.js';
import { candidates, disconnectIssueRepo, finishIssueRepoConnect, foundComment, issueCommentsStatus, issueReposOf, postComment, prepareComments, saveDraft, startIssueRepoConnect } from '../services/issueComments.js';
import { meetingView } from '../services/meetings.js';

/** Posting a meeting's comments on the GitHub issues it discussed (docs/w3c-minutes.md, "Posting the comments"). */
export function mountGithubMinutes(r: Router) {
  r.get('/github-minutes', (_req, res) => res.json(issueCommentsStatus()));
  // GitHub sends the owner or steward back here, in their browser.
  r.get('/github-minutes/setup', async (req, res) => res.redirect(303, await finishIssueRepoConnect(req.query as Record<string, unknown>, req.user)));
  r.get('/ontologies/:id/issue-repos', async (req, res) => res.json(await issueReposOf(String(req.params.id), requireUser(req))));
  r.post('/ontologies/:id/issue-repos', async (req, res) => res.json(await startIssueRepoConnect(String(req.params.id), requireUser(req), req.body?.repo, req.body?.meetingId)));
  r.delete('/ontologies/:id/issue-repos/:repoId', async (req, res) => {
    await disconnectIssueRepo(String(req.params.id), requireUser(req), String(req.params.repoId));
    res.json({ ok: true });
  });

  const issue = (p: Record<string, string>) => {
    if (!/^[1-9]\d{0,8}$/.test(p.number)) throw new HttpError(400, 'That isn’t an issue number.');
    return { repo: `${p.owner}/${p.repo}`, number: Number(p.number) };
  };
  const view = async (m: Parameters<typeof meetingView>[0], req: Parameters<typeof requireUser>[0]) => await meetingView(m, req.user);
  r.post('/meetings/:id/issue-comments/prepare', async (req, res) => res.json(await view(await prepareComments(String(req.params.id), requireUser(req)), req)));
  r.put('/meetings/:id/issue-comments/:owner/:repo/:number', async (req, res) => {
    const { repo, number } = issue(req.params as Record<string, string>);
    res.json(await view(await saveDraft(String(req.params.id), requireUser(req), repo, number, req.body ?? {}), req));
  });
  r.post('/meetings/:id/issue-comments/:owner/:repo/:number/post', async (req, res) => {
    const { repo, number } = issue(req.params as Record<string, string>);
    res.json(await view(await postComment(String(req.params.id), requireUser(req), repo, number, { rev: req.body?.rev, again: req.body?.again, shown: req.body?.shown }), req));
  });
  r.post('/meetings/:id/issue-comments/:owner/:repo/:number/update', async (req, res) => {
    const { repo, number } = issue(req.params as Record<string, string>);
    res.json(await view(await postComment(String(req.params.id), requireUser(req), repo, number, { rev: req.body?.rev, shown: req.body?.shown, update: true }), req));
  });
  r.get('/meetings/:id/issue-comments/:owner/:repo/:number/candidates', async (req, res) => {
    const { repo, number } = issue(req.params as Record<string, string>);
    res.json(await candidates(String(req.params.id), requireUser(req), repo, number));
  });
  r.post('/meetings/:id/issue-comments/:owner/:repo/:number/found', async (req, res) => {
    const { repo, number } = issue(req.params as Record<string, string>);
    res.json(await view(await foundComment(String(req.params.id), requireUser(req), repo, number, { commentId: req.body?.commentId, rev: req.body?.rev }), req));
  });
}
