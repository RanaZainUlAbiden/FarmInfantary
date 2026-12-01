# Go-live checklist for 2.0

Do the steps in order. Stop at
any step that fails. The person who runs these steps must not paste passwords,
keys or client figures into chats, tickets or Git.

## Read this first

- **There is no simple way back.** In a rehearsal, after the database upgrade the
  old app's start-up checks refused to run. A copy that is already running may
  keep going, but it will fail when it restarts. Going back means restoring the
  backup taken in step 3.
- So plan a quiet period when nobody enters anything, from step 3 until the
  checks in step 7 pass.
- The new screens **do not show records entered on the old screens**. They stay
  in the database and in the data export.

## 1. Decide, and write the answers down

| Question | Answer |
|---|---|
| Does the live database hold real client records? | |
| Switch date (question 16: start of a month, or between flocks) | |
| Who checks and signs the opening figures? | |
| Who reviews the release? | |
| Who can say "go back"? | |

Also settle the items in "Before launch" in [`V2_PHASE7.md`](V2_PHASE7.md), and
the open client questions in [`V2_DECISIONS.md`](V2_DECISIONS.md).

## 2. Check the exact release

Run `npm run verify`, `npm --prefix server test` and `npm run build` on the commit
that will be released, against a disposable local database.

On 2026-12-01 the user removed the old rule that production needed a recorded
review of the exact files, because the variable had to be edited after every
change. So **a push to `main` goes live without any recorded review.** Have the
security-critical changes reviewed before pushing them.

## 3. Back up, and keep a copy elsewhere

1. Stop people entering records.
2. Make a new encrypted backup. Write down its checksum.
3. Copy the archive outside the hosting provider. Keep the key separately.

## 4. Prove that backup restores

1. Create a **new, empty** database. Never restore over an existing one.
2. Restore with `node scripts/ops/backup.mjs restore <file>` **from the new
   code**. The old restore left the powerful database functions open to every
   database login. If a copy was ever restored with the old tool, treat it as
   unsafe.
3. A backup holds no database logins or their permissions. Create **new** auth
   and runtime logins on the restored database (`npm run db:provision-auth`,
   `npm run db:provision-runtime`). Use new login names.
4. To prove it for the version now live, use that version's own provisioning
   code with the restored copy, start it privately, and compare a few known
   figures. This is also your way back, so it has to work **before** step 5.

## 5. Upgrade the live database

The deploy does this itself (`scripts/ops/deploy-database.mjs`) when the web
service has `MIGRATION_DATABASE_URL`, set to the database owner's address (on
Railway, a reference to the Postgres service's `DATABASE_URL`). The address is
removed from the settings the app and web server receive, but it is a variable of
the service, so anyone who can see its variables or open its console can read it.

All new changes are applied in one transaction. If one fails, none are kept and
the new version does not start. The existing app logins receive their new
permissions automatically. This was rehearsed from change 14 with logins made by
the old code.

## 6. Release

Push to `main`. `/api/ready` must answer. If the app refuses to start, the log
names the reason. Do not weaken a check.

## 7. Check the live app

- Sign in as the owner. Sign out.
- Every tab opens. Cash, stock and amounts owed are zero before opening entries.
- A farm login sees farm work only, and no prices or amounts.
- The business data export downloads.
- A new backup runs and its archive is kept.
- Check in the server logs which address sign-in limits see (phase 7 notes).

If a check fails and cannot be fixed quickly: restore the step 3 backup into a new
database as proven in step 4, and point the old version at it.

## 8. Enter the opening figures

Use one switch date for everything.

1. Farms, flocks and batches (Farm work).
2. Accounts, bank accounts and products. Leave out own-farm customers and
   suppliers.
3. Cash and each bank; what each account owes or is owed, including loans (Money).
4. Stock with its cost, and eggs (Stock).
5. Assets owned before (Expenses and more).
6. For running flocks and batches: daily birds, deaths and feed so far (Flock
   Health), then costs, income and hens sold so far (Opening figures).
7. On **Opening figures**, check the totals and every "nothing entered yet" line,
   print the sheet, and have it signed.

Do not copy old transactions, and do not use desktop cash or bank balances without
counting them.

## 9. User trial, then go

With the client's own people, on the real screens, for an agreed number of days:

- a purchase, paying part of it; an issue to a farm and a return;
- a product sale, a bird sale, an egg sale with its egg return, a hen sale;
- receive and payment vouchers, one transfer, one expense, one wage;
- a day of flock health and an egg collection from the farm login;
- void one wrong entry with a reason;
- print a bill, a voucher and the daily cash book **on the real printer**;
- use it on a phone, in English and Urdu;
- at the end of each day, count the cash and compare it with the cash book.

**Go-live needs:** signed opening figures, a restore that worked, the release
review, and the user's approval in writing.
