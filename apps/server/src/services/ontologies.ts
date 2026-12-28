import type { LicenseStatus } from '@concord/core/licence';
import { applyImportRules, LICENSE_STATUS_TEXT, importOntology, ImportOntologyError, isSafeNamespace, OntologyGraph, setMetadata, setProfile, STANDARD_PREFIXES, validate, type CompetencyQuestion, type OntologyGraph as Graph } from '@concord/core';
import type { ValidationReport } from '@concord/core/types';
import { fairContext } from './fairResolution.js';
import type {
  ChangeRequest,
  ActivityItem,
  GovernancePolicy,
  GovernanceTemplateId,
  Membership,
  OntologyProject,
  OntologySummary,
  Release,
  Role,
  UseCase,
  User,
} from '@concord/shared';
import { ROLE_INFO, roleWord, sameChangeRules, shownStatus, voteRulesOf } from '@concord/shared';
import { clock, nowFor, ontologyOffset } from '../clock.js';
import { config } from '../config.js';
import { transaction, get, HttpError, list, mustGet, put, remove } from '../db.js';
import { newId, slugify } from '../ids.js';
import { GOVERNANCE_TEMPLATES, template } from './governance.js';
import { checkW3idName } from './w3id.js';
import { policyChange } from './policyChange.js';
import { ontologyStore } from './ontologyStore.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getUser, logActivity, memberProfile } from './users.js';
import { reasonInWorker } from '../reasoner/pool.js';
import { filterAsync } from '../asyncList.js';
import { closureFingerprint, hostedImportClosure } from './importClosure.js';

export const getProject = async (id: string) => await mustGet<OntologyProject>('ontologies', id);
export const findProject = async (idOrSlug: string) =>
  await get<OntologyProject>('ontologies', idOrSlug) ?? (await list<OntologyProject>('ontologies')).find((o) => o.slug === idOrSlug);
export const mustFindProject = async (idOrSlug: string) => {
  const p = await findProject(idOrSlug);
  if (!p) throw new HttpError(404, `Ontology ${idOrSlug} not found`);
  return p;
};

export const members = async (ontologyId: string) => await list<Membership>('memberships', ontologyId);
export const rolesFor = async (ontologyId: string, userId: string | undefined): Promise<Role[]> =>
  userId ? ((await get<Membership>('memberships', `${ontologyId}:${userId}`))?.roles ?? []) : [];

const GROUP_ROLES: Role[] = ['owner', 'steward', 'editor', 'reviewer', 'member', 'odi'];
/** Working group members: anyone with a role beyond contributor or agent. */
export const isGroupMember = async (ontologyId: string, user?: User) => !!user && (user.isPlatformAdmin || (await rolesFor(ontologyId, user.id)).some((r) => GROUP_ROLES.includes(r)));

export async function setRoles(ontologyId: string, userId: string, roles: Role[]): Promise<Membership> { return transaction(async () => {
  const id = `${ontologyId}:${userId}`;
  const existing = await get<Membership & { id: string }>('memberships', id);
  const m = { id, ontologyId, userId, roles: [...new Set(roles)], addedAt: existing?.addedAt ?? clock.iso() };
  await put('memberships', m, ontologyId);
  if (roles.includes('owner') !== !!existing?.roles.includes('owner')) await syncOwners(ontologyId);
  return m;
}); }
/** Whether an owner signs in with an account of their own (Google, GitHub or Solid) rather than a demo one. The demo itself never counts: it is there to be played. */
export async function hasRealOwner(p: OntologyProject): Promise<boolean> {
  if (p.demo) return false;
  const owners = new Set([...p.ownerIds, ...(await members(p.id)).filter((m) => m.roles.includes('owner')).map((m) => m.userId)]);
  for (const id of owners) if ((await getUser(id))?.providers?.some((x) => x.provider !== 'demo')) return true;
  return false;
}
/**
 * Anyone trying the demo can act as a simulated member, so a group run by a real person can't give one a role:
 * whoever picked that persona could review and vote. Roles one already holds can still be taken away.
 */
export async function refuseSimulatedMember(p: OntologyProject, user: User, roles: Role[]) {
  if (!user.simulated || !(await hasRealOwner(p))) return;
  const held = await rolesFor(p.id, user.id);
  if (roles.some((r) => !held.includes(r))) throw new HttpError(403, `${user.name} is a simulated member, which anyone trying the demo can act as. Invite people to this group instead.`);
}
/**
 * Taking part (proposing a change, describing a use case) makes someone without a role a contributor. A simulated
 * member can't take part in a real person's group, for the same reason they can't be given a role in it.
 */
export async function ensureContributor(p: OntologyProject, user: User): Promise<void> {
  await refuseArchived(p.id);
  if ((await rolesFor(p.id, user.id)).length) return;
  await mayTakePart(p, user);
  await setRoles(p.id, user.id, ['contributor']);
}
/** Agents, meetings and public forms propose things without going through the API's own check (services/archive.ts). */
export async function refuseArchived(ontologyId: string) {
  const p = await get<OntologyProject>('ontologies', ontologyId);
  if (p?.archivedAt) throw new HttpError(409, `${p.title} is archived, so it takes nothing new. An owner can restore it under Governance.`);
}
export async function mayTakePart(p: OntologyProject, user: User): Promise<void> {
  if (user.simulated && (await hasRealOwner(p))) throw new HttpError(403, `You are acting as ${user.name}, a simulated member, so you can’t take part in this group: real people run it. Sign in as yourself to contribute.`);
}
/** Takes someone out of a group, whoever they are: services/ownership.ts checks who may, and keeps the last owner. */
export async function removeMember(ontologyId: string, userId: string) { return transaction(async () => {
  await remove('memberships', `${ontologyId}:${userId}`);
  await syncOwners(ontologyId);
}); }

/**
 * `ownerIds` lists exactly the members who hold the 'owner' role, which is what every permission check reads. They
 * used to be written separately, so removing an owner left them named here. With no owner at all (which only data
 * from before the last owner was protected can have) the names are left as they were.
 */
async function ownersOf(ontologyId: string, named: string[] = []): Promise<string[]> {
  const holders = (await members(ontologyId)).filter((m) => m.roles.includes('owner')).map((m) => m.userId);
  return holders.length ? [...named.filter((id) => holders.includes(id)), ...holders.filter((id) => !named.includes(id))] : named;
}
async function syncOwners(ontologyId: string) {
  const p = await get<OntologyProject>('ontologies', ontologyId);
  if (!p) return;
  const ownerIds = await ownersOf(ontologyId, p.ownerIds);
  if (!isDeepStrictEqual(ownerIds, p.ownerIds)) await put('ontologies', { ...p, ownerIds });
  await retireSimulatedMembers(ontologyId);
}

/**
 * Takes simulated members out of a group once a real person owns it. It could have been a demo account's until now,
 * and whoever picks one of those personas next would go on reviewing, voting and merging in it. What they said stays
 * on the record, as withdrawn. Returns how many left.
 */
export async function retireSimulatedMembers(ontologyId: string): Promise<number> { return transaction(async () => {
  const p = await get<OntologyProject>('ontologies', ontologyId);
  if (!p || p.demo) return 0;
  const people = await Promise.all((await members(ontologyId)).map(async (m) => ({ m, user: await getUser(m.userId) })));
  // Someone real must hold the role now. The names in `ownerIds` aren't enough here: in old data they can be out of
  // step with the roles, and this would take away the only member who can run the group.
  if (!people.some(({ m, user }) => m.roles.includes('owner') && user?.providers?.some((x) => x.provider !== 'demo'))) return 0;
  const gone = people.flatMap(({ user }) => (user?.simulated ? [user] : []));
  if (!gone.length) return 0;
  for (const u of gone) await remove('memberships', `${ontologyId}:${u.id}`);
  // An objection stands until whoever made it lifts it, and they no longer can: what they said on open changes is
  // withdrawn. The governance tick then moves on any change that was waiting for them.
  const at = nowFor(ontologyId).toISOString();
  for (const cr of await list<ChangeRequest>('changeRequests', ontologyId)) {
    if (['merged', 'released', 'rejected', 'withdrawn'].includes(cr.status)) continue;
    for (const c of ['reviews', 'votes'] as const)
      for (const x of await list<{ id: string; userId: string; withdrawnAt?: string }>(c, cr.id))
        if (!x.withdrawnAt && gone.some((u) => u.id === x.userId)) await put(c, { ...x, withdrawnAt: at }, cr.id);
  }
  await syncOwners(ontologyId);
  await logActivity({ ontologyId, type: 'member.left', message: `simulated members left, as a signed-in person now owns the group: ${gone.map((u) => u.name).join(', ')}`, link: `/o/${ontologyId}/governance#roles` });
  return gone.length;
}); }
/** The same for every group this person owns (their demo account has just become a real one), or for every group. */
export async function retireSimulatedMembersFor(user?: User): Promise<number> {
  let gone = 0;
  for (const p of await list<OntologyProject>('ontologies')) if (!user || p.ownerIds.includes(user.id)) gone += await retireSimulatedMembers(p.id);
  return gone;
}

export async function requireRole(ontologyId: string, user: User | undefined, roles: Role[], action: string) {
  if (!user) throw new HttpError(401, 'Sign in first');
  if (user.isPlatformAdmin) return;
  const have = await rolesFor(ontologyId, user.id);
  if (!have.some((r) => roles.includes(r))) throw new HttpError(403, `Only ${roles.map(roleWord).join(' / ')} can ${action}`);
}

/** An address without what makes no difference to whose it is: http or https, the case of its host, and the # or / at the end. */
function bareAddress(address = '') {
  const [, host = '', rest = address] = /^https?:\/\/([^/#?]+)(.*)$/is.exec(address) ?? [];
  return host.toLowerCase() + rest.replace(/[#/]+$/, '');
}
const PUBLISHED = new Set(Object.values(STANDARD_PREFIXES).map(bareAddress));

/** The namespace someone chose for an ontology started empty, checked as it will be stored: every term keeps it for good. */
function ownNamespace(typed: string): string {
  // Without a # or / at the end, a term's name would run on from the address: https://example.org/volShift.
  const namespace = /^https?:/i.test(typed) && !/[#/]$/.test(typed) ? `${typed}#` : typed;
  // Every page that lists ontologies writes this address, so one that can't be written would break them all.
  if (!/^(https?:\/\/|urn:)[^/#?]/i.test(namespace) || !isSafeNamespace(namespace)) throw new HttpError(400, 'The namespace must be a full address, such as https://example.org/vol#');
  if (/\?|#./.test(namespace)) throw new HttpError(400, 'The namespace can’t have a ? in it, or a # anywhere but the end.');
  if (PUBLISHED.has(bareAddress(namespace))) throw new HttpError(400, `${namespace} belongs to a published vocabulary. Choose an address of your own, and use its terms from there.`);
  // Addresses under Concord's own base are made from an ontology's short name, so typing one would let it take another's.
  if (`${bareAddress(namespace)}/`.startsWith(`${bareAddress(config.ontologyIriBase)}/`))
    throw new HttpError(400, `Addresses under ${config.ontologyIriBase} are made by Concord. Choose “A Concord address” to get one, or give an address of your own.`);
  return namespace;
}

export async function createProject(
  input: {
    title: string;
    description: string;
    prefix: string;
    namespace?: string;
    /** A w3id.org name of its own: its IRI is https://w3id.org/<name>, which its owners then ask w3id.org for. */
    w3idName?: string;
    domain?: string;
    governanceTemplate?: GovernanceTemplateId;
    /** List the owner as dct:creator, which is public on the ontology's page. Only when they ask. */
    creditCreator?: boolean;
    seedTurtle?: string;
    /** Start from this ontology file (Turtle or RDF/XML) instead of an empty one. */
    turtle?: string;
    /** Licence address for a `turtle` file that names none. */
    license?: string;
    /** For such a file, instead of a licence: it states none, or the person doesn't know what it is. */
    licenseStatus?: LicenseStatus;
    /** Start it as a profile: its rules about other vocabularies' classes hold only for data that follows it. */
    profile?: boolean;
    demo?: boolean;
    slug?: string;
  },
  owner: User,
): Promise<OntologyProject> {
  const slug = input.slug ?? await uniqueSlug(slugify(input.title));
  const prefix = input.prefix.replace(/[^A-Za-z0-9_-]/g, '').toLowerCase() || 'ex';
  let graph: Graph;
  let importedVersion: string | undefined;
  let importedVersionIRI: string | undefined;
  let retracts = false;
  let importNotes: string[] | undefined;
  if (input.turtle) {
    try {
      ({ graph, version: importedVersion, versionIRI: importedVersionIRI, retracts, notes: importNotes } = await importOntology(input.turtle, { title: input.title, description: input.description, prefix, namespace: input.namespace, license: input.license, licenseStatus: input.licenseStatus, profile: input.profile }));
      if (input.creditCreator === true && !graph.metadata().creators.length) setMetadata(graph, { creators: [owner.name] });
    } catch (err) {
      if (err instanceof ImportOntologyError) throw new HttpError(400, err.message);
      throw err;
    }
  } else if (input.seedTurtle) graph = await OntologyGraph.fromTurtle(input.seedTurtle);
  else {
    if (input.w3idName !== undefined && input.namespace !== undefined) throw new HttpError(400, 'Give a w3id.org name or an address of your own, not both');
    if (input.w3idName !== undefined) {
      const checked = await checkW3idName(input.w3idName);
      if (checked.state === 'invalid') throw new HttpError(400, checked.message);
      if (checked.state === 'taken') throw new HttpError(409, checked.message);
    }
    const namespace = input.w3idName !== undefined ? `https://w3id.org/${input.w3idName}#` : input.namespace === undefined ? undefined : ownNamespace(input.namespace);
    const iri = namespace ? namespace.replace(/[#/]$/, '') : `${config.ontologyIriBase}/${slug}`;
    graph = OntologyGraph.empty({
      iri,
      namespace: namespace ?? `${iri}#`,
      prefix,
      title: input.title,
      description: input.description,
      creators: input.creditCreator === true ? [owner.name] : [],
      license: 'https://creativecommons.org/licenses/by/4.0/',
    });
    if (input.profile) setProfile(graph, true);
  }
  if (!input.seedTurtle) {
    // Two ontologies on one server can't both answer for an address.
    // A stored one may have no address at all, which matches nothing.
    const same = (a?: string, b?: string) => !!a && bareAddress(a) === bareAddress(b);
    const clash = (await list<OntologyProject>('ontologies')).find((o) => same(o.ontologyIRI, graph.ontologyIRI) || same(o.namespace, graph.namespace));
    if (clash) throw new HttpError(409, `${clash.title} already uses this ontology’s address or namespace on Concord. Fork it, or propose changes to it, instead.`);
  }
  const now = clock.iso();
  // A file's own title, description and prefix win over what was typed, which only fills gaps: the listing says the same as the file.
  const own = input.turtle ? graph.metadata() : undefined;
  const title = own?.title ?? input.title;
  const description = own?.description ?? input.description;
  const project: OntologyProject = {
    id: newId('ont'),
    slug,
    title,
    description,
    namespace: graph.namespace,
    prefix: own?.preferredPrefix ?? prefix,
    ontologyIRI: graph.ontologyIRI,
    stage: input.seedTurtle || input.turtle ? 'drafting' : 'discovery',
    // Made under the approval rules: nothing it publishes predates them.
    publishedWithApproval: true,
    currentVersion: '0.0.0',
    // An imported file's version, where it says one: the first release follows on from it.
    seedVersionIRI: input.seedTurtle ? graph.metadata().versionIRI : importedVersionIRI,
    ...(importedVersion && { importedVersion }),
    ...(importedVersion && retracts && { importedAsProfile: true }),
    ...(input.turtle && { startedFromFile: true }),
    ...(importNotes?.length && { importNotes: importNotes.slice(0, 100) }),
    ownerIds: [owner.id],
    governance: template(input.governanceTemplate),
    createdAt: now,
    updatedAt: now,
    domain: input.domain,
    demo: input.demo,
    ...(input.w3idName !== undefined && !input.turtle && !input.seedTurtle && { w3id: { state: 'not-asked' as const } }),
  };
  const readme = `# ${title}\n\n${description}\n\n- Ontology IRI: <${graph.ontologyIRI}>\n- Namespace: \`${project.prefix}:\` <${graph.namespace}>\n${graph.metadata().license === 'https://creativecommons.org/licenses/by/4.0/' ? '- Licence: CC BY 4.0\n' : graph.metadata().licenseStatus ? `- Licence: ${LICENSE_STATUS_TEXT[graph.metadata().licenseStatus!]}\n` : ''}\nManaged with Concord. The working draft is \`ontology.ttl\`; released versions are in \`releases/<version>/\` and tagged \`v<version>\`.\n`;
  await ontologyStore.init(project, await graph.toTurtle(), readme);
  await put('ontologies', project);
  await setRoles(project.id, owner.id, ['owner', 'steward', 'editor', 'member']);
  await logActivity({ ontologyId: project.id, actorId: owner.id, type: 'ontology.created', message: `created the ontology ${project.title}`, link: `/o/${project.id}` });
  return project;
}

export const DEMO_SLUG = 'volunteering';
async function uniqueSlug(base: string) {
  // "fed" is taken by federation releases (/def/fed/...), and "alpha" by Concord's own tester vocabulary
  // (https://w3id.org/concord/alpha#), which shares the default IRI base. The demo's address is kept for it:
  // while a reset is under way nothing has it, and an ontology that took it would stop the demo being seeded again.
  const all = await list<OntologyProject>('ontologies');
  const taken = new Set(['fed', 'alpha', DEMO_SLUG, ...all.map((o) => o.slug)]);
  // The address made from it may be one that someone typed for another ontology.
  const addresses = new Set(all.flatMap((o) => [o.ontologyIRI, o.namespace?.replace(/[#/]$/, '')]));
  let s = base;
  for (let i = 2; taken.has(s) || addresses.has(`${config.ontologyIriBase}/${s}`); i++) s = `${base}-${i}`;
  return s;
}

export async function updateProject(p: OntologyProject): Promise<OntologyProject> { return transaction(async () => {
  p.updatedAt = clock.iso();
  // The caller may have read it before ownership changed: who owns it is always read from the roles.
  p.ownerIds = await ownersOf(p.id, p.ownerIds);
  return await put('ontologies', p);
}); }

/**
 * The independent-oversight template was called "ODI stewarded" (with an ODI-worded description) until 0.55.0, and
 * each ontology keeps a copy of its policy, so ontologies that picked it earlier still showed the old wording. This
 * gives them the template's current name and description; a policy someone customised keeps its own rules and gets
 * "Independent oversight (customised)". Returns how many changed.
 */
export const RETIRED_TEMPLATE_WORDING = {
  name: 'ODI stewarded',
  description: 'For standards the ODI stewards. The community works as in steward-led, and ODI oversight can veto any change and must approve major changes, releases and ownership transfers.',
} as const;

export async function retireTemplateWording(): Promise<number> {
  const current = template('odi-stewarded');
  const oldGroupName = 'Working group (W3C style)';
  // Those policies keep their 28-day Advisory Committee ballot (rules are never changed here), so they get the
  // 0.57.0 wording that describes it, not the current template's (0.61.0 moved releases into the Working Group).
  const w3cBallotWording = 'One of several ways to agree changes. This example uses W3C voting rules. Editors handle fixes. New terms pass if nobody objects. Breaking changes also need the Chair’s approval. The Chair can call a vote on objections. Minor and major releases go to a 28-day Advisory Committee vote.';
  const oldWording = "Follows the W3C Process. Editors make editorial fixes. New terms are accepted if nobody objects during a Call for Consensus. Breaking changes also need the Chair's sign-off. If someone objects, the Chair can call a vote. Versions with new or changed terms go to a 28-day Advisory Committee ballot before they are published.";
  const w3c = GOVERNANCE_TEMPLATES['w3c-process'];
  const reworded = (g: GovernancePolicy): Partial<Pick<GovernancePolicy, 'templateId' | 'name' | 'description'>> | undefined => {
    // Saved before 0.61.0, a W3C policy keeps its Advisory Committee ballot, so it no longer is the template the
    // Governance page would show as selected: it becomes a customised copy, with the wording that describes it.
    if (g.templateId === 'w3c-process' && !isDeepStrictEqual(g.releases, w3c.releases)) {
      return { templateId: 'custom', name: g.name === w3c.name ? `${w3c.name} (customised)` : g.name, description: g.description === oldWording ? w3cBallotWording : g.description };
    }
    // The W3C template's description now says it is one example among several.
    if ((g.templateId === 'w3c-process' || g.templateId === 'custom') && g.description === oldWording) return { description: w3cBallotWording };
    if ((g.templateId === 'working-group' || g.templateId === 'custom') && g.name.startsWith(oldGroupName)) {
      return { name: GOVERNANCE_TEMPLATES['working-group'].name + g.name.slice(oldGroupName.length), description: g.description };
    }
    if (g.templateId !== 'odi-stewarded' && g.templateId !== 'custom') return undefined;
    const name = g.name.startsWith(RETIRED_TEMPLATE_WORDING.name) ? current.name + g.name.slice(RETIRED_TEMPLATE_WORDING.name.length) : g.name;
    const description = g.description === RETIRED_TEMPLATE_WORDING.description ? current.description : g.description;
    return name === g.name && description === g.description ? undefined : { name, description };
  };
  let changed = 0;
  for (const o of await list<OntologyProject>('ontologies')) {
    if (!o.governance || !reworded(o.governance)) continue;
    // Re-read in the write's own transaction, so a policy edited meanwhile isn't undone. Not a user edit: updatedAt stays.
    const done = await transaction(async () => {
      const fresh = await get<OntologyProject>('ontologies', o.id);
      const next = fresh?.governance && reworded(fresh.governance);
      if (!fresh || !next) return false;
      await put('ontologies', { ...fresh, governance: { ...fresh.governance, ...next } });
      return true;
    });
    if (done) changed++;
  }
  return changed;
}

export async function setGovernance(p: OntologyProject, policy: GovernancePolicy, actor: User) { return transaction(async () => {
  await refuseArchived(p.id);
  const labels: GovernancePolicy['roleLabels'] = {};
  for (const role of Object.keys(ROLE_INFO) as Role[]) {
    const value = policy.roleLabels?.[role];
    const label = typeof value === 'string' ? value.trim() : '';
    if (label && label.length <= 40) labels[role] = label;
  }
  if (Object.keys(labels).length) policy.roleLabels = labels;
  else delete policy.roleLabels;
  // Customised policies can keep a template's sources, but cannot supply their own links.
  if (!Object.values(GOVERNANCE_TEMPLATES).some((t) => t.basedOn && isDeepStrictEqual(t.basedOn, policy.basedOn))) delete policy.basedOn;
  // When drafting from new use cases was last turned on: only use cases that became ready since then are drafted from,
  // so turning it off and on again doesn't draft from the ones that waited meanwhile (services/autoDraft.ts).
  const wasOn = !!p.governance?.automation?.autoDraftChanges;
  if (policy.automation?.autoDraftChanges) policy.automation.autoDraftChangesSince = wasOn ? p.governance.automation.autoDraftChangesSince : clock.iso();
  else if (policy.automation) delete policy.automation.autoDraftChangesSince;
  // Only the two switches, as booleans; both off is the same as none.
  const checks = { failOnUnresolved: policy.importChecks?.failOnUnresolved === true, failOnImportedUnsatisfiable: policy.importChecks?.failOnImportedUnsatisfiable === true };
  if (checks.failOnUnresolved || checks.failOnImportedUnsatisfiable) policy.importChecks = checks;
  else delete policy.importChecks;
  const before = p.governance;
  await tellOpenChanges(p.id, before, policy);
  p.governance = policy;
  await updateProject(p);
  await logActivity({ ontologyId: p.id, actorId: actor.id, type: 'governance.updated', message: policyChange(before, policy), link: `/o/${p.id}/governance` });
  return p;
}); }

/**
 * What a new policy means for the changes being decided, written in each one's history. A vote keeps the rules it
 * opened with; one opened before Concord kept them gets the policy it was running under until now. In the caller's
 * transaction, which holds the changes' lock (see the route), so no vote opens or closes meanwhile.
 */
async function tellOpenChanges(ontologyId: string, before: GovernancePolicy | undefined, after: GovernancePolicy) {
  if (!before) return;
  const same = sameChangeRules(before, after);
  for (const cr of await list<ChangeRequest>('changeRequests', ontologyId)) {
    const byVote = cr.status === 'voting' || (['approved', 'needs-work'].includes(cr.status) && cr.approvedFrom === 'voting' && !!cr.approvedAs);
    const kept = byVote && !cr.voteRules;
    if (kept) cr.voteRules = structuredClone(voteRulesOf(before));
    const tell = !same && (byVote || cr.status === 'review' || shownStatus(cr) === 'approved');
    if (tell)
      cr.timeline.push({
        at: clock.iso(),
        type: 'status',
        message: byVote ? `the group’s policy changed to “${after.name}”: this change keeps the rules its vote opened with` : `the group’s policy changed to “${after.name}”: this change follows the new rules from now on`,
      });
    if (kept || tell) await put('changeRequests', { ...cr, rev: (cr.rev ?? 0) + 1 }, ontologyId);
  }
}

/* ------------------------------------------------------------------------ */
/* Validation cache                                                          */
/* ------------------------------------------------------------------------ */

const validationCache = new Map<string, Promise<ValidationReport>>();

/**
 * Competency questions from use cases that have SPARQL tests attached. Validation
 * reports are public (and saved on change requests), so only public use cases'
 * questions run in them; a use case that stops being public has its questions
 * removed from saved reports too (services/useCases.ts).
 */
export async function competencyTests(ontologyId: string, opts: { published?: boolean } = {}) {
  // Public pages use the demo's fixed questions, never text a tester typed as a persona.
  const useCases = await list<UseCase>('useCases', ontologyId);
  return (opts.published ? await filterAsync(useCases, async (u) => !!u.demoSeed || !(await getUser(u.authorId))?.simulated) : useCases)
    .filter((u) => u.status !== 'archived' && u.status !== 'draft' && u.visibility === 'public' && !u.withdrawnAt)
    .flatMap((u) => (opts.published ? u.demoSeed?.competencyQuestions ?? u.competencyQuestions : u.competencyQuestions).map((q) => ({ q, source: u.id })))
    .filter(({ q }) => q.sparql)
    .map(({ q, source }) => ({ id: q.id, question: q.question, sparql: q.sparql!, exampleData: q.exampleData, exampleAnswer: q.exampleAnswer, ...(q.expected ? { expected: q.expected } : {}), source }));
}

export async function validateGraph(key: string, graph: Graph, cqs: CompetencyQuestion[], ontologyId: string) {
  const fair = await fairContext(graph.ontologyIRI, ontologyId);
  key += fair.unreleased ? ':unreleased' : ':published';
  const r = fair.resolution;
  key += r ? `:${+r.rdf}${+r.html}` : '';
  // Checked with what it imports: a new release or draft of an imported ontology gives a new key.
  const imports = await hostedImportClosure(graph);
  key += imports.direct.length ? `:imports=${closureFingerprint(imports)}` : '';
  let p = validationCache.get(key);
  if (!p) {
    p = validate(graph, { cqs, reasoner: 'owl', owlReasoner: reasonInWorker, fair, imports });
    validationCache.set(key, p);
    p.catch(() => validationCache.delete(key));
  }
  return p;
}

export async function workingValidation(p: OntologyProject): Promise<ValidationReport> {
  const revision = await ontologyStore.head(p);
  const graph = await ontologyStore.working(p);
  // A commit landed while the graph loaded: start again so the revision names this graph.
  if ((await ontologyStore.head(p)) !== revision) return workingValidation(p);
  const cqs = await competencyTests(p.id);
  // Keyed by the questions' content, so a change in which questions run (or what they say) never reuses an old report.
  const digest = createHash('sha256').update(JSON.stringify(cqs)).digest('hex').slice(0, 16);
  // The process's import rules are applied after the cache, so a policy change counts at once.
  return { ...applyImportRules(await validateGraph(`${p.slug}@${revision}:${digest}`, graph, cqs, p.id), p.governance?.importChecks), revision };
}

export const stageOf = (p: OntologyProject) => (p.archivedAt ? 'archived' : p.stage);

/**
 * An ontology with its counts and health. `withGraph: false` leaves out
 * everything read from the working draft (its counts and health) without
 * reading it: for callers who mustn't see a draft that waits for approval.
 * Use cases are counted as `viewer` may see them.
 */
export async function summary(p: OntologyProject, { withHealth = true, withGraph = true, viewer }: { withHealth?: boolean; withGraph?: boolean; viewer?: User } = {}): Promise<OntologySummary> {
  const view = withGraph ? (await ontologyStore.working(p)).view() : undefined;
  const crs = await list<ChangeRequest>('changeRequests', p.id);
  let health: OntologySummary['health'];
  if (withGraph && withHealth) {
    try {
      const v = await workingValidation(p);
      health = {
        passed: v.passed,
        errors: v.lint.filter((i) => i.severity === 'error').length,
        warnings: v.lint.filter((i) => i.severity === 'warning').length,
        fairScore: v.fair.score,
        consistent: v.reasoner.consistent && v.reasoner.unsatisfiable.length === 0,
        reasoner: v.reasoner.available ? v.reasoner.engine : 'structural',
        reasonerChecked: v.reasoner.checked ?? (v.reasoner.available ? 'complete' : 'none'),
        reasonerConsistent: v.reasoner.consistent,
        unsatisfiable: v.reasoner.unsatisfiable.length,
        ...(v.processFailures?.length ? { processFailures: v.processFailures } : {}),
        // Required checks that could not run. FAIR checks that need the network are left out of the score instead.
        incomplete: v.reasoner.available
          ? []
          : [
              v.reasoner.checked === 'consistency'
                ? `OWL reasoner showed the draft is consistent but couldn't check every class, so validation can't pass${v.reasoner.error ? `: ${v.reasoner.error}` : ''}`
                : `OWL reasoner gave no verdict, so validation can't pass${v.reasoner.error ? `: ${v.reasoner.error}` : ''}`,
            ],
      };
    } catch (err) {
      console.warn(`[validate] ${p.slug}: ${(err as Error).message}`);
    }
  }
  // The same visibility rule as canSee in services/useCases.ts, checked once per membership.
  const group = await isGroupMember(p.id, viewer);
  const visibleUseCases = (await list<UseCase>('useCases', p.id)).filter((u) => {
    if (viewer && u.authorId === viewer.id) return true;
    if (u.withdrawnAt || u.visibility === 'private') return false;
    return (u.visibility === 'public' && u.status !== 'archived' && u.status !== 'draft') || group;
  });
  const clockOffsetMs = ontologyOffset(p.id);
  return {
    ...p,
    // Where meeting comments go is for those who run calls (GET /ontologies/:id/issue-repos).
    issueRepos: undefined,
    stage: stageOf(p),
    ...(clockOffsetMs && { clockOffsetMs }),
    stats: {
      ...(view && {
        classes: view.classes.length,
        properties: view.objectProperties.length + view.datatypeProperties.length + (view.eitherProperties?.length ?? 0),
        individuals: view.individuals.length,
      }),
      // Only the use cases this viewer can see, so the count doesn't reveal private ones.
      useCases: visibleUseCases.length,
      // An interview makes its draft before anything is said: only use cases that say something count.
      activeUseCases: visibleUseCases.filter((u) => !u.withdrawnAt && u.status !== 'archived' && u.completeness > 0).length,
      openChangeRequests: crs.filter((c) => !['draft', 'merged', 'released', 'rejected', 'withdrawn'].includes(c.status)).length,
      releases: (await list<Release>('releases', p.id)).filter((r) => r.status === 'published').length,
      members: (await members(p.id)).length,
    },
    health,
  };
}

export async function membersWithUsers(ontologyId: string, viewer?: User) {
  // Use cases depend on this service too; load their projection after both services have initialised.
  const { visibleActivity } = await import('./useCases.js');
  const active = new Map<string, string>();
  // Use the feed's visibility and actor redaction before deriving any per-person timestamps.
  for (const a of await visibleActivity(await list<ActivityItem>('activity', ontologyId), viewer)) {
    if (a.actorId && a.at > (active.get(a.actorId) ?? '')) active.set(a.actorId, a.at);
  }
  return (await Promise.all((await members(ontologyId))
    .map(async (m) => {
      const user = await getUser(m.userId);
      return user ? [{ ...m, lastActiveAt: active.get(m.userId), user: memberProfile(user) }] : [];
    }))).flat();
}
