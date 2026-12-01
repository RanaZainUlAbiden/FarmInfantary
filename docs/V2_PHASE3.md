# Phase 3: sales, accounts and the first 2.0 screens

## Try it on this computer

It uses a separate database, `farminfantary_v2_test`, with made-up data. It does
not touch the database named in `.env` or the live service.

1. In one terminal: `node scripts/v2-trial-server.mjs`
2. In a second terminal: `npm start`
3. Open `http://localhost:4200` and sign in with the details in
   `ops/v2-trial.env` (made-up, ignored by Git).
4. Choose **New money screens (2.0)** at the top, or open
   `http://localhost:4200/company`.

The old screens are still there. **They use the old tables. Nothing entered on
them appears on the 2.0 screens, and the other way round.** Farms, flocks and
batches are shared: create them on the old screens.

## Screens

| Tab | What is on it |
|---|---|
| Accounts | Customers, brokers, suppliers, workers, other ledgers, statements, broker–customer link |
| Money | Cash and bank, vouchers, transfers, broker pays supplier, openings, daily book |
| Stock | Inventory, purchase and opening stock, issue to farm, returns, eggs, products, entries |
| Sales | Product, return, bird, egg, egg swap, hen sales, and the list of all sales |
| Staff access | The owner chooses what each staff member can do |

Staff sign in straight to these screens. They cannot use the old ones.

## How sales work

| Sale | Stock | Buyer's account |
|---|---|---|
| Product | out of lots at their cost | owes the total |
| Sales return | back to the same lots at the same cost | falls by what was charged |
| Bird | none | owes (loaded − empty) × rate per kg, tagged to the flock |
| Egg | oldest eggs first, or from a picked batch | owes the total; each batch keeps its share |
| Egg return | swap: Normal out; Goli, Dirty, Jumbo back; Broken is waste | unchanged |
| Hen | hens left = placed − recorded deaths − sold | owes hens or net kg × rate |

Money received with a sale is a separate receipt, saved in the same transaction.
Bills and vouchers are numbered per type; a void number is not reused.

## Choices made here (not the client's answers)

- Office staff record bird, egg and hen sales (question 9).
- Brokers and customers are separate lists that can be linked (question 10).
  Linked balances are shown together and never added into one figure.
- Every sale has a customer or broker. For a counter sale, make a customer for it.
- An egg return is entered against one batch, as in the desktop app.
- A desktop note adds returned broken eggs back to stock. The brief says they are
  waste, so they are not restocked.
- Bird, egg and hen sales have no separate return. Void the sale instead.

## Not done

- **Editing on screen.** The server can replace an entry in one step, but the
  screens only void with a reason; then you enter it again. Money already
  received stays on the account.
- Bird sales do not check or reduce a bird count. The brief does not ask for it.
- Several bird loads or hen loads are entered one at a time.
- Server messages (errors) are in English even when the screens are in Urdu.
- The new Urdu wording is not checked by a native reader or the client.
- Printing was checked by reading the prepared page, not on a printer or in the
  print preview.
- Brokers entered on the old Distribution screen are separate from 2.0 brokers.
- The old money screens are not removed. That happens with the farm screens
  (phase 5), together with the old SQL route.
- Reports and profit are phase 6. Expenses, workers' pay, loans and the other
  Money screens are phase 4.

## Applying it

Migrations 015, 016 and 017 are applied only to `farminfantary_v2_test` and
temporary test areas. Before the updated server starts with real sign-in on any
other database, run `npm run db:migrate` there. Do not push to `main` without a
backup, these migrations and a new reviewed release digest.
