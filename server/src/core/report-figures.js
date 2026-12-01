/**
 * Profit arithmetic. MONEY CRITICAL. Whole paisa only, no floating point.
 *
 * Every profit figure is built from the same list of LINES, so the company
 * report, the farm summary and the flock and batch reports cannot disagree.
 *
 * Counted: sales (less sales returns), other income, the cost of products sold,
 * stock issued to farms (less returns), expenses and wages.
 * Never counted: purchases (they are stock until sold or issued), openings, owner
 * money, transfers, loans, personal expenses, ushr, assets and debt notes.
 * Eggs have NO cost of their own: how to cost them is not agreed. The feed and
 * other stock issued to a batch is its cost, so nothing is counted twice.
 */
import { shareOf } from './quantity.js';

export const INCOME_LINES = Object.freeze(['productSales', 'birdSales', 'eggSales', 'henSales', 'otherIncome']);
export const COST_LINES = Object.freeze(['productCost', 'chicksCost', 'feedCost', 'medicineCost', 'vaccineCost',
  'otherStockCost', 'expenses', 'wages']);

/** {line, amount} rows into one set of figures with its totals. */
export function figures(rows) {
  const lines = Object.fromEntries([...INCOME_LINES, ...COST_LINES].map(key => [key, 0]));
  for (const row of rows) {
    if (!Object.hasOwn(lines, row.line)) throw new Error('Unknown profit line: ' + row.line);
    lines[row.line] += row.amount;
  }
  const incomePaisa = INCOME_LINES.reduce((sum, key) => sum + lines[key], 0);
  const costPaisa = COST_LINES.reduce((sum, key) => sum + lines[key], 0);
  return { lines, incomePaisa, costPaisa, profitPaisa: incomePaisa - costPaisa };
}

/** `part` out of `whole` of a figure that may be a loss. Half-up on its size. */
export function signedShare(total, part, whole) {
  if (part <= 0 || whole <= 0) return 0;
  const size = shareOf(Math.abs(total), Math.min(part, whole), whole);
  return total < 0 ? -size : size;
}

/**
 * Profit on money received: the sale's own cost is matched to the share paid, so
 * a part-paid sale is never compared with its full cost. The same share of its
 * profit (or loss) is left out as of its value is still unpaid.
 */
export function profitOnReceived(valuePaisa, costPaisa, unpaidPaisa) {
  const profit = valuePaisa - costPaisa;
  return profit - signedShare(profit, unpaidPaisa, valuePaisa);
}

/** Splits one unpaid amount across parts of a bill, to the paisa. */
export function splitByValue(amount, parts) {
  let left = amount, value = parts.reduce((sum, p) => sum + p.value, 0);
  return parts.map(part => {
    const share = signedShare(left, part.value, value);
    left -= share; value -= part.value;
    return { ...part, share };
  });
}

/** Ushr: profit x rate, half-up to a paisa. A loss owes nothing. */
export function ushrAmount(profitPaisa, rateMilli) {
  if (profitPaisa <= 0 || rateMilli <= 0) return 0;
  return Number((BigInt(profitPaisa) * BigInt(rateMilli) * 2n + 100000n) / 200000n);
}
