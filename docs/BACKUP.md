# Backups of the live database

`scripts/ops/local-backup.mjs` saves an encrypted backup of the live database on
the operator's computer, then proves it by restoring it into a temporary local
database. It only reads the live database.

Railway showed no backups for the live database on 2026-12-01, and creating them
there needs its Pro plan.

## What a passed backup means

The file was made, it decrypts with the key, it restores into an empty database,
and every table holds the same number of rows as the live database did at the
moment of the backup. (Sign-in sessions are cleared by a restore and are not
compared.) It compares row counts, not every value. The test that compares table
contents and starts the app on a restored copy is
`scripts/verify/verify_ops_restore_app_pg.mjs`, on made-up data.

Older files are removed only after a newer one has passed. A file that fails the
test is renamed to end in `.failed`.

## What is needed

- This computer, with PostgreSQL 18 (its server for the restore test, and
  `pg_dump` and `pg_restore`), and `DATABASE_URL` in `.env` pointing at it.
- The live database reachable from this computer. On Railway it is private by
  default. Turning on **Public Networking** (TCP Proxy) for the Postgres service
  gives it an internet address, protected by the database password. The
  connection is encrypted, but the server's certificate is not verified. Remove
  the proxy to make the database private again; backups then cannot run.

## Set up once

1. On Railway: Postgres service, **Settings**, **Networking**, add a TCP Proxy
   for port 5432. Railway may redeploy the database, which interrupts the app
   briefly.
2. In the Postgres **Variables** tab, copy the value of `DATABASE_PUBLIC_URL`. If
   there is no such variable, build the address from `PGUSER`, `PGPASSWORD`, the
   proxy's host and port, and `PGDATABASE`.
3. Run `node scripts/ops/local-backup.mjs setup` and paste it. It is not shown.
4. Open `ops/backup.env` and copy `BACKUP_ENCRYPTION_KEY` into a password
   manager. **Without the key, no backup can be opened.** Never send this file to
   anyone.

## Use

```bash
node scripts/ops/local-backup.mjs
node scripts/ops/local-backup.mjs schedule 13:00
```

The first backs up and tests now. The second does it every day on Windows; if the
computer is off, it runs when next on. Files and `backup-log.txt` are in the
`FarmInfantary-backups` folder in your user folder. It keeps 14 passed backups.
Nothing alerts you when a backup fails, so check the log.

**Keep a second copy.** One computer can be lost or broken. Copy the folder to
another drive or a cloud folder regularly. The files are encrypted. Do not put the
key beside them.

## If the live database is lost

Never restore over an existing database.

1. Create a new, empty database.
2. Set `RESTORE_DATABASE_URL` and `BACKUP_ENCRYPTION_KEY`, then run
   `node scripts/ops/backup.mjs restore <file>`.
3. A backup holds no database logins or permissions. Create new auth and runtime
   logins (`npm run db:provision-auth`, `npm run db:provision-runtime`) with new
   names, and give the app their addresses.

The older Railway backup service (`ops/Dockerfile.backup`) is not part of the
current project.
