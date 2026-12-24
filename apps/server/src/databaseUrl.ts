/**
 * The Postgres database's URL, if there is one. Normally `DATABASE_URL` (or `POSTGRES_URL`), as Neon's Vercel
 * integration sets them. `CONCORD_DATABASE_VAR` names another variable to read instead: a second database
 * connected to the same Vercel project gets prefixed names (say `CONCORD_DB_POSTGRES_URL`), so switching to it,
 * or back, is one setting that holds no secret.
 */
export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const named = env.CONCORD_DATABASE_VAR?.trim();
  if (named) {
    const url = env[named];
    // Falling back to DATABASE_URL here would quietly serve the old database.
    if (!url) throw new Error(`CONCORD_DATABASE_VAR names ${named}, which is not set`);
    return url;
  }
  return env.DATABASE_URL || env.POSTGRES_URL || undefined;
}
