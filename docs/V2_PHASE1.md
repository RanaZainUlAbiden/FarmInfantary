# Phase 1: money base

Server and database only. **No screen uses it yet.** The old screens and the old
SQL endpoint work as before and do not read or write any of these records.

## Where it is

| File | What it does |
|---|---|
| `db/migrations/015_core_money_base.sql` | Tables, tenant isolation, staff permissions, grants |
| `server/src/core/ledger.js` | The only place that decides how money and debts move |
| `server/src/core/allocate.js` | Which payment paid what |
| `server/src/core/documents.js` | Input rules and the permissions each document needs |
| `server/src/core/permissions.js` | The list of staff permissions |
| `server/src/core/routes.js` | `/api/company/*` |
| `server/src/core/values.js` | Paisa, the rounding rule, Pakistan dates |
| `server/test/core.test.js` | Tests that need no database |
| `scripts/verify/verify_core_money_pg.mjs` | Tests on PostgreSQL with the restricted logins |

## Documents

Every entry of money or debt is one document. All amounts are whole paisa.

| Kind | Cash or bank | Account ledger | Permission |
|---|---|---|---|
| `opening_cash`, `opening_bank` | in | none | `money.opening` |
| `owner_cash_in` | in | none | `money.opening` |
| `opening_account` | none | either direction | `money.opening` |
| `receipt` | in | lowers what they owe | `money.receive` |
| `payment` | out | lowers what we owe | `money.pay` |
| `transfer` | out and in | none | `money.transfer` |
| `broker_to_supplier` | none | both fall | `money.receive` and `money.pay` |
| `sale`, `purchase` | none | adds a bill | server code only (phases 2 and 3) |

Replacing a document (`replaces: { docId, reason }`) also needs `money.void`.
Only receipts, payments and broker payments (and later sales and purchases) can
carry a tag.

## Rules enforced

- One live opening figure for cash, for each bank account and for each account.
- No date after today in Pakistan.
- Cash and bank accounts cannot go below zero. Only the current total is checked,
  not the balance on each past date: a back-dated entry can show a past day below
  zero in the money book.
- Bank accounts and ledger accounts with a balance cannot be closed.
- A farm, flock or batch used as a tag cannot be deleted, even by an old screen.
  The old screen shows only a general failure message.
- The database refuses to delete or rewrite saved money records for the app's login.

## Using it from later phases

Call `postDocument(client, actor, spec)` inside the same transaction as the stock
change, after `lockBusiness(client, farmId)`. `spec` must already be validated.

## Known limits

- Allocations for an account are rebuilt in full after each change. Fine for the
  expected size; measure before assuming it stays fast with very long ledgers.
- All money saves for one business wait for each other.
- The platform admin's permanent farm delete removes these records too.
- Applying migration 015 to an installed database grants the new tables to the
  logins that already have business access. This was tested with a copy of that
  kind of login, not on the live service.
- A new production start also needs a new reviewed release digest
  (`docs/RAILWAY.md`). None was recorded.

## Run the tests

Use a disposable local database. The tests create and remove schemas and logins.

```
npm --prefix server test
node scripts/verify/run-all.mjs
```
