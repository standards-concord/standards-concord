import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { defineConfig, devices } from '@playwright/test';
import { API_PORT, API_URL_B } from './api-servers';

/**
 * End-to-end tests for Concord.
 *
 *   pnpm test:e2e              local: boots a fresh API server and the web app, runs everything
 *   E2E_MODE=preview pnpm test:e2e   same, but against the production build (what Vercel serves)
 *   E2E_API=vercel E2E_DATABASE_URL=postgres://… pnpm test:e2e
 *                              the API as the Vercel function (scripts/vercel-build.mjs), on that Postgres
 *   E2E_TWO_SERVERS=1          with E2E_API=vercel: also serve the same package on E2E_API_PORT_B (A + 3)
 *   pnpm test:e2e:live         read-only smoke tests against the deployed site (LIVE_URL)
 *
 * The local servers use their own ports and a throwaway data directory, so a `pnpm dev`
 * you already have running (and its data) is left alone.
 */
const mode = process.env.E2E_MODE === 'preview' ? 'preview' : 'dev';
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 5183);
/** Stand-in for GitHub's issues API, so tester feedback can be filed as issues offline. */
export const GITHUB_STUB_PORT = Number(process.env.E2E_GITHUB_STUB_PORT ?? 8799);
/** A small IRC server (e2e/irc-stub.mjs) for Concord to listen to, and its control port for the tests. */
export const IRC_STUB_PORT = Number(process.env.E2E_IRC_STUB_PORT ?? 8803);
export const IRC_CONTROL_PORT = Number(process.env.E2E_IRC_CONTROL_PORT ?? 8804);
/** `vercel`: the API is the Vercel function the build packages, served by scripts/vercel-serve.mjs, on Postgres. */
const vercelApi = process.env.E2E_API === 'vercel';
if (vercelApi && !process.env.E2E_DATABASE_URL) throw new Error('E2E_API=vercel needs E2E_DATABASE_URL: an empty Postgres database for the run');
const dataDir = process.env.E2E_DATA_DIR ?? path.join(os.tmpdir(), `concord-e2e-${process.pid}`);
const root = path.resolve(import.meta.dirname, '..');
// The co-lead bot's calendar feed: meetings.spec.ts writes invites here and asks the server to re-read it.
const botCalendar = (process.env.E2E_BOT_ICS ??= path.join(dataDir, 'bot-calendar.ics'));
fs.mkdirSync(path.dirname(botCalendar), { recursive: true });
fs.writeFileSync(botCalendar, 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Concord e2e//EN\r\nEND:VCALENDAR\r\n');
/**
 * The Concord GitHub App, against the stand-in: a key pair made for this run (the server signs
 * with the private key, the stand-in checks with the public one), and fixed test-only secrets.
 * app-checks-github.spec.ts signs webhook deliveries with the same secret.
 */
export const GITHUB_APP_WEBHOOK_SECRET = 'e2e-only-github-app-webhook-secret';
export const GITHUB_PUBLISH_WEBHOOK_SECRET = 'e2e-only-github-publish-webhook-secret';
const githubAppKeys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const githubApp = { id: '424242', clientId: 'Iv1.e2e-concord', clientSecret: 'e2e-only-github-app-client-secret' };
const live = process.env.LIVE_URL ?? 'https://standards-concord.vercel.app';
const runningLive = process.argv.some((a) => a === '--project=live' || a === 'live');

// Both function processes use the same database, secrets and offline services.
const apiEnv = {
  ...(vercelApi ? { VERCEL: '1', DATABASE_URL: process.env.E2E_DATABASE_URL! } : {}),
  CONCORD_DATA_DIR: dataDir,
  WEB_URL: `http://localhost:${WEB_PORT}`,
  DEMO_MODE: 'true',
  // Public reporting needs its own secret; this one is only for the test server.
  REPORT_SECRET: 'e2e-only-public-report-secret-0123456789abcdef',
  // Keep the tests deterministic and offline: no real LLM, pods or GitHub.
  LLM_PROVIDER: 'simulated',
  ANTHROPIC_API_KEY: '',
  SOLID_SERVER_URL: '',
  GOOGLE_CLIENT_ID: '',
  GITHUB_CLIENT_ID: '',
  // Every test validates from the same address.
  VALIDATE_RATE_LIMIT: '1000',
  VALIDATE_PER_CLIENT: '100',
  VALIDATE_QUEUE: '32',
  VALIDATE_JSONLD_QUEUE: '32',
  // Invite-by-email, with the bot's calendar read from a local file and no Recall.ai key.
  MEET_BOT_EMAIL: 'concord.bot@example.org',
  MEET_BOT_ICS_URL: pathToFileURL(botCalendar).href,
  RECALL_API_KEY: '',
  // Feedback is filed as GitHub issues, to the local stand-in.
  FEEDBACK_GITHUB_TOKEN: 'e2e-feedback-token',
  FEEDBACK_GITHUB_API: `http://localhost:${GITHUB_STUB_PORT}`,
  FEEDBACK_GITHUB_REPO: 'standards-concord/standards-concord',
  // The Concord GitHub App and GitHub Actions' run tokens, both from the stand-in.
  GITHUB_APP_ID: githubApp.id,
  GITHUB_APP_SLUG: 'concord-e2e',
  GITHUB_APP_PRIVATE_KEY: githubAppKeys.privateKey,
  GITHUB_APP_WEBHOOK_SECRET,
  GITHUB_APP_CLIENT_ID: githubApp.clientId,
  GITHUB_APP_CLIENT_SECRET: githubApp.clientSecret,
  GITHUB_APP_API_URL: `http://localhost:${GITHUB_STUB_PORT}`,
  GITHUB_APP_WEB_URL: `http://localhost:${GITHUB_STUB_PORT}`,
  // The Concord publishing app (an ontology's home on GitHub): the same stand-in app, under its own slug.
  GITHUB_PUBLISH_APP_ID: githubApp.id,
  GITHUB_PUBLISH_APP_SLUG: 'concord-publishing',
  GITHUB_PUBLISH_APP_PRIVATE_KEY: githubAppKeys.privateKey,
  GITHUB_PUBLISH_APP_WEBHOOK_SECRET: GITHUB_PUBLISH_WEBHOOK_SECRET,
  GITHUB_PUBLISH_APP_CLIENT_ID: githubApp.clientId,
  GITHUB_PUBLISH_APP_CLIENT_SECRET: githubApp.clientSecret,
  // "Concord minutes", which posts meeting comments on issues (no webhook): the same test key, switched on.
  MINUTES_COMMENTS: 'on',
  GITHUB_MINUTES_APP_ID: githubApp.id,
  GITHUB_MINUTES_APP_SLUG: 'concord-minutes',
  GITHUB_MINUTES_APP_PRIVATE_KEY: githubAppKeys.privateKey,
  GITHUB_MINUTES_APP_CLIENT_ID: githubApp.clientId,
  GITHUB_MINUTES_APP_CLIENT_SECRET: githubApp.clientSecret,
  DATACITE_API_URL: `http://localhost:${GITHUB_STUB_PORT}/__datacite`,
  W3ID_RAW_URL: `http://localhost:${GITHUB_STUB_PORT}/__w3id/raw`,
  W3ID_RESOLVER_URL: `http://localhost:${GITHUB_STUB_PORT}/__w3id/r`,
  GITHUB_OIDC_ISSUER: `http://localhost:${GITHUB_STUB_PORT}`,
  // Minutes added by link may also come from the stand-in (never in production).
  MINUTES_IMPORT_TEST_ORIGIN: `http://localhost:${GITHUB_STUB_PORT}`,
  // Listening to IRC channels: switched on, against the tests' own IRC server, inside the API server.
  IRC_LISTEN: 'on',
  IRC_SERVER: `irc://127.0.0.1:${IRC_STUB_PORT}`,
  IRC_RELAY: 'in-process',
  // The shared server has no administrator to allow a channel (tested in apps/server/test/ircAttach.test.ts).
  IRC_CHANNEL_APPROVAL: 'none',
  // Concord may write the minutes there too, and a simulated call may be scribed, with stand-in summaries (never in
  // production). Lines go out faster than on a real server, so the tests don't wait.
  IRC_SCRIBE: 'write',
  IRC_SCRIBE_TEST: 'on',
  IRC_SAY_GAP_MS: '500',
  // The welcome page's videos come from this folder, not a GitHub release.
  MEDIA_DIR: path.join(root, 'e2e', 'fixtures', 'media'),
};

export default defineConfig({
  testDir: '.',
  outputDir: '../test-results',
  fullyParallel: false,
  // One shared server and dataset: run files one at a time so they don't trip over each other.
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: '../playwright-report' }], ['github']] : [['list']],
  use: {
    // Recording every test's trace and video and throwing them away when it passes took about a
    // third of the suite's CPU. In CI (one retry) a failing test is recorded on its retry instead;
    // a local run without retries keeps recording, so a failure there still has its trace.
    trace: process.env.CI ? 'on-first-retry' : 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: process.env.CI ? 'on-first-retry' : 'retain-on-failure',
    ...devices['Desktop Chrome'],
    viewport: { width: 1400, height: 950 },
    // Hint fonts fully, as GitHub's Linux runners do, wherever the tests run. Hinted glyph widths
    // round to whole pixels at each zoom level, which once made zoomed and saved diagrams draw
    // text wider or narrower than its box; with this, a local run catches that too.
    launchOptions: { args: ['--font-render-hinting=full'] },
    // The production build registers a service worker (apps/web/sw/sw.js). Requests it answers bypass
    // page.route, which many specs rely on, so it is off except where offline.spec.ts turns it on.
    serviceWorkers: 'block',
  },
  projects: [
    {
      name: 'local',
      testIgnore: [/live\.spec\.ts/, /solid-.*\.spec\.ts/],
      use: { baseURL: `http://localhost:${WEB_PORT}` },
    },
    {
      name: 'live',
      testMatch: /live\.spec\.ts/,
      retries: 2,
      use: { baseURL: live },
    },
  ],
  webServer: runningLive
    ? undefined
    : [
        {
          command: 'node e2e/github-stub.mjs',
          cwd: root,
          url: `http://localhost:${GITHUB_STUB_PORT}/healthz`,
          reuseExistingServer: !process.env.CI,
          env: {
            PORT: String(GITHUB_STUB_PORT),
            GITHUB_APP_ID: githubApp.id,
            GITHUB_APP_PUBLIC_KEY: githubAppKeys.publicKey,
            GITHUB_APP_CLIENT_ID: githubApp.clientId,
            GITHUB_APP_CLIENT_SECRET: githubApp.clientSecret,
            CALLBACK_URL: `http://localhost:${WEB_PORT}/api/github-app/setup`,
          },
          stdout: 'ignore',
          stderr: 'pipe',
        },
        {
          command: `node e2e/irc-stub.mjs ${IRC_STUB_PORT} ${IRC_CONTROL_PORT}`,
          cwd: root,
          url: `http://127.0.0.1:${IRC_CONTROL_PORT}/`,
          reuseExistingServer: !process.env.CI,
          stdout: 'ignore',
          stderr: 'pipe',
        },
        {
          command: vercelApi ? `node scripts/vercel-build.mjs --function && node scripts/vercel-serve.mjs ${API_PORT}` : 'pnpm --filter @concord/server start',
          cwd: root,
          url: `http://localhost:${API_PORT}/healthz`,
          reuseExistingServer: !process.env.CI,
          timeout: 120_000,
          env: { ...apiEnv, PORT: String(API_PORT) },
          stdout: 'ignore',
          stderr: 'pipe',
        },
        // Playwright starts webServers in order: A builds once and becomes healthy before B
        // serves that same package. No second build can replace files under the running A.
        ...(API_URL_B ? [{
          command: `node scripts/vercel-serve.mjs ${new URL(API_URL_B).port}`,
          cwd: root,
          url: `${API_URL_B}/healthz`,
          reuseExistingServer: !process.env.CI,
          timeout: 120_000,
          env: { ...apiEnv, PORT: new URL(API_URL_B).port },
          stdout: 'ignore' as const,
          stderr: 'pipe' as const,
        }] : []),
        {
          command:
            mode === 'preview'
              ? `pnpm --filter @concord/web exec vite preview --port ${WEB_PORT} --strictPort`
              : `pnpm --filter @concord/web exec vite --port ${WEB_PORT} --strictPort`,
          cwd: root,
          url: `http://localhost:${WEB_PORT}`,
          reuseExistingServer: !process.env.CI,
          timeout: 120_000,
          env: { CONCORD_API: `http://localhost:${API_PORT}` },
          stdout: 'ignore',
          stderr: 'pipe',
        },
      ],
});
