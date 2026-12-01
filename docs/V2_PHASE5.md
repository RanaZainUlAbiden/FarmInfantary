# Phase 5: farm work, and no more SQL from the browser

Screens are under **Farm work**. Try it the same way as in
[`V2_PHASE3.md`](V2_PHASE3.md).

## Farm screens

| Screen | What it records or shows |
|---|---|
| Flock Health | One row per day: birds, deaths, feed bags, average weight, notes |
| Egg Collection (layers) | Five grades in cartons, trays and loose eggs, added to the central egg stock once |
| Feed | What Distribution issued less returns, and the feed used from Flock Health |
| Medicine, Vaccination | What was issued, and what was used |
| Chicks (broiler) | What was issued |
| Report, Farm Report | Work and quantities only, with printing |
| Flocks or Batches, Farms | Add, edit, close |

No farm action can create a money, account or stock entry. Egg collection is the
one farm entry that changes stock, and it uses the stock rules from phase 2. No
farm response carries a cost, price or amount.
`scripts/verify/verify_core_farm_pg.mjs` checks both.

## Rules

- Broiler FCR is `((birds left / 1000) x average weight in g) / feed bags so far`.
  Higher is better. A missing figure is blank, not zero. A typed figure replaces
  the calculated one. The test compares the server with
  `src/app/shared/utils/fcr.util.ts` on 2,000 random sheets; that file returns 0
  when no birds are left, and the server shows blank.
- Layers have no FCR. They show feed per dozen eggs.
- A flock or batch is closed, never deleted. A closed one takes no new daily rows
  or records.
- In a batch, deaths plus hens sold cannot exceed the birds placed.
- A second egg collection for one batch on one date is refused unless the
  "second collection" box is ticked.
- Daily rows may be edited or removed; each change stays in history.
- "Received" is what Distribution issued, so it is not typed again. Recording
  medicine or vaccine use changes no stock and no cost.

## Permissions added

`farm.view`, `farm.record`, `farm.manage`. A farm login usually has `farm.view`,
`farm.record` and `eggs.collect`. The owner creates staff accounts and sets
permissions on the Staff access tab.

## Removed

- The `/api/db/*` routes, the SQL guard and the query layer behind them. The
  browser can no longer send SQL.
- The old development sign-in. `AUTH_MODE` must be `session`. An existing local
  `.env` that says `development` has to be changed.
- All old screens and the browser database service, the old broker, sidebar-order,
  delete-code and staff-permission server code, `tools/`, and the
  `pgsql-parser` package.
- Tests that only covered the removed code: 56 scripts and 6 unit test files.
  Fifteen scripts and the sign-in, migration, money and stock unit tests remain.
  `npm run verify` no longer runs the desktop app's scripts.

One check was dropped with that code. The old SQL route refused a record ID
chosen by the sender; the database login itself allows it. No request can supply
SQL now, and no server action accepts the ID of a new record.

All of it is still in Git history (commit `750b8fd`).

## Old records

Nothing in the database was deleted. Records entered on the old screens stay in
the old tables and are included in **Export business data**, but the 2.0 screens
**do not show them**. Farms, flocks and batches are shared, so those do appear.
Old daily health, egg, money and stock figures are not carried over. Opening
figures are phase 7.

## Before any release

- Releasing this replaces the old screens. Do not release it to people who still
  need their old records on screen.
- The production start-up check still needs a recorded review of the exact
  release. Its profile is still named `owner-only`, from when staff could not use
  the app. In 2.0, staff can use whatever the owner grants. Review that and the
  name in phase 7.

## Not done

- Reports across farms, profit, the dashboard and the ushr amount (phase 6).
- A full Urdu check on screen (phase 6).
- The `jspdf` packages are no longer imported. Phase 6 printing decides whether
  they stay.
- The older documents in `docs/` still describe the removed SQL system.
