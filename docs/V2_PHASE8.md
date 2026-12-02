# Phase 8: platform administration

The platform administrator (role `super_admin`, no business) can now see how the
**platform** is doing. None of it shows a business record: no counts of records, no
amounts, no names of customers.

## What the administration console shows

| Screen | What it holds |
|--------|---------------|
| Overview: System | Version (short commit), database level against the expected level, whether each database login answers, start time, the last ten upgrades |
| Overview: Backups | Last good backup, state (none / ok / stale / failing), the recent reports |
| Overview: Sign-ins | Sign-ins, failed sign-ins and blocked sign-ins in the last 24 hours, businesses with many failures, businesses nobody has signed into lately, recent sensitive changes |
| Businesses and people | As before, plus the number of owners and the last sign-in time for each business |
| Audit history | Filter by action, business and dates |
| Upgrade and backup controls | A message for every signed-in user, a switch that pauses new entries, sign out one business or everyone, make or turn off the backup key |

## Rules this adds

- **No delete without a recent backup.** Deleting a business needs a passed backup
  report from the last 48 hours (`FRESH_HOURS`). A backup is called *stale* after
  36 hours (`STALE_HOURS`).
- **Pausing entries** stops every business write with a plain message (HTTP 503).
  Reading and signing in still work. The server checks it on each write.
- **Sign-in records** (`auth_events`) hold the time, the kind, and the person's id
  only when that person exists. The typed username is never stored. They are
  deleted after 90 days.

## The backup report channel

`POST /api/platform/backup-report` is not part of the browser app. The only
identity is a random key (32 bytes). Only its SHA-256 hash is stored. The key can
add one backup result and nothing else, is limited per address, and a new key
replaces the old one. The administrator makes the key on the Upgrade and backup
controls screen, and it is shown once.

The local backup tool sends the result after each run when `APP_URL` and
`APP_REPORT_KEY` are in `ops/backup.env` (`setup` asks for both; both may be
skipped). It sends only: passed or failed, start time, size, table count, row
count and a short error code. A failure to report never fails the backup.

## Database

Migration `022_platform_dashboard.sql` adds `users.last_sign_in_at` and the tables
`auth_events`, `platform_backup_reports`, `platform_tokens`, `platform_state` and
`platform_deploys`, and extends the audit action list. These are platform tables
for the private auth login only. The restricted business login has no access
(`EXCLUDED_TABLES`). The deploy step (`scripts/ops/deploy-database.mjs`) notes
each new release in `platform_deploys`, and a failure to note it never stops the
deploy.

## Tests

`scripts/verify/verify_platform_admin_pg.mjs` covers status, backups and the key,
sign-in records, audit filters, the upgrade controls and table access.
`verify_admin_pg`, `verify_security_routes_pg`, `verify_ops_deploy_pg`,
`verify_ops_local_backup_pg`, `verify_tenancy_pg` and `verify_unique_indexes_pg`
were extended.

## Going live

Pushing to `main` deploys, and the deploy applies migration 022 automatically. Until
a backup key is made and the backup tool is set up, the Backups panel says no
backup has been reported, and **deleting a business is refused**. That is on
purpose.

## Owner backup to their own device

A business owner (`farm_admin`) can save a locked copy of their own business and
load it back. It is on the **Staff access** screen, under **Backup to this device**.

- `GET /api/account/backup` returns the records of the signed-in business only:
  `farm_units`, `flocks`, `batches` and every `core_` table. It reads one
  consistent snapshot, refuses a business over 50,000 rows in a table or 25 MB, is
  limited to 6 a person each hour, and is written to the administration history
  as `account.backup` (counts only). Users and passwords are never in it.
- The browser locks the file with a password the server never sees
  (`src/app/shared/utils/backup-crypto.ts`): PBKDF2-SHA-256 with 600,000 rounds,
  AES-256-GCM, gzip. It opens the file again with the same password before saving
  it, so a file that would not open is never handed over. A lost password cannot
  be recovered by anyone.
- `POST /api/account/restore` loads the records back. It runs in one transaction
  under the business lock and **only into a business with no records at all**. It
  forces every row to the signed-in business whatever the file says, accepts only
  known tables and columns, and refuses the whole file on any broken rule (a
  number used twice, a link to nothing). Because the numbers used by new records
  come from one counter for the whole database, a restore is accepted only when
  that counter is already past every number in the file. That means a file from
  another system is refused ("ask the operator"). Each restore is written to the
  business history (`backup.restored`) and to the administration history
  (`account.restore`). It is stopped while entries are paused.
- Migration `023_owner_backup_audit.sql` adds the two administration history actions.

What this does not do: it is not a backup of the whole database. If the database
is lost, every business is lost together, so the operator backup is still needed.
The old tables are not included, because the 2.0 screens do not use them.

Tests: `verify_owner_backup_pg.mjs` (11 checks) and `verify_backup_crypto.mjs` (7).
