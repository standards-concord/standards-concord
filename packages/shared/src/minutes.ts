/**
 * Minutes written the W3C way (scribe.perl's conventions: Topic:, RESOLVED:, ACTION:, present+ and the rest), as
 * Concord keeps them: what the scribe marked is read exactly, without AI, and the AI only looks for what was not
 * marked. The server reads them (apps/server/src/services/w3cMinutes.ts); both sides use the types and the comment.
 */

/** What a line of W3C-style minutes was marked as by whoever wrote it. */
export type LineMark = 'topic' | 'subtopic' | 'decision' | 'action' | 'issue' | 'proposal' | 'ref';

/** A GitHub issue or pull request the minutes point to. `repo` is owner/name. */
export interface IssueRef {
  repo: string;
  number: number;
  url: string;
  title?: string;
  /** In a topic's list: the transcript line that pointed to it. */
  line?: number;
}

/** Something the minutes marked themselves. `line` is its index in the meeting's transcript. */
export interface MinutedItem {
  text: string;
  line: number;
  /** The topic it came up under. */
  topic?: string;
  refs?: IssueRef[];
}
export interface MinutedAction extends MinutedItem {
  owner?: string;
  due?: string;
}
export interface MinutesTopic {
  title: string;
  line: number;
  sub?: boolean;
  refs: IssueRef[];
  /** Every line in the topic where an issue was linked, in order: a triage may come back to one. */
  links?: { repo: string; number: number; line: number }[];
}

/** What W3C-style minutes say for themselves, read without AI. */
export interface MeetingMinutes {
  format: 'irc-log' | 'scribe-text' | 'scribe-html';
  /** Where Concord read it from, when it was added by link. */
  sourceUrl?: string;
  /** The published minutes to point people to: the minutes' own persistent address, the page it was read from, or one someone gave. */
  minutesUrl?: string;
  chairs: string[];
  scribes: string[];
  present: string[];
  /** Nobody typed present+, so `present` is who took part instead: the people heard on the call and anyone else who
   * typed in the channel. */
  presentFrom?: 'took-part';
  regrets: string[];
  agendaUrl?: string;
  previousUrl?: string;
  /** GitHub repositories (owner/name) the minutes said they discuss, in the order given. */
  repos: string[];
  topics: MinutesTopic[];
  decisions: MinutedItem[];
  actions: MinutedAction[];
  issues: MinutedItem[];
  proposals: MinutedItem[];
  /** Only part of very long minutes was read. */
  cut?: boolean;
}

/** The GitHub issues a meeting's minutes point to, once each, with the topic each first came up under. */
export function issuesDiscussed(minutes: MeetingMinutes): { ref: IssueRef; topic?: string }[] {
  const seen = new Map<string, { ref: IssueRef; topic?: string }>();
  const add = (ref: IssueRef, topic?: string) => {
    const key = `${ref.repo.toLowerCase()}#${ref.number}`;
    const had = seen.get(key);
    if (!had) seen.set(key, { ref, topic });
    else if (!had.ref.title && ref.title) had.ref = { ...had.ref, title: ref.title };
  };
  for (const t of minutes.topics) for (const r of t.refs) add(r, t.title);
  for (const x of [...minutes.decisions, ...minutes.actions, ...minutes.issues, ...minutes.proposals]) for (const r of x.refs ?? []) add(r, x.topic);
  return [...seen.values()];
}

const sameIssue = (a: IssueRef, b: IssueRef) => a.repo.toLowerCase() === b.repo.toLowerCase() && a.number === b.number;

/**
 * Where an issue came up in the minutes: the topic it is listed under, and the stretches of transcript lines (from,
 * to: both ends excluded) that are about it. A topic about one issue is all about it; in a triage, each stretch runs
 * from a link to the issue to the next link to another.
 */
export function issueSpans(m: { minutes?: MeetingMinutes }, ref: IssueRef): { topic?: MinutesTopic; spans: { from: number; to: number }[] } {
  const topics = m.minutes?.topics ?? [];
  const topic = topics.find((t) => t.refs.some((r) => sameIssue(r, ref)));
  // What came up under it: an item that names the issue, or one in a stretch of its topic that is about it, unless it
  // names another issue linked in that topic.
  const spans = (() => {
    if (!topic) return [];
    const end = topics.find((t) => t.line > topic.line)?.line ?? Infinity;
    const links = [...topic.refs.filter((r) => (r.line ?? topic.line) === topic.line).map((r) => ({ ...r, line: topic.line })), ...(topic.links ?? [])].sort((a, b) => a.line - b.line);
    const distinct = new Set(links.map((l) => `${l.repo.toLowerCase()}#${l.number}`));
    if (distinct.size < 2) return [{ from: topic.line, to: end }];
    return links.flatMap((l, i) => {
      if (!sameIssue(l as IssueRef, ref)) return [];
      // Issues linked on the same line (a topic about #12 and #15) share what follows.
      const next = links.slice(i + 1).find((x) => !sameIssue(x as IssueRef, ref) && x.line > l.line);
      return [{ from: l.line, to: Math.min(next?.line ?? end, end) }];
    });
  })();
  return { topic, spans };
}

/**
 * The comment to leave on an issue the meeting discussed: Markdown for GitHub, and one line W3C's gb bot posts from
 * IRC ("Note w3c/dpv#399: …"). Only what the minutes marked goes in: it is posted in public, under the chair's name.
 */
export function issueComment(m: { title: string; heldOn?: string; minutes?: MeetingMinutes }, ref: IssueRef): { markdown: string; irc: string } {
  const minutes = m.minutes;
  const name = [m.title, m.heldOn].filter(Boolean).join(', ');
  const { topic, spans } = issueSpans(m, ref);
  const inTopic = (r: IssueRef) => !!topic?.refs.some((x) => sameIssue(x, r));
  const under = (x: MinutedItem) => {
    if (x.refs?.some((r) => sameIssue(r, ref))) return true;
    if (x.refs?.some((r) => inTopic(r))) return false;
    return spans.some((sp) => x.line > sp.from && x.line < sp.to);
  };
  const decisions = (minutes?.decisions ?? []).filter(under);
  const actions = (minutes?.actions ?? []).filter(under);
  const link = minutes?.minutesUrl;
  const where = link ? `[${name}](${link})` : name;
  const lines = [`This was discussed in ${where}${topic ? ` under “${topic.title}”` : ''}.`];
  if (decisions.length || actions.length) lines.push('');
  for (const d of decisions) lines.push(`- Resolved: ${d.text}`);
  for (const a of actions) {
    const named = a.owner && a.text.toLowerCase().startsWith(a.owner.toLowerCase());
    const extra = [!named && a.owner, a.due && `due ${a.due}`].filter(Boolean).join(', ');
    lines.push(`- Action: ${a.text}${extra ? ` (${extra})` : ''}`);
  }
  const irc = `Note ${ref.repo}#${ref.number}: Discussed in ${link ?? name}${topic ? ` under “${topic.title}”` : ''}`;
  return { markdown: lines.join('\n'), irc };
}

/** A decision or action as a line to paste into W3C-style minutes. */
export function asMinutesLine(kind: 'decision' | 'action', text: string, owner?: string): string {
  const t = text.trim().replace(/\s+/g, ' ');
  if (kind === 'decision') return `RESOLVED: ${t}`;
  if (!owner || new RegExp(`^${owner.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(t)) return `ACTION: ${t}`;
  return `ACTION: ${owner} to ${t.charAt(0).toLowerCase()}${t.slice(1)}`;
}

/** "owner/repo#12", lower-cased: one key per issue. */
export const issueKey = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;

/**
 * A comment for one issue a meeting discussed (docs/w3c-minutes.md, "Posting the comments"): a draft only the people
 * who run calls see, until one of them posts it through Concord's "Concord minutes" GitHub App.
 */
export interface IssueCommentDraft {
  repo: string;
  number: number;
  /** issueComment(m, ref).markdown when the draft was made or last followed the minutes. */
  base: string;
  /** The text to post, as last saved: base and the summary, or as edited. At most 4,000 characters. */
  body: string;
  /** The AI's summary as drafted, so "Remove the summary" and the disclosure know what it was. */
  summary?: string;
  ai?: import('./index.js').AiDrafting;
  edited?: { by: string; at: string };
  /** Bumped by every change: a save or post sent with an older one is refused. */
  rev: number;
  status: 'draft' | 'posting' | 'posted' | 'failed' | 'uncertain';
  error?: string;
  /** Held while a post is with GitHub (never shown). A claim past `until` has lapsed: its outcome is unknown. */
  postClaim?: { token: string; until: number };
  /** When the last post was sent: where to start looking on the issue for a comment whose outcome is unknown. */
  claimedAt?: string;
  /** A real model was asked for the summary and gave none: the comment has only what the minutes marked. */
  summaryFailed?: boolean;
  /** Lines were taken out of the transcript after this was edited: check it doesn't quote them. */
  transcriptChanged?: boolean;
  posted?: { commentId?: string; url?: string; at: string; by: string; byName?: string; bodyHash: string; baseHash: string; updatedAt?: string };
  /** Shown, not stored: the minutes changed since the draft followed them (or since it was posted). */
  minutesChanged?: boolean;
  /** Shown, not stored: the comment as the minutes now give it. */
  current?: string;
}

/** A repository whose issues an ontology's meetings may comment on, through the "Concord minutes" GitHub App. */
export interface IssueRepo {
  repo: string;
  repoId: string;
  installationId: string;
  linkedBy: string;
  linkedAt: string;
  /** GitHub said the App can no longer reach it, or may no longer write to its issues. */
  lost?: string;
}
