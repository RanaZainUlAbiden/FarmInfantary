/**
 * Farm calculations. No money.
 *
 * BROILER FCR is the client's own formula, and HIGHER IS BETTER:
 *     ((birds left / 1000) x average weight in grams) / feed bags used so far
 * Feed is added up from day 1 to that day, because the weight is what a bird has
 * built up since day 1. The /1000 turns grams into kilograms. When there is not
 * enough data the figure is blank (null), never zero. Layers have no FCR.
 *
 * Layers instead show FEED PER DOZEN EGGS: feed used so far in kg (50 kg a bag)
 * divided by the dozens of eggs collected so far.
 */
export const BAG_WEIGHT_KG = 50;

const round3 = value => Number(value.toFixed(3));

/** Rows are {day, totalBirds, mortality, feedBagsMilli, avgWeightMilli, fcrManualMilli}. */
export function feedThroughDay(rows, day) {
  return rows.reduce((sum, r) => sum + (r.day <= day ? r.feedBagsMilli : 0), 0);
}

export function autoFcr(row, rows) {
  const left = row.totalBirds - row.mortality, feed = feedThroughDay(rows, row.day);
  if (left <= 0 || row.avgWeightMilli <= 0 || feed <= 0) return null;
  // Both weight and feed are in thousandths, so those factors cancel.
  return round3(((left / 1000) * row.avgWeightMilli) / feed);
}

export function shownFcr(row, rows) {
  return row.fcrManualMilli !== null && row.fcrManualMilli !== undefined ? row.fcrManualMilli / 1000 : autoFcr(row, rows);
}

/** The FCR of the latest day that has both a weight and feed so far. */
export function latestFcr(rows) {
  const usable = rows.filter(r => r.avgWeightMilli > 0 && feedThroughDay(rows, r.day) > 0);
  if (!usable.length) return null;
  return shownFcr(usable.reduce((a, b) => (b.day > a.day ? b : a)), rows);
}

export function feedPerDozen(feedBagsMilli, eggs) {
  if (!(feedBagsMilli > 0) || !(eggs > 0)) return null;
  return round3((feedBagsMilli / 1000) * BAG_WEIGHT_KG / (eggs / 12));
}

/**
 * Totals of a flock's daily sheet. `placed` is the bird count on the earliest
 * day; `left` is the latest day's birds less that day's deaths.
 */
export function sheetTotals(rows) {
  if (!rows.length) return { days: 0, placed: null, deaths: 0, left: null, feedBagsMilli: 0, avgWeightMilli: null };
  const sorted = [...rows].sort((a, b) => a.day - b.day), last = sorted.at(-1);
  const weighed = sorted.filter(r => r.avgWeightMilli > 0).at(-1);
  return {
    days: sorted.length, placed: sorted[0].totalBirds,
    deaths: sorted.reduce((sum, r) => sum + r.mortality, 0),
    left: last.totalBirds - last.mortality,
    feedBagsMilli: sorted.reduce((sum, r) => sum + r.feedBagsMilli, 0),
    avgWeightMilli: weighed?.avgWeightMilli ?? null,
  };
}
