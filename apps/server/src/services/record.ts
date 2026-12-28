/**
 * Everything a group has made here, for it to keep: the ontology, its releases as published, and the record that
 * otherwise lives only in this server's database (its policy, members, use cases, changes and how each was decided).
 * One zip, so a group never depends on this server being up, or being here at all.
 *
 * It says no more than the person downloading it can already see, by the same projections the pages use
 * (crForViewer, canSee and present, meetingView, releaseForViewer, documentFor, readOntology's rules on held
 * versions). It is also made to be passed on, so what only its downloader can see (their own private and withdrawn
 * use cases) goes in a folder of its own, and nothing in the shared part says they wrote an anonymous one.
 */
import type { ActivityItem, ChangeRequest, ChangeRequestDetail, Meeting, OntologyProject, Release, ReleaseDetail, Role, UseCase, User } from '@concord/shared';
import { meetingDate, roleWord, tallyText, useCaseLabel, whyRejected } from '@concord/shared';
import { filterAsync, someAsync } from '../asyncList.js';
import { clock } from '../clock.js';
import { decisionOrder } from './governance.js';
import { get, HttpError, list } from '../db.js';
import { isHeld } from '../public/holds.js';
import { publishedReleases } from '../public/published.js';
import { releaseFilesToKeep } from '../public/routes.js';
import type { ZipEntry } from '../zip.js';
import { listAgentReports } from './agents.js';
import { detail, listCRs } from './changeRequests.js';
import { listForks } from './forks.js';
import { listInvites } from './invites.js';
import { withVote } from './callVotes.js';
import { listMeetings, meetingView } from './meetings.js';
import { members, rolesFor, stageOf } from './ontologies.js';
import { ontologyStore } from './ontologyStore.js';
import { listReleases, releaseDetail } from './releases.js';
import { documentFor, findDocument, listDocuments, renderMarkdown, stillPublishable } from './requirements.js';
import { allUseCases, canSee, crForViewer, crSources, presentToOthers, visibleActivity } from './useCases.js';
import { getUser } from './users.js';

/** Fields never written out, wherever they turn up: contact details, credentials, and where private copies are kept. */
const NEVER = new Set(['email', 'emails', 'hash', 'secret', 'token', 'claimToken', 'providers', 'webId', 'podUrl', 'transcriptUrl', 'avatarUrl', 'actorAvatarUrl', 'meetingUrl']);
const clean = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map(clean) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([k, v]) => v !== undefined && !NEVER.has(k)).map(([k, v]) => [k, clean(v)])) as T;
};
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** People with a role here may take the record: everyone else has the public pages. */
export async function requireRecordAccess(project: OntologyProject, user: User) {
  if (!user.isPlatformAdmin && !(await rolesFor(project.id, user.id)).length) throw new HttpError(403, 'Only people with a role in this ontology can download its record. Its releases are on its public page.');
}

const day = (iso?: string) => (iso ? iso.slice(0, 10) : '');
const quote = (text: string) => text.trim().split('\n').map((l) => `> ${l}`.trimEnd()).join('\n');
const inline = (text: string) => text.trim().replace(/\s*\n\s*/g, ' ');

/** The record as one viewer may pass it on. */
async function recordFor(project: OntologyProject, viewer: User) {
  const id = project.id;
  const roles = await rolesFor(id, viewer.id);
  const all = await allUseCases(id);
  const visible = await filterAsync(all, (u) => canSee(u, viewer));
  const shareable = visible.filter((u) => u.visibility !== 'private' && !u.withdrawnAt);
  const sharedIds = new Set(shareable.map((u) => u.id));
  /** Only the viewer sees these: they wrote them, and keep them private or withdrew them. */
  const own = visible.filter((u) => !sharedIds.has(u.id));
  const useCases = await Promise.all(
    shareable.map(async (u) => {
      const p = await presentToOthers(u, viewer);
      return { ...p, links: p.links?.filter((l) => l.type !== 'use-case' || sharedIds.has(l.id ?? '')) };
    }),
  );

  const crs = (await listCRs(id)).sort((a, b) => a.number - b.number);
  // A change drafted from a use case that is no longer shared is withheld from everyone but that use case's author:
  // withheld here too when the author is the one downloading.
  const withheld = new Set((await filterAsync(crs, async (c) => (await crSources(c)).some((s) => !sharedIds.has(s)))).map((c) => c.id));
  const changeRequests: ChangeRequestDetail[] = [];
  for (const c of crs) changeRequests.push(await crForViewer(await detail(c), withheld.has(c.id) ? undefined : viewer));

  const releases: ReleaseDetail[] = [];
  for (const r of (await listReleases(id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt)))
    releases.push(await releaseDetail(r, r.changeRequestIds.some((c) => withheld.has(c)) ? undefined : viewer));

  const documents = [];
  for (const d of await listDocuments(id, viewer)) {
    // A draft written from a use case that isn't public any more is written again when it is next opened; not here.
    const stored = await findDocument(id, d.version);
    if (stored && (stored.status === 'published' || (await stillPublishable(stored)))) documents.push(await documentFor(id, d.version, viewer));
  }

  const meetings = [];
  for (const m of await listMeetings(id)) {
    if (m.withdrawn || m.calendar?.approval === 'pending') continue;
    const v = await meetingView(m, viewer);
    // As the call's page shows it: a vote's note whose change request isn't shown any more is blanked (callVotes.ts).
    if (v) meetings.push(meetingToKeep(await withVote(v), sharedIds));
  }

  const anonymous = new Set(all.filter((u) => u.anonymous).map((u) => u.id));
  const activity = (await visibleActivity((await list<ActivityItem>('activity', id)).sort((a, b) => a.at.localeCompare(b.at)), viewer)).flatMap((a) => {
    const useCase = /\/use-cases\/([^/?#]+)/.exec(a.link ?? '')?.[1];
    const change = /\/changes\/([^/?#]+)/.exec(a.link ?? '')?.[1];
    // A link to the list of use cases ("new") names none.
    if ((useCase?.startsWith('uc_') && !sharedIds.has(useCase)) || (change && withheld.has(change))) return [];
    return [useCase && anonymous.has(useCase) ? { ...a, actorId: undefined, actorName: undefined } : a];
  });
  // As the activity page does: what happened to a call that is gone is for the people who run calls.
  const meetingIds = new Set(meetings.map((m) => m.id));
  const shownActivity = activity.filter((a) => {
    const meeting = /\/meetings\/(mtg_[\w-]+)/.exec(a.link ?? '')?.[1];
    if (a.type === 'meeting.deleted') return true;
    return a.type.startsWith('meeting.') || meeting ? !!meeting && meetingIds.has(meeting) : true;
  });

  const withheldNumbers = new Set(changeRequests.filter((c) => c.withheld).map((c) => c.number));
  const history = (await ontologyStore.log(project, 10_000)).map(({ sha, date, subject }) => {
    const n = Number(/^#(\d+)\b/.exec(subject)?.[1]);
    return { commit: sha, date, subject: withheldNumbers.has(n) ? `#${n} (withheld)` : subject };
  });

  const memberList = await Promise.all(
    (await members(id)).map(async (m) => {
      const u = await getUser(m.userId);
      return { userId: m.userId, name: u?.name ?? 'A former member', ...(u?.organisation ? { organisation: u.organisation } : {}), ...(u?.simulated ? { simulated: true } : {}), roles: m.roles, since: m.addedAt };
    }),
  );
  const mayInvite = viewer.isPlatformAdmin || roles.some((r) => r === 'owner' || r === 'steward');
  const invitations = mayInvite ? await listInvites(id, viewer) : undefined;
  const forks = (await listForks(id)).filter((f) => f.status !== 'closed');

  const record: Record<string, unknown> = clean({
    ontology: {
      id, slug: project.slug, title: project.title, description: project.description, domain: project.domain, prefix: project.prefix, namespace: project.namespace,
      ontologyIRI: project.ontologyIRI, stage: stageOf(project), archivedAt: project.archivedAt, currentVersion: project.currentVersion, importedVersion: project.importedVersion, ownerIds: project.ownerIds, createdAt: project.createdAt, updatedAt: project.updatedAt,
    },
    policy: project.governance,
    members: memberList,
    'use-cases': useCases,
    'change-requests': changeRequests,
    releases,
    'requirement-documents': documents,
    ...(meetings.length ? { calls: meetings } : {}),
    'agent-reports': await listAgentReports(id),
    ...(forks.length ? { forks: forks.map(({ id: fid, slug, title, purpose, ownerId, status, baseVersion, baseCommit, head, changeRequestIds, createdAt, updatedAt }) => ({ id: fid, slug, title, purpose, ownerId, status, baseVersion, baseCommit, head, changeRequestIds, createdAt, updatedAt })) } : {}),
    ...(invitations ? { invitations } : {}),
    activity: shownActivity,
    history,
  });
  // The records name people by id: who each one is, for everyone named and nobody else.
  const ids = new Set(JSON.stringify(record).match(/\busr_[\w-]+/g) ?? []);
  const people = new Map<string, string>();
  for (const u of [...ids].sort()) people.set(u, (await getUser(u))?.name ?? 'A former member');
  record.people = Object.fromEntries(people);
  return { record, people, own, changeRequests, releases, documents, forks, useCases, meetings };
}

/** A call as its audience sees it, without how its bot was run or how to join it. */
function meetingToKeep(m: Meeting, sharedIds: Set<string>) {
  return {
    id: m.id, title: m.title, source: m.source, status: m.status, createdAt: m.createdAt, createdBy: m.createdBy, heldOn: m.heldOn ?? m.calendar?.start.slice(0, 10), linesRemoved: m.linesRemoved,
    transcript: m.transcript, analysis: m.analysis,
    prompts: m.facilitatorPrompts.map((p) => ({ at: p.at, text: p.text })),
    useCases: m.useCases?.filter((u) => sharedIds.has(u.id)),
  };
}

const LEVELS: Record<string, string> = { patch: 'a patch', minor: 'a minor change', major: 'a breaking change' };
const STATUS: Partial<Record<ChangeRequest['status'], string>> = { review: 'in review', voting: 'being voted on', 'needs-work': 'needs work', approved: 'approved, waiting to be merged', merged: 'merged, waiting for a release' };
const DECISIONS: Record<string, string> = { approve: 'approved', 'request-changes': 'asked for changes', object: 'objected', comment: 'commented' };

/** What was decided, by whom and why, to read rather than to load. */
export function decisionsMarkdown(project: OntologyProject, r: { changeRequests: ChangeRequestDetail[]; releases: ReleaseDetail[]; people: Map<string, string>; meetings?: ReturnType<typeof meetingToKeep>[] }, asOf: string): string {
  const who = (id?: string) => (id ? (r.people.get(id) ?? 'someone') : 'someone');
  const names = (ids: string[]) => new Intl.ListFormat('en-GB').format(ids.map(who));
  const tally = (votes: { userId: string; choice: string; at: string; seq?: number; withdrawnAt?: string }[]) => {
    const latest = new Map([...votes].sort(decisionOrder).filter((v) => !v.withdrawnAt).map((v) => [v.userId, v.choice]));
    const n = (c: string) => [...latest.values()].filter((x) => x === c).length;
    return latest.size ? `${n('yes')} for, ${n('no')} against, ${n('abstain')} abstained` : undefined;
  };
  /** Why something was rejected, from the record kept then. What today's rules would say is no reason for an older decision. */
  const whyNot = (x: Pick<ReleaseDetail, 'governance'> & { approvalSource?: ReleaseDetail['approvalSource']; timeline?: ChangeRequest['timeline'] }) => {
    if (x.approvalSource === 'recorded') return `- Why: ${x.governance.vetoedBy.length ? `vetoed by ${names(x.governance.vetoedBy)}, for the reason below.` : whyRejected(x.governance).join(' ') || 'the vote did not pass.'}`;
    if (x.timeline?.some((e) => e.type === 'status' && e.message.startsWith('rejected') && e.message.includes('vetoed'))) return '- Why: vetoed, for the reason below.';
    return '- Why: not recorded. It was decided before Concord kept the reason.';
  };
  const out = [`# ${project.title}: what was decided`, `As of ${day(asOf)}, under the policy “${project.governance.name}”.`];

  out.push('## Releases');
  if (!r.releases.length) out.push('None yet.');
  for (const rel of [...r.releases].reverse()) {
    out.push(`### ${rel.version}`);
    const votes = tally(rel.votes.filter((v) => !v.veto));
    const lines = [`- ${rel.status === 'published' ? `Published ${day(rel.publishedAt)}` : rel.status === 'rejected' ? `Rejected ${day(rel.statusSince)}` : rel.status === 'voting' ? 'Being voted on' : 'Draft'}, ${rel.level === 'major' ? 'a breaking release' : `a ${rel.level} release`}`];
    if (votes) lines.push(`- Votes: ${votes}`);
    if (rel.status === 'rejected') lines.push(whyNot(rel));
    if (rel.changeRequests.length) lines.push(`- Changes: ${rel.changeRequests.map((c) => `#${c.number}`).join(', ')}`);
    out.push(lines.join('\n'));
    for (const v of rel.votes) if (v.comment) out.push(`${who(v.userId)} ${v.veto ? 'vetoed it' : `voted ${v.choice}`}, ${day(v.at)}${v.veto && v.withdrawnAt ? ` (lifted ${day(v.withdrawnAt)})` : ''}:\n\n${quote(v.comment)}`);
  }

  const decided = (r.meetings ?? []).filter((m) => m.analysis?.decisions.length);
  if (decided.length) {
    out.push('## Meetings', 'Decisions as Concord picked them out of each transcript or set of minutes.');
    for (const m of decided) {
      const when = meetingDate({ ...m, calendar: undefined });
      out.push(`### ${inline(m.title)}`, `${when.uploaded ? 'Uploaded' : 'Held'} ${day(when.at)}.`, m.analysis!.decisions.map((d) => `- ${inline(d)}`).join('\n'));
    }
  }

  out.push('## Changes');
  if (!r.changeRequests.length) out.push('None yet.');
  for (const c of [...r.changeRequests].reverse()) {
    out.push(`### #${c.number} ${inline(c.title)}`);
    const lines = [`- ${(c.closedWith ? 'closed with an answer' : STATUS[c.status] ?? c.status).replace(/^./, (x) => x.toUpperCase())} since ${day(c.statusSince)}`];
    if (!c.withheld) {
      lines.push(`- Proposed by ${who(c.authorId)}, ${day(c.createdAt)}${c.classification ? `, as ${LEVELS[c.classification.level] ?? c.classification.level}` : ''}`);
      const approvers = c.approvedAs?.approvers?.map((a) => `${a.name ?? who(a.userId)}${a.autopilot ? ' (by autopilot)' : ''}`);
      if (approvers?.length) lines.push(`- Approved by ${new Intl.ListFormat('en-GB').format(approvers)}`);
      else if (c.governance?.approvedBy.length) lines.push(`- Approved by ${names(c.governance.approvedBy)}`);
      // The tally kept with the decision says which votes counted; the votes themselves are below.
      const votes = c.approvalSource === 'recorded' ? tallyText(c.governance) : tally(c.votes);
      if (votes) lines.push(`- Votes: ${votes}`);
      if (c.status === 'rejected') lines.push(whyNot(c));
      const release = r.releases.find((x) => x.id === c.releaseId);
      if (release) lines.push(`- Released in ${release.version}`);
    }
    out.push(lines.join('\n'));
    if (c.withheld) {
      out.push('Its details are withheld: it was drafted from a use case that is not shared.');
      continue;
    }
    if (c.description.trim()) out.push(`Why:\n\n${quote(c.description)}`);
    if (c.closedWith) out.push(`${who(c.closedWith.by)} answered, ${day(c.closedWith.at)}:\n\n${quote(c.closedWith.answer)}`);
    if (c.kgcl?.length) out.push(`What it changes:\n\n${c.kgcl.map((k) => `- \`${inline(k)}\``).join('\n')}`);
    const said = [
      ...c.reviews.map((x) => ({ at: x.at, text: `${who(x.userId)} ${DECISIONS[x.decision]}${x.autopilot ? ' (by autopilot)' : ''}${x.withdrawnAt ? ' (withdrawn since)' : ''}, ${day(x.at)}`, comment: x.comment })),
      ...c.votes.map((x) => ({ at: x.at, text: `${who(x.userId)} voted ${x.choice}${x.autopilot ? ' (by autopilot)' : ''}${x.withdrawnAt ? ' (withdrawn since)' : ''}, ${day(x.at)}`, comment: x.comment })),
    ].sort((a, b) => a.at.localeCompare(b.at));
    for (const s of said) out.push(s.comment?.trim() ? `${s.text}:\n\n${quote(s.comment)}` : `${s.text}.`);
  }
  return `${out.join('\n\n')}\n`;
}

const RECORD_FILES: Record<string, string> = {
  ontology: 'its title, addresses and stage',
  policy: 'the governance policy in force',
  members: 'who is in the group, and their roles',
  'use-cases': 'use cases shared with the group or the public',
  'change-requests': 'every change request: its edits, checks, reviews, votes, timeline and approvals',
  releases: 'every release: its notes, votes and approval',
  'requirement-documents': 'the use cases and requirements document of each version',
  calls: 'working group calls, with their transcripts and analysis',
  'agent-reports': 'gaps that coding agents reported',
  forks: 'development forks that are still open',
  invitations: 'invitation links made, and who used them (never the links themselves)',
  activity: 'the activity feed, oldest first',
  history: 'each commit to the working draft, newest first',
  people: 'the name behind each person’s id in the other files',
};

/** The files of the record's zip. Everything the database holds is read before the first is given; releases as their turn comes. */
export async function recordEntries(project: OntologyProject, viewer: User): Promise<AsyncGenerator<ZipEntry>> {
  await requireRecordAccess(project, viewer);
  const r = await recordFor(project, viewer);
  const draft = await ontologyStore.readWorkingText(project);
  const releases: Release[] = await publishedReleases(project.id);
  const versions = new Set(await ontologyStore.versions(project));
  const kept = releases.filter((x) => versions.has(x.version));
  const held = await filterAsync(['draft', ...kept.map((x) => x.version)], (v) => isHeld(project, v));
  const asOf = clock.iso();
  const roles = await rolesFor(project.id, viewer.id);
  const ownFiles = r.own.length > 0;

  const readme = [
    `# ${project.title}: a copy to keep`,
    project.description.trim(),
    `Downloaded from Concord on ${day(asOf)} by ${viewer.name} (${roles.length ? roles.map((x: Role) => roleWord(x)).join(', ') : 'administrator'}). It holds what they could see then. Someone with other roles may get more or less.`,
    '## What is here',
    [
      `- \`ontology.ttl\`: the working draft, in Turtle. Its address is <${project.ontologyIRI}>.`,
      kept.length ? `- \`releases/<version>/\`: each published version (${kept.map((x) => x.version).join(', ')}), in every format, with its notes, page and examples.` : '- No releases yet.',
      ...(r.forks.length ? ['- `forks/`: the ontology as each open development fork has it.'] : []),
      '- `decisions.md`: what was decided, by whom and why, to read.',
      ...(r.documents.length ? ['- `requirements/`: the use cases and requirements document of each version, to read.'] : []),
      '- `record/`: the same record as data (JSON):',
      ...Object.entries(RECORD_FILES).filter(([k]) => k in r.record).map(([k, what]) => `  - \`${k}.json\`: ${what}.`),
      ...(ownFiles ? ['- `only-you/`: your own private and withdrawn use cases.'] : []),
    ].join('\n'),
    '## Before you pass it on',
    [
      ...(ownFiles ? ['- Remove the `only-you/` folder. Nobody else can see what is in it.'] : []),
      '- `record/` includes group-only use cases, and people’s names, comments and votes.',
      ...(held.length ? [`- Not public yet, waiting for a steward’s approval: ${held.map((v) => (v === 'draft' ? 'the working draft' : v)).join(', ')}.`] : []),
      '- Use cases their authors withdrew are not here, nor is anything drafted from them. If someone withdraws one later, please remove it from copies too.',
    ].join('\n'),
    '## What is not here',
    '- Email addresses, sign-ins, invitation links, connected apps and their tokens.\n- Interview conversations: each belongs to the person interviewed.\n- Reports from the public, which owners and stewards read in Concord.\n- The git repository. `record/history.json` lists its commits, but older ones can hold use cases that were withdrawn since.',
    '## Using it without Concord',
    'The ontology and every release are complete files that any RDF or OWL tool opens. To start again on another Concord, create a new ontology from `ontology.ttl`. The record can be read, but not loaded back in.',
  ].join('\n\n');

  return (async function* () {
    yield { name: 'README.md', body: `${readme}\n` };
    yield { name: 'ontology.ttl', body: draft };
    yield { name: 'decisions.md', body: decisionsMarkdown(project, r, asOf) };
    for (const [name, value] of Object.entries(r.record)) yield { name: `record/${name}.json`, body: json(value) };
    for (const d of r.documents) yield { name: `requirements/${d.version}.md`, body: renderMarkdown(d) };
    if (ownFiles) yield { name: 'only-you/use-cases.json', body: json(clean(r.own.map(({ autoDraft: _a, demoSeed: _d, ...u }: UseCase) => ({ label: useCaseLabel(u), ...u })))) };
    for (const f of r.forks) yield { name: `forks/${f.slug}.ttl`, body: await ontologyStore.readAt(project, f.head) };
    for (const release of kept) {
      const files = await releaseFilesToKeep(project, release);
      for (const [name, body] of Object.entries(files)) yield { name: `releases/${release.version}/${name}`, body };
    }
  })();
}
