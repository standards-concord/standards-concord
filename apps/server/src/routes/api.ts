import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import express, { Router, type Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { clientIp } from '../oauth.js';
import { DbRateStore } from '../rateLimitStore.js';
import * as invites from '../services/invites.js';
import * as ownership from '../services/ownership.js';
import { allTerms, applyImportRules, compactIRI, exampleFiles, expandIRI, FORMAT_INFO, serialize, isReused, usedBy, usesOfReused, validate } from '@concord/core';
import type { LicenseStatus } from '@concord/core/licence';
import type { OutputFormat } from '@concord/core/types';
import type { ChangeRequestKind, DemoAccountInfo, GovernancePolicy, Meeting, Membership, OntologyClock, OntologyProject, OntologySummary, Role, SessionInfo, UseCase, User } from '@concord/shared';
import { PUBLIC_NOTICE_VERSION, ROLE_INFO, shownStatus } from '@concord/shared';
import { adminLoginFor, adminLoginsKept, endAdminLogin, providers, requireUser, SESSION_COOKIE, sessionHandle, setSessionCookie } from '../auth.js';
import { clock, nowFor, ontologyOffset } from '../clock.js';
import { config } from '../config.js';
import { transaction, get, HttpError, list, put } from '../db.js';
import { filterAsync } from '../asyncList.js';
import { newId } from '../ids.js';
import { llm } from '../llm/provider.js';
import { mountAppChecks } from './appChecks.js';
import { mountGithubApp } from './githubApp.js';
import { mountGithubPublish } from './githubRepo.js';
import { mountGithubMinutes } from './githubMinutes.js';
import { getAgentReport, listAgentReports, reportGap, sparql } from '../services/agents.js';
import { reconcile as reconcileAutopilot, turtleDiff } from '../services/appChecks.js';
import * as crs from '../services/changeRequests.js';
import { proposeCodeListEdit } from '../services/codeListEdits.js';
import { proposeTermEdit } from '../services/termEdits.js';
import { withTriageBudget } from '../services/budget.js';
import { feedbackChat, listFeedback, questionsFor, readPodFeedback, submitFeedback, summariseFeedback, transcribe, type Pathway } from '../services/feedback.js';
import { podReader } from '../solidOidc.js';
import { solid } from '../services/solid.js';
import { forgetOwnPodLogin } from '../services/ownPods.js';
import { alphaMe, clearTesterCookie, recordVersion, rememberTester, testerFor, testerForSaving } from '../services/alpha.js';
import {
  checkPublicSummary,
  issuesEnabled,
  processWithin,
  publicationFor,
  publicationsNeedingAdmin,
  queuePublication,
  resolvePublication,
  status,
  triageEnabled,
  triagePublication,
  triageQueue,
  triageTokenMatches,
  withdrawPublication,
  type AdminAction,
} from '../services/feedbackIssues.js';
import { listTemplates } from '../services/governance.js';
import { mediaFile, mediaIndex, mediaRedirect, MEDIA_TYPES } from '../services/media.js';
import * as meetBot from '../services/meetBot.js';
import * as meetings from '../services/meetings.js';
import * as callDrafts from '../services/callDrafts.js';
import * as callVotes from '../services/callVotes.js';
import * as boardShare from '../services/boardShare.js';
import * as callVoice from '../services/callVoice.js';
import { deleteMeeting, editMeeting, parseHeldOn, parseLineEdits, previewMeetingChange, setMinutesLink } from '../services/meetingEdits.js';
import { fetchMinutes } from '../services/minutesImport.js';
import * as ircListen from '../services/ircListen.js';
import {
  competencyTests,
  createProject,
  membersWithUsers,
  mustFindProject,
  hasRealOwner,
  requireRole,
  rolesFor,
  setGovernance,
  setRoles,
  summary,
  updateProject,
  workingValidation,
  ensureContributor,
  getProject,
} from '../services/ontologies.js';
import { ontologyStore } from '../services/ontologyStore.js';
import { admitQueryChat, boundedQueryChatRequest, queryChat } from '../services/queryChat.js';
import { PERSONAS } from '../services/personas.js';
import * as forks from '../services/forks.js';
import { listFederationReleases, publishFederationRelease, releaseOut, releasePlanOut } from '../services/federationReleases.js';
import { checkFederationNow, compareFederations, createFederation, decideProposal, forkFederation, proposeBack, proposeUpstream, federationDetail, federationsOf, findFederation, listFederations, setCommitment, updateFederation } from '../services/federations.js';
import * as archive from '../services/archive.js';
import * as releases from '../services/releases.js';
import * as requirements from '../services/requirements.js';
import { releaseTrace, useCaseDetail, useCasesForCR } from '../services/useCaseDetail.js';
import { fairContext } from '../services/fairResolution.js';
import { hostedImportClosure } from '../services/importClosure.js';
import { advanceClock, DEMO_SLUG, maySimulate, resetAll, seedDemo, step } from '../services/simulation.js';
import { recordEntries } from '../services/record.js';
import * as useCases from '../services/useCases.js';
import * as waiting from '../services/waiting.js';
import * as waitingFeed from '../services/waitingFeed.js';
import { askW3id, checkW3idName, checkW3idNow } from '../services/w3id.js';
import { zip } from '../zip.js';
import { approveRequest, denyRequest, describeRequest, disconnect, listConnections } from '../oauth.js';
import { createAgentToken, createUser, deleteAgentToken, destroySession, getUser, listActivity, logActivity, listAgentTokens, personas, publicReporter } from '../services/users.js';
import { claimPublicReport, convertPublicReport, dismissPublicReport, getPublicReport, listPublicReports, releasePublicReport, removePublicReport } from '../public/report.js';
import { examplesFor } from '../public/examples.js';
import { versionUrl } from '../public/w3id.js';
import { approveHold, isHeld, listHolds, readOntology } from '../public/holds.js';
import { reasonInWorker } from '../reasoner/pool.js';
import { keepAlive } from '../keepAlive.js';

const ROLES = Object.keys(ROLE_INFO) as Role[];
const FORMATS = Object.keys(FORMAT_INFO) as OutputFormat[];

const str = (v: unknown, name: string, max = 20000) => {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `${name} is required`);
  if (v.length > max) throw new HttpError(400, `${name} is too long`);
  return v.trim();
};
const optStr = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
// Requiring JSON keeps another origin's forms from acting through same-site session cookies.
const requireJson = (req: Request, action: string) => {
  if (!req.is('application/json')) throw new HttpError(415, `Send ${action} as JSON`);
};

async function sessionInfo(user?: User, token?: unknown): Promise<SessionInfo> {
  return {
    user,
    sessionId: user ? sessionHandle(token) : undefined,
    providers: providers(),
    feedbackReaders: config.adminWebIds,
    serverTranscription: config.stt.provider === 'openai' && config.stt.openaiKey ? 'openai' : null,
    llm: { provider: llm.provider, model: llm.model },
    solid: { enabled: !!config.solid.serverUrl, serverUrl: config.solid.serverUrl },
    meetBot: await meetBot.meetBotInfo(),
    now: clock.iso(),
    ...(mayResetDemo(user) && { canResetDemo: true }),
  };
}

/**
 * What signing out of this browser would lose: the groups its demo account belongs to. A demo account can't be
 * signed in to again. While someone plays a persona, their own demo account is the one remembered behind it, and
 * signing out forgets that too. Someone who signs in with an account of their own gets an empty list.
 */
async function demoAccountInfo(req: Request): Promise<DemoAccountInfo> {
  const user = await testerFor(req);
  if (!user || !user.providers.every((p) => p.provider === 'demo')) return { ontologies: [] };
  const ontologies: DemoAccountInfo['ontologies'] = [];
  for (const m of await list<Membership>('memberships')) {
    if (m.userId !== user.id || !m.roles.length) continue;
    const p = await get<OntologyProject>('ontologies', m.ontologyId);
    const owner = !!p && (m.roles.includes('owner') || p.ownerIds.includes(user.id));
    if (p && (owner || !p.demo)) ontologies.push({ id: p.id, title: p.title, owner });
  }
  return { name: user.name, ontologies };
}

/** Administrators, or anyone signed in where the server says so (ALLOW_PUBLIC_RESET). */
const mayResetDemo = (user?: User) => config.demoMode && !!user && (!!user.isPlatformAdmin || ['1', 'true'].includes(process.env.ALLOW_PUBLIC_RESET ?? ''));

const demoOnly = () => {
  if (!config.demoMode) throw new HttpError(403, 'Only available in demo mode');
};

const project = async (req: Request) => await mustFindProject(String(req.params.id));

/** Change request detail plus the use cases it addresses that the viewer may see. */
const crOut = async (c: import('@concord/shared').ChangeRequest, req: Request) => ({ ...await useCases.crForViewer(await crs.detail(c, req.user), req.user), useCases: await useCasesForCR(c, req.user) });
/** Release detail plus the use cases it closes and its requirements document. */
const relOut = async (req: Request, r: import('@concord/shared').Release) => {
  const detail = await releases.releaseDetail(r, req.user);
  // The preview can include later merges. The existing requirements document
  // still belongs to the stored version until the draft is rewritten or published.
  return { ...detail, ...await releaseTrace({ ...r, changeRequestIds: detail.changeRequestIds }, req.user) };
};
/** GET routes anyone may call without signing in. */
const PUBLIC_READS = [
  /^\/ontologies$/,
  /^\/ontologies\/[^/]+$/,
  // Not validation: it runs the use cases' competency questions over their private example data.
  /^\/ontologies\/[^/]+\/(view|search|source)$/,
  /^\/ontologies\/[^/]+\/terms\/.+$/,
  // Use cases and published requirements documents: each read checks what the viewer may see
  // (services/useCases.ts canSee, services/requirements.ts), so signed-out callers get only public ones.
  /^\/ontologies\/[^/]+\/(use-cases|public-use-cases|requirements)$/,
  /^\/ontologies\/[^/]+\/requirements\/[^/]+(\/markdown)?$/,
  /^\/use-cases\/[^/]+$/,
  /^\/governance\/templates$/,
  /^\/feedback\/questions$/,
  /^\/alpha\/me$/,
  /^\/feedback\/publishing$/,
  // Checks the triage routine's own bearer token.
  /^\/feedback\/triage\/queue$/,
  /^\/oauth\/requests\/[^/]+$/,
  // An app's CI signs in with its app token, which the route itself checks.
  /^\/app-checks\/pending$/,
  // Whether this Concord has a GitHub App; and where GitHub sends the installer back (it checks who they are).
  /^\/github-app$/,
  /^\/github-app\/setup$/,
  // The call board as the co-lead bot shares it: the route checks the call's board key (services/boardShare.ts).
  /^\/call-board\/[^/]+(\/updates)?$/,
  // Whether this Concord has the publishing App; and where GitHub sends its installer back.
  /^\/github-publish$/,
  /^\/github-publish\/setup$/,
];

/** An app's CI also reads the ontology each proposed change would produce, with its app token. */
const APP_TOKEN_READS = [/^\/change-requests\/[^/]+\/proposed$/, /^\/app-checks\/preview$/];
/** The app token, or a run token a run of an app connected through GitHub got for GitHub's proof. */
const hasAppToken = (req: Request) => /^Bearer\s+cn[ar]_\S+$/i.test(req.get('authorization') ?? '');

/** Lines for a simulated call (in place of its usual script): who says what, a few dozen at most. */
function scriptLines(v: unknown): import('@concord/shared').TranscriptLine[] {
  if (!Array.isArray(v) || v.length > 40) throw new HttpError(400, 'Give at most 40 lines.');
  return v.map((l) => {
    const speaker = typeof l?.speaker === 'string' ? l.speaker.trim().slice(0, 80) : '';
    const text = typeof l?.text === 'string' ? l.text.trim().slice(0, 600) : '';
    if (!speaker || !text) throw new HttpError(400, 'Each line needs a speaker and what they said.');
    return { speaker, text };
  });
}

export function apiRouter(): Router {
  const r = Router();
  r.use(express.json({ limit: config.bodyLimits.json }));
  // Responses depend on who is signed in (and on consent that can be withdrawn at any time), so no cache may keep or share them.
  r.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    res.vary('Cookie');
    res.vary('Authorization');
    next();
  });

  /* ------------------------------ auth ------------------------------ */
  r.get('/session', async (req, res) => res.json(await sessionInfo(req.user, req.cookies?.[SESSION_COOKIE])));
  r.get('/session/demo-account', async (req, res) => res.json(await demoAccountInfo(req)));

  const inviteLimiter = rateLimit({
    windowMs: 60_000, limit: 60,
    ...(config.sharedLimits ? { store: new DbRateStore('invites') } : {}),
    standardHeaders: true, legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(clientIp(req as Request)),
    validate: { trustProxy: false, xForwardedForHeader: false },
    message: { error: 'Too many invitation requests. Try again in a minute.' },
  });
  // Public lookup comes before the signed-in read gate. Neither route may be cached.
  r.get('/invites/:secret', inviteLimiter, async (req, res) => {
    const { info, status } = await invites.lookupInvite(String(req.params.secret), req.user);
    // A link that no longer works says only which standard it was for, so the page can point there: not who
    // sent it or what it granted. Someone who joined with it learns that they are already in.
    res.status(status).json(status === 200 ? info : { ontology: info.ontology, state: info.state, error: invites.inactiveMessage(info.state), ...(info.already && { already: true }) });
  });
  r.post('/invites/:secret/accept', inviteLimiter, async (req, res) => {
    requireJson(req, 'the invitation acceptance');
    res.json(await invites.acceptInvite(String(req.params.secret), requireUser(req)));
  });

  // Walkthrough videos for the alpha landing page (public; see services/media.ts).
  r.get('/media/index.json', async (_req, res) => {
    const index = await mediaIndex().catch(() => ({ release: null, files: [], unavailable: true }));
    res.set('cache-control', 'public, max-age=300').json(index);
  });
  r.get('/media/:file', async (req, res) => {
    const away = await mediaRedirect(String(req.params.file));
    if (away) return void res.set('cache-control', 'public, max-age=300').redirect(302, away);
    const file = await mediaFile(String(req.params.file));
    if (!file) throw new HttpError(404, 'No such video for the current release');
    res.sendFile(file, { headers: { 'content-type': MEDIA_TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'public, max-age=3600' } });
  });

  r.get('/personas', async (_req, res) => {
    await seedDemo();
    const ps = await personas();
    res.json(
      PERSONAS.map((spec) => ({ ...ps.find((u) => u.name === spec.name), roles: spec.roles, playable: spec.playable, key: spec.key })).filter((p) => p.id),
    );
  });

  /**
   * Demo sign-in: either act as a simulated persona (userId), or create your own
   * tester account (name + role) that joins the demo ontology with that role.
   */
  r.post('/auth/demo', async (req, res) => {
    demoOnly();
    const { userId, name, role } = req.body ?? {};
    const testerBefore = await testerFor(req);
    let user: User | undefined;
    if (userId) {
      user = await getUser(String(userId));
      if (!user?.simulated) throw new HttpError(404, 'No such persona');
    } else {
      const demo = await seedDemo();
      user = await createUser({ name: optStr(name) ?? 'Alpha tester', provider: 'demo', subject: newId('tester') });
      const chosen: Role = ROLES.includes(role) ? role : 'contributor';
      const roles: Role[] =
        // A tester who picks steward runs the ontology, as the walkthrough's steward tasks (including changing governance) expect.
        chosen === 'steward' ? ['owner', 'steward', 'editor', 'member'] : chosen === 'editor' ? ['editor', 'reviewer', 'member'] : chosen === 'reviewer' ? ['reviewer', 'member'] : [chosen, ...(chosen === 'contributor' ? [] : (['member'] as Role[]))];
      if (demo) await setRoles(demo.id, user.id, [...new Set(roles)]);
    }
    await endAdminLogin(req.cookies?.[SESSION_COOKIE]);
    const token = await setSessionCookie(res, user.id, 'demo');
    await rememberTester(req, res, testerBefore, user);
    res.json(await sessionInfo(user, token));
  });

  r.post('/auth/logout', async (req, res) => {
    // Only Concord's own pages sign out: a JSON request can't come from another site's form, which
    // could otherwise sign people out of Concord without their asking.
    requireJson(req, 'the sign-out');
    // A sign-out made earlier with no connection names the session it meant (SessionInfo.sessionId):
    // if this browser's session is now another one (a newer sign-in, another account, or none), nothing ends.
    const meant = optStr(req.body?.session);
    if (meant !== undefined && meant !== sessionHandle(req.cookies?.[SESSION_COOKIE])) return void res.json({ ended: false });
    await endAdminLogin(req.cookies?.[SESSION_COOKIE]);
    // The Solid login Concord writes their own pod with ends too (step 5e): nothing writes as them after they sign out.
    if (req.user) await forgetOwnPodLogin(req.user.id);
    await clearTesterCookie(req, res);
    await destroySession(req.cookies?.[SESSION_COOKIE]);
    res.clearCookie(SESSION_COOKIE, { path: '/' }).json({ ended: true });
  });

  /*
   * Reads below need a signed-in user, except the ontologies themselves (also
   * public at /def/<slug>) and a few public lists. Use cases, interviews,
   * meeting transcripts, change requests, releases, agent reports, activity
   * and feedback can all hold material that isn't public, so an anonymous GET
   * for them gets 401. Writes check the user themselves (a few, like feedback
   * and webhooks, are meant to work without one).
   */
  r.use((req, _res, next) => {
    if (req.user || (req.method !== 'GET' && req.method !== 'HEAD') || PUBLIC_READS.some((re) => re.test(req.path))) return next();
    if (hasAppToken(req) && APP_TOKEN_READS.some((re) => re.test(req.path))) return next();
    // Unknown paths still 404 (clients probe for optional features that way).
    const known = (r.stack as unknown as { route?: { methods?: Record<string, boolean> }; match: (path: string) => boolean }[]).some((l) => l.route?.methods?.get && l.match(req.path));
    next(known ? new HttpError(401, 'Sign in first') : undefined);
  });

  r.use(async (req, _res, next) => {
    await archive.refuseWriteToArchived(req.method, req.path);
    next();
  });

  /* --------------------------- ontologies --------------------------- */
  /**
   * The summary a caller may see. For someone signed out, whether the working draft is held is decided before it is
   * read: a summary read first and checked after could count a draft that was replaced and approved meanwhile.
   */
  const summaryFor = async (req: Request, p: import('@concord/shared').OntologyProject) => await forCaller(req, await summary(p, { withGraph: !!req.user || !await isHeld(p, 'draft'), viewer: req.user }));
  /** Owners and activity counts are for signed-in users: owner ids lead to names, and counts reveal private work. */
  const forCaller = async (req: Request, full: OntologySummary) => {
    if (req.user) return full;
    const s = full.w3id?.githubUser ? { ...full, w3id: { ...full.w3id, githubUser: undefined } } : full;
    const { useCases: _u, activeUseCases: _a, openChangeRequests: _c, members: _m, ...stats } = s.stats;
    // Counted from the working draft: while that waits for approval, nothing about it is public (see readOntology).
    // (summaryFor doesn't read it then; this also covers a hold that began while the summary was being made.)
    if (await isHeld(s, 'draft')) {
      const { classes: _cl, properties: _p, individuals: _i, ...rest } = stats;
      return { ...s, ownerIds: [], stats: rest, health: undefined };
    }
    return { ...s, ownerIds: [], stats };
  };

  r.get('/ontologies', async (req, res) => {
    const all = await list<import('@concord/shared').OntologyProject>('ontologies');
    // The caller's own roles, so the home page can list their ontologies first.
    const mine = req.user ? await waiting.rolesByOntology(req.user.id) : new Map<string, Role[]>();
    res.json(await Promise.all(all.map(async (p) => ({ ...(await summaryFor(req, p)), ...(mine.has(p.id) && { myRoles: mine.get(p.id) }) }))));
  });

  r.post('/ontologies', async (req, res) => {
    const user = requireUser(req);
    const b = req.body ?? {};
    // The description is written into the ontology's header, and a header without one fails every change's checks.
    // It has no length limit of its own, as when it is edited: the JSON body limit applies.
    // A file that got lost on the way must not quietly make an empty ontology.
    if (b.turtle !== undefined && !optStr(b.turtle)) throw new HttpError(400, 'turtle must be the ontology file’s text');
    const p = await createProject(
      { title: str(b.title, 'title', 200), description: str(b.description, 'description', Infinity), prefix: str(b.prefix, 'prefix', 20), namespace: optStr(b.namespace), w3idName: optStr(b.w3idName)?.trim().toLowerCase(), domain: optStr(b.domain), governanceTemplate: b.governanceTemplate, creditCreator: b.creditCreator === true, profile: b.profile === true, turtle: optStr(b.turtle), license: optStr(b.license), licenseStatus: optStr(b.licenseStatus) as LicenseStatus | undefined },
      user,
    );
    // Without its health: validating a new ontology (the OWL reasoner's first run) can take a while, and nothing
    // waits on it here; the ontology's own page asks for it.
    res.status(201).json(await summary(p, { withHealth: false, viewer: req.user }));
  });

  // Whether a w3id.org name of its own is free, for the New ontology form. Signed in only: each answer asks GitHub.
  r.get('/w3id/check', async (req, res) => {
    requireUser(req);
    res.json(await checkW3idName(String(req.query.name ?? '').trim().toLowerCase().slice(0, 64)));
  });

  // An owner asks w3id.org for the ontology's name: the file, and a link that opens GitHub's new-file page with it.
  r.post('/ontologies/:id/w3id/request', async (req, res) => {
    const user = requireUser(req);
    const p = await project(req);
    res.json(await askW3id(p.id, user, { name: req.body?.name, github: req.body?.github, sent: req.body?.sent }));
  });

  // Try the ontology's own w3id.org address now, rather than at the next half-hourly check.
  r.post('/ontologies/:id/w3id/check', async (req, res) => {
    const user = requireUser(req);
    const p = await checkW3idNow((await project(req)).id, user);
    res.json({ w3id: p.w3id });
  });

  r.get('/ontologies/:id', async (req, res) => {
    const p = await project(req);
    // Who is in the working group, and who made each commit, is for signed-in users.
    const signedIn = !!req.user;
    res.json({ ...(await summaryFor(req, p)), members: signedIn ? await membersWithUsers(p.id, req.user) : [], versions: await ontologyStore.versions(p), history: signedIn ? await crs.withRequesters(p.id, await ontologyStore.log(p, 30)) : [], ...(signedIn && await hasRealOwner(p) && { realOwner: true }), ...(await maySimulate(p, req.user) && { canFastForward: true }) });
  });

  r.patch('/ontologies/:id', async (req, res) => {
    const user = requireUser(req);
    const found = await project(req);
    await requireRole(found.id, user, ['owner', 'steward'], 'edit ontology details');
    const b = req.body ?? {};
    const p = await transaction(async () => {
      const current = await mustFindProject(found.id);
      const edits: { title?: string; description?: string; domain?: string } = {};
      if (b.ircChannel !== undefined) {
        const channel = ircListen.cleanChannel(b.ircChannel);
        if (channel !== current.ircChannel) {
          if (channel) current.ircChannel = channel;
          else delete current.ircChannel;
          await logActivity({ ontologyId: current.id, actorId: user.id, type: 'ontology.updated', message: channel ? `set the group’s IRC channel to ${channel}` : 'removed the group’s IRC channel', link: `/o/${current.id}/meetings` });
        }
      }
      if (b.title !== undefined) edits.title = str(typeof b.title === 'string' ? b.title.trim() : b.title, 'title', 200);
      // Creation has no separate description or domain limit: both use the JSON body limit.
      for (const field of ['description', 'domain'] as const) {
        if (b[field] === undefined) continue;
        if (typeof b[field] !== 'string') throw new HttpError(400, `${field} must be text`);
        edits[field] = b[field].trim();
      }
      for (const field of ['title', 'description', 'domain'] as const) {
        if (edits[field] === undefined || edits[field] === (current[field] ?? '')) continue;
        current[field] = edits[field];
        await logActivity({ ontologyId: current.id, actorId: user.id, type: 'ontology.updated', message: field === 'title' ? `changed the title to “${edits.title}”` : `updated the ${field === 'domain' ? 'subject area' : 'description'}`, link: `/o/${current.id}` });
      }
      return updateProject(current);
    });
    res.json(await summary(p, { withHealth: false, viewer: user }));
  });

  // The query assistant: plain language in, SPARQL out. Counts of sample records only, never the data.
  r.post('/ontologies/:id/archive', async (req, res) => {
    const user = requireUser(req);
    res.json(await summary(await archive.archiveOntology((await project(req)).id, user), { withHealth: false, viewer: user }));
  });
  r.delete('/ontologies/:id/archive', async (req, res) => {
    const user = requireUser(req);
    res.json(await summary(await archive.restoreOntology((await project(req)).id, user), { withHealth: false, viewer: user }));
  });

  r.post('/ontologies/:id/query-chat', async (req, res) => {
    const user = requireUser(req);
    // The page says whose conversation this is; another account signed in meanwhile never receives it.
    if (typeof req.body?.account === 'string' && req.body.account !== user.id) throw new HttpError(409, 'You’re signed in as someone else now, so this conversation wasn’t sent. Reload the page.');
    const p = await project(req);
    const body = boundedQueryChatRequest(req.body);
    const gate = await admitQueryChat(user.id, p.id, !!user.isPlatformAdmin || (await rolesFor(p.id, user.id)).length > 0);
    try {
      const graph = await ontologyStore.at(p, undefined);
      const answer = await queryChat(graph, body, { useClaude: gate.useClaude, onClaude: gate.spend });
      res.json({ ...answer, ...(answer.simulated ? { offlineReason: gate.offlineReason ?? 'unavailable' } : {}) });
    } finally {
      await gate.done();
    }
  });

  r.get('/ontologies/:id/view', async (req, res) => {
    res.json((await readOntology(await project(req), optStr(req.query.ref), req.user)).view());
  });

  r.get('/ontologies/:id/examples/:version', async (req, res) => {
    requireUser(req);
    const p = await project(req);
    const version = String(req.params.version);
    if (version !== 'draft' && !(await ontologyStore.versions(p)).includes(version)) throw new HttpError(404, 'Not found');
    res.set('Cache-Control', 'no-store');
    if (await isHeld(p, version)) return res.json({ available: false });
    // Use the public read gate and consent-filtered files, exactly as the download route does.
    const graph = await readOntology(p, version, undefined);
    const files = exampleFiles(await examplesFor(p, version, graph), graph.ontologyIRI);
    res.json({ available: !!files['examples/data.ttl']?.trim() });
  });

  r.get('/ontologies/:id/terms/:iri', async (req, res) => {
    const p = await project(req);
    const g = await readOntology(p, optStr(req.query.ref), req.user);
    const iri = expandIRI(String(req.params.iri), g.prefixes);
    const t = g.term(iri);
    if (!t) throw new HttpError(404, `No term ${req.params.iri}`);
    res.json({ ...t, usedBy: usedBy(allTerms(g.view()), iri, (i) => compactIRI(i, g.prefixes)), ...(isReused(g, iri) && { reuseUses: usesOfReused(g, iri) }) });
  });

  r.get('/ontologies/:id/search', async (req, res) => {
    res.json((await readOntology(await project(req), 'working', req.user)).search(String(req.query.q ?? ''), 30));
  });

  r.get('/ontologies/:id/source', async (req, res) => {
    const p = await project(req);
    const format = (FORMATS.includes(req.query.format as OutputFormat) ? req.query.format : 'turtle') as OutputFormat;
    const ref = optStr(req.query.ref);
    // Signed-in viewers get the working draft's revision, so the in-browser reasoner check
    // compares with the server's report for the same revision (a commit can land while it loads).
    const working = !!req.user && (!ref || ref === 'working');
    let revision = working ? await ontologyStore.head(p) : undefined;
    let graph = await readOntology(p, ref, req.user);
    while (working && (await ontologyStore.head(p)) !== revision) {
      revision = await ontologyStore.head(p);
      graph = await readOntology(p, ref, req.user);
    }
    if (revision) res.set('X-Concord-Revision', revision);
    const text = await serialize(graph, format, { name: p.slug, url: versionUrl(p, ref && ref !== 'working' ? ref : 'draft') });
    const info = FORMAT_INFO[format];
    res.type(`${info.mediaType}; charset=utf-8`);
    if (req.query.download) res.attachment(`${p.slug}-${ref && ref !== 'working' ? ref : 'working'}.${info.extension}`);
    res.send(text);
  });

  // The group's whole record as one zip, for people with a role here (services/record.ts). Sent as it is made, so
  // neither this server's memory nor a serverless response limit has to hold it all.
  const recordLimiter = rateLimit({
    windowMs: 60_000, limit: 6,
    ...(config.sharedLimits ? { store: new DbRateStore('record') } : {}),
    standardHeaders: true, legacyHeaders: false,
    keyGenerator: (req) => (req as Request).user?.id ?? ipKeyGenerator(clientIp(req as Request)),
    validate: { trustProxy: false, xForwardedForHeader: false },
    message: { error: 'Too many downloads. Try again in a minute.' },
  });
  r.get('/ontologies/:id/record.zip', recordLimiter, async (req, res) => {
    const user = requireUser(req);
    const p = await project(req);
    const entries = await recordEntries(p, user);
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${p.slug}-record-${clock.iso().slice(0, 10)}.zip"` });
    try {
      // pipeline waits for a slow reader, and stops making the rest if they go away.
      await pipeline(Readable.from(zip(entries)), res);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') console.warn(`[record] ${p.slug}: ${(err as Error).message}`);
      // Part of it has gone out: ending the connection makes the browser report a failed download, not a short file.
      res.destroy();
    }
  });
  r.get('/ontologies/:id/validation', async (req, res) => {
    const p = await project(req);
    const ref = optStr(req.query.ref);
    // Each competency question result names the use case it came from, and is shown only if the
    // viewer may see that use case now: a report that was running when one was withdrawn drops it.
    if (!ref || ref === 'working') return void res.json(await useCases.validationForViewer(await workingValidation(p), req.user));
    const graph = await ontologyStore.at(p, ref);
    res.json(await useCases.validationForViewer(applyImportRules(await validate(graph, { cqs: await competencyTests(p.id), reasoner: 'owl', owlReasoner: reasonInWorker, fair: await fairContext(graph.ontologyIRI, p.id), imports: await hostedImportClosure(graph) }), p.governance?.importChecks), req.user));
  });

  r.post('/ontologies/:id/sparql', async (req, res) => {
    const out = await sparql(await project(req), str(req.body?.query, 'query'), optStr(req.body?.ref), req.user);
    if (out.error) throw new HttpError(400, out.error);
    res.json(out);
  });

  /* ------------------------ members & governance --------------------- */
  r.post('/ontologies/:id/invites', async (req, res) => {
    res.status(201).json(await invites.createInvite((await project(req)).id, requireUser(req), req.body ?? {}));
  });
  r.get('/ontologies/:id/invites', async (req, res) => {
    res.json(await invites.listInvites((await project(req)).id, requireUser(req)));
  });
  r.delete('/ontologies/:id/invites/:inviteId', async (req, res) => {
    await invites.revokeInvite((await project(req)).id, String(req.params.inviteId), requireUser(req));
    res.status(204).end();
  });
  r.put('/ontologies/:id/members/:userId', async (req, res) => {
    const p = await project(req);
    const user = requireUser(req);
    const roles = (Array.isArray(req.body?.roles) ? req.body.roles : []).filter((x: Role) => ROLES.includes(x)) as Role[];
    const m = await ownership.changeMemberRoles(p.id, user, String(req.params.userId), roles);
    await ownership.advanceOwnershipTransfer(p.id);
    // What autopilot may say for them depends on their roles.
    await reconcileAutopilot(p.id, [String(req.params.userId)]);
    res.json(m);
  });

  r.delete('/ontologies/:id/members/:userId', async (req, res) => {
    const p = await project(req);
    // Anyone may take themselves out of a group; owners and stewards remove others.
    await ownership.leaveOrRemove(p.id, requireUser(req), String(req.params.userId));
    await ownership.advanceOwnershipTransfer(p.id);
    // Their apps stop working (see appForToken), and autopilot no longer speaks for them.
    await reconcileAutopilot(p.id, [String(req.params.userId)]);
    res.status(204).end();
  });

  r.get('/governance/templates', (_req, res) => res.json(listTemplates()));

  r.put('/ontologies/:id/governance', async (req, res) => {
    const p = await project(req);
    const user = requireUser(req);
    await requireRole(p.id, user, ['owner'], 'change the governance policy');
    const policy = req.body?.policy as GovernancePolicy;
    if (!policy?.changes?.major || !policy.releases?.major) throw new HttpError(400, 'policy is incomplete');
    // Holding the changes' lock: open votes are given the rules they opened with before the policy moves.
    await crs.withOntologyLocks(p.id, async () => setGovernance(await mustFindProject(p.id), policy, user));
    // Turning autopilot off (or changing who approves and votes) changes what autopilot may say.
    await reconcileAutopilot(p.id);
    // The policy is saved whatever becomes of the open release: the next tick tries again.
    await releases.reconsiderRelease(p.id).catch((err) => console.warn(`[release] after a policy change: ${(err as Error).message}`));
    res.json(await summary(await mustFindProject(p.id), { viewer: user }));
  });

  r.post('/ontologies/:id/ownership-transfer', async (req, res) => {
    res.json(await ownership.transferOwnership((await project(req)).id, requireUser(req), str(req.body?.toUserId, 'toUserId')));
  });
  // The latest new owner put to the members or to oversight, open or decided (null: none).
  r.get('/ontologies/:id/ownership-transfer', async (req, res) => {
    res.json(await ownership.transferForViewer((await project(req)).id, requireUser(req)));
  });
  r.post('/ontologies/:id/ownership-transfer/:transferId/votes', async (req, res) => {
    const { id } = await project(req);
    const choice = req.body?.choice;
    if (!['yes', 'no', 'abstain'].includes(choice)) throw new HttpError(400, 'choice must be yes, no or abstain');
    await ownership.voteOnTransfer(id, String(req.params.transferId), requireUser(req), choice);
    res.json(await ownership.transferForViewer(id, requireUser(req)));
  });
  r.post('/ontologies/:id/ownership-transfer/:transferId/decision', async (req, res) => {
    const { id } = await project(req);
    if (typeof req.body?.approve !== 'boolean') throw new HttpError(400, 'approve must be true or false');
    await ownership.decideTransfer(id, String(req.params.transferId), requireUser(req), req.body.approve);
    res.json(await ownership.transferForViewer(id, requireUser(req)));
  });
  r.delete('/ontologies/:id/ownership-transfer/:transferId', async (req, res) => {
    const { id } = await project(req);
    await ownership.cancelTransfer(id, String(req.params.transferId), requireUser(req));
    res.json(await ownership.transferForViewer(id, requireUser(req)));
  });

  /* ------------------------- use cases & interviews ------------------ */
  r.get('/ontologies/:id/use-cases', async (req, res) => res.json(await useCases.listUseCases((await project(req)).id, req.user)));
  r.get('/ontologies/:id/public-use-cases', async (req, res) => res.json(await requirements.publicUseCases((await project(req)).id)));
  r.get('/use-cases/:id', async (req, res) => res.json(await useCaseDetail(String(req.params.id), req.user)));
  // Changes that can take consent away (edits, visibility, withdrawal, archiving, triage) wait for any
  // release or drafted change request being committed from the ontology's use cases (withConsentLock).
  // The consent lock is taken outside any transaction (a transaction waiting on it could hold up its holder).
  const consentChange = async (req: Request, fn: (u: UseCase, user: User) => Promise<unknown>) => {
    const user = requireUser(req);
    const id = String(req.params.id);
    const ontologyId = (await useCases.getUseCaseFor(id, user)).ontologyId;
    return useCases.withConsentLock(ontologyId, async () => {
      await transaction(async () => {
        await fn(await useCases.getUseCaseFor(id, user), user);
      });
      return await useCaseDetail(id, user);
    });
  };
  r.patch('/use-cases/:id', async (req, res) => res.json(await consentChange(req, (u, user) => useCases.updateUseCase(u, user, req.body ?? {}))));
  // The answer a question's SPARQL test should give ({expected: null} removes it), and running a test now.
  r.put('/use-cases/:id/competency-questions/:cqId/expected', async (req, res) => {
    // Removing takes an explicit null: a body without `expected` (say, the answer sent unwrapped) is a mistake, not a removal.
    if (!req.body || typeof req.body !== 'object' || !Object.hasOwn(req.body, 'expected')) throw new HttpError(400, 'Send {"expected": …}, or {"expected": null} to remove it');
    res.json(await consentChange(req, (u, user) => useCases.setExpectedAnswer(u, user, String(req.params.cqId), req.body.expected)));
  });
  r.post('/use-cases/:id/competency-questions/:cqId/run', async (req, res) =>
    res.json(await useCases.runQuestion(String(req.params.id), requireUser(req), String(req.params.cqId))));
  r.post('/use-cases/:id/visibility', async (req, res) => res.json(await consentChange(req, (u, user) => useCases.setVisibility(u, user, req.body?.visibility))));
  r.post('/use-cases/:id/withdraw', async (req, res) => res.json(await consentChange(req, (u, user) => useCases.withdrawUseCase(u, user))));
  /** Someone it quotes takes their words back. They can't see it afterwards, so the answer is only that it is done. */
  r.post('/use-cases/:id/withdraw-words', async (req, res) => {
    const user = requireUser(req);
    const u = await useCases.getUseCaseFor(String(req.params.id), user);
    await useCases.withConsentLock(u.ontologyId, async () => useCases.withdrawWords(await useCases.getUseCaseFor(u.id, user), user));
    res.json({ ok: true });
  });
  r.post('/use-cases/:id/submit', async (req, res) => res.json(await consentChange(req, (u, user) => useCases.submitUseCase(u, user))));
  r.post('/use-cases/:id/triage', async (req, res) => res.json(await consentChange(req, (u, user) => useCases.triageUseCase(u, user, req.body?.status, optStr(req.body?.note)))));
  r.post('/use-cases/:id/links', async (req, res) => {
    const user = requireUser(req);
    const b = req.body ?? {};
    await useCases.addLink(String(req.params.id), user, { type: b.type, id: optStr(b.id), url: optStr(b.url), label: optStr(b.label), relation: b.relation ?? 'related' });
    res.json(await useCaseDetail(String(req.params.id), user));
  });
  r.delete('/use-cases/:id/links/:target', async (req, res) => {
    const user = requireUser(req);
    await useCases.removeLink(String(req.params.id), user, String(req.params.target));
    res.json(await useCaseDetail(String(req.params.id), user));
  });
  r.post('/use-cases/:id/anonymise', async (req, res) => {
    const user = requireUser(req);
    await useCases.proposeAnonymised(await useCases.getUseCaseFor(String(req.params.id), user), user);
    res.json(await useCaseDetail(String(req.params.id), user));
  });
  r.post('/use-cases/:id/anonymise/publish', async (req, res) => {
    const user = requireUser(req);
    const out = await useCases.publishAnonymised(String(req.params.id), user, req.body?.draft);
    res.json({ original: await useCaseDetail(out.original.id, user), published: await useCaseDetail(out.published.id, user) });
  });
  r.post('/use-cases/:id/anonymise/decline', async (req, res) => {
    const user = requireUser(req);
    await useCases.declineAnonymised(String(req.params.id), user);
    res.json(await useCaseDetail(String(req.params.id), user));
  });

  /* ------------------------ requirements documents ------------------- */
  r.get('/ontologies/:id/requirements', async (req, res) => res.json(await requirements.listDocuments((await project(req)).id, req.user)));
  r.get('/ontologies/:id/requirements/:version', async (req, res) => res.json(await requirements.documentFor((await project(req)).id, String(req.params.version).replace(/^v/, ''), req.user)));
  r.get('/ontologies/:id/requirements/:version/markdown', async (req, res) => {
    const doc = await requirements.documentFor((await project(req)).id, String(req.params.version).replace(/^v/, ''), req.user);
    res.type('text/markdown; charset=utf-8').send(requirements.renderMarkdown(doc));
  });
  r.post('/releases/:id/requirements', async (req, res) => {
    const user = requireUser(req);
    const rel = await releases.getRelease(String(req.params.id));
    res.status(201).json(await requirements.generateRequirements(await mustFindProject(rel.ontologyId), { version: rel.version, release: rel, actor: user }));
  });

  r.post('/ontologies/:id/interviews', async (req, res) => {
    res.status(201).json(await useCases.startInterview(await project(req), requireUser(req), optStr(req.body?.useCaseId)));
  });
  r.get('/interviews/:id', async (req, res) => {
    const s = await useCases.getInterview(String(req.params.id));
    if (s.userId !== req.user?.id) throw new HttpError(404, `interview ${s.id} not found`);
    res.json({ ...s, useCase: await useCaseDetail(s.useCaseId, req.user) });
  });
  r.post('/interviews/:id/messages', async (req, res) => {
    const s = await useCases.getInterview(String(req.params.id));
    const user = requireUser(req);
    const out = await useCases.interviewTurn(s, user, str(req.body?.content, 'content', 8000));
    res.json({ session: out.session, useCase: await useCaseDetail(out.useCase.id, user) });
  });
  r.post('/interviews/:id/finish', async (req, res) => {
    const user = requireUser(req);
    const out = await useCases.finishInterview(await useCases.getInterview(String(req.params.id)), user);
    res.json({ useCase: await useCaseDetail(out.useCase.id, user) });
  });
  r.post('/ontologies/:id/synthesise', async (req, res) => {
    const p = await project(req);
    const user = requireUser(req);
    const cr = await useCases.synthesise(p, user, Array.isArray(req.body?.useCaseIds) ? req.body.useCaseIds : undefined);
    res.status(201).json(await crOut(cr, req));
  });

  /* ------------------------------ meetings --------------------------- */
  // Meetings are working group business: members, whoever recorded one, and facilitators see them; to anyone else
  // they don't exist. Pending invites, Meet links and organisers are for facilitators only (meetings.meetingView).
  const seenMeeting = async (req: Request) => {
    const m = await meetings.meetingView(await meetings.getMeeting(String(req.params.id)), req.user);
    if (!m) throw new HttpError(404, 'No such meeting');
    return m;
  };
  /** The meeting as it is shown: with where a vote put to the call stands (services/callVotes.ts). */
  const meetingFor = async (req: Request) => await callVotes.withVote(await seenMeeting(req));
  const voted = async <T>(x: T): Promise<T> => (x && typeof x === 'object' && 'transcript' in x ? ((await callVotes.withVote(x as unknown as Meeting)) as T) : x);
  r.get('/ontologies/:id/meetings', async (req, res) => {
    // A loop, not flatMap(): flatMap would return each async check's promise instead of the meeting.
    const shown: Meeting[] = [];
    for (const m of await meetings.listMeetings((await project(req)).id)) {
      const v = await meetings.meetingView(m, req.user);
      if (v) shown.push(await callVotes.withVote(v));
    }
    res.json(shown);
  });
  r.post('/ontologies/:id/meetings/upload', async (req, res) => {
    res.status(201).json(await meetings.uploadTranscript(await project(req), requireUser(req), optStr(req.body?.title), str(req.body?.transcript, 'transcript', 2_000_000), parseHeldOn(req.body?.heldOn), { fileName: optStr(req.body?.fileName)?.slice(0, 200) }));
  });
  r.post('/ontologies/:id/meetings/bot', async (req, res) => {
    await requireRole((await project(req)).id, requireUser(req), meetings.FACILITATOR_ROLES, 'send the co-lead bot into a call');
    res
      .status(201)
      .json(
        await meetings.inviteBot(await project(req), requireUser(req), optStr(req.body?.title) ?? 'Working group call', str(req.body?.meetingUrl, 'meetingUrl', 300), {
          postPromptsToChat: req.body?.postPromptsToChat === true,
          shareBoard: req.body?.shareBoard === true,
        }),
      );
  });
  r.post('/ontologies/:id/meetings/calendar', async (req, res) => {
    await requireRole((await project(req)).id, requireUser(req), meetings.FACILITATOR_ROLES, 'schedule the co-lead bot');
    const out = await meetBot.scheduleFromInvite(await project(req), requireUser(req), str(req.body?.ics, 'ics', 2_000_000), { postPromptsToChat: req.body?.postPromptsToChat === true, ...(typeof req.body?.shareBoard === 'boolean' ? { shareBoard: req.body.shareBoard } : {}) });
    res.status(201).json({ ...out, meetings: await Promise.all(out.meetings.map((x) => voted(x))) });
  });
  r.get('/meet-bot', async (_req, res) => res.json(await meetBot.meetBotInfo()));
  r.post('/meet-bot/sync', async (req, res) => {
    const user = requireUser(req);
    const anywhere = user.isPlatformAdmin || (await list<{ ontologyId: string; userId: string; roles: Role[] }>('memberships')).some((ms) => ms.userId === user.id && ms.roles.some((x) => meetings.FACILITATOR_ROLES.includes(x)));
    if (!anywhere) throw new HttpError(403, 'Only owners, stewards and editors can re-read the bot’s calendar');
    await meetBot.syncCalendar();
    await meetBot.dispatchDue();
    res.json(await meetBot.meetBotInfo());
  });
  r.post('/ontologies/:id/meetings/simulate', async (req, res) => {
    const delay = Number(req.query.delayMs ?? req.body?.delayMs);
    // Anyone signed in can watch the demo's own script. A script of their own (put in other people's mouths, and
    // turned into drafts "asked by" them), or Concord's voice, is for the ontology's facilitators.
    if (req.body?.lines !== undefined || req.body?.voice === true || req.body?.keepOpen === true) {
      await meetings.requireFacilitator({ ontologyId: (await project(req)).id }, requireUser(req), 'script a simulated call');
    }
    res.status(201).json(
      await meetings.simulateCall(await project(req), requireUser(req), optStr(req.body?.title) ?? '', {
        ...(Number.isFinite(delay) ? { delayMs: delay } : {}),
        postPromptsToChat: req.body?.postPromptsToChat === true,
        shareBoard: req.body?.shareBoard === true,
        voice: req.body?.voice === true,
        ...(req.body?.lines !== undefined ? { lines: scriptLines(req.body.lines) } : {}),
        keepOpen: req.body?.keepOpen === true,
      }),
    );
  });
  const visible = async (req: Request) => {
    requireUser(req);
    return await meetingFor(req);
  };
  r.get('/meetings/:id', async (req, res) => {
    const m = await visible(req);
    // A simulated call is carried on by whoever reads it (see meetings.simulateCall).
    if (m && meetings.simulationRunning(m)) void keepAlive(meetings.advanceSimulation(m.id)).catch((err) => console.warn(`[meeting-sim] ${(err as Error).message}`));
    // An analysis whose run died is started again (see meetings.recoverAnalysis).
    if (m) meetings.recoverAnalysis(m);
    // So is a channel Concord was listening to and lost (see ircListen.checkLost).
    if (m?.irc && m.status === 'live') void keepAlive(ircListen.checkLost(m)).catch((err) => console.warn(`[irc] ${(err as Error).message}`));
    res.json(m);
  });
  r.patch('/meetings/:id', async (req, res) => {
    const b = req.body ?? {};
    const bool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
    // Its title, date and transcript, put right by whoever uploaded it or runs calls.
    if (['title', 'heldOn', 'lines'].some((k) => b[k] !== undefined)) {
      const user = requireUser(req);
      await seenMeeting(req);
      return void res.json(await voted(await editMeeting(String(req.params.id), user, { title: b.title === undefined ? undefined : str(b.title, 'title', 300), heldOn: parseHeldOn(b.heldOn), lines: parseLineEdits(b.lines), keepUseCases: b.keepUseCases === true })));
    }
    res.json(await voted(await meetings.updateMeeting(String(req.params.id), requireUser(req), { postPromptsToChat: bool(b.postPromptsToChat), shareBoard: bool(b.shareBoard), voice: bool(b.voice), skip: bool(b.skip), approve: bool(b.approve) })));
  });
  r.post('/meetings/:id/change-preview', async (req, res) => {
    const user = requireUser(req);
    await seenMeeting(req);
    res.json({ useCases: await previewMeetingChange(String(req.params.id), user, parseLineEdits(req.body?.lines) ?? 'all') });
  });
  r.delete('/meetings/:id', async (req, res) => {
    const user = requireUser(req);
    await seenMeeting(req);
    await deleteMeeting(String(req.params.id), user, { keepUseCases: req.query.keepUseCases === 'true' });
    res.json({ ok: true });
  });
  r.post('/meetings/:id/bot/dismiss', async (req, res) => {
    res.json(await voted(await meetings.dismissBooking(String(req.params.id), requireUser(req))));
  });
  r.post('/meetings/:id/prompts/:index/post', async (req, res) => {
    const m = await meetings.getMeeting(String(req.params.id));
    await meetings.requireFacilitator(m, requireUser(req), 'post in the call’s chat');
    // A vote's note whose change request can't be shown any more isn't sent either (services/callVotes.ts).
    const note = m.facilitatorPrompts[Number(req.params.index)];
    if (note?.callVote && !(await callVotes.showable(note.callVote, m.ontologyId))) throw new HttpError(409, 'That change request can’t be shown in the call any more, so its note isn’t posted.');
    res.json(await voted(await meetings.postPrompt(m.id, Number(req.params.index))));
  });
  // A change request put to the call for a vote (services/callVotes.ts): facilitators put it and take it off.
  r.put('/meetings/:id/call-vote', async (req, res) => {
    const user = requireUser(req);
    await seenMeeting(req);
    await callVotes.putToCall(String(req.params.id), str(req.body?.changeRequestId, 'changeRequestId', 100), user);
    res.json(await meetingFor(req));
  });
  r.delete('/meetings/:id/call-vote', async (req, res) => {
    const user = requireUser(req);
    await seenMeeting(req);
    await callVotes.takeFromCall(String(req.params.id), user);
    res.json(await meetingFor(req));
  });
  // Changes drafted from the call (services/callDrafts.ts): anyone who can see the call asks; facilitators open them.
  r.post('/meetings/:id/call-drafts', async (req, res) => {
    const user = requireUser(req);
    await seenMeeting(req);
    await callDrafts.requestDraft(String(req.params.id), str(req.body?.request, 'request', 1000), user.name, { user });
    res.json(await meetingFor(req));
  });
  r.post('/meetings/:id/call-drafts/:draftId/revise', async (req, res) => {
    const user = requireUser(req);
    await seenMeeting(req);
    await callDrafts.reviseDraft(String(req.params.id), String(req.params.draftId), str(req.body?.instruction, 'instruction', 1000), user.name, { user });
    res.json(await meetingFor(req));
  });
  r.post('/meetings/:id/call-drafts/:draftId/open', async (req, res) => {
    const user = requireUser(req);
    await seenMeeting(req);
    const { changeRequest } = await callDrafts.openDraft(String(req.params.id), String(req.params.draftId), user);
    res.json({ meeting: await meetingFor(req), changeRequest });
  });
  r.post('/meetings/:id/analyse', async (req, res) => {
    const user = requireUser(req);
    await seenMeeting(req);
    const m = await meetings.getMeeting(String(req.params.id));
    await meetings.requireAnalyst(m, user);
    ircListen.refuseWhileListening(m);
    res.json(await voted(await meetings.meetingView(await meetings.analyseMeeting(m), user)));
  });
  r.post('/meetings/:id/end', async (req, res) => {
    const m = await meetings.getMeeting(String(req.params.id));
    await meetings.requireFacilitator(m, requireUser(req), 'end this call');
    // A call followed in an IRC channel ends by Concord leaving the channel.
    if (ircListen.standalone(m)) return void res.json(await ircListen.stopListening(m.id, requireUser(req)));
    await meetings.stopSimulation(m.id);
    res.json(await voted(await meetings.endLiveMeeting(m.id)));
  });
  // Minutes or an IRC log fetched from w3.org, w3id.org or GitHub (services/minutesImport.ts): whoever may upload.
  const importLimiter = rateLimit({
    windowMs: 60 * 60_000, limit: 20,
    ...(config.sharedLimits ? { store: new DbRateStore('minutes-import') } : {}),
    standardHeaders: true, legacyHeaders: false,
    keyGenerator: (req) => (req as Request).user?.id ?? ipKeyGenerator(clientIp(req as Request)),
    validate: { trustProxy: false, xForwardedForHeader: false },
    message: { error: 'You have added a lot of minutes by link this hour. Try again later, or paste the text instead.' },
  });
  // And per address, since a demo tester account is one request away.
  const importIpLimiter = rateLimit({
    windowMs: 60 * 60_000, limit: 60,
    ...(config.sharedLimits ? { store: new DbRateStore('minutes-import-ip') } : {}),
    standardHeaders: true, legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(clientIp(req as Request)),
    validate: { trustProxy: false, xForwardedForHeader: false },
    message: { error: 'A lot of minutes have been added by link from here this hour. Try again later, or paste the text instead.' },
  });
  r.post('/ontologies/:id/meetings/import', (req, _res, next) => (requireUser(req), next()), importIpLimiter, importLimiter, async (req, res) => {
    const p = await project(req);
    const user = requireUser(req);
    const heldOn = parseHeldOn(req.body?.heldOn);
    const { url, raw } = await fetchMinutes(str(req.body?.url, 'url', 2000));
    res.status(201).json(await meetings.uploadTranscript(p, user, optStr(req.body?.title), raw, heldOn, { url }));
  });
  // Concord listening to the group's IRC channel during a call (services/ircListen.ts).
  r.post('/ontologies/:id/meetings/irc', async (req, res) => {
    const p = await project(req);
    res.status(201).json(await ircListen.startListening(p, requireUser(req), optStr(req.body?.title)));
  });
  // Reading the channel during a call Concord's bot is in.
  r.put('/meetings/:id/irc', async (req, res) => {
    const user = requireUser(req);
    await meetingFor(req);
    res.json(await ircListen.attachChannel(String(req.params.id), user, req.body?.mode, req.body?.acknowledgePublic));
  });
  // Concord writing the minutes in the channel (services/ircScribe.ts): the people who run the call steer it.
  r.post('/meetings/:id/irc/pause', async (req, res) => {
    const user = requireUser(req);
    await meetingFor(req);
    res.json(await ircListen.pauseScribe(String(req.params.id), user));
  });
  r.post('/meetings/:id/irc/resume', async (req, res) => {
    const user = requireUser(req);
    await meetingFor(req);
    res.json(await ircListen.resumeScribe(String(req.params.id), user));
  });
  r.put('/meetings/:id/irc/agenda', async (req, res) => {
    const user = requireUser(req);
    await meetingFor(req);
    res.json(await ircListen.setAgenda(String(req.params.id), user, req.body?.items));
  });
  r.post('/meetings/:id/irc/lines', async (req, res) => {
    const user = requireUser(req);
    await meetingFor(req);
    res.json(await ircListen.scribeLine(String(req.params.id), user, req.body ?? {}));
  });
  r.delete('/meetings/:id/irc/suggestions/:sid', async (req, res) => {
    const user = requireUser(req);
    await meetingFor(req);
    res.json(await ircListen.dismissSuggestion(String(req.params.id), user, String(req.params.sid)));
  });
  // A platform administrator allows Concord in a group's channel (IRC_CHANNEL_APPROVAL=admin).
  r.put('/ontologies/:id/irc-allowed', async (req, res) => {
    const user = requireUser(req);
    const found = await project(req);
    const p = await transaction(async () => {
      const current = await mustFindProject(found.id);
      return updateProject(await ircListen.allowChannel(current, user, req.body?.channel ?? null));
    });
    res.json(await summary(p, { withHealth: false, viewer: user }));
  });
  r.post('/meetings/:id/irc/stop', async (req, res) => {
    const user = requireUser(req);
    await meetingFor(req);
    res.json(await ircListen.stopListening(String(req.params.id), user));
  });
  // The relay's reports: no session, only the key it was started with. A relay reports every two seconds (two during a
  // handover); far more than that from one address is someone guessing. Kept in memory: a database write per report
  // would cost more than the report.
  const relayLimiter = rateLimit({
    windowMs: 60_000, limit: 600,
    standardHeaders: true, legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(clientIp(req as Request)),
    validate: { trustProxy: false, xForwardedForHeader: false },
    message: { error: 'Too many relay reports from here.' },
  });
  r.post('/irc/relay/:meetingId', relayLimiter, async (req, res) => {
    const auth = req.get('authorization') ?? '';
    const key = /^Bearer (\S{1,200})$/.exec(auth)?.[1];
    res.set('Cache-Control', 'no-store');
    res.json(await ircListen.relayReport(String(req.params.meetingId), key, req.body ?? {}));
  });
  r.put('/meetings/:id/minutes-link', async (req, res) => {
    const user = requireUser(req);
    await meetingFor(req);
    res.json(await setMinutesLink(String(req.params.id), user, typeof req.body?.url === 'string' ? req.body.url : ''));
  });
  r.post('/meetings/:id/propose', async (req, res) => {
    const user = requireUser(req);
    await seenMeeting(req);
    const m = await meetings.getMeeting(String(req.params.id));
    ircListen.refuseWhileListening(m);
    // Analysing first is only for those who may analyse it.
    if (!m.analysis) await meetings.requireAnalyst(m, user);
    const out = await meetings.proposeFromMeeting(m, user);
    const shown = await filterAsync(out.useCases, (u) => useCases.canSee(u, user));
    res.json({ useCases: await Promise.all(shown.map((u) => useCases.present(u, user))) });
  });
  // Live updates while a call is on, polled by the meeting page (every couple of seconds). The meeting record
  // is the log: its transcript only grows, so `from` (the lines the page has) is the cursor, and whichever
  // server instance answers reads the same record. A long-lived stream would hold one Vercel function per
  // viewer for the whole call, and only hear what happened on its own instance.
  r.get('/meetings/:id/updates', async (req, res) => {
    const m = await visible(req);
    if (meetings.simulationRunning(m)) void keepAlive(meetings.advanceSimulation(m.id)).catch((err) => console.warn(`[meeting-sim] ${(err as Error).message}`));
    meetings.recoverAnalysis(m);
    if (m.irc && m.status === 'live') void keepAlive(ircListen.checkLost(m)).catch((err) => console.warn(`[irc] ${(err as Error).message}`));
    const asked = Math.floor(Number(req.query.from));
    // A cursor past the end (or none) gets the whole transcript.
    // Once the channel's lines have been merged in (ircListen.mergeIntoCall) the transcript is in a new order: whole.
    // A page's cursor from before the merge is the one to reset: the page sends `merged` once it has the new order.
    const fresh = m.irc?.merged === undefined || req.query.merged === '1';
    const from = Number.isFinite(asked) && asked >= 0 && asked <= m.transcript.length && fresh ? asked : 0;
    const irc = await ircListen.scribeUpdates(m, req.user);
    res.json({ meeting: { ...m, transcript: [] }, from, lines: m.transcript.slice(from), ...(irc && { irc }) });
  });
  // The address the bot opens to share the board: for the people who run the call, to see what the call sees.
  r.get('/meetings/:id/board-link', async (req, res) => {
    const m = await visible(req);
    await meetings.requireFacilitator(m, req.user, 'see the shared call board’s address for');
    // Only while the bot is there to share it: a key made otherwise would open nothing.
    if (!boardShare.opensBoard(m)) throw new HttpError(409, 'Concord’s bot isn’t in this call, so nothing is shared.');
    // A simulated call has no bot to open the board, so its facilitators may open the bot's own copy, which speaks
    // with the stand-in voice: it costs nothing and reaches no one outside the call.
    res.json({ url: await boardShare.boardUrl(m.id), ...(m.source === 'simulation' ? { botUrl: await boardShare.boardUrl(m.id, { bot: true }) } : {}) });
  });
  // The call board as the bot shares it: opened with the call's board key, not a sign-in (see services/boardShare).
  const keyed = async (req: Request) => {
    const m = await boardShare.meetingForKey(String(req.params.id), req.get('x-board-key'));
    if (meetings.simulationRunning(m)) void keepAlive(meetings.advanceSimulation(m.id)).catch((err) => console.warn(`[meeting-sim] ${(err as Error).message}`));
    return m;
  };
  r.get('/call-board/:id', async (req, res) => {
    const m = await keyed(req);
    const p = await getProject(m.ontologyId);
    res.set('Cache-Control', 'no-store');
    // Only the terms' names and definitions, which is all the board looks for. A working draft held for review
    // before it is published is kept back, as it is from anyone signed out: the board then shows no terms.
    const terms = (await isHeld(p, 'draft')) ? undefined : (await ontologyStore.at(p, 'working')).view();
    res.json({ meeting: await callVotes.withVote(boardShare.boardMeeting(m)), ontology: { id: p.id, slug: p.slug, title: p.title }, view: boardShare.boardView(terms), voice: callVoice.boardVoice(m), botName: config.meetBot.botName });
  });
  r.get('/call-board/:id/updates', async (req, res) => {
    const m = await keyed(req);
    const asked = Math.floor(Number(req.query.from));
    const from = Number.isFinite(asked) && asked >= 0 && asked <= m.transcript.length ? asked : 0;
    const shown = await callVotes.withVote(boardShare.boardMeeting(m));
    res.set('Cache-Control', 'no-store');
    // The board polls this every few seconds, so a voice session past its time is ended here even when nobody speaks.
    if (m.voice) void keepAlive(callVoice.expireSession(m.id)).catch(() => undefined);
    res.json({ meeting: { ...shown, transcript: [] }, from, lines: shown.transcript.slice(from), voice: callVoice.boardVoice(m) });
  });
  // Concord's voice in the call, for the board it shares (services/callVoice.ts): only the bot's own copy, which
  // also has the call's voice key.
  const voiced = async (req: Request) => {
    const m = await keyed(req);
    await boardShare.requireVoiceKey(m.id, req.get('x-voice-key'));
    return m;
  };
  r.post('/call-board/:id/voice', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await callVoice.startVoiceSession(await voiced(req), req.body?.sdp));
  });
  r.delete('/call-board/:id/voice', async (req, res) => {
    await voiced(req);
    await callVoice.endVoiceSession(String(req.params.id), str(req.body?.session, 'session', 200));
    res.json({ ok: true });
  });
  r.post('/call-board/:id/voice/tool', async (req, res) => {
    res.json(await callVoice.voiceTool(await voiced(req), req.body?.name, req.body?.args));
  });
  r.post('/call-board/:id/voice/reply', async (req, res) => {
    res.json(await callVoice.standInReply(await voiced(req), { speaker: req.body?.speaker, text: req.body?.text }));
  });
  r.post('/webhooks/recall', async (req, res) => {
    await meetings.recallWebhook(String(req.query.meeting), String(req.query.secret), req.body);
    res.json({ ok: true });
  });

  /* ------------------- reports from the public page ------------------ */
  // Held for review: only editors, stewards and owners see them, and nothing happens until one of them acts.
  const moderator = async (req: Request) => {
    const p = await project(req);
    const user = requireUser(req);
    await requireRole(p.id, user, ['editor', 'steward', 'owner'], 'review reports from the public page');
    return { p, user };
  };
  r.get('/ontologies/:id/public-reports', async (req, res) => {
    res.json(await listPublicReports((await moderator(req)).p.id));
  });
  r.post('/ontologies/:id/public-reports/:reportId/accept', async (req, res) => {
    const { p, user } = await moderator(req);
    const reportId = String(req.params.reportId);
    const opened = async () => (await crs.listCRs(p.id)).find((c) => c.origin.type === 'public-report' && c.origin.reportId === reportId);
    const already = await opened();
    if (already) {
      await removePublicReport(reportId);
      return void res.json(await crs.detail(already));
    }
    if (!await getPublicReport(p.id, reportId)) throw new HttpError(404, 'That report has already been reviewed');
    const mine = await claimPublicReport(p.id, reportId);
    if (!mine) throw new HttpError(409, 'Someone is opening this report right now');
    const report = mine.report;
    let cr;
    try {
      cr = await crs.createChangeRequest(p, await publicReporter(), {
        title: report.title || `Problem with ${report.termName}`,
        description: `${report.description}\n\nTerm: <${report.termIri}>\n\nReported by a member of the public from the public page (${report.version === 'draft' ? 'working draft' : `version ${report.version}`}) and opened for discussion by ${user.name}. No edits were drafted from it.`,
        kind: 'bug',
        origin: { type: 'public-report', termIri: report.termIri, version: report.version, reportId },
        ops: [],
        // Saved only if this claim still holds the report, and the report leaves the queue in the same step.
        atSave: async () => transaction(async () => await convertPublicReport(mine)),
      });
    } catch (err) {
      await releasePublicReport(mine);
      throw err;
    }
    res.status(201).json(await crs.detail(cr));
  });
  r.post('/ontologies/:id/public-reports/:reportId/dismiss', async (req, res) => {
    const { p } = await moderator(req);
    await dismissPublicReport(p.id, String(req.params.reportId), optStr(req.body?.reason)?.trim().slice(0, 1000));
    res.json({ ok: true });
  });

  /* --------------- versions waiting for publication approval ------------- */
  // Published before anyone approved what goes public: owners and stewards review each and approve exactly what it publishes.
  const steward = async (req: Request) => {
    const p = await project(req);
    const user = requireUser(req);
    await requireRole(p.id, user, ['owner', 'steward'], 'review versions waiting for approval');
    return { p, user };
  };
  r.get('/ontologies/:id/public-holds', async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await listHolds((await steward(req)).p));
  });

  r.post('/ontologies/:id/public-holds/:version/approve', async (req, res) => {
    const { p, user } = await steward(req);
    await approveHold(p, user, String(req.params.version), req.body?.fingerprint);
    res.json({ ok: true });
  });

  /* ---------------------------- change requests ---------------------- */
  r.get('/ontologies/:id/change-requests', async (req, res) => {
    const status = optStr(req.query.status);
    res.json((await Promise.all((await crs.listCRs((await project(req)).id)).filter((c) => !status || shownStatus(c) === status).map(async (c) => ({ ...(await useCases.crForViewer(c, req.user)), approval: undefined })))));
  });

  // A request drafted from use cases is published only as an editor approved it: what it would publish, then the approval of exactly that.
  r.get('/change-requests/:id/publication', async (req, res) => {
    const cr = await crs.getCR(String(req.params.id));
    // Withheld from this viewer (a use case it came from isn't shared with them): so is what it would publish.
    if (await useCases.crWithheld(cr, requireUser(req))) throw new HttpError(404, 'No such change request');
    if (!crs.needsPublicationApproval(cr)) throw new HttpError(404, 'This request doesn’t need its publication approved');
    res.set('Cache-Control', 'no-store').json(await crs.publicationPreview(cr));
  });
  r.post('/change-requests/:id/approve-publication', async (req, res) => {
    const cr = await crs.approvePublication(await crs.getCR(String(req.params.id)), requireUser(req), req.body?.fingerprint);
    res.json(await crOut(cr, req));
  });

  r.post('/ontologies/:id/change-requests', async (req, res) => {
    const p = await project(req);
    const user = requireUser(req);
    const b = req.body ?? {};
    const kind: ChangeRequestKind = ['feature', 'bug', 'gap', 'editorial', 'deprecation'].includes(b.kind) ? b.kind : 'feature';
    await ensureContributor(p, user);
    // Check cited use cases before creating anything: the same rule linking applies, so a draft,
    // archived or withdrawn use case is refused here rather than after the change request exists.
    const useCaseIds: string[] = Array.isArray(b.useCaseIds) ? b.useCaseIds.map(String) : [];
    await useCases.assertCitable(useCaseIds, user, p.id);
    const cr = await crs.createChangeRequest(p, user, {
      title: optStr(b.title) ?? '',
      description: optStr(b.description) ?? '',
      kind,
      origin: { type: 'direct' },
      ops: Array.isArray(b.ops) ? b.ops : undefined,
      naturalLanguage: Array.isArray(b.ops) ? undefined : (optStr(b.naturalLanguage) ?? [optStr(b.title), optStr(b.description)].filter(Boolean).join('\n\n')),
      submit: !!b.submit,
      // A cited use case may be withdrawn while the request is drafted. So the check is made again,
      // under the consent lock, at the moment the request is first stored, and linked in the same
      // step: if it fails, nothing was ever stored or shown.
      commit: useCaseIds.length
        ? (draft, store) =>
            useCases.withConsentLock(p.id, async () => {
              await useCases.assertCitable(useCaseIds, user, p.id);
              await store();
              await useCases.linkChangeRequest(draft, useCaseIds, user);
            })
        : undefined,
    });
    res.status(201).json(await crOut(await crs.getCR(cr.id), req));
  });

  r.post('/ontologies/:id/bug-reports', async (req, res) => {
    const p = await project(req);
    const user = requireUser(req);
    await ensureContributor(p, user);
    const title = str(req.body?.title, 'title', 300);
    const description = optStr(req.body?.description) ?? '';
    const termIri = optStr(req.body?.termIri);
    const cr = await crs.createChangeRequest(p, user, {
      title,
      description: termIri ? `${description}\n\nTerm: <${termIri}>` : description,
      kind: 'bug',
      origin: { type: 'bug-report' },
      // It goes to the group at once, with the fix drafted from it. With none there is nothing to review yet: it waits
      // for an editor instead (services/waiting.ts).
      submit: 'with-edits',
      naturalLanguage: `Bug report${termIri ? ` about <${termIri}>` : ''}: ${title}\n\n${description}`,
    });
    res.status(201).json(await crOut(cr, req));
  });

  r.post('/ontologies/:id/code-list-edits', async (req, res) => {
    const user = requireUser(req);
    const cr = await proposeCodeListEdit(await project(req), user, req.body ?? {});
    res.status(201).json(await crOut(cr, req));
  });

  r.post('/ontologies/:id/term-edits', async (req, res) => {
    const cr = await proposeTermEdit(await project(req), requireUser(req), req.body ?? {});
    res.status(201).json(await crOut(cr, req));
  });

  const cr = async (req: Request) => await crs.getCR(String(req.params.id));
  /** The review round a decision was made on (`round` in the body): required, so a decision on a version that has since changed is refused. */
  const decisionRound = (req: Request) => {
    const round = req.body?.round;
    if (!Number.isInteger(round) || round < 1) throw new HttpError(400, 'round is required: the review round of the version you are deciding on (from the change request)');
    return round as number;
  };
  r.get('/change-requests/:id', async (req, res) => res.json(await crOut(await cr(req), req)));
  // The edits as a Turtle diff. Withheld like the change request itself when it draws on a use case the viewer can't see.
  r.get('/change-requests/:id/turtle-diff', async (req, res) => {
    const c = await cr(req);
    if (await useCases.crWithheld(c, req.user)) throw new HttpError(404, 'No such change request');
    const diff = await turtleDiff(c);
    // Building the diff takes a while: a source use case may have been withdrawn or made private meanwhile.
    // So check again, and send, under the consent lock, which every withdrawal and visibility change waits
    // for (on every instance). Accepted limit: a meeting's own visibility doesn't take it, so a meeting hidden in
    // the instant between this check and the send isn't caught.
    await useCases.withConsentLock(c.ontologyId, async () => {
      if (await useCases.crWithheld(await cr(req), req.user)) throw new HttpError(404, 'No such change request');
      res.json(diff);
    });
  });
  r.patch('/change-requests/:id', async (req, res) => res.json(await crOut(await crs.updateOps(await cr(req), requireUser(req), req.body ?? {}), req)));
  r.post('/change-requests/:id/submit', async (req, res) => res.json(await crOut(await crs.submit(await cr(req), requireUser(req)), req)));
  r.post('/change-requests/:id/reviews', async (req, res) => {
    const decision = req.body?.decision;
    if (!['approve', 'request-changes', 'object', 'comment'].includes(decision)) throw new HttpError(400, 'decision must be approve, request-changes, object or comment');
    res.json(await crOut(await crs.addReview(await cr(req), requireUser(req), decision, optStr(req.body?.comment), decision === 'comment' ? undefined : decisionRound(req)), req));
  });
  r.post('/change-requests/:id/votes', async (req, res) => {
    const choice = req.body?.choice;
    if (!['yes', 'no', 'abstain'].includes(choice)) throw new HttpError(400, 'choice must be yes, no or abstain');
    res.json(await crOut(await crs.addVote(await cr(req), requireUser(req), choice, optStr(req.body?.comment), decisionRound(req)), req));
  });
  r.post('/change-requests/:id/merge', async (req, res) => res.json(await crOut(await crs.merge(await cr(req), requireUser(req)), req)));
  r.post('/change-requests/:id/withdraw', async (req, res) => res.json(await crOut(await crs.withdraw(await cr(req), requireUser(req)), req)));
  r.post('/change-requests/:id/propose-again', async (req, res) => {
    const user = requireUser(req);
    const old = await cr(req);
    await ensureContributor(await getProject(old.ontologyId), user);
    res.status(201).json(await crOut(await crs.getCR((await crs.proposeAgain(old, user)).id), req));
  });
  r.post('/change-requests/:id/close', async (req, res) => {
    const user = requireUser(req);
    res.json(await crOut(await crs.closeWithAnswer(await cr(req), user, str(req.body?.answer, 'answer', 4000)), req));
  });
  r.post('/change-requests/:id/revise', async (req, res) => res.json(await crOut(await crs.revise(await cr(req), requireUser(req), str(req.body?.instruction, 'instruction', 4000)), req)));
  r.post('/change-requests/:id/retriage', async (req, res) => {
    const user = requireUser(req);
    const request = await cr(req);
    if (request.status === 'merged' || request.status === 'released')
      throw new HttpError(409, 'This request was already merged. Its original checks are kept with the change.');
    res.json(await crOut(await withTriageBudget(user, async () => crs.advance(await crs.triage(request))), req));
  });

  /* ------------------------------ releases --------------------------- */
  r.get('/ontologies/:id/releases', async (req, res) => {
    const list = await releases.listReleases((await project(req)).id);
    res.json(await Promise.all(list.map((r) => releases.releaseListItem(r, req.user))));
  });
  // Runs the reasoner (cached by content), so only for people signed in.
  r.get('/ontologies/:id/releases/next', async (req, res) => {
    requireUser(req);
    res.json(await releases.releasePlan(await project(req)));
  });
  r.post('/ontologies/:id/releases', async (req, res) => {
    res.status(201).json(await relOut(req, await releases.draftRelease(await project(req), requireUser(req), optStr(req.body?.notes))));
  });
  r.get('/releases/:id', async (req, res) => res.json(await relOut(req, await releases.getRelease(String(req.params.id)))));
  r.post('/releases/:id/votes', async (req, res) => {
    const choice = req.body?.choice;
    if (!['yes', 'no', 'abstain'].includes(choice)) throw new HttpError(400, 'choice must be yes, no or abstain');
    res.json(await relOut(req, await releases.voteOnRelease(await releases.getRelease(String(req.params.id)), requireUser(req), choice, optStr(req.body?.comment))));
  });
  r.post('/releases/:id/veto', async (req, res) => {
    const user = requireUser(req);
    res.json(await relOut(req, await releases.vetoRelease(await releases.getRelease(String(req.params.id)), user, str(req.body?.reason, 'reason', 2000), Array.isArray(req.body?.changeRequestIds) ? req.body.changeRequestIds.map(String) : undefined)));
  });
  r.delete('/releases/:id/veto', async (req, res) => {
    res.json(await relOut(req, await releases.liftVeto(await releases.getRelease(String(req.params.id)), requireUser(req))));
  });
  r.post('/releases/:id/publish', async (req, res) => {
    res.json(await relOut(req, await releases.publishRelease(await releases.getRelease(String(req.params.id)), requireUser(req), optStr(req.body?.expectedVersion))));
  });

  /* -------------------------- federations (Advanced) ------------------- */
  r.get('/federations', async (req, res) => {
    requireUser(req);
    res.json(await listFederations());
  });
  r.post('/federations', async (req, res) => {
    const f = await createFederation(requireUser(req), { title: str(req.body?.title, 'title', 120), description: optStr(req.body?.description), members: req.body?.members, parentId: req.body?.parentId });
    res.status(201).json(await federationDetail(f, req.user));
  });
  r.get('/federations/:fed', async (req, res) => res.json(await federationDetail(await findFederation(String(req.params.fed)), requireUser(req))));
  r.patch('/federations/:fed', async (req, res) => {
    const f = await updateFederation(await findFederation(String(req.params.fed)), requireUser(req), {
      title: req.body?.title === undefined ? undefined : str(req.body.title, 'title', 120),
      description: req.body?.description === undefined ? undefined : String(req.body.description).slice(0, 4000),
      members: req.body?.members,
      parentId: req.body?.parentId,
    });
    res.json(await federationDetail(f, req.user));
  });
  r.get('/federations/:fed/check', async (req, res) => {
    requireUser(req);
    res.json(await checkFederationNow(await findFederation(String(req.params.fed))));
  });
  r.post('/federations/:fed/forks', async (req, res) => {
    const f = await forkFederation(await findFederation(String(req.params.fed)), requireUser(req), { title: optStr(req.body?.title), kind: optStr(req.body?.kind) });
    res.status(201).json(await federationDetail(f, req.user));
  });
  r.post('/federations/:fed/propose-back', async (req, res) => {
    const original = await proposeBack(await findFederation(String(req.params.fed)), requireUser(req), optStr(req.body?.note));
    res.json(await federationDetail(original, req.user));
  });
  r.post('/federations/:fed/proposals/:proposal', async (req, res) => {
    const f = await decideProposal(await findFederation(String(req.params.fed)), String(req.params.proposal), requireUser(req), req.body?.accept === true);
    res.json(await federationDetail(f, req.user));
  });
  r.post('/federations/:fed/upstream', async (req, res) => {
    const out = await proposeUpstream(await findFederation(String(req.params.fed)), requireUser(req), {
      ontologyId: str(req.body?.ontologyId, 'ontologyId', 100),
      terms: Array.isArray(req.body?.terms) ? req.body.terms.map(String).slice(0, 100) : [],
      title: optStr(req.body?.title),
      description: optStr(req.body?.description),
    });
    res.status(201).json({ ...out, changeRequest: await crOut(out.changeRequest, req) });
  });
  r.get('/federations/:fed/compare/:other', async (req, res) => {
    requireUser(req);
    res.json(await compareFederations(await findFederation(String(req.params.other)), await findFederation(String(req.params.fed))));
  });
  r.get('/federations/:fed/releases', async (req, res) => {
    requireUser(req);
    res.json((await listFederationReleases((await findFederation(String(req.params.fed))).id)).map(releaseOut));
  });
  r.get('/federations/:fed/release-plan', async (req, res) => {
    requireUser(req);
    res.json(await releasePlanOut(await findFederation(String(req.params.fed))));
  });
  r.post('/federations/:fed/releases', async (req, res) => {
    const rel = await publishFederationRelease(await findFederation(String(req.params.fed)), requireUser(req), { version: optStr(req.body?.version), notes: optStr(req.body?.notes) });
    res.status(201).json(releaseOut(rel));
  });
  r.get('/ontologies/:id/federations', async (req, res) => {
    const p = await project(req);
    res.json((await federationsOf(p.id)).map((f) => ({ ...f, committed: !!p.committedFederations?.includes(f.id) })));
  });
  r.post('/ontologies/:id/federations/:fed/commitment', async (req, res) => {
    const f = await findFederation(String(req.params.fed));
    await setCommitment(await project(req), f, req.body?.committed === true, requireUser(req));
    res.json(await federationDetail(f, req.user));
  });

  /* -------------------------- development forks ---------------------- */
  const fork = async (req: Request) => await forks.mustFindFork(String(req.params.fork), await project(req));
  r.get('/ontologies/:id/forks', async (req, res) => {
    res.json(await Promise.all((await forks.listForks((await project(req)).id)).map((f) => forks.forkSummary(f))));
  });
  r.post('/ontologies/:id/forks', async (req, res) => {
    const f = await forks.createFork(await project(req), requireUser(req), { name: str(req.body?.name, 'name', 80), purpose: optStr(req.body?.purpose) });
    res.status(201).json(await forks.forkDetail(f));
  });
  r.get('/forks', async (req, res) => {
    res.json(await Promise.all((await forks.forksOwnedBy(requireUser(req).id)).map((f) => forks.forkSummary(f))));
  });
  r.get('/ontologies/:id/forks/:fork', async (req, res) => res.json(await forks.forkDetail(await fork(req))));
  r.get('/ontologies/:id/forks/:fork/check', async (req, res) => res.json(await forks.checkFork(await fork(req))));
  r.get('/ontologies/:id/forks/:fork/validation', async (req, res) => {
    const p = await project(req);
    const f = await fork(req);
    const graph = await ontologyStore.graphAt(p, f.head);
    res.json(applyImportRules(await validate(graph, { cqs: await competencyTests(p.id), reasoner: 'owl', fair: await fairContext(graph.ontologyIRI, p.id), imports: await hostedImportClosure(graph) }), p.governance?.importChecks));
  });
  r.post('/ontologies/:id/forks/:fork/edits', async (req, res) => {
    const b = req.body ?? {};
    res.json(
      await forks.editFork(await fork(req), req.user, {
        description: optStr(b.description),
        terms: Array.isArray(b.terms) ? b.terms : undefined,
        ops: Array.isArray(b.ops) ? b.ops : undefined,
        message: optStr(b.message),
      }),
    );
  });
  r.post('/ontologies/:id/forks/:fork/propose', async (req, res) => {
    const out = await forks.proposeFork(await fork(req), req.user, { title: optStr(req.body?.title), description: optStr(req.body?.description) });
    res.json({ fork: out.fork, changeRequest: await crs.detail(out.changeRequest) });
  });
  r.post('/ontologies/:id/forks/:fork/sync', async (req, res) => res.json(await forks.syncFork(await fork(req), req.user)));
  r.post('/ontologies/:id/forks/:fork/discard', async (req, res) => {
    const terms = req.body?.all === true ? 'all' : Array.isArray(req.body?.terms) ? req.body.terms.filter((t: unknown): t is string => typeof t === 'string' && !!t.trim()) : [];
    if (terms !== 'all' && !terms.length) throw new HttpError(400, 'Name the terms whose changes to discard, or send all: true');
    res.json(await forks.discardForkChanges(await fork(req), req.user, terms, { includeRelated: req.body?.includeRelated === true }));
  });
  r.post('/ontologies/:id/forks/:fork/close', async (req, res) => res.json(await forks.closeFork(await fork(req), req.user)));

  /* ------------------------------- agents ---------------------------- */
  /* ----------------------- OAuth for MCP clients ----------------------- */
  // The consent page: an MCP client sent the person here to approve the connection.
  r.get('/oauth/requests/:id', async (req, res) => res.json(await describeRequest(String(req.params.id))));
  r.post('/oauth/requests/:id/approve', async (req, res) => {
    // A JSON body forces a CORS preflight, so another site can't approve on someone's behalf with a form post.
    if (!req.is('application/json')) throw new HttpError(415, 'Send JSON');
    res.json(await approveRequest(String(req.params.id), requireUser(req)));
  });
  r.post('/oauth/requests/:id/deny', async (req, res) => res.json(await denyRequest(String(req.params.id))));
  r.get('/oauth/connections', async (req, res) => res.json(await listConnections(requireUser(req).id)));
  r.delete('/oauth/connections/:id', async (req, res) => {
    await disconnect(requireUser(req).id, String(req.params.id));
    res.status(204).end();
  });

  r.get('/agent-tokens', async (req, res) => res.json(await listAgentTokens(requireUser(req).id)));
  r.post('/agent-tokens', async (req, res) => res.status(201).json(await createAgentToken(requireUser(req).id, optStr(req.body?.name) ?? 'My agent')));
  r.delete('/agent-tokens/:id', async (req, res) => {
    await deleteAgentToken(requireUser(req).id, String(req.params.id));
    res.status(204).end();
  });
  r.get('/ontologies/:id/agent-reports', async (req, res) => res.json(await listAgentReports((await project(req)).id)));
  r.get('/agent-reports/:id', async (req, res) => res.json(await getAgentReport(String(req.params.id))));
  r.post('/ontologies/:id/agent-reports', async (req, res) => {
    const b = req.body ?? {};
    const kind = ['missing-concept', 'does-not-fit', 'bug', 'question'].includes(b.kind) ? b.kind : 'missing-concept';
    res.status(201).json(
      await reportGap(await project(req), requireUser(req), { agentName: optStr(b.agentName) ?? 'Web form', kind, summary: str(b.summary, 'summary', 300), details: optStr(b.details) ?? '', context: optStr(b.context) }),
    );
  });

  /* ---------------------- connected apps and autopilot ---------------- */
  mountAppChecks(r);
  mountGithubApp(r);
  mountGithubPublish(r);
  mountGithubMinutes(r);

  /* ------------------------------ simulation ------------------------- */
  // The ontology to simulate, the demo unless another is named: refused for one other people really use.
  const simulated = async (req: Request) => {
    const user = requireUser(req);
    const p = await mustFindProject(optStr(req.body?.ontologyId) ?? DEMO_SLUG);
    if (!(await maySimulate(p, user))) throw new HttpError(403, 'Only the demo, or a group you run with a demo account, can be simulated');
    return p;
  };
  r.post('/simulation/step', async (req, res) => {
    demoOnly();
    // It acts as simulated members and returns their activity, so only for signed-in testers.
    const p = await simulated(req);
    // The same projection as the activity feed: nothing about use cases or calls this tester may not see.
    res.json({ events: await useCases.visibleActivity(await step(p.id, req.user?.id), req.user) });
  });
  r.post('/simulation/clock', async (req, res) => {
    demoOnly();
    const p = await simulated(req);
    const days = Number(req.body?.advanceDays);
    if (!Number.isFinite(days) || days <= 0 || days > 60) throw new HttpError(400, 'advanceDays must be between 0 and 60');
    await advanceClock(days, p.id);
    res.json({ ontologyId: p.id, clockOffsetMs: ontologyOffset(p.id), now: nowFor(p.id).toISOString() } satisfies OntologyClock);
  });
  r.post('/simulation/reset', async (req, res) => {
    demoOnly();
    if (!mayResetDemo(req.user)) throw new HttpError(403, 'Only an administrator can reset the shared demo');
    await resetAll();
    res.json({ ok: true });
  });

  /* ------------------------------ activity --------------------------- */
  r.get('/activity', async (req, res) => {
    const id = optStr(req.query.ontologyId);
    const all = await useCases.visibleActivity(await listActivity(id ? (await mustFindProject(id)).id : undefined, 300), req.user);
    // Meetings are working group business, and so is what happens to them; a call waiting for
    // approval (and what's been said about it) is for facilitators only.
    const hidden = async (a: (typeof all)[number]) => {
      if (!a.type.startsWith('meeting.')) return false;
      if (!req.user) return true;
      const mid = /\/meetings\/(mtg_[\w-]+)/.exec(a.link ?? '')?.[1];
      const m = mid ? await get<Meeting>('meetings', mid) : undefined;
      if (m) return !await meetings.meetingView(m, req.user);
      // A call that's gone (withdrawn, perhaps while it waited for approval): only facilitators see what happened to it.
      return !!mid && !await meetings.canFacilitate({ ontologyId: a.ontologyId ?? '' }, req.user);
    };
    // One at a time with a loop: filter() would take each async check's promise as true and show everything.
    const shown: typeof all = [];
    for (const a of all) {
      if (shown.length >= 100) break;
      if (!(await hidden(a))) shown.push(a);
    }
    res.json(shown);
  });

  /* ------------------------------ feedback --------------------------- */
  const pathwayOf = (p: unknown): Pathway => (p === 'general' || p === 'changes' ? p : 'structured');
  r.get('/feedback/questions', (req, res) =>
    res.json(questionsFor({ pathway: pathwayOf(req.query.pathway), since: optStr(req.query.since), role: optStr(req.query.role), version: optStr(req.query.version) })),
  );
  r.post('/feedback/chat', async (req, res) => {
    const b = req.body ?? {};
    res.json(
      await feedbackChat({
        pathway: pathwayOf(b.pathway),
        messages: Array.isArray(b.messages) ? b.messages.slice(-60) : [],
        answers: b.answers ?? {},
        currentQuestionId: optStr(b.currentQuestionId),
        since: optStr(b.since),
        role: optStr(b.role),
        version: optStr(b.version),
      }),
    );
  });
  r.get('/feedback/publishing', (_req, res) => res.json({ enabled: issuesEnabled(), noticeVersion: PUBLIC_NOTICE_VERSION }));
  r.post('/feedback', async (req, res) => {
    const b = req.body ?? {};
    // An opt-in public summary is checked before anything is stored, so the tester can fix it.
    const summary: string | undefined = b.publish && typeof b.publish === 'object' ? b.publish.summary : undefined;
    if (b.publish) checkPublicSummary(summary);
    const sub = await submitFeedback(
      req.user,
      {
        pathway: pathwayOf(b.pathway),
        answers: b.answers ?? {},
        transcript: Array.isArray(b.transcript) ? b.transcript.slice(-200) : [],
        usedVoice: !!b.usedVoice,
        name: optStr(b.name),
        email: optStr(b.email),
        role: optStr(b.role),
        themes: Array.isArray(b.themes) ? b.themes.filter((t: unknown) => typeof t === 'string').slice(0, 20) : undefined,
        appVersion: optStr(b.appVersion),
        appCommit: optStr(b.appCommit),
        sinceVersion: optStr(b.sinceVersion),
      },
      await testerForSaving(req, res),
    );
    if (summary === undefined) return void res.status(201).json(sub);
    // Posted as a GitHub issue; the tester is told the number if GitHub answers quickly.
    const { withdrawToken } = await queuePublication(sub.id, summary);
    await processWithin(sub.id);
    res.status(201).json({ ...sub, publication: { ...status((await publicationFor(sub.id))!), withdrawToken } });
  });
  r.post('/feedback/:id/publication/withdraw', async (req, res) => {
    res.json(await withdrawPublication(String(req.params.id), req.body?.token));
  });
  r.post('/feedback/:id/publication/resolve', async (req, res) => {
    feedbackAdmin(req);
    const { action, issue, comment, ref } = req.body ?? {};
    if (typeof ref !== 'string' || !ref) throw new HttpError(400, 'ref (from the list of summaries waiting for you) is required');
    let a: AdminAction;
    if (action === 'adopt') {
      if (!Number.isSafeInteger(issue) || issue <= 0) throw new HttpError(400, 'issue must be an issue number');
      a = { action, issue };
    } else if (action === 'comment') {
      if (!Number.isSafeInteger(comment) || comment <= 0) throw new HttpError(400, 'comment must be a comment id');
      a = { action, comment };
    } else if (action === 'check' || action === 'repost' || action === 'confirm') a = { action };
    else throw new HttpError(400, 'action must be check, adopt, repost, confirm or comment');
    res.json(await resolvePublication(String(req.params.id), a, ref));
  });
  // Public summaries waiting for an administrator, listed apart from feedback (whose row may be deleted).
  r.get('/feedback/publications/attention', async (req, res) => {
    feedbackAdmin(req);
    res.json(await publicationsNeedingAdmin());
  });
  // The hourly triage routine: reads its queue and writes only through these, with its own token.
  const triageAuth = (req: Request) => {
    if (!triageEnabled()) throw new HttpError(404, 'Triage is not switched on');
    if (!triageTokenMatches(req.header('authorization'))) throw new HttpError(401, 'Triage token required');
  };
  r.get('/feedback/triage/queue', async (req, res) => {
    triageAuth(req);
    res.json(await triageQueue());
  });
  r.post('/feedback/triage/:issue', async (req, res) => {
    triageAuth(req);
    const n = Number(req.params.issue);
    if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Not an issue number');
    res.json(await triagePublication(n, req.body ?? {}));
  });

  /* ------------------------------ alpha testing ------------------------ */
  r.get('/alpha/me', async (req, res) => res.json(await alphaMe(req)));
  r.post('/alpha/visit', async (req, res) => {
    const tester = await testerForSaving(req, res);
    if (!tester) throw new HttpError(401, 'Sign in to save the version you tested');
    const b = req.body ?? {};
    res.json(await recordVersion(tester, { version: b.version, commit: b.commit, role: b.role }));
  });
  const feedbackAdmin = (req: Request) => {
    // Only deployment administrators (ADMIN_WEBIDS or ADMIN_EMAILS, in a session signed in with Google, GitHub or Solid). Ontology roles
    // don't count: in demo mode anyone can give themselves one, or play a persona who has one.
    const user = requireUser(req);
    if (!user.isPlatformAdmin || user.simulated) throw new HttpError(403, 'Only administrators of this deployment can read feedback');
  };
  r.get('/feedback', async (req, res) => {
    feedbackAdmin(req);
    res.json(
      (await Promise.all((await listFeedback()).map(async (s) => {
        const pub = await publicationFor(s.id);
        return pub ? { ...s, publication: { ...status(pub), id: pub.id, summary: pub.summary, adminNeeded: pub.adminNeeded } } : s;
      }))),
    );
  });
  r.get('/feedback/summary', async (req, res) => {
    feedbackAdmin(req);
    res.json(await summariseFeedback());
  });
  // Testers' feedback read straight from their pods, as the admin's own WebID (only if they signed in with Solid).
  r.get('/feedback/pods', async (req, res) => {
    feedbackAdmin(req);
    if (!adminLoginsKept()) throw new HttpError(503, 'Reading testers’ pods is off on this server: it needs CONCORD_ENCRYPTION_KEY to keep your Solid sign-in.');
    const login = await adminLoginFor(req);
    // Where people keep their own pods, reads go only inside the testers' pods Concord knows (solidOidc.ts inPods).
    const pods = config.solidOwnPods ? { pods: (await solid.pods()).map((p) => p.podUrl) } : {};
    const read = login ? await podReader(login, pods) : undefined;
    // Their Solid login is kept for the browser session that signed in (sealed in the database with CONCORD_ENCRYPTION_KEY, else in memory): sign-out, another browser or an expired token ends it.
    if (!login || !read) throw new HttpError(403, 'Your Solid sign-in has ended. Sign out and sign in with your WebID again to read the pods.');
    res.json(await readPodFeedback({ webId: login.webId, get: read }));
  });
  r.post('/transcribe', express.raw({ type: ['audio/*', 'application/octet-stream'], limit: config.bodyLimits.audio }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'Send audio as the request body');
    res.json({ text: await transcribe(req.body, req.header('content-type') ?? 'audio/webm') });
  });

  /* -------------------------- waiting for you ------------------------- */
  // What needs this person, in every ontology they have a part in, or in one (services/waiting.ts).
  r.get('/me/waiting', async (req, res) => {
    const user = requireUser(req);
    const id = optStr(req.query.ontologyId);
    res.json(id ? await waiting.waitingIn(await mustFindProject(id), user) : await waiting.waitingFor(user));
  });
  // They have opened the page this news is about, so it stops being news.
  r.post('/me/waiting/seen', async (req, res) => {
    const user = requireUser(req);
    await waiting.markNewsSeen(await mustFindProject(String(req.body?.ontologyId)), user, String(req.body?.id));
    res.status(204).end();
  });
  // The author (or someone who took part) has seen a change's history up to this many entries, so replies up to there aren't news.
  r.post('/change-requests/:id/seen', async (req, res) => {
    await waiting.markSeen(await crs.getCR(String(req.params.id)), requireUser(req), Number(req.body?.entries));
    res.status(204).end();
  });
  r.get('/me/feed', async (req, res) => res.json(await waitingFeed.feedStatus(requireUser(req).id)));
  r.post('/me/feed', async (req, res) => {
    requireJson(req, 'the request');
    res.status(201).json(await waitingFeed.createFeed(requireUser(req).id));
  });
  r.delete('/me/feed', async (req, res) => {
    await waitingFeed.removeFeed(requireUser(req).id);
    res.status(204).end();
  });

  /* ------------------------------- profile --------------------------- */
  r.get('/me/storage', async (req, res) => {
    const user = requireUser(req);
    res.json({ webId: user.webId, podUrl: user.podUrl, solid: !!config.solid.serverUrl });
  });

  return r;
}
