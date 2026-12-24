# Moving the database to another Postgres provider

How to move Concord's data from one Postgres database to another, such as from Neon to Supabase's free plan. The site is read-only for a few minutes while the data is copied, and the old database stays untouched until the new one is working, so moving back is one setting.

Anything that speaks Postgres 15 or later works. The function connects with node-postgres, a few connections per instance, and every transaction keeps its settings and locks to itself, so it runs through a transaction-mode pooler such as Supabase's Supavisor (port 6543) or PgBouncer.

## What the app needs from the new database

- **Its URL in a Production variable.** Connect the new database to the Vercel project from the Storage tab with an **environment variable prefix** (say `CONCORD_DB_`), because the current database already holds `DATABASE_URL` and `POSTGRES_URL`. Nothing reads the prefixed variables until you switch.
- **`CONCORD_DATABASE_VAR`** names the variable to read instead of `DATABASE_URL`, for example `CONCORD_DB_POSTGRES_URL`. Switching, and switching back, is this one setting, which holds no secret. If the variable it names is missing, the store refuses to open rather than fall back to the old database.
- **`DATABASE_CA_CERT`**, only if the provider signs its certificates with its own authority, as Supabase does: the PEM of that authority (Supabase: the project's Database settings, SSL Configuration, Download certificate). The app trusts it as well as the public authorities, still checking the chain and the host name, so it does no harm to Neon and can be set at any point before the copy. It applies to every URL that asks for TLS and to any remote database whose URL doesn't say, so a pasted URL without `sslmode` still uses verified TLS. A URL with `sslmode=disable`, or a local database whose URL doesn't ask, is left alone. Without it, node-postgres checks against the public authorities only and every connection fails with "unable to verify the first certificate" or "self-signed certificate in certificate chain". A PEM pasted on one line with `\n` in place of line breaks works too.
- **On Supabase, use the pooler.** Free projects' direct connections are IPv6 only, which Vercel's functions can't reach. The integration's pooled URL uses Supavisor on port 6543.

The documents table has row-level security turned on with no policies, so only its owner, the role Concord connects as, can read it. On Supabase that keeps it out of the Data API, which serves tables in the public schema to anyone with the project's public key. The store turns this on when it first opens a database.

## The move

[database-move.yml](../.github/workflows/database-move.yml) does the copy on a GitHub runner, from the Production variables (pulled with `VERCEL_TOKEN`, masked). Run it from the Actions tab: Move the database, Run workflow. It runs [scripts/database-move.sh](../scripts/database-move.sh), which can also run by hand with `SOURCE_URL` and `TARGET_URL` set. The repository is public, so it prints only counts, variable names and certificate names, and the export stays on the runner.

1. **Check.** Set `DATABASE_CA_CERT` in Production first if the new provider needs it (no redeploy needed yet: only the workflow reads it now). Run the workflow with `check`. It lists the database variables in Production, counts each collection in both databases (a new target says `total 0`; one the app has already opened holds one document, its "nothing to import" mark, and must be emptied or replaced before the copy), and prints the target's certificate chain, so you can see whether `DATABASE_CA_CERT` is needed and that it matches. A database it can't read stops it with the reason (never reported as empty). It changes no data, though opening a database creates Concord's empty table in it if it has none, and turns on row-level security, as the app's own first request would.
2. **Read-only.** Set `CONCORD_READ_ONLY=true` in Production and rerun [vercel-deploy.yml](../.github/workflows/vercel-deploy.yml). Check that a change is refused (a POST answers 503 "read-only").
3. **Copy.** Run the workflow with `copy`. It stops unless the site is read-only and the target is empty, then exports the source (`src/migrate/cli.ts export`), copies that into the target and verifies it document by document and object by object (`copy`, as in [cutover.md](cutover.md)). It must end with `Verified:`. A few hundred documents take a few seconds. The log shows only the tool's summary lines: its error messages can name documents and people, so a failure says only that it failed, and the target then holds a partial copy to empty (or replace with a new database) before trying again. The production records still name the pods of the VM's old Solid server, whose files are already among the private files; the script tells the copy so (`--from-database`), so it needs no `--pods`.
4. **Switch.** Set `CONCORD_DATABASE_VAR`, remove `CONCORD_READ_ONLY`, and rerun the deploy workflow.
5. **Check the site.** Sign in, open each ontology and its history and releases, make a change on a scratch ontology, and look at the next morning's daily cron in the logs.
6. **Retire the old database** once the site has worked for a day: disconnect it from the project in the Storage tab (this removes `DATABASE_URL` and its companions) and delete it, or move it back to a free plan.

**Moving back** before anything is written to the new database: remove `CONCORD_DATABASE_VAR` and `CONCORD_READ_ONLY`, and redeploy (`DATABASE_CA_CERT` can stay). After writes, set read-only again and run the workflow the other way, into an empty database: `source_var` the new database's variable, `target_var` the empty one's.

## Free plans compared (December 2026)

What made Neon's free plan fail in December 2026 was its compute-hour meter: 100 compute hours a month, counted whenever the database is awake, and it stays awake for 5 minutes after each request. Plans that run a small database all the time have no such meter.

| | Supabase Free | Neon Free | Aiven Free |
| --- | --- | --- | --- |
| Compute | Always on, shared CPU, 0.5 GB RAM; no hourly meter | 100 compute hours a month; stops when used up | Always on, 1 CPU, 1 GB RAM |
| Storage | 500 MB | 0.5 to 1 GB | 1 GB |
| Network | 5 GB egress a month (database traffic counts); over it, a grace period, then requests may be refused | 5 GB | Not stated |
| Stops when | Paused after 7 days with no activity (the daily cron counts); restore from the dashboard | The month's hours run out | May be powered off when inactive |
| Region | Chosen, London included | Chosen | Not chosen |
| Pooler | Supavisor, transaction mode on 6543 | Built in | None |

Concord's data was a few megabytes in November 2026. Egress is the limit to watch on Supabase: a page that lists ontologies reads about 150 KB from the database, and a cold start about 200 KB, so 5 GB is roughly 30,000 such requests a month. Bots that the function answers without the database (discovery files, MCP calls with no token) cost nothing.
