# Phase 2: stock

Server and database only. **No screen uses it yet.** The old Inventory and
Purchase screens still use the old tables, and the two do not share any data.

## Where it is

| File | What it does |
|---|---|
| `db/migrations/016_core_stock.sql` | Products, units, lots, the stock book, egg stock, grants |
| `server/src/core/stock.js` | The only place that decides lots and cost |
| `server/src/core/quantity.js` | Exact quantities, cost shares, egg counts |
| `server/src/core/stock-documents.js` | Input rules and permissions |
| `server/src/core/stock-routes.js` | `/api/company/products`, `/stock…`, `/eggs` |
| `server/test/stock.test.js` | Tests that need no database |
| `scripts/verify/verify_core_stock_pg.mjs` | Tests on PostgreSQL through the API |

## How quantity and cost work

- A product has one base unit (kg, g, piece) that never changes, any number of
  other units with their size and own selling price, and one stock unit.
- Quantities are whole thousandths of the base unit. A quantity that is not exact
  in the base unit is refused, not rounded.
- Every entry keeps the unit, pack size and quantity as typed. A return in the
  same unit uses the original pack size.
- Cost is saved on each movement. Part of a lot takes a half-up share; the last
  part takes whatever is left, so nothing is lost.

## Entries

| Kind | Stock | Money and debt | Permission |
|---|---|---|---|
| `opening_stock` | new lot, cost required | none | `stock.opening` |
| `purchase` | new lot | supplier is owed the total | `stock.purchase` |
| `purchase` with `payment` | new lot | also a payment, saved together | also `money.pay` |
| `purchase_return` | out of that purchase's lot | supplier debt falls by its cost | `stock.purchase` |
| `farm_issue` | out; adds to flock or batch cost | none | `stock.issue` |
| `farm_return` | back to the same lots at the same cost | none | `stock.issue` |
| `egg_collection` | eggs in, by type and batch | none | `eggs.collect` |
| `opening_eggs` | eggs in | none | `stock.opening` |

A correction (`replaces`) or a void also needs `stock.void`. Money screens cannot
void stock entries, and stock screens cannot void money entries.

`costs.view` controls cost, rate, price and total fields in the stock responses
(`stock.manage` also sees selling prices). `money.view` and `history.view` show
amounts too, so a farm login must have none of these three.

## Choices made here (not the client's answers)

- Stock leaves from the earliest expiry first, then the oldest. A picked lot is
  used alone; if it is too small the save is refused.
- Expired stock cannot be issued.
- A purchase or opening entry whose stock has been used cannot be corrected or
  voided until the later entries are voided. The message names them.
- Free goods must be marked free. A zero price is refused otherwise.
- One live opening entry per product, and one opening egg entry per batch.
- One central egg store that remembers each batch. **Egg cost is not calculated.**
  There is no cost column; egg figures report `costMissing`.

## Not built yet

- Egg sales, egg returns (swaps), product sales and sales returns: phase 3. So
  nothing takes eggs out of stock yet.
- A way to write off damaged or expired stock, or to correct a stock count. The
  brief does not describe one. Today only a purchase return removes such stock.
- Protection against two people each typing the same egg collection. A retry of
  one save counts once; two separate saves count twice, because a batch may be
  collected more than once a day.
- Screens, printing and Urdu.

## Applying it

Migrations 015 and 016 must both be applied before the updated server starts with
real sign-in. Neither has been applied to `farminfantary_dev` or the live service.
