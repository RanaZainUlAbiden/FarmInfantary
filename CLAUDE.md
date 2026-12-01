# FarmInfantary

A web app for a poultry business: farms record work, distribution records money.

## The 2.0 design (approved 2026-12-01)

`docs/web-app-brief.md` is the product brief and `docs/V2_DECISIONS.md` records
decisions, assumptions and the phase plan. Phase notes are `docs/V2_PHASE1.md`
to `V2_PHASE7.md`, with the live steps in `V2_GO_LIVE.md`. Older documents in `docs/` describe the removed conversion
(browser SQL); where they differ, the 2.0 documents win.

## Rules

- Farms record work. Distribution records all the money. No per-farm cash, bank,
  customer, supplier, bill or settlement.
- The browser never sends SQL. Every feature is a typed server action that checks
  login, permission and input. Never add a route that takes SQL.
- The business (`farm_id`) comes from the server session, never from the client.
  Every statement names it, with row-level security underneath. Every value goes
  through a placeholder.
- Money is whole paisa (`bigint`); cast `SUM` back with `::bigint`. Quantities
  use exact decimals. Never floating point.
- Business dates are `TEXT` `'YYYY-MM-DD'`, Pakistan calendar.
- Cash and bank come only from `core_money_entries`; account balances only from
  `core_account_entries`. Never store a second copy.
- Documents are voided with a reason, never edited or deleted. Every save has a
  `requestId`, writes history, and runs in one transaction under the business lock.
- `core_` tables must never be added to `TENANT_TABLES`. Their runtime grants are
  listed in `CORE_GRANTS` (`db/tenant-tables.mjs`) and checked at start-up.
  Foreign keys are allowed on them (deferred).
- Hiding a menu item is not access control.
- Test only against a disposable local database. Never the live service.

## Names that mislead

- `farms` is the **business account**. The physical farm is `farm_units`.
- A broiler group is a **flock** (`flocks`); a layer group is a **batch** (`batches`).
- The tables without `core_` come from the old app. 2.0 still uses `farms`,
  `users`, `farm_units`, `flocks` and `batches`. The other old tables keep their
  records, and 2.0 screens do not read or write them.

## Where things are

| Need | Read |
|------|------|
| Server actions | `server/src/core/` and `server/CLAUDE.md` |
| Screens | `src/app/company/` and `src/CLAUDE.md` |
| Schema and migrations | `db/migrations/` and `db/CLAUDE.md` |
| Tests | `scripts/verify/` (PostgreSQL) and `server/test/` |
| Local trial | `node scripts/v2-trial-server.mjs` with `npm start` |

`Talha Farm/` is the old desktop app, kept for reference only. **Never edit it.**
Its `CLAUDE.md`, `database.service.ts` and `electron/database.js` are very large:
search them, never read them whole.

## Working agreements

- Run `npm run verify`, the server tests and the build before finishing anything
  that touches SQL, schema, permissions or money.
- `server/src/core/`, `server/src/auth/` and the migrations are security-critical.
- `server/src/release.js` checks fixed production settings only. Do not add a
  setting that must change with each release (the user removed that).
- A push to `main` deploys to the live app, and the deploy applies new database
  changes. Test a migration on a disposable database before pushing it.
- Never invent a number, total or date in docs. If it isn't measured, say so.
