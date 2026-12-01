# 2.0 decisions and plan

The brief is [`web-app-brief.md`](web-app-brief.md). Where it differs from the
older documents in this folder, the brief wins (approved 2026-12-01).

On 2026-12-01 the user approved the phase 0 plan and asked for work to continue
without answers to the open questions, using best judgment. **Nothing below marked
"assumption" is the client's answer.**

## Assumptions in use

| # | Topic | Building on | Cost of changing later |
|---|---|---|---|
| 1 | Flock and batch profit | Yes, from tags | Low |
| 2 | Issue to Farm price | Cost | Medium after phase 2 |
| 3 | Profit basis | Show both (allocations make "money received" possible) | Low |
| 4 | When feed becomes a cost | When issued | High after phase 2 |
| 5 | Users | Owner has everything; staff get per-action permissions; roles not defined | Low |
| 6 | Offline | Online only | Very high |
| 7 | Hosting and tools | Keep Angular, Fastify, PostgreSQL, Railway | Medium |
| 8 | Desktop app | Web replaces it, no sync | Low |
| 11 | Egg stock | One central store that remembers batches. **Egg cost left open** (2026-12-01: user approved starting phase 2 with it open) | Medium after phase 3 |
| 9 | Who enters bird, egg and hen sales | Office, in Distribution (2026-12-01: user said to use this suggestion) | Medium |
| 10 | Brokers and customers | Separate lists, linkable (2026-12-01: user said to use this suggestion) | Low |
| 13 | Cash below zero | Blocked (needed by the phase 1 money book) | Low |

Phase 7 notes are in [`V2_PHASE7.md`](V2_PHASE7.md) and the live steps in [`V2_GO_LIVE.md`](V2_GO_LIVE.md). Phase 6 report and ushr choices are in [`V2_PHASE6.md`](V2_PHASE6.md). Phase 5 notes, including what was removed, are in [`V2_PHASE5.md`](V2_PHASE5.md).

Phase 4 choices are in [`V2_PHASE4.md`](V2_PHASE4.md). Phase 2 stock choices are listed in [`V2_PHASE2.md`](V2_PHASE2.md).

## Technical decisions

| Topic | Decision | Why |
|---|---|---|
| Money | Whole paisa in `bigint` | Exact. `server/src/db/types.js` already returns `bigint` as a number and throws outside the safe range |
| Sums | Every `SUM` of paisa is cast `::bigint` | PostgreSQL returns `numeric` for it |
| Rounding | Each line is rounded half-up to a paisa; a total is the sum of its rounded lines | Parts always add up. **Not yet agreed by the client** |
| Dates | `TEXT 'YYYY-MM-DD'`, Pakistan calendar; `created_at timestamptz` stored separately | No UTC conversion of business dates |
| Account sign | Positive = they owe us more; negative = we owe them more | One ledger works for all five account kinds |
| Corrections | A document is never edited or deleted; it is voided with a reason, and a replacement may name it | History is kept |
| Balances | Never stored; always summed from entries of documents that are not void | Nothing can disagree |
| Allocations | Derived rows, rebuilt for an account after every change | Payment order does not matter |
| Concurrency | Every money write takes one transaction-level lock per business | Two people cannot spend the same balance. Writes for one business queue briefly |
| Duplicates | Every document carries a `requestId`; a retry returns the first result | Double clicks do not save twice |
| Bank below zero | Checked against the current total, inside the saving transaction | Brief, money rule 5. Past dates are not checked |
| New tables | Prefixed `core_`, never reachable through the old SQL endpoint | The old endpoint was removed in phase 5 |
| Foreign keys | Used on `core_` tables, deferred to commit | New data has no legacy orphans; deferral keeps the admin's farm delete working |
| Live data | Railway and `farminfantary_dev` are left untouched. Development uses `farminfantary_v2_test` | Brief, sections 7 and 10 |

## Plan

Phases 1 to 4 were built beside the old screens. Phase 5 removed the old screens
and the SQL route.

| Phase | Work |
|---|---|
| 1 | Permissions, money book, account ledger, allocations, farm tags, history, duplicate protection, Pakistan dates (server) |
| 2 | Products, units, stock movements and costs, purchases and returns, Issue and Return from Farm, egg stock |
| 3 | All sales and returns, vouchers, advances, broker screens (the user tries the app) |
| 4 | Expenses, income, workers, transfers, loans, other money screens |
| 5 | Farm screens without money, egg collection, **remove the SQL endpoint** (the user tries the app) |
| 6 | Reports, dashboard, printing, Urdu check |
| 7 | Opening figures, restore test, security check, trial, go-live |

Ask before starting each next phase.

## Still open

- Whether the live Railway database holds real client records.
- Questions 12, 14 and 16 in the brief, and how eggs are costed (part of 11).
- Question 15 (ushr) is built on an assumption. Which profit figure it uses is not agreed.
- Company-wide profit on money received: how to share farm costs between part-paid farm sales.
- Writing off damaged or expired stock, and correcting a stock count.
- The rounding rule.
- Minimum password length: one character is allowed today by an earlier request.
- The platform admin can permanently delete a business, including its money records.
- Backups stay with the hosting provider unless someone copies them elsewhere.
