/**
 * Exact quantities and cost shares. No floating point anywhere.
 *
 * A quantity is stored as a whole number of THOUSANDTHS of the product's base
 * unit. A unit's size is stored the same way: a 50 kg bag of a kg product is
 * 50000, so "10 kg" is 10000 and uses exactly one fifth of a bag.
 */
import { fail } from './values.js';

/** Far above any real stock, and far inside JavaScript's exact integers. */
export const MAX_MILLI = 1_000_000_000_000;
export const MAX_UNIT_MILLI = 1_000_000_000;
export const EGGS_PER_TRAY = 30;
export const EGG_GRADES = Object.freeze(['broken', 'goli', 'dirty', 'normal', 'jumbo']);

const THREE_PLACES = /^(0|[1-9][0-9]{0,9})(\.[0-9]{1,3})?$/;

/** A decimal string with up to three places, as thousandths. */
export function thousandths(text, label = 'quantity', max = MAX_MILLI) {
  if (typeof text !== 'string' || !THREE_PLACES.test(text)) fail(400, `Enter the ${label} with up to 3 decimal places.`);
  const [whole, fraction = ''] = text.split('.');
  const value = Number(whole) * 1000 + Number(fraction.padEnd(3, '0'));
  if (value < 1 || value > max) fail(400, `Enter a ${label} above zero and within the allowed size.`);
  return value;
}

/** An entered quantity in a unit, as thousandths of the base unit. Refused if not exact. */
export function toBaseMilli(quantity, unitSizeMilli) {
  const product = BigInt(thousandths(quantity)) * BigInt(unitSizeMilli);
  if (product % 1000n !== 0n) fail(400, 'This quantity is too finely divided for that unit.');
  const value = product / 1000n;
  if (value < 1n || value > BigInt(MAX_MILLI)) fail(400, 'This quantity is outside the allowed size.');
  return Number(value);
}

/** Thousandths as a decimal string, without trailing zeros. */
export function milliText(value) {
  const sign = value < 0 ? '-' : '', digits = String(Math.abs(value)).padStart(4, '0');
  return sign + (digits.slice(0, -3) + '.' + digits.slice(-3)).replace(/\.?0+$/, '');
}

/** Whole packs and the exact remainder in base units: no 0.0333 of a bag. */
export function inUnits(quantityMilli, unitSizeMilli) {
  const loose = quantityMilli % unitSizeMilli;
  return { whole: (quantityMilli - loose) / unitSizeMilli, looseMilli: loose };
}

/**
 * The cost of taking `part` out of `whole` that is worth `cost`, half-up to a
 * paisa. Taking everything takes exactly `cost`, so no paisa is ever lost or
 * made up however a lot is divided.
 */
export function shareOf(cost, part, whole) {
  if (part <= 0 || part > whole) throw new Error('A share must be part of the whole.');
  if (part === whole) return cost;
  const c = BigInt(cost), p = BigInt(part), w = BigInt(whole);
  return Number((c * p * 2n + w) / (w * 2n));
}

/** True egg count from cartons, trays of 30 and loose eggs. */
export function eggCount({ cartons, trays, loose }, eggsPerCarton) {
  return cartons * eggsPerCarton + trays * EGGS_PER_TRAY + loose;
}
