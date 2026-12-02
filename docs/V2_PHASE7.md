# Phase 7: getting ready to launch

The steps for the live switch are in [`V2_GO_LIVE.md`](V2_GO_LIVE.md).

**Phase 7 is not finished.** The brief says it is finished when the opening
figures are agreed, a restore test works, and the user approves go-live. A restore
test works on this computer with made-up data. The other two need the client and
the user. The live service was not connected to, and no release approval was
recorded.

## Opening figures

Cash, bank, account, loan, stock, egg and asset openings already existed. Added:

- **Past figures of running flocks and batches** (migration `021`): costs and
  income so far, and hens sold. They appear only in flock and batch reports and
  ushr. They make no money, debt or stock entry. Hens sold come off hens left.
- Once saved, a cost or income entry dated before the group's start day is
  refused, so nothing is counted twice. They are refused if such entries already
  exist. To correct them, void with a reason and enter again.
- **Opening figures** tab: every opening figure with totals, what has none,
  whether the dates differ, and printing for sign-off. The whole sheet needs
  `reports.view`, `accounts.view`, `money.view` and `costs.view`.

Choices made here (not the client's answers):

- Past figures are **not** in company profit or the farm summary, which start
  when the app is first used. So those do not equal the sum of flock reports.
- A closed flock or batch with past income shows no profit on money received,
  because how much of that income was paid is not recorded.
- Lists are not imported from the desktop app. They are typed in.

## Restore test

`scripts/verify/verify_ops_restore_app_pg.mjs` backs up a database with 2.0
records that the app is using, restores it into a new empty database, creates new
logins, starts the app on it, and compares every table's contents and the main
reports. New entries then save.

**It found a serious fault, now fixed.** A backup leaves out database
permissions. After a restore, every login on that database server could run the
three functions that act with the owner's rights, including the one that deletes a
whole business. The app itself refused to start on such a copy. The restore now
takes that access away and fails if any is left. The old restore test did not
start the app, so it did not catch this.

## Upgrade rehearsal

A throwaway database was set up as before 2.0 (14 changes, logins made by the code
at commit `86eaba1`), then upgraded to 21. The new app started with the same
logins, accepted a new entry, and kept and exported an old record. Both of the
**old** start-up checks then refused. This was a one-time rehearsal, not part of
the test suite, and not run on a copy of the live database.

## Security check

This was done by the same assistant that wrote the code. **It is not an
independent review.**

Checked:

- `scripts/verify/verify_security_routes_pg.mjs` reads the server's own list of
  routes (100 when written). Without a sign-in, from another website, as the
  platform admin on business routes, as an owner on admin routes and as staff with
  no access, nothing was handed over and no record changed. An empty test request
  answered "invalid" does not by itself prove a permission check; the tests for
  each feature cover permissions.
- No route accepts SQL.
- Places where text is built into a database command were searched and read: the
  parts joined in are fixed names from the server, and values are passed
  separately.
- Read in the code: passwords use Argon2id; the session cookie is HttpOnly,
  SameSite=Strict and, outside development, Secure.
- `npm audit` for the app's packages: no alerts.

## Before launch

These need a decision or a check. None was changed.

| # | Item | Suggestion |
|---|---|---|
| 1 | A password may be **one character** (an earlier request). | Require at least 8 for new passwords. |
| 2 | Sign-in is limited per address. The live proxy may show every user as the same address, so one person's failed attempts could block everyone for 15 minutes. **Not checked on the live service.** | Check the logs at step 7; if so, configure trusted proxy addresses. |
| 3 | Anyone who knows a username can use up its sign-in attempts and lock it for 15 minutes. | Accept, or add a second limit. |
| 4 | `npm audit` for the server flags `cross-spawn` 7.0.6 as critical (a Windows command problem). It comes with the password library and is used only while installing, with a fixed command. The app does not load it. The offered fix, 7.1.2, was published on 2026-11-29, three days before this check, so it was not taken. | Look again before the release review. |
| 5 | The restricted database login can still read and change every old table, though 2.0 only needs farms, flocks and batches among them. | Narrow it in a later change. |
| 6 | The platform admin can permanently delete a business with its money records. | Confirm this is wanted. |
| 7 | The release review variables were removed at the user's request on 2026-12-01, so a push to `main` goes live without a recorded review. | Review security changes before pushing. |
| 8 | Railway showed no backups for the live database. A tool for tested backups to the operator's computer was added: [`BACKUP.md`](BACKUP.md). It does nothing until set up. | Set it up and keep a second copy. |
| 9 | The old platform-admin permission routes remain. 2.0 does not use their grants. | Remove in a later change. |

## Not done

- Nothing on the live service: no backup, restore, upgrade or release.
- No user trial. No real printer. The opening sheet was not printed or rendered.
- No test with large amounts of data or many people at once beyond the
  simultaneous-save tests.
- Urdu wording is not checked by a native reader or the client.
