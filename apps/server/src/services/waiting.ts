// AUTHORED-BY Claude Opus 5.6
import { type ApprovalRule, canCastVote, canVoteOnRelease, type ChangeRequest, type GovernancePolicy, type Membership, type OntologyProject, oversightMustApprove, policyForChange, type Release, releaseVote, type Role, type UseCase, useCaseLabel, type User, type Vote, type WaitingItem } from '@concord/shared';
import { addDays, clock, DAY_MS, onOntologyClock, ontologyOffset } from '../clock.js';
import { get, list, listWhere, put, transaction } from '../db.js';
import { holdOf } from '../public/holds.js';
import { listPublicReports } from '../public/report.js';
import { listCRs, roundState, sayIsCurrent } from './changeRequests.js';
import { effectiveRule, voteOnlyIfOpposed } from './governance.js';
import { rolesFor } from './ontologies.js';
import { transferForViewer } from './ownership.js';
import { listReleases, releaseGovernance, versionIfKnown } from './releases.js';
import { crWithheld, WITHHELD_TITLE } from './useCases.js';
import { getUser } from './users.js';

/**
 * What needs a person: the one set of rules behind the home page, each ontology's Overview, the count in the
 * masthead and the private feed (waitingFeed.ts). It reads stored records only and never validates, reasons or
 * advances anything, and it looks only at ontologies the person has a role in, or has proposed a change or
 * described a use case in. Every open page asks, so it makes few reads: one for each kind of record in each ontology.
 */

/* ------------------------------------------------------------------------ */
/* The rule                                                                  */
/* ------------------------------------------------------------------------ */

export type Ask = 'Vote on' | 'Approve' | 'Review' | 'Merge' | 'Revise';

export interface AskContext {
  /** The person's roles in this ontology. */
  roles: Role[];
  me?: string;
  /** Platform administrators can merge and revise anything. They only vote or review through the roles they hold. */
  isAdmin?: boolean;
  /** Whether oversight has already approved the current edits. */
  odiApproved?: boolean;
  /** They have already reviewed this round, so there is nothing more to ask in review. */
  reviewed?: boolean;
  /** They have already voted on these edits. */
  voted?: boolean;
  /** A release vote is holding merges, so asking for one would only lead to a refusal. */
  mergesHeld?: boolean;
}

const levelOf = (cr: Pick<ChangeRequest, 'classification'>) => cr.classification?.level ?? 'minor';

/**
 * What a change at this stage needs from this person, if anything, by the ontology's own policy: the same rules
 * changeRequests.ts enforces. Any member can review, and any member's request for changes or objection can change
 * the outcome, so every member who didn't write the edits is asked to review until they have.
 */
export function askOf(cr: ChangeRequest, policy: GovernancePolicy, ctx: AskContext): Ask | undefined {
  const { roles, me, isAdmin = false } = ctx;
  policy = policyForChange(policy, cr);
  const rule: ApprovalRule = effectiveRule(policy, levelOf(cr), 'change');
  const has = (allowed: Role[]) => allowed.some((r) => roles.includes(r));
  const canEdit = isAdmin || has(['editor', 'steward', 'owner']);
  switch (cr.status) {
    case 'voting':
      // The vote can open before oversight approves, but it cannot pass without that approval.
      if (policy.odiPrivilege === 'final-say' && levelOf(cr) === 'major' && !ctx.odiApproved && has(['odi'])) return 'Approve';
      return !ctx.voted && rule.vote && canCastVote(roles, rule.vote.voterRoles) ? 'Vote on' : undefined;
    case 'review':
      if (ctx.reviewed) return undefined;
      if (cr.authorId === me || cr.revisedBy?.includes(me ?? '')) return rule.selfApproval && has(rule.approverRoles) ? 'Approve' : undefined;
      return roles.length > 0 ? 'Review' : undefined;
    case 'approved':
      return !rule.autoMerge && canEdit && !ctx.mergesHeld ? 'Merge' : undefined;
    case 'needs-work':
      // Held only until an editor approves what it publishes: there is nothing to revise.
      if (cr.heldForPublication) return canEdit ? 'Approve' : undefined;
      return cr.authorId === me || canEdit ? 'Revise' : undefined;
    default:
      return undefined;
  }
}

/* ------------------------------------------------------------------------ */
/* News                                                                      */
/* ------------------------------------------------------------------------ */

/** News stops being news after this long, so changes from before this existed don't all turn up at once. */
const NEWS_DAYS = 30;
/** Only replies to one's own change, and its rejection, were news before this: the rest starts here, not with a month's backlog. */
const MORE_NEWS_FROM = '2026-12-24T00:00:00.000Z';
const newsFrom = () => {
  const oldest = addDays(clock.iso(), -NEWS_DAYS);
  return { oldest, more: oldest > MORE_NEWS_FROM ? oldest : MORE_NEWS_FROM };
};
const seenOf = (userId: string) => `seen:${userId}`;
interface SeenDoc {
  id: string;
  /** A change, and how many entries of its history the person has seen. */
  changeRequestId?: string;
  entries?: number;
  /** Anything else (a release, a use case, a proposed owner), and the last news of it they have seen. */
  subject?: string;
  news?: string;
}
type Seen = Map<string, SeenDoc>;

const tookPart = (cr: ChangeRequest, userId: string) => (cr.timeline ?? []).some((e) => e.actorId === userId && (e.type === 'review' || e.type === 'comment' || e.type === 'vote'));

/** Remembers how much of a change's history its author, or someone who took part in it, has seen. It only moves forward. */
export async function markSeen(cr: ChangeRequest, user: User, entries: number) {
  if ((cr.authorId !== user.id && !tookPart(cr, user.id)) || !Number.isInteger(entries)) return;
  const upTo = Math.min(entries, cr.timeline.length);
  const id = `${seenOf(user.id)}:${cr.id}`;
  if (((await get<SeenDoc>('kv', id))?.entries ?? 0) >= upTo) return;
  await transaction(async () => {
    if (((await get<SeenDoc>('kv', id))?.entries ?? 0) < upTo) await put('kv', { id, changeRequestId: cr.id, entries: upTo } satisfies SeenDoc, seenOf(user.id));
  });
}

/** The person has opened the page some news is about. Only news they have now is recorded: one short record for each thing. */
export async function markNewsSeen(project: OntologyProject, user: User, newsId: string) {
  if (!(await waitingIn(project, user)).some((w) => w.news?.id === newsId)) return;
  const [subject, , entry] = newsId.split(':');
  const cr = await get<ChangeRequest>('changeRequests', subject);
  if (cr) return markSeen(cr, user, Number(entry) + 1);
  await put('kv', { id: `${seenOf(user.id)}:${subject}`, subject, news: newsId } satisfies SeenDoc, seenOf(user.id));
}

/** The first entry of a change's history that could be news to this person: after what they have seen, and after their own last act. */
const unseenFrom = (cr: ChangeRequest, me: string, seen: Seen) =>
  (cr.timeline ?? []).reduce((n, e, i) => (e.actorId === me ? Math.max(n, i + 1) : n), seen.get(cr.id)?.entries ?? 0);

/**
 * What happened on a change since this person last opened it or did something to it. Its author hears what others
 * said, and that it was merged or rejected. Someone who reviewed, commented or voted hears of comments after theirs.
 */
async function newsOn(cr: ChangeRequest, me: string, seen: Seen): Promise<WaitingItem['news']> {
  const mine = cr.authorId === me;
  if (!mine && !tookPart(cr, me)) return undefined;
  const { oldest, more } = newsFrom();
  type Event = ChangeRequest['timeline'][number];
  const rejected = (e: Event) => mine && e.type === 'status' && e.message.startsWith('rejected');
  // Once it is released, the release is the news (see findItems).
  // Their own approval may have merged it there and then, which they saw. A review period that ends later is news.
  const own = (cr.timeline ?? []).filter((e) => e.actorId === me).at(-1);
  const byOwnAct = (e: Event) => !!own && Date.parse(e.at) - Date.parse(own.at) < 60_000 && !(cr.timeline ?? []).some((x) => x.actorId && x.actorId !== me && x.at >= own.at);
  const merged = (e: Event) => mine && !byOwnAct(e) && cr.status === 'merged' && e.type === 'status' && e.message.startsWith('merged') && e.at >= more;
  const reply = (e: Event) => !!e.actorId && (mine ? e.type === 'review' || e.type === 'comment' : e.type === 'comment' && e.message.startsWith('commented') && e.at >= more);
  const from = unseenFrom(cr, me, seen);
  const fresh = (cr.timeline ?? []).map((e, i) => ({ ...e, i })).filter((e) => e.i >= from && e.at >= oldest && (rejected(e) || merged(e) || reply(e)));
  const last = fresh.at(-1);
  if (!last) return undefined;
  // Who and what, without the comment itself: this also goes into feeds.
  const replies = fresh.filter(reply);
  const said = replies.at(-1);
  const others = replies.length - 1;
  const who = said && `${(await getUser(said.actorId!))?.name ?? 'Someone'} ${said.message.split(':')[0]}${others > 0 ? `, and ${others} more` : ''}`;
  return { id: `${cr.id}:news:${last.i}`, text: [fresh.some(rejected) && 'It was rejected', fresh.some(merged) && 'It was merged', who].filter(Boolean).join('. '), at: last.at };
}

/** What was decided about someone's use case, as its author is told. In between, nothing is asked of them. */
const OUTCOME: Partial<Record<UseCase['status'], string>> = {
  accepted: 'It was accepted',
  deferred: 'It is in scope, but not for now',
  'out-of-scope': 'It is out of scope for this ontology',
  closed: 'It was closed',
};

/* ------------------------------------------------------------------------ */
/* One ontology                                                              */
/* ------------------------------------------------------------------------ */

const OPEN: ChangeRequest['status'][] = ['voting', 'review', 'needs-work', 'approved'];
const useCaseSubject = (u: UseCase) => `use case ${useCaseLabel(u)}${u.visibility === 'public' && u.sections.name ? `: ${u.sections.name}` : ''}`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** A reminder is due a day before the deadline, or in the last quarter of a shorter period. */
export const remindAt = (since: string, deadline: string) => {
  const end = Date.parse(deadline);
  return new Date(end - Math.min(DAY_MS, Math.max(0, end - Date.parse(since)) / 4)).toISOString();
};

interface Known {
  roles: Role[];
  /** Their own changes here, when they have no role: nobody else's need reading. */
  own?: ChangeRequest[];
  seen: Seen;
  /** Use cases they described, in any ontology. */
  described: UseCase[];
  /** Use cases waiting for triage, in any ontology, when they can triage in one. */
  untriaged: UseCase[];
}
const moderates = (roles: Role[], user: User) => !!user.isPlatformAdmin || roles.some((r) => r === 'editor' || r === 'steward' || r === 'owner');
const describedBy = (userId: string) => listWhere<UseCase>('useCases', 'authorId', userId);
const waitingForTriage = async (can: boolean) => (can ? await listWhere<UseCase>('useCases', 'status', 'triage') : []);

/** What needs this person in one ontology, the soonest to close first. */
export async function waitingIn(project: OntologyProject, user: User, known?: Known): Promise<WaitingItem[]> {
  if (!known) {
    const roles = await rolesFor(project.id, user.id);
    const [seen, described, untriaged] = await Promise.all([seenBy(user.id), describedBy(user.id), waitingForTriage(moderates(roles, user))]);
    known = { roles, seen, described, untriaged };
  }
  return (await itemsIn(project, user, known)).sort(bySoonest).map((x) => x.item);
}

interface Placed {
  item: WaitingItem;
  /** Time left on the ontology's own clock (clocks differ between ontologies in the demo). */
  left: number;
}
/** Nothing is asked of them: it is there to be read. */
const onlyNews = (x: Placed) => Number(x.item.id === x.item.news?.id);
/** What closes soonest, then the rest of what needs them, then news. */
const bySoonest = (a: Placed, b: Placed) => (a.left === b.left ? 0 : a.left - b.left) || onlyNews(a) - onlyNews(b) || b.item.since.localeCompare(a.item.since);

const itemsIn = (project: OntologyProject, user: User, known: Known): Promise<Placed[]> => onOntologyClock(project.id, () => findItems(project, user, known));

async function findItems(project: OntologyProject, user: User, { roles, own, seen, described, untriaged }: Known): Promise<Placed[]> {
  const now = clock.iso();
  const out: Placed[] = [];
  const add = (item: Omit<WaitingItem, 'ontologyId' | 'ontologyTitle' | 'remindedAt'>) => {
    const deadline = item.deadline && item.deadline > now ? item.deadline : undefined;
    const due = deadline && project.governance.automation.reminders ? remindAt(item.since, deadline) : undefined;
    out.push({
      item: {
        ...item,
        ontologyId: project.id,
        ontologyTitle: project.title,
        deadline,
        remindedAt: due && due <= now ? due : undefined,
      },
      left: deadline ? Date.parse(deadline) - Date.parse(now) : Infinity,
    });
  };

  const { more } = newsFrom();
  /** News with nothing to do about it, until they open the page it is about. */
  const tell = (kind: WaitingItem['kind'], subject: string, link: string, news: NonNullable<WaitingItem['news']>) => {
    if (news.at >= more && seen.get(news.id.split(':')[0])?.news !== news.id) add({ id: news.id, kind, action: 'Look at', subject, why: news.text, link, since: news.at, news });
  };

  const member = roles.length > 0 || !!user.isPlatformAdmin;
  // Nobody can act on what an archived ontology left unfinished.
  const changes = project.archivedAt ? [] : (own ?? (await listCRs(project.id)));
  const releases = member && !project.archivedAt ? await listReleases(project.id) : [];
  const mergesHeld = project.governance.automation.holdMergesDuringReleaseVote !== false && releases.some((r) => r.status === 'voting');
  // Only read when a change needs oversight's approval: whoever holds the role today.
  let members: Membership[] | undefined;

  for (const cr of changes) {
    const mine = cr.authorId === user.id;
    let news = await newsOn(cr, user.id, seen);
    if (!mine && !news && !OPEN.includes(cr.status)) continue;
    const base = { roles, me: user.id, isAdmin: user.isPlatformAdmin, mergesHeld };
    let action = askOf(cr, project.governance, base);
    let spokeBefore = false;
    // Whose approval counts here. A comment is all that can be asked of anyone else, unless they object.
    const { approverRoles } = effectiveRule(policyForChange(project.governance, cr), levelOf(cr), 'change');
    const approves = roles.some((r) => (approverRoles.length ? approverRoles : ['owner', 'steward', 'editor', 'reviewer']).includes(r));
    if (action && (cr.status === 'review' || cr.status === 'voting')) {
      const { counted, reviews, votes } = await roundState(cr);
      const says = (cr.status === 'review' ? reviews.filter((r) => r.decision !== 'comment' || !approves) : votes).filter((x) => x.userId === user.id && !x.withdrawnAt);
      const current = says.some((x) => sayIsCurrent(cr, x));
      spokeBefore = says.length > 0;
      if (policyForChange(project.governance, cr).odiPrivilege === 'final-say') members ??= await list<Membership>('memberships', project.id);
      const odi = new Set((members ?? []).filter((m) => m.roles.includes('odi')).map((m) => m.userId));
      action = askOf(cr, project.governance, { ...base, reviewed: current, voted: current, odiApproved: counted.some((r) => r.decision === 'approve' && !r.withdrawnAt && odi.has(r.userId)) });
    }
    const rule = effectiveRule(policyForChange(project.governance, cr), levelOf(cr), 'change');
    let deadline: string | undefined;
    if (cr.status === 'voting' && rule.vote) {
      deadline = addDays(cr.statusSince, rule.vote.durationDays);
      // Over, and about to be counted: nobody can vote any more.
      if (deadline <= now) action = undefined;
    }
    const reviewStarted = cr.reviewStartedAt ?? cr.statusSince;
    if (cr.status === 'review') deadline = addDays(reviewStarted, rule.reviewPeriodDays);
    if (!action && !news) continue;
    // Drafted from something this person may not see (now): as everywhere else, only its number and where it
    // stands. There is nothing for them to judge, so only an author whose change was sent back hears of it.
    const withheld = await crWithheld(cr, user);
    if (withheld) {
      if (action !== 'Revise' || !mine) continue;
      news = undefined;
    }
    const subject = `#${cr.number}: ${withheld ? WITHHELD_TITLE : cr.title}`;
    const link = `/o/${project.id}/changes/${cr.id}`;
    if (!action) {
      add({ id: news!.id, kind: 'change', action: 'Look at', subject, why: news!.text, link, since: news!.at, news });
      continue;
    }
    const why: Record<Ask, string> = {
      'Vote on': spokeBefore ? 'The edits changed since you voted' : 'The vote is open',
      Approve: cr.status === 'needs-work' ? 'Held until an editor approves exactly what it publishes' : cr.status === 'voting' ? 'It cannot pass until oversight approves it' : 'You can approve your own changes here',
      Review: spokeBefore ? 'The edits changed since your review' : 'It is open for review',
      Merge: 'Approved, and waiting for someone to merge it',
      Revise: mine ? 'It was sent back to you' : 'It was sent back for more work',
    };
    // A new round, new edits or a reopened stage is a new ask.
    const about = action === 'Vote on' ? `${cr.editsVersion ?? 1}:${cr.statusSince}` : cr.status === 'review' ? `${cr.round ?? 1}` : cr.statusSince;
    add({ id: `${cr.id}:${cr.status}:${action === 'Vote on' ? 'vote' : 'act'}:${about}`, kind: 'change', action, subject, why: why[action], link, since: cr.status === 'review' ? reviewStarted : cr.statusSince, deadline, news });
  }

  // A release tells the author once about everything of theirs in it. Numbers only, so nothing withheld is named.
  const shipped = new Map<string, { version: string; at: string; numbers: number[] }>();
  for (const cr of changes) {
    if (cr.authorId !== user.id || cr.status !== 'released' || !cr.releaseId) continue;
    const i = (cr.timeline ?? []).findLastIndex((e) => e.type === 'released');
    if (i < 0 || i < unseenFrom(cr, user.id, seen)) continue;
    const { at, message } = cr.timeline[i];
    const r = shipped.get(cr.releaseId) ?? { version: message.replace('released in ', ''), at, numbers: [] };
    r.numbers.push(cr.number);
    shipped.set(cr.releaseId, r);
  }
  for (const [id, { version, at, numbers }] of shipped) {
    const named = numbers.sort((a, b) => a - b).slice(0, 3).map((n) => `#${n}`).join(', ');
    const text = `It was published, with your change${numbers.length > 1 ? 's' : ''} ${named}${numbers.length > 3 ? ` and ${numbers.length - 3} more` : ''} in it`;
    tell('release', `release v${version}`, `/o/${project.id}/releases/${id}`, { id: `${id}:published`, text, at });
  }

  // Problems people reported: nobody hears of one unless someone who can edit takes it up.
  if (!project.archivedAt && roles.some((r) => r === 'editor' || r === 'steward' || r === 'owner')) {
    const reports = await listPublicReports(project.id);
    if (reports.length)
      // Its text is a stranger's, so it is read on the page, never here: this also goes into feeds.
      add({
        id: `${project.id}:reports:${reports[0].id}`,
        kind: 'report',
        action: 'Look at',
        subject: reports.length === 1 ? `a problem reported with “${reports[0].termName}”` : `${reports.length} reported problems`,
        why: `Sent from the public page. Open ${reports.length === 1 ? 'it' : 'each one'} for the group to discuss, or dismiss it`,
        link: `/o/${project.id}/changes`,
        since: reports[0].createdAt,
      });
    for (const cr of changes) {
      if (cr.status !== 'draft' || (cr.origin.type !== 'bug-report' && cr.origin.type !== 'public-report') || (await crWithheld(cr, user))) continue;
      add({ id: `${cr.id}:reported`, kind: 'change', action: 'Look at', subject: `#${cr.number}: ${cr.title}`, why: 'Someone reported this problem. It needs an editor to propose a fix or close it', link: `/o/${project.id}/changes/${cr.id}`, since: cr.createdAt });
    }
  }

  const canPublish = !!user.isPlatformAdmin || roles.some((r) => r === 'steward' || r === 'owner');
  for (const r of releases) {
    if (r.status !== 'draft' && r.status !== 'voting') continue;
    const pending = changes.filter((c) => c.status === 'merged' && !c.releaseId);
    const upToDate = r.changeRequestIds.length === pending.length && pending.every((c) => r.changeRequestIds.includes(c.id));
    const link = `/o/${project.id}/releases/${r.id}`;
    if (r.status === 'draft') {
      if (!canPublish || (!pending.length && !project.startedFromFile)) continue;
      // More may have merged since it was drafted, which can change its number. If only the reasoner can say, leave it out.
      const version = upToDate ? r.version : r.notesBy ? undefined : await versionIfKnown(project, pending);
      const subject = `draft release${version ? ` v${version}` : ''} (${pending.length ? plural(pending.length, 'change') : 'as imported'})`;
      add({ id: `${r.id}:draft`, kind: 'release', action: 'Review', subject, why: upToDate && releaseVote(project.governance, r.level) ? 'The policy now asks for a vote on it, so it needs redrafting' : 'It is ready to publish', link, since: r.statusSince });
      continue;
    }
    // No vote counts once the merged changes differ from the ones voted on.
    if (upToDate) await releaseAsk(r, link);
  }

  // The latest one was turned down, vetoed or ran out of time, and nothing has replaced it.
  if (canPublish && releases[0]?.status === 'rejected')
    tell('release', `release v${releases[0].version}`, `/o/${project.id}/releases/${releases[0].id}`, { id: `${releases[0].id}:rejected`, text: 'It was not approved, so it was not published', at: releases[0].statusSince });

  if (!project.archivedAt) {
    if (moderates(roles, user)) {
      // What canSee() allows someone with one of these roles: nothing private or withdrawn. A title goes into feeds
      // too, so a use case shared only with the group is named by its number.
      const triage = untriaged.filter((u) => u.ontologyId === project.id && u.visibility !== 'private' && !u.withdrawnAt).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      if (triage.length) {
        const [latest] = triage;
        const one = triage.length === 1;
        add({
          // One ask however many wait: another one makes it new.
          id: `${latest.id}:triage`,
          kind: 'use-case',
          action: 'Decide on',
          subject: one ? useCaseSubject(latest) : `${triage.length} use cases`,
          why: `An editor or steward says whether this ontology should support ${one ? 'it' : 'them'}`,
          link: `/o/${project.id}/use-cases${one ? `/${latest.id}` : ''}`,
          since: latest.updatedAt,
        });
      }
      const [report, ...older] = await listPublicReports(project.id);
      if (report)
        add({
          id: `${report.id}:report`,
          kind: 'report',
          action: 'Check',
          subject: older.length ? `${older.length + 1} problems reported from the public page` : 'a problem reported from the public page',
          why: `Open ${older.length ? 'each one' : 'it'} as a bug report, or dismiss it`,
          link: `/o/${project.id}/changes`,
          // Reports are dated in real time.
          since: new Date(Date.parse(report.createdAt) + ontologyOffset(project.id)).toISOString(),
        });
    }
    for (const u of described) {
      const text = OUTCOME[u.status];
      // An anonymous one is left out: this list also goes into a feed others may read, which would say whose it is.
      if (u.anonymous || u.ontologyId !== project.id || !text || !u.resolution || u.resolution.by === user.id || u.withdrawnAt) continue;
      const { at, releaseId, version } = u.resolution;
      tell('use-case', useCaseSubject(u), `/o/${project.id}/use-cases/${u.id}`, { id: `${u.id}:${u.status}:${at}`, text: releaseId && version ? `${text}: v${version} covers it` : text, at });
    }
  }

  // With no record yet, the versions are read from the ontology's files: one that can't be read must not cost
  // the person their whole list.
  const unrecorded = (err: unknown) => {
    if (project.publishedWithApproval) throw err;
    return undefined;
  };
  // Its public pages stay closed until someone who can publish approves what each held version says.
  const hold = canPublish && !project.archivedAt ? await holdOf(project).catch(unrecorded) : undefined;
  if (hold?.versions.length) {
    const [version] = hold.versions;
    const one = hold.versions.length === 1;
    add({
      // One ask however many are held: approving some leaves it as it was, and another version being held makes it new.
      id: `${project.id}:held:${hold.versions.length + (hold.approved?.length ?? 0)}`,
      kind: 'publication',
      action: 'Approve',
      subject: one ? `what ${version === 'draft' ? 'the working draft' : `v${version}`} publishes` : `what ${hold.versions.length} versions publish`,
      why: `${one ? 'It is' : 'They are'} not public until an owner or steward approves exactly what ${one ? 'it publishes' : 'each one publishes'}`,
      link: `/o/${project.id}/governance`,
      // Until the hold is written down, it has no date of its own.
      since: project.publishedWithApproval ? (hold.addedAt ?? hold.since) : project.createdAt,
    });
  }

  const transfer = roles.length ? await transferForViewer(project.id, user) : null;
  if (transfer && ((transfer.canVote && !transfer.myVote) || transfer.canDecide))
    add({
      id: `${transfer.id}:ownership`,
      kind: 'ownership',
      action: transfer.canVote ? 'Vote on' : 'Decide',
      subject: `making ${transfer.to.name} an owner`,
      why: transfer.canVote ? `${transfer.from.name} proposed it, and members decide` : `${transfer.from.name} proposed it, and it needs oversight’s approval`,
      link: `/o/${project.id}/governance`,
      since: transfer.at,
      deadline: transfer.closesAt,
    });
  if (transfer?.decidedAt && (transfer.status === 'declined' || transfer.status === 'expired') && roles.includes('owner'))
    tell('ownership', `making ${transfer.to.name} an owner`, `/o/${project.id}/governance`, { id: `${transfer.id}:ended`, text: `It did not go ahead: ${transfer.reason ?? transfer.status}`, at: transfer.decidedAt });
  return out;

  async function releaseAsk(r: Release, link: string) {
    const g = await releaseGovernance(r);
    if (g.outcome === 'approved') {
      if (canPublish && !g.rule.autoMerge) add({ id: `${r.id}:passed:${r.statusSince}`, kind: 'release', action: 'Publish', subject: `release v${r.version}`, why: 'The vote passed', link, since: r.statusSince });
      return;
    }
    if (g.outcome !== 'voting' && g.outcome !== 'review') return;
    // Oversight with the final say is asked too: a major release can't pass without its yes.
    if (!canVoteOnRelease(project.governance, r.level, g.rule, roles)) return;
    const deadline = g.vote?.closesAt ?? g.reviewPeriodEndsAt;
    const oversight = oversightMustApprove(project.governance, r.level) && roles.includes('odi');
    // A call for consensus that has ended waits only for oversight, for as long as that takes, even if they abstained.
    const late = deadline <= now;
    if (late && (g.vote || !oversight)) return;
    if (!late && (await list<Vote>('votes', r.id)).some((v) => v.userId === user.id && !v.withdrawnAt)) return;
    const silence = !g.vote && voteOnlyIfOpposed(g.rule, r.level);
    const why = oversight ? 'It needs oversight’s approval' : silence ? 'It is published unless someone objects' : 'The vote is open';
    add({ id: `${r.id}:vote:${r.statusSince}`, kind: 'release', action: 'Vote on', subject: `release v${r.version}`, why, link, since: r.statusSince, deadline: late ? undefined : deadline });
  }
}

/* ------------------------------------------------------------------------ */
/* Every ontology                                                            */
/* ------------------------------------------------------------------------ */

const seenBy = async (userId: string): Promise<Seen> => new Map((await list<SeenDoc>('kv', seenOf(userId))).map((s) => [(s.changeRequestId ?? s.subject)!, s]));

export const rolesByOntology = async (userId: string) =>
  new Map((await listWhere<Membership>('memberships', 'userId', userId)).filter((m) => m.roles.length).map((m) => [m.ontologyId, m.roles]));

/** A list across ontologies is in real time, so a deadline on a fast-forwarded one says how long is really left. */
function inRealTime(item: WaitingItem): WaitingItem {
  const ahead = ontologyOffset(item.ontologyId);
  if (!ahead) return item;
  const at = (iso: string) => new Date(Date.parse(iso) - ahead).toISOString();
  return {
    ...item,
    since: at(item.since),
    deadline: item.deadline && at(item.deadline),
    remindedAt: item.remindedAt && at(item.remindedAt),
    news: item.news && { ...item.news, at: at(item.news.at) },
  };
}

/** What needs this person everywhere they hold a role, or have proposed a change or described a use case, the soonest to close first. */
export async function waitingFor(user: User): Promise<WaitingItem[]> {
  const [roles, authored, seen, described] = await Promise.all([rolesByOntology(user.id), listWhere<ChangeRequest>('changeRequests', 'authorId', user.id), seenBy(user.id), describedBy(user.id)]);
  const untriaged = await waitingForTriage([...roles.values()].some((r) => moderates(r, user)));
  const own = new Map<string, ChangeRequest[]>();
  for (const cr of authored) if (!roles.has(cr.ontologyId)) own.set(cr.ontologyId, [...(own.get(cr.ontologyId) ?? []), cr]);
  // Nothing of anyone else's is read where they only described a use case.
  for (const u of described) if (!roles.has(u.ontologyId) && !own.has(u.ontologyId)) own.set(u.ontologyId, []);
  const found = await Promise.all(
    [...roles.keys(), ...own.keys()].map(async (id) => {
      const project = await get<OntologyProject>('ontologies', id);
      return project ? itemsIn(project, user, { roles: roles.get(id) ?? [], own: own.get(id), seen, described, untriaged }) : [];
    }),
  );
  return found.flat().sort(bySoonest).map((x) => inRealTime(x.item));
}
