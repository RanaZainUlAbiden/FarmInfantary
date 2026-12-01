# Phase 4: other money

Screens are under **Expenses and more**. Cash, bank, transfers and the receive
and payment vouchers are on the Money tab from phase 3. Try it the same way as
in [`V2_PHASE3.md`](V2_PHASE3.md).

## What each entry changes, and nothing else

| Entry | Cash or bank | Account | Counts as |
|---|---|---|---|
| Expense, paid now | out | none | business expense |
| Expense, on account | none | we owe more | business expense |
| Wage | none | we owe the worker | business expense |
| Paying a wage or giving an advance | out | worker | nothing more |
| Other income | in, or none | or they owe us | business income |
| Personal expense | out | none | not a business expense |
| Ushr payment (tagged to a broiler flock) | out | none | not a business expense |
| Asset bought | out, or none | or we owe the seller | neither |
| Asset owned before | none | none | neither |
| Asset sold | in, or none | or the buyer owes us | neither |
| Loan lent, borrowed or repaid | in or out | loan account | neither |
| Old loan | none | loan account | neither |
| Debt Payment note | none | none | nothing at all |

`scripts/verify/verify_core_other_money_pg.mjs` records the key figures before
each money entry and requires exactly these changes.

## Choices made here (not the client's answers)

- An expense, other income, asset price or asset sale is either paid now or put
  on an account. For part payment: put it on the account, then make a voucher.
  Those are two separate saves.
- A wage is entered as an amount owed. It is paid with a payment voucher. There
  is no monthly salary schedule.
- A loan person is a "loan" account. Lending and repaying are ordinary payment
  and receive vouchers on it, so the oldest amount is matched first.
- **Selling an asset settles nothing by itself.** The desktop app writes a payment
  to clear what is still owed on a sold asset. 2.0 leaves it owed.
- An asset has one cost entry and at most one sale. Its cost cannot be voided
  while it is sold.
- Ushr payments are recorded against a flock. **How much is due is not worked
  out yet** (question 15): it needs flock profit, which is phase 6.
- Debt Payment notes may be edited and put away. Every change stays in history.
- Personal expenses and ushr have their own permission for their lists. This is
  not secrecy: anyone with `money.view` sees the payments in the cash book, and
  anyone with `history.view` sees recorded details, including note changes.

## Permissions added

`expenses.manage`, `income.manage`, `wages.record`, `assets.manage`,
`personal.manage`, `notes.manage`. Moving cash or bank also needs `money.pay` or
`money.receive`. Loans use the voucher permissions.

## Not done

- Editing on screen: void with a reason and enter again.
- Attachments, recurring entries and salary schedules.
- Profit, summaries and the ushr amount (phase 6).
- The old money screens remain until phase 5.
