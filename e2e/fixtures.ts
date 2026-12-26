import { test as base, expect, type APIRequestContext, type BrowserContext, type Page, type Request } from '@playwright/test';

/**
 * Shared test fixture. Every test fails if the page throws an uncaught error, logs a
 * console error, or shows the app's crash screen, so "the page rendered" really means
 * it worked. A test that expects a particular error can allow it with `allowConsole`.
 */
export interface ConsoleGuard {
  /** Patterns of console errors this test expects (matched against the message text). */
  allow: (...patterns: RegExp[]) => void;
  errors: string[];
}

// Network failures the app handles itself, e.g. GET /api/session before sign-in.
const ALWAYS_ALLOWED = [/Failed to load resource: the server responded with a status of 401/];

/**
 * Requests in flight per page, so `settle` can tell when a page has finished loading without
 * Playwright's `networkidle`, which always waits out 500 ms of silence (about 40% of a typical
 * test's time went there). Event streams stay open by design, so they don't count.
 */
const network = new WeakMap<Page, { inflight: Set<Request>; last: number }>();
function trackNetwork(page: Page) {
  if (network.has(page)) return;
  const t = { inflight: new Set<Request>(), last: Date.now() };
  network.set(page, t);
  // The main frame's document request since the last time it committed a document.
  let pendingDocument: Request | undefined;
  page.on('request', (r) => {
    if (r.resourceType() === 'eventsource') return;
    t.inflight.add(r);
    t.last = Date.now();
    if (r.isNavigationRequest() && r.frame() === page.mainFrame()) pendingDocument = r;
  });
  const done = (r: Request) => {
    if (t.inflight.delete(r)) t.last = Date.now();
  };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  // When a new document loads, a request the old one still had in flight (a font, say) is dropped,
  // and Playwright sometimes reports neither its end nor its failure. It used to stay "in flight"
  // for good, so every later settle() on the page waited out its full 10 s, and a test that visits
  // ten pages ran past its time limit. A new document can only start requests once it commits,
  // so whatever is in flight then, apart from the document itself, was the old document's. (A
  // client-side route change has no document request, so it drops nothing.)
  page.on('framenavigated', (f) => {
    if (f !== page.mainFrame() || !pendingDocument) return;
    for (const r of t.inflight) if (r !== pendingDocument) t.inflight.delete(r);
    pendingDocument = undefined;
  });
}

/** Where the app remembers that this browser has seen the "New to Concord?" pop-up (components/NewcomerPrompt.tsx). */
export const NEWCOMER_KEY = 'concord.newcomer.v1';

/**
 * Marks a browser context as a returning visitor's, so the "New to Concord?" pop-up stays away. The `page` every
 * test gets already is (see the `newcomer` option); call this on a context a test makes itself with
 * `browser.newContext()`. The note is set again on every page load, as a test that clears storage expects.
 */
export async function returningVisitor(context: BrowserContext) {
  await context.addInitScript((key) => {
    try {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify({ how: 'e2e' }));
    } catch {
      /* about:blank and the like have no storage */
    }
  }, NEWCOMER_KEY);
}

export const test = base.extend<{ consoleGuard: ConsoleGuard; newcomer: boolean }>({
  /**
   * Whether the browser is a first-time visitor's. Tests are returning visitors unless they say otherwise
   * (`test.use({ newcomer: true })`, as newcomer.spec.ts does), so the "New to Concord?" pop-up doesn't cover the
   * page they came to test (see returningVisitor).
   */
  newcomer: [false, { option: true }],
  consoleGuard: [
    async ({ page, context, newcomer }, use) => {
      if (!newcomer) await returningVisitor(context);
      trackNetwork(page);
      context.on('page', trackNetwork);
      const allowed = [...ALWAYS_ALLOWED];
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(`Uncaught: ${e.message}`));
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(m.text());
      });
      await use({ allow: (...p) => allowed.push(...p), errors });
      const unexpected = errors.filter((e) => !allowed.some((p) => p.test(e)));
      expect(unexpected, 'unexpected console errors or uncaught exceptions').toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

export interface Persona {
  id: string;
  name: string;
  roles: string[];
  playable?: boolean;
  key?: string;
}

export async function personas(request: APIRequestContext): Promise<Persona[]> {
  const r = await request.get('/api/personas');
  expect(r.ok(), `GET /api/personas: ${r.status()}`).toBeTruthy();
  return r.json();
}

/** Sign the page's browser context in through the demo login, as a persona or a fresh tester. */
export async function signIn(page: Page, as: { userId?: string; name?: string; role?: string } = {}) {
  // Drop any earlier session first, so switching people mid-test can't leave two session cookies.
  await page.context().clearCookies({ name: 'concord_session' });
  const r = await page.request.post('/api/auth/demo', { data: as });
  expect(r.ok(), `POST /api/auth/demo: ${r.status()} ${await r.text()}`).toBeTruthy();
  return (await r.json()) as { user: { id: string; name: string } };
}

export async function demoOntology(request: APIRequestContext): Promise<{ id: string; title: string }> {
  // GET /api/personas seeds the demo ontology if this is a fresh server.
  await personas(request);
  const r = await request.get('/api/ontologies');
  expect(r.ok()).toBeTruthy();
  const all = (await r.json()) as { id: string; title: string; demo?: boolean }[];
  const demo = all.find((o) => o.demo) ?? all[0];
  expect(demo, 'a demo ontology exists').toBeTruthy();
  return demo;
}

/** Fails if the app's error boundary or an error card is showing. */
export async function expectNoCrash(page: Page) {
  for (const title of ['This page crashed', 'Something went wrong', 'Server unavailable'])
    await expect(page.getByRole('alert').filter({ hasText: title }), `error card "${title}"`).toHaveCount(0);
}

/**
 * Waits until the page has had no request in flight for `quietMs` (or `timeoutMs` passes, as
 * `networkidle` used to give up): the page's data and code have arrived, and a request that
 * a render starts straight after a response still counts.
 */
export async function networkQuiet(page: Page, { quietMs = 150, timeoutMs = 10_000 } = {}) {
  const t = network.get(page);
  if (!t) return page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForLoadState('load').catch(() => {});
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && (t.inflight.size > 0 || Date.now() - t.last < quietMs)) {
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Waits until the page has loaded its data and no "Loading…" spinners remain in the main content. */
export async function settle(page: Page) {
  await networkQuiet(page);
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 20_000 });
}

/** Signs the page in as one of the simulated working-group members, by name (e.g. "Tom Okafor"). */
export async function signInAsPersona(page: Page, name: string) {
  const p = (await personas(page.request)).find((x) => x.name === name);
  expect(p, `persona ${name}`).toBeTruthy();
  return signIn(page, { userId: p!.id });
}

/** A short random suffix, so a test can make uniquely named things on the shared server (and on a retry). */
export const uniq = () => Math.random().toString(36).slice(2, 7);

/**
 * Makes a browser its own visitor to limits the server counts per network address, such as the public page's report
 * limits (5 reports in 10 minutes and 10 a day per visitor). Every spec talks to one server from one address, so
 * without this the reports of all the specs run before count against the next one, which then fails with 429 Too Many
 * Requests depending only on which specs share its shard. The server believes X-Forwarded-For from loopback, as it
 * does from the proxy in front of it; the address is from IPv6's documentation range, a new /56 network each time.
 */
export async function asOwnVisitor(context: BrowserContext) {
  const hex = (n: number) => Math.floor(Math.random() * 16 ** n).toString(16).padStart(n, '0');
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': `2001:db8:${hex(4)}:${hex(2)}00::1` });
}

/** A stand-in for the browser's speech recognition that "hears" one sentence when started. */
export async function fakeSpeech(page: Page, heard: string) {
  await page.addInitScript((text) => {
    class FakeRecognition {
      lang = 'en-GB';
      continuous = false;
      interimResults = false;
      onresult: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        setTimeout(() => {
          this.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: text } }] });
        }, 50);
      }
      stop() {
        setTimeout(() => this.onend?.(), 10);
      }
      abort() {
        this.onend?.();
      }
    }
    const w = window as unknown as { SpeechRecognition: unknown; webkitSpeechRecognition: unknown };
    w.SpeechRecognition = w.webkitSpeechRecognition = FakeRecognition;
  }, heard);
}

/** Objects to, vetoes or sends back the change on screen, giving the reason its dialog asks for. */
export async function decideAgainst(page: Page, what: 'Request changes' | 'Object' | 'Veto', why: string) {
  await page.getByRole('group', { name: 'Your actions' }).getByRole('button', { name: what, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: { 'Request changes': 'Request changes?', Object: 'Object to this change?', Veto: 'Veto this change?' }[what] });
  await dialog.getByLabel('Why?').fill(why);
  await dialog.getByRole('button', { name: what === 'Veto' ? 'Veto the change' : what, exact: true }).click();
  await expect(dialog).toHaveCount(0);
}
