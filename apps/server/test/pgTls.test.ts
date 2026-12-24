import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nodePostgresDriver, pgConnectionConfig } from '../src/store/drivers.js';

/**
 * Databases whose certificates come from the provider's own certificate authority (Supabase's pooler, the free
 * home Concord is moving to) were refused: pg treats `sslmode=require` as verify-full against Node's built-in
 * authorities only, so every connection failed with "unable to verify the first certificate". DATABASE_CA_CERT
 * names the authority to trust instead, still checking the chain and the host name.
 */

describe('pgConnectionConfig', () => {
  const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';

  it('leaves the connection string alone without a CA', () => {
    const url = 'postgres://u:p@db.example.org:5432/app?sslmode=require';
    expect(pgConnectionConfig(url, undefined)).toEqual({ connectionString: url });
    expect(pgConnectionConfig(url, '  ')).toEqual({ connectionString: url });
  });

  it('trusts the given CA as well as the public ones, verifying chain and host, and drops the URL’s own SSL settings', () => {
    const c = pgConnectionConfig('postgres://u:p@pooler.example.org:6543/postgres?sslmode=require&uselibpqcompat=true&sslrootcert=/x&supa=base-pooler.x', PEM);
    // Added to the public authorities, not instead of them: Neon (public) and Supabase (its own) both connect.
    expect(c.ssl).toEqual({ ca: [...tls.rootCertificates, PEM], rejectUnauthorized: true });
    const u = new URL(c.connectionString);
    expect([...u.searchParams.keys()]).toEqual(['supa']);
    expect(u.host).toBe('pooler.example.org:6543');
    expect(u.username).toBe('u');
  });

  it('accepts a PEM pasted on one line with \\n escapes', () => {
    expect(pgConnectionConfig('postgres://h/db?sslmode=require', PEM.replaceAll('\n', '\\n')).ssl?.ca.at(-1)).toBe(PEM);
  });

  it('requires TLS of a remote database even when its URL doesn’t ask, and leaves local or sslmode=disable alone', () => {
    for (const url of ['postgres://localhost/db', 'postgres://127.0.0.1:5432/db', 'postgres://db.example.org/db?sslmode=disable']) expect(pgConnectionConfig(url, PEM)).toEqual({ connectionString: url });
    expect(pgConnectionConfig('postgres://u:p@db.example.org:5432/postgres', PEM).ssl?.ca.at(-1)).toBe(PEM);
  });

  it('refuses something that is not a PEM certificate rather than connecting unverified', () => {
    expect(() => pgConnectionConfig('postgres://h/db?sslmode=require', 'not a certificate')).toThrow(/DATABASE_CA_CERT/);
  });
});

/** A server that speaks just enough Postgres to start TLS with a certificate from its own authority. */
describe('connecting to a database whose certificate is from its own authority', () => {
  let dir: string;
  let ca: string;
  let server: net.Server;
  let port: number;
  let handshakes = 0;
  const sockets = new Set<net.Socket>();

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-tls-'));
    const sh = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
    sh('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=Test Provider Root CA');
    sh('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost');
    fs.writeFileSync(path.join(dir, 'ext.cnf'), 'subjectAltName=DNS:localhost\n');
    sh('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '2', '-extfile', 'ext.cnf');
    ca = fs.readFileSync(path.join(dir, 'ca.crt'), 'utf8');
    const secure = tls.createSecureContext({ key: fs.readFileSync(path.join(dir, 'server.key')), cert: fs.readFileSync(path.join(dir, 'server.crt')) });
    server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.once('data', () => {
        // The client's SSLRequest: say yes, then hand the socket to TLS.
        socket.write('S');
        const t = new tls.TLSSocket(socket, { isServer: true, secureContext: secure });
        t.on('secure', () => {
          handshakes++;
          // Past TLS: refuse the start-up with an ordinary Postgres error, so the client's failure says how far it got.
          const msg = Buffer.from('SFATAL\0C28000\0Mhandshake ok\0\0');
          const head = Buffer.alloc(5);
          head.write('E');
          head.writeInt32BE(msg.length + 4, 1);
          t.end(Buffer.concat([head, msg]));
        });
        t.on('error', () => socket.destroy());
      });
      socket.on('error', () => undefined);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as net.AddressInfo).port;
  });
  afterAll(async () => {
    for (const s of sockets) s.destroy();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.DATABASE_CA_CERT;
  });

  const tryRead = async () => {
    const driver = await nodePostgresDriver(`postgres://u:p@localhost:${port}/db?sslmode=require`, { max: 1 });
    try {
      await driver.read('SELECT 1', [], { noWait: false });
      return 'connected';
    } catch (e) {
      return (e as Error).message;
    } finally {
      await driver.close();
    }
  };

  it('is refused without DATABASE_CA_CERT, as before', async () => {
    delete process.env.DATABASE_CA_CERT;
    expect(await tryRead()).toMatch(/self[- ]signed|unable to verify|certificate/i);
  });

  it('gets past TLS with DATABASE_CA_CERT set to that authority', async () => {
    process.env.DATABASE_CA_CERT = ca;
    const before = handshakes;
    expect(await tryRead()).toBe('handshake ok');
    expect(handshakes).toBe(before + 1);
  });
});
