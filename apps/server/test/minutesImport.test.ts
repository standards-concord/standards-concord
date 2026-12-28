import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchMinutes, minutesAddress } from '../src/services/minutesImport.js';

/**
 * Adding minutes by link: only from where W3C groups keep them, every redirect checked, and plain words when it
 * can't be done. (The e2e test drives it through the page: e2e/w3c-minutes.spec.ts.)
 */

let server: http.Server;
let origin = '';
beforeAll(async () => {
  server = http.createServer((req, res) => {
    const p = req.url ?? '/';
    if (p === '/minutes.html') return void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<p>hello</p>');
    if (p === '/hop') return void res.writeHead(302, { location: '/minutes.html' }).end();
    if (p === '/away') return void res.writeHead(302, { location: 'https://example.org/minutes.html' }).end();
    if (p === '/loop') return void res.writeHead(302, { location: '/loop' }).end();
    if (p === '/members') return void res.writeHead(403).end();
    if (p === '/image') return void res.writeHead(200, { 'content-type': 'image/png' }).end('x');
    if (p === '/big') return void res.writeHead(200, { 'content-type': 'text/plain' }).end('x'.repeat(2_100_000));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.MINUTES_IMPORT_TEST_ORIGIN = origin;
});
afterAll(() => {
  delete process.env.MINUTES_IMPORT_TEST_ORIGIN;
  server.close();
});

describe('which addresses are read', () => {
  it('reads w3.org, w3id.org, GitHub and GitHub Pages, tidied', () => {
    expect(minutesAddress('https://w3.org/2026/12/16-dpvcg-minutes.html').toString()).toBe('https://www.w3.org/2026/12/16-dpvcg-minutes.html');
    expect(minutesAddress('https://www.w3.org/2026/12/16-dpvcg-irc').toString()).toBe('https://www.w3.org/2026/12/16-dpvcg-irc.txt');
    expect(minutesAddress('https://w3id.org/dpv/meetings/meeting-2026-12-16').hostname).toBe('w3id.org');
    expect(minutesAddress('https://github.com/w3c-cg/dpv/blob/master/meetings/meeting-2026-12-16.html').toString()).toBe('https://raw.githubusercontent.com/w3c-cg/dpv/master/meetings/meeting-2026-12-16.html');
    expect(minutesAddress('https://w3c-cg.github.io/dpv/meetings/meeting-2026-12-16.html').hostname).toBe('w3c-cg.github.io');
  });

  it('refuses everything else in plain words', () => {
    for (const bad of ['https://example.org/minutes.html', 'https://169.254.169.254/latest', 'https://[::1]/x', 'https://www.w3.org:8443/x', 'https://user:pw@www.w3.org/x', 'https://evil.github.io.example.com/x'])
      expect(() => minutesAddress(bad), bad).toThrow(/Concord can read minutes from w3.org, w3id.org and GitHub/);
    expect(() => minutesAddress('http://www.w3.org/x')).toThrow(/Only https/);
    expect(() => minutesAddress('not a link')).toThrow(/isn’t a web address/);
    expect(() => minutesAddress('https://github.com/w3c/dpv/issues/3')).toThrow(/the file itself/);
  });

  it('ignores the test origin in production', () => {
    const was = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => minutesAddress(`${origin}/minutes.html`)).toThrow();
    } finally {
      process.env.NODE_ENV = was;
    }
  });
});

describe('fetching', () => {
  it('fetches the text, following a redirect it may follow', async () => {
    expect(await fetchMinutes(`${origin}/hop`)).toEqual({ url: `${origin}/minutes.html`, raw: '<p>hello</p>' });
  });
  it('refuses a redirect to anywhere else, and stops going round', async () => {
    await expect(fetchMinutes(`${origin}/away`)).rejects.toThrow(/Concord can read minutes from/);
    await expect(fetchMinutes(`${origin}/loop`)).rejects.toThrow(/round in circles/);
  });
  it('says why it couldn’t', async () => {
    await expect(fetchMinutes(`${origin}/nothing`)).rejects.toMatchObject({ status: 404, message: 'There is nothing at that address.' });
    await expect(fetchMinutes(`${origin}/members`)).rejects.toMatchObject({ status: 403 });
    await expect(fetchMinutes(`${origin}/image`)).rejects.toMatchObject({ status: 422 });
    await expect(fetchMinutes(`${origin}/big`)).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/too long/) });
  });
});
