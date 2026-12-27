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
 * The comment to leave on an issue the meeting discussed: Markdown for GitHub, and one line W3C's gb bot posts from
 * IRC ("Note w3c/dpv#399: …"). Only what the minutes marked goes in: it is posted in public, under the chair's name.
 */
export function issueComment(m: { title: string; heldOn?: string; minutes?: MeetingMinutes }, ref: IssueRef): { markdown: string; irc: string } {
  const minutes = m.minutes;
  const name = [m.title, m.heldOn].filter(Boolean).join(', ');
  const topic = minutes?.topics.find((t) => t.refs.some((r) => sameIssue(r, ref)));
  const under = (x: MinutedItem) => (x.refs ?? []).some((r) => sameIssue(r, ref)) || (!!topic && x.topic === topic.title);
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
