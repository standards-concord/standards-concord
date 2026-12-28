import type { Meeting } from '@concord/shared';
import { http } from '../api';

/**
 * Posting a meeting's comments on GitHub issues (apps/server/src/routes/githubMinutes.ts). Kept here, beside the
 * meeting page that uses them, so they load with it rather than with every page.
 */
const { get, post, put, del } = http;
const e = encodeURIComponent;

export const minutesApi = {
  githubMinutes: () => get<{ enabled: boolean; url?: string }>('/api/github-minutes'),
  issueRepos: (id: string) => get<{ repo: string; repoId: string; lost?: string }[]>(`/api/ontologies/${e(id)}/issue-repos`),
  connectIssueRepo: (id: string, repo: string, meetingId?: string) => post<{ url: string }>(`/api/ontologies/${e(id)}/issue-repos`, { repo, meetingId }),
  disconnectIssueRepo: (id: string, repoId: string) => del<unknown>(`/api/ontologies/${e(id)}/issue-repos/${e(repoId)}`),
  prepareIssueComments: (id: string) => post<Meeting>(`/api/meetings/${e(id)}/issue-comments/prepare`, {}),
  saveIssueComment: (id: string, repo: string, n: number, body: { body?: string; rev: number; removeSummary?: boolean }) => put<Meeting>(`/api/meetings/${e(id)}/issue-comments/${repo.split('/').map(e).join('/')}/${n}`, body),
  /** `shown`: the text the person was shown and approved; the server refuses if it would post anything else. */
  postIssueComment: (id: string, repo: string, n: number, rev: number, shown: string, again = false) => post<Meeting>(`/api/meetings/${e(id)}/issue-comments/${repo.split('/').map(e).join('/')}/${n}/post`, { rev, shown, again }),
  updateIssueComment: (id: string, repo: string, n: number, rev: number, shown: string) => post<Meeting>(`/api/meetings/${e(id)}/issue-comments/${repo.split('/').map(e).join('/')}/${n}/update`, { rev, shown }),
  issueCommentCandidates: (id: string, repo: string, n: number) => get<{ found: { id: string; url: string; at?: string; excerpt: string }[]; complete: boolean }>(`/api/meetings/${e(id)}/issue-comments/${repo.split('/').map(e).join('/')}/${n}/candidates`),
  foundIssueComment: (id: string, repo: string, n: number, commentId: string, rev: number) => post<Meeting>(`/api/meetings/${e(id)}/issue-comments/${repo.split('/').map(e).join('/')}/${n}/found`, { commentId, rev }),
};
