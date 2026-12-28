import { issueComment, issueKey, issuesDiscussed, type IssueCommentDraft, type Meeting } from '@concord/shared';

/**
 * How a meeting's issue comments read now (services/issueComments.ts): a draft nobody edited follows the minutes, and
 * a posted or edited one says when the minutes have changed since. Pure, so the meeting view can use it without
 * importing the posting side.
 */

export const SUMMARY_HEADING = '**Summary of the discussion** (drafted by AI)';
export const compose = (base: string, summary?: string) => (summary ? `${base}\n\n${SUMMARY_HEADING}: ${summary}` : base);

/** The comment the minutes give for this issue now, or undefined when the minutes no longer name it. */
export function currentBase(m: Pick<Meeting, 'title' | 'heldOn' | 'minutes'>, d: Pick<IssueCommentDraft, 'repo' | 'number'>): string | undefined {
  if (!m.minutes) return undefined;
  const hit = issuesDiscussed(m.minutes).find((x) => issueKey(x.ref.repo, x.ref.number) === issueKey(d.repo, d.number));
  return hit ? issueComment(m, hit.ref).markdown : undefined;
}

/**
 * A post whose claim has lapsed (the process died, or GitHub took too long): its outcome is unknown. A new post is
 * "may be posted", for the person to settle; an update leaves the comment posted as it was, saying it may not have
 * changed. The revision is kept, so a page that saw the lapsed row can act on it.
 */
export function settleLapsed(d: IssueCommentDraft, now: number): IssueCommentDraft {
  if (d.status !== 'posting' || (d.postClaim && d.postClaim.until > now)) return d;
  const { postClaim: _claim, ...rest } = d;
  return d.posted?.commentId
    ? { ...rest, status: 'posted', error: 'Concord didn’t hear back from GitHub, so the comment may not have changed.' }
    : { ...rest, status: 'uncertain', error: 'Concord didn’t hear back from GitHub, so this comment may already be there.' };
}

/** A draft as it reads now: an unedited, unposted one takes the minutes' current text. Claims are never shown. */
export function followMinutes(m: Pick<Meeting, 'title' | 'heldOn' | 'minutes'>, draft: IssueCommentDraft, at = Date.now()): IssueCommentDraft {
  const d = settleLapsed(draft, at);
  const { postClaim: _claim, minutesChanged: _c, current: _cur, ...rest } = d;
  const now = currentBase(m, d);
  if (now === undefined || now === d.base) return rest;
  if (!d.edited && (d.status === 'draft' || d.status === 'failed')) return { ...rest, base: now, body: compose(now, d.summary) };
  return { ...rest, minutesChanged: true, current: compose(now, d.summary) };
}

/** What a viewer sees: everything for those who run calls; for everyone else, only the comments posted and where. */
export function shownIssueComments(m: Meeting, facilitator: boolean): IssueCommentDraft[] | undefined {
  if (!m.issueComments) return undefined;
  if (facilitator) return m.issueComments.map((d) => followMinutes(m, d));
  return m.issueComments
    .map((d) => settleLapsed(d, Date.now()))
    // A comment being updated is still posted.
    .filter((d) => (d.status === 'posted' || (d.status === 'posting' && d.posted?.commentId)) && d.posted)
    .map((d) => ({ repo: d.repo, number: d.number, base: '', body: '', rev: 0, status: 'posted' as const, posted: { url: d.posted!.url, at: d.posted!.at, by: '', byName: d.posted!.byName, bodyHash: '', baseHash: '' } }));
}
