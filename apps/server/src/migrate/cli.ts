import fs from 'node:fs';
import path from 'node:path';
import { closeDb, openDb } from '../db.js';
import { openStore } from '../store/index.js';
import { copyDatabase, exportHistories, FROM_DATABASE, exportPrivateFiles, exportRows, importHistories, importPrivateFiles, verifyImport } from './index.js';
import { databaseUrl } from '../databaseUrl.js';

/**
 * The cutover tool (docs/cutover.md). The database it writes to or reads from is DATABASE_URL (Neon).
 *
 *   node --import tsx src/migrate/cli.ts copy --from /data [--pods /pods]     SQLite, repositories and private files in /data
 *                                                                            (and what Concord kept in the pods of the
 *                                                                            Solid server whose data directory is /pods)
 *                                                                            -> DATABASE_URL, verified
 *   node --import tsx src/migrate/cli.ts verify --from /data [--pods /pods]   verify again, without copying
 *   … copy --from /export --from-database   /export is what `export` wrote from another database (its private files
 *                                            already hold what the VM's pods had): no pods directory needed
 *   node --import tsx src/migrate/cli.ts export --to /restore  DATABASE_URL -> SQLite and repositories in /restore
 *   node --import tsx src/migrate/cli.ts counts                 how many documents each collection has (no values)
 *
 * `copy` can run again: it replaces every document and adds only git objects that are new.
 */

const [command, flag, dir, podsFlag, podsDir, ...rest] = process.argv.slice(2);
if (command === 'counts') {
  if (flag !== undefined || !databaseUrl()) {
    console.error(flag !== undefined ? 'usage: cli.ts counts' : 'Set DATABASE_URL to the Postgres database to count.');
    process.exit(2);
  }
  // Collection names and numbers only: database-move.sh prints them to a public log.
  try {
    const rows = await (await openDb()).rows();
    const by = new Map<string, number>();
    for (const r of rows) by.set(r.collection, (by.get(r.collection) ?? 0) + 1);
    for (const [c, n] of [...by].sort(([a], [b]) => a.localeCompare(b))) console.log(`${c} ${n}`);
    console.log(`total ${rows.length}`);
  } catch (err) {
    console.error(`Failed: ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    await closeDb();
  }
  process.exit();
}
const usage = () => {
  console.error('usage: cli.ts copy|verify --from <data dir> [--pods <Solid server data dir> | --from-database] | export --to <empty dir> | counts');
  process.exit(2);
};
if (!dir || !['copy', 'verify', 'export'].includes(command) || flag !== (command === 'export' ? '--to' : '--from')) usage();
if (rest.length) usage();
if (podsFlag !== undefined && (command === 'export' || (podsFlag === '--pods' ? !podsDir : podsFlag !== '--from-database' || podsDir !== undefined))) usage();
const pods = podsFlag === '--from-database' ? FROM_DATABASE : podsDir;
if (!databaseUrl()) {
  console.error('Set DATABASE_URL to the Postgres database to copy into (or export from).');
  process.exit(2);
}
const sqliteFile = path.join(dir, 'concord.sqlite');

await openDb();
try {
  if (command === 'export') {
    if (fs.existsSync(sqliteFile) || fs.existsSync(path.join(dir, 'ontologies'))) throw new Error(`${dir} already has a database or repositories: export into an empty directory`);
    const target = await openStore({ kind: 'sqlite', file: sqliteFile });
    const rows = await exportRows();
    await target.putRows(rows);
    await target.close();
    const h = await exportHistories(dir);
    const p = await exportPrivateFiles(dir);
    console.log(`Exported ${rows.length} documents to ${sqliteFile}, ${h.ontologies} histories (${h.objects} objects) to ${path.join(dir, 'ontologies')}, and ${p.files} private files.`);
  } else {
    if (!fs.existsSync(sqliteFile)) throw new Error(`No database at ${sqliteFile}`);
    const source = await openStore({ kind: 'sqlite', file: sqliteFile });
    try {
      if (command === 'copy') {
        const c = await copyDatabase(source);
        console.log(`Copied ${c.rows} documents.`);
        const h = await importHistories(dir);
        console.log(`Imported ${h.ontologies} histories (${h.objects} objects read).`);
        for (const n of h.notes) console.log(`  note: ${n}`);
        console.log(`Imported ${(await importPrivateFiles(dir, pods)).files} private files${typeof pods === 'string' ? ' (with the pods’)' : ''}.`);
      }
      const m = await verifyImport(source, dir, pods);
      console.log(`Verified: ${m.ontologies} ontologies, ${m.objects} objects.`);
      for (const n of m.notes) console.log(`  note: ${n}`);
    } finally {
      await source.close();
    }
  }
} catch (err) {
  console.error(`Failed: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await closeDb();
}
