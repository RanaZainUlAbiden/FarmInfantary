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
