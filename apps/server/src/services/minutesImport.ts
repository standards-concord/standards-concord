import { config } from '../config.js';
import { HttpError } from '../db.js';
import { FetchError, safeRequest } from '../safeFetch.js';

/**
 * Fetching minutes, or an IRC log, from an address someone gives. Only from the places W3C groups keep them
 * (w3.org, w3id.org, GitHub and GitHub Pages) and any origin the operator adds, on top of safeFetch's own refusal of
 * private addresses: Concord is not a fetch-anything proxy, and what it reads goes into a group's record and an AI
 * prompt. Redirects (w3id.org redirects to GitHub Pages) are followed by hand, each checked against the same list.
 */

const MAX_BYTES = 2_000_000;
const MAX_REDIRECTS = 4;
const NOT_ALLOWED = 'Concord can read minutes from w3.org, w3id.org and GitHub. Paste the text instead for anything else.';

/** Tests only (never in production): one http://localhost origin that is fetched too. */
const testOrigin = () => {
  const o = process.env.NODE_ENV === 'production' ? undefined : process.env.MINUTES_IMPORT_TEST_ORIGIN?.trim().replace(/\/$/, '');
  if (!o || !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}$/i.test(o)) return undefined;
  try {
    return new URL(o).origin;
  } catch {
    return undefined;
  }
};

function extraOrigins(): string[] {
  return (config.minutesImportOrigins ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter((o) => /^https:\/\/[^/]+$/.test(o))
    .map((o) => {
      try {
        return new URL(o).origin;
      } catch {
        return '';
      }
    })
    .filter(Boolean);
}

/** The address tidied (a GitHub file page to its raw text, w3.org to www.w3.org, RRSAgent's "-irc" to its text log), or a 400 in plain words. */
export function minutesAddress(input: string): URL {
  const text = input.trim();
  if (!text || text.length > 2000) throw new HttpError(400, 'Give the address of the minutes or IRC log, such as https://www.w3.org/2026/12/16-dpvcg-minutes.html');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new HttpError(400, 'That isn’t a web address. Give one that starts with https://');
  }
  const test = testOrigin();
  if (test && url.origin === test) return url;
  if (url.protocol !== 'https:') throw new HttpError(400, 'Only https addresses can be read.');
  if (url.username || url.password) throw new HttpError(400, NOT_ALLOWED);
  // An origin the operator added may have a port; nothing else may.
  if (extraOrigins().includes(url.origin)) {
    url.hash = '';
    return url;
  }
  if (url.port) throw new HttpError(400, NOT_ALLOWED);
  url.hash = '';
  const host = url.hostname.toLowerCase();
  if (host === 'w3.org') url.hostname = 'www.w3.org';
  if (url.hostname === 'www.w3.org' && /^\/\d{4}\/\d{2}\/\d{2}-[\w.-]+-irc$/.test(url.pathname)) url.pathname += '.txt';
  if (host === 'github.com') {
    const blob = /^\/([\w.-]+)\/([\w.-]+)\/(?:blob|raw)\/(.+)$/.exec(url.pathname);
    if (!blob) throw new HttpError(400, 'For GitHub, give the address of the file itself (with /blob/ in it).');
    return new URL(`https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}`);
  }
  const allowed = ['www.w3.org', 'w3id.org', 'raw.githubusercontent.com'].includes(url.hostname) || /^[a-z0-9-]+\.github\.io$/.test(url.hostname);
  if (!allowed) throw new HttpError(400, NOT_ALLOWED);
  return url;
}

/** The minutes' text, and the address it finally came from. */
export async function fetchMinutes(input: string): Promise<{ url: string; raw: string }> {
  let url = minutesAddress(input);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const test = testOrigin();
    const local = !!test && url.origin === test;
    let res;
    try {
      res = await safeRequest(url, { accept: 'text/html, text/plain;q=0.9, */*;q=0.1', maxBytes: MAX_BYTES, timeoutMs: 10_000, ...(local && { allowHttp: true, allowPrivate: true }) });
    } catch (err) {
      if (err instanceof FetchError && err.kind === 'too-large') throw new HttpError(422, 'Those minutes are too long to read (over 2 MB).');
      if (err instanceof FetchError && err.kind === 'busy') throw new HttpError(503, 'Concord is busy. Try again in a minute.');
      throw new HttpError(502, 'Concord couldn’t reach that address. Try again, or paste the text instead.');
    }
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      if (hop === MAX_REDIRECTS) throw new HttpError(502, 'That address sends Concord round in circles. Paste the text instead.');
      let next: URL;
      try {
        next = new URL(res.headers.location, url);
      } catch {
        throw new HttpError(502, 'That address points somewhere Concord can’t follow. Paste the text instead.');
      }
      url = minutesAddress(next.toString());
      continue;
    }
    if (res.status === 404 || res.status === 410) throw new HttpError(404, 'There is nothing at that address.');
    if (res.status === 401 || res.status === 403) throw new HttpError(403, 'That page is only for members. Open it yourself and paste the text instead.');
    if (res.status < 200 || res.status >= 300) throw new HttpError(502, 'That address didn’t give Concord the minutes. Try again, or paste the text instead.');
    const type = (res.headers['content-type'] ?? 'text/plain').toLowerCase();
    if (!/^text\/|^application\/xhtml\+xml/.test(type)) throw new HttpError(422, 'That address isn’t minutes or a log Concord can read. Give the page or the .txt log.');
    if (!res.body.trim()) throw new HttpError(422, 'There is no text at that address.');
    return { url: url.toString(), raw: res.body };
  }
  throw new HttpError(502, 'That address sends Concord round in circles. Paste the text instead.');
}
