# Talha Farm web app: project brief

Read this whole file before changing anything. It is the product brief for the web version of Talha Farm, a poultry business app
(broiler farms, layer farms, and a feed/medicine/chicks/eggs distribution business).

A web app already exists in this folder. It was built separately, and the author of this brief has **not seen its code**. Learn what
it does from the code itself, not from this file.

## 1. Where things stand

- **Desktop app 1.0.35** (Electron + Angular 19 + SQLite) is the client's current app. In it, every farm has its own cash and bank
  figures, and Distribution bills the owner's own farms for feed.
- **The new design (2.0)**, requested by the client on 2026-12-01: all money is managed from Distribution. Farms only record work.
- **The web app must follow the 2.0 design**, not copy the desktop app's money system.
- **Old transactions do not have to be carried over.** Lists and opening figures may be (section 9).
- The 2.0 roadmap is a proposal. The questions in section 8 are **not answered yet**.

**Desktop app source, for reference only:** `U:\DevInfantary\Projects DevInfantary\Talha Farm`. Do not edit anything there. If that folder cannot
be read, continue with this brief and say what could not be checked.

| Useful for | File |
|---|---|
| Rules and the reasons behind them | `CLAUDE.md`, `docs/landmines.md` |
| FCR (feed conversion) formula | `src/app/shared/utils/fcr.util.ts`, `health-day.util.ts` |
| Egg cartons, trays and loose eggs | `src/app/shared/utils/egg-count.util.ts` |
| Layer health figures, ushr, dates | `layer-health.util.ts`, `ushr.util.ts`, `date.util.ts` in the same folder |
| Bird, egg and hen sale entry | `src/app/sale`, `src/app/egg-sales`, `src/app/hen-sales` |
| Urdu words | `src/app/shared/i18n/urdu.dictionary.ts` |
| Examples worth turning into tests | `scripts/verify/` |

Take **farm calculations and entry screens** from it. Where the desktop app's money rules differ from this brief, **this brief wins**. That
covers per-farm cash and bank figures, own-farm bills, internal settlements, automatic settlements, and the cash formulas.

**Do not copy the way the desktop app reads and writes data.** Its screens build SQL and send it to the database. On the web, anyone could
change those requests. The browser must never send SQL, and the server must check every request.

## 2. The main rule

**Farms record work. Distribution records all the money.**

- The company has one cash figure, its real bank accounts, and one account per customer, supplier, broker and worker.
- Farms have no cash, bank account, customer or supplier record, or debts.
- A company-level entry made for a farm is **tagged** with the farm and its flock or batch. A tag is for reports and is never an account. An entry
  with no tag is an office entry.
- **Sending stock to a farm is never a sale.** Issue to Farm lowers stock and adds to the flock's or batch's cost. It creates no bill, debt or
  payment. Return from Farm reverses it at the same cost.

## 3. Modules

**Broiler (farm work)**
- Keep: Farms, Flocks, Flock Health.
- Keep without money entry: Feed, Medicine, Chicks and Vaccination (what was received or used).
- View only: Flock Report, Farm Report.
- Move to Distribution: Sale, Brokers, Expenses, Income, Labour, Ledger, Payment Voucher, Receive Voucher.

**Layer (farm work)**
- Keep: Farms, Batches, Flock Health, and Egg Collection (adds to central egg stock and remembers the batch).
- Keep without money entry: Feed, Medicine, Vaccination.
- View only: Report, Farm Report.
- Move to Distribution: Egg Sales, Egg Returns, Hen Sales, Brokers, Expenses, Income, Labour, Ledger, Payment Voucher, Receive Voucher.

**Distribution (the main module)**

| Section | Screens |
|---|---|
| Stock | Inventory, Purchase, Purchase Returns, Issue to Farm, Return from Farm, Egg Stock |
| Sales | Product Sales and Returns, Bird Sales, Egg Sales, Egg Returns, Hen Sales |
| Accounts | Customers, Suppliers, Brokers, Workers, Other Ledgers |
| Money | Cash, Bank and transfers, Receive Voucher, Payment Voucher, Expenses, Other Income, Loans, Assets, Personal Expenses, Ushr, Debt Payment (notes only) |
| Reports | Company profit, flock/batch profit, farm summary, stock, amounts owed, daily cash book |

**Overview** is a view-only dashboard.

**Do not build:** per-farm cash or bank figures, own-farm customers or suppliers, own-farm bills, internal settlements, automatic settlement on farm
sales, or a separate Distribution cash or bank figure.

## 4. Money rules

1. **Save each movement once.** Use one money book for every cash or bank payment, receipt and transfer. Calculate cash and bank balances from it.
   Do not keep a second copy that can disagree.
2. **Use one account ledger** for customers, suppliers, brokers and workers. Purchases and sales on credit add to it, and payments reduce it.
   Calculate balances from it. If a balance is stored for speed, it must be possible to rebuild it and check it.
3. **Order must not matter.** A payment made before a bill, purchase or load counts the same as one made after it. Record which payment paid what,
   oldest first, unless the user picks a specific bill. Keep the rest as an advance for later use. When something is edited or deleted, work this
   out again. Never count an advance as new cash when it is used.
4. **Broker pays a supplier directly:** one entry lowers what the broker owes and what we owe the supplier. Cash and bank do not change.
5. **A bank payment needs a chosen account.** Never change it to cash. Check that a payment or transfer does not take a bank account below zero, on the
   server and in the same transaction as the save. What to do if cash would go below zero is still to be agreed.
6. **A bank transfer** moves money between the company's own accounts. It is not income or an expense.
7. **Loans, opening balances and cash added by the owner** are not income or expenses. Ushr and personal expenses are not business expenses. Debt Payment
   notes do not affect any other figure.
8. **All or nothing.** Save the document, stock, account and money changes in one database transaction.
9. **Prevent duplicates.** Double clicks and retries must not save twice. Two people must not be able to sell the same last item or spend the same balance.
10. **Keep history.** Reverse or void saved money entries instead of deleting them without a trace. Record who did it and when. Add a reason when voiding.
11. **Never use floating point for money.** Store whole paisa or exact decimals, and use exact decimals for quantities. Agree one rounding rule,
    and make sure the parts add up to the total.

## 5. Stock rules

- Record every stock change as a movement. The stock and its cost must be traceable to a purchase, opening entry or egg collection.
- Record the cost of a sale or an issue from the batches actually used. A later price change must not alter past costs. Flag missing costs; never
  treat them as zero without saying so.
- A product can have **one stock unit and other sale units**. Example: 1 bag = 50 kg, or 1 pack = 1,000 g, with a separate loose price. Selling 10 kg from a
  50 kg bag uses 0.2 bag and one fifth of the bag's cost. Save the quantity and unit the user entered, so the bill still says "10 kg". Keep the pack size used
  on each old entry. Check returns, edits, printed bills and reports too.
- Opening stock needs a cost, but makes no purchase, supplier debt or payment.
- Central egg stock must still show which batch the eggs came from, so batch reports work. How collected eggs are costed is still to be
  agreed. Do not invent a method, and do not count flock costs twice.

## 6. Farm work and sales

- **Bird sale:** bird weight = loaded vehicle weight - empty vehicle weight, and the total = bird weight x rate.
- **Egg sale:** the rate can be per egg, per tray of 30 or per carton. One sale can have several egg types.
- **Hen sale:** by number of hens or net weight. Read the desktop code for the details.
- **Egg collection:** Broken, Goli, Dirty, Normal and Jumbo are separate. Each is entered as cartons, trays (30 eggs) and loose eggs. Save the true egg count.
  Broken eggs can also be sold, so keep their stock separate.
- **Egg Returns are swaps, not refunds:** returned Broken, Goli, Dirty or Jumbo eggs are swapped for the same number of Normal eggs. Normal stock goes down.
  Returned Goli, Dirty and Jumbo eggs go back into stock, but returned Broken eggs are waste. No money moves.
- **Broiler FCR is the client's own formula, and higher is better:** `((birds left / 1000) x average weight in grams) / total feed bags used so far`.
  Feed is added up from day 1. Show a blank, not 0, if there is not enough data. Layers have no FCR.
- **Flock profit** = its sales - chicks, feed, medicine and vaccines issued - tagged wages and expenses. Other tagged income can be added. Office costs
  stay at company level. Section 8 covers the open profit and egg-cost choices.

## 7. Web app rules

- **Security:** check login and permissions on the server for every request. Limit every record to the user's business. Hash passwords, protect sessions and
  login attempts, validate all input, and never put secrets in browser code or the repository.
- **Roles:** build permissions so they can be extended. The actual roles are not agreed yet.
- **Dates:** business dates are calendar dates in Pakistan time (`Asia/Karachi`). Do not convert them through UTC. Store created and updated times
  separately.
- **Data:** prefer a transactional relational database, use versioned migrations, and test that backups can be restored. Do not replace the existing
  database until you have checked it and the user agrees.
- **Screens:** must work on phones and computers, with English and Urdu. Keep the layout direction the same in Urdu unless the user asks for a change. Bills, vouchers
  and reports must print properly.
- **Offline use** is not assumed. Ask about it before choosing the base design.
- **Testing:** use made-up data. Never put the client's database, names, amounts or passwords in tests, prompts, logs or the repository.

## 8. Questions still open

Do not treat a suggestion as the client's answer. Ask about a group before the phase that needs it. When the user answers, record the answer and date here.

On 2026-12-01 the user approved the phase 0 plan and asked for work to continue without answers to these questions, using best judgment. A "working assumption" below is **not** the client's answer and can be changed. See `V2_DECISIONS.md`.

**Needed before phase 1**

| # | Question | Suggestion | Answer |
|---|---|---|---|
| 1 | Show profit for each flock and batch? | Yes, using tags | Not answered by the client. Working assumption (2026-12-01): suggestion used |
| 2 | Issue stock to farms at cost or selling price? | Cost. Issuing is not a sale, so Distribution's sales no longer include own farms. | Not answered by the client. Working assumption (2026-12-01): suggestion used (cost) |
| 3 | Should profit count all sales, or only money received? | Show both. For money received, match each sale's cost to the share paid. Never compare part-paid sales with their full cost. | Not answered by the client. Working assumption (2026-12-01): suggestion used |
| 4 | Is feed a flock cost when issued or when used? | When issued, with leftovers returned. If "when used", each farm needs its own stock and daily usage entries. | Not answered by the client. Working assumption (2026-12-01): suggestion used (when issued) |
| 5 | Who will use it, what can each person see, and will it be used for more than one business? | Owner, office staff, and a farm login with no money shown | Not answered by the client. Working assumption (2026-12-01): owner now; office and farm staff through per-action permissions |
| 6 | Must farms work without internet? | No at first, because it makes the base much more complex | Not answered by the client. Working assumption (2026-12-01): suggestion used (online only) |
| 7 | Where will it be hosted, and which existing tools must stay? | Check the current app first | Not answered by the client. Working assumption (2026-12-01): keep current tools and hosting; live Railway left untouched |
| 8 | Does the web app replace the desktop app, or run beside it? | Replace it, with no two-way sync | Not answered by the client. Working assumption (2026-12-01): suggestion used (replace) |

**Needed before the phase shown**

| # | Phase | Question | Suggestion | Answer |
|---|---|---|---|---|
| 9 | 3 | Who enters bird, egg and hen sales? | Office, in Distribution | Not answered |
| 10 | 3 | Are brokers and customers separate lists? | Separate lists with the same type of ledger. Link them if one person is both. | Not answered |
| 11 | 2 | Do all layer farms share egg stock, and how are eggs costed? | One stock that remembers batches and uses the oldest first. The costing method needs an answer. | Not answered |
| 12 | 4 | Which bank accounts really exist? | Use only accounts that exist at a bank | Not answered |
| 13 | 3 | Can cash go below zero, for example when an earlier receipt has not been entered? | Block it, or allow it only with the right permission and a reason | Not answered |
| 14 | 4 | Who goes in Other Ledgers? | Anyone who is not a customer, supplier, broker or worker | Not answered |
| 15 | 6 | How is ushr worked out? | For each broiler flock, using the agreed profit figure, saved when calculated | Not answered by the client. Working assumption (2026-12-01): suggestion used, with profit on all sales and the desktop app's 5% default |
| 16 | 7 | When will the business switch? | Start of a month, or between flocks | Not answered |

## 9. Build order

| Phase | Work | Finished when |
|---|---|---|
| **0. Review** | Review the existing app. List what to keep, change, remove and add. Find security or data risks. | The user approves the plan and answers the first eight questions |
| **1. Base** | Login, permissions, database, money book, account ledger, farm tags, change history | Balances match their entries; permission, duplicate and simultaneous-use tests pass |
| **2. Stock** | Products, units, purchases, returns, Issue/Return from Farm, egg stock | Stock and cost are right after edits, returns and loose sales; issuing stock moves no money |
| **3. Sales and accounts** | All sales and returns, accounts, advances, vouchers | Paying before or after gives the same result; broker-to-supplier payments do not change cash or bank |
| **4. Other money** | Expenses, income, workers, transfers, loans and the other Money screens | Each entry changes only the figures it should |
| **5. Farms** | Broiler and Layer work screens | No farm screen can create a money entry; egg collection updates central stock once |
| **6. Reports** | Reports, dashboard, printing | Totals match the saved entries and worked examples |
| **7. Launch** | Opening entries, backup and restore, security check, user trial, go-live | Opening figures are agreed, a restore test works, and the user approves go-live |

Expect phase 3 to be the largest. Ask the user to try the app after phases 3 and 5.

**Opening data:** products, customers, suppliers, brokers, workers, farms, and active flocks and batches may be copied. Leave out own-farm customers and
suppliers. Enter checked opening cash, bank balances, stock with cost, amounts owed, and loans. For active flocks and batches, include bird counts and the
costs and income so far. Those past costs and income are for reports only and must not change opening cash or bank. Do not copy old transactions, or use
desktop cash and bank balances without checking them.

## 10. How to work

1. **Do phase 0 first, without changing any files.** Check the project instructions, git status, code, database and migrations, tests, setup, and current
   screens. Do not print secret values from environment files. Check what a command does before running it; some start-up, test and build commands
   can change a database. Never connect to a live database or service.
2. **Keep what works.** Do not rebuild the app or change its tools just because another choice is possible. Explain the reason and cost, then ask.
3. **After phase 0, stop and report:** what exists, the main gaps and risks, what to keep or change, a phase plan for this codebase, and the
   questions that block phase 1. Wait for approval.
4. **Then do one phase at a time.** Add automatic tests for money, stock and permissions. Test the screens, and say clearly what was and was not tested. Ask
   before starting the next phase.
5. **Protect existing work.** Do not overwrite uncommitted changes. Ask before committing, pushing, deploying, deleting data, changing a live database,
   or buying a service.
6. **Use simple words** when talking to the user. Give the answer first, then the details.
