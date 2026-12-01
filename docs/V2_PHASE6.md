# Phase 6: reports, overview and printing

Screens are on the **Overview** and **Reports** tabs. Try them the same way as in
[`V2_PHASE3.md`](V2_PHASE3.md). Restart the trial server first, so that it adds
the new database change.

## Screens

| Screen | Shows | Permission |
|---|---|---|
| Overview | Cash and bank, amounts owed, this month, stock, open flocks and batches. View only | each part needs its own |
| Company profit | Every income and cost line for the chosen dates | `reports.view` |
| Flock and batch profit | Whole life of each, with what is missing; ushr for flocks | `reports.view` |
| Farm summary | Each farm and the office; the rows add up to company profit | `reports.view` |
| Stock report | Quantity and cost on a date, and eggs | `stock.view` (`costs.view` for cost) |
| Amounts owed | Both directions on a date, never netted | `accounts.view` |
| Daily cash book | Cash and every bank, day by day | `money.view` |

All of them can be printed. `reports.view` shows wages, expenses and costs
together. Give it with care.

## How profit is calculated

One query (`server/src/core/report-routes.js`) produces every profit line, so the
reports cannot disagree.

- **Counted:** sales less sales returns, other income, cost of products sold,
  stock issued to farms less returns, expenses and wages.
- **Not counted:** purchases, openings, owner money, transfers, loans, personal
  expenses, ushr, assets and Debt Payment notes. An asset sale's gain is shown on
  the Assets screen only.
- Office means no farm. Product sales to outside buyers are office.
- Reports are worked out from the saved entries each time. A void entry counts
  nowhere.

## Choices made here (not the client's answers)

- **Eggs have no cost or value.** How to cost them is not agreed. A batch's issued
  stock is its cost, counted once, when issued. So eggs not yet sold make profit
  look lower, and the batch report says so.
- **Profit on money received** (question 3) is shown where it can be exact:
  - for product sales, each sale's own cost is matched to the share paid;
  - for a **closed** flock or batch, its profit is matched to the share of its
    sales and other income paid. An open one shows blank.
- **There is no company-wide profit on money received.** How to share farm costs
  between part-paid farm sales is not agreed. The company report shows the
  unpaid amount instead.
- "Unpaid" means the part of a bill with no payment, advance or return matched to
  it. It is as of today, also for an older date range.
- Product sales on money received include returns made up to today.
- Flock profit includes tagged other income, shown as its own line.
- Missing chicks or feed costs, opening eggs and unsold eggs are named on the
  report. A flock that really had no such cost shows the same note.

## Ushr (question 15)

The rules come from the desktop app's `ushr.util.ts`: on profit only, 5 percent
unless changed, and the saved figure does not change.

- It uses the flock's profit **on all sales**. Which profit figure to use has not
  been agreed.
- It is rounded half-up to a paisa.
- Saving moves no money. Payments are the existing ushr payment entries.
- A payment above what is still due on a saved ushr is refused. Before an amount
  is saved, a payment is just recorded.
- To change it, void it with a reason and save again.
- It can be saved for an open flock. The screen says the figures are not final.

Migration `020_core_ushr.sql` adds the one new table.

## Printing and Urdu

- Printed pages repeat the column headings, and keep amounts, dates and entry
  numbers on one line. The printed cash book now names each entry's type.
- Pages were checked as PDFs made by Microsoft Edge from rebuilt copies of two
  print pages with the app's print styles. **No real printer was used, and other
  bills and vouchers were not rendered again.**
- Urdu was added for the new screens. With made-up data, every tab and sub-screen
  was opened in its starting state and the remaining English text was listed;
  four gaps were then fixed. Forms that appear only after a choice, error
  messages from the server, and printed bills were not all checked.
- **No native reader or the client has checked the Urdu wording.**
- The unused `jspdf` packages were removed. Printing uses the browser.

## Tests

`scripts/verify/verify_core_reports_pg.mjs` records one made-up example and
compares company, farm, flock, batch, stock, owed, cash book and ushr figures with
numbers added up by hand. `server/test/report.test.js` covers the arithmetic.

## Not done

- Reports are calculated on demand. Speed with years of real data is not
  measured. The cash book stops at 2,000 entries and asks for a shorter range.
- The stock report has no list of movements; that is on the Stock tab.
- No export to spreadsheet.
