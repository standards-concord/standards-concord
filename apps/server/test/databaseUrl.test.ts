import { describe, expect, it } from 'vitest';
import { databaseUrl } from '../src/databaseUrl.js';
import { storeOptionsFromEnv } from '../src/store/index.js';

/**
 * Moving to another Postgres provider: its Vercel integration can't reuse DATABASE_URL and POSTGRES_URL (the
 * current database holds them), so its variables get a prefix, and CONCORD_DATABASE_VAR switches to them.
 */
describe('databaseUrl', () => {
  it('reads DATABASE_URL, then POSTGRES_URL', () => {
    expect(databaseUrl({ DATABASE_URL: 'postgres://a/x', POSTGRES_URL: 'postgres://b/x' })).toBe('postgres://a/x');
    expect(databaseUrl({ POSTGRES_URL: 'postgres://b/x' })).toBe('postgres://b/x');
    expect(databaseUrl({ DATABASE_URL: '' })).toBeUndefined();
    expect(databaseUrl({})).toBeUndefined();
  });

  it('reads the variable CONCORD_DATABASE_VAR names instead', () => {
    const env = { DATABASE_URL: 'postgres://old/x', CONCORD_DB_POSTGRES_URL: 'postgres://new/x', CONCORD_DATABASE_VAR: ' CONCORD_DB_POSTGRES_URL ' };
    expect(databaseUrl(env)).toBe('postgres://new/x');
    expect(storeOptionsFromEnv(env)).toEqual({ kind: 'postgres', url: 'postgres://new/x' });
  });

  it('refuses a named variable that is not set, rather than quietly using the old database', () => {
    expect(() => databaseUrl({ DATABASE_URL: 'postgres://old/x', CONCORD_DATABASE_VAR: 'CONCORD_DB_POSTGRES_URL' })).toThrow(/CONCORD_DB_POSTGRES_URL, which is not set/);
  });
});
