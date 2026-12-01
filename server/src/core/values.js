/**
 * Input rules shared by every 2.0 server action: money, dates, ids and text.
 * Nothing here trusts the browser.
 */
export class CoreError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const fail = (status, message) => { throw new CoreError(status, message); };

/** Rs. 10 billion in paisa for one entry. Sums stay far inside JS safe integers. */
export const MAX_PAISA = 1_000_000_000_000;

export function paisa(value, label = 'amount') {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_PAISA) {
    fail(400, `Enter the ${label} as a whole number of paisa, more than zero.`);
  }
  return value;
}

/** For error messages only. Integer arithmetic, never floating point. */
export function rupees(value) {
  const sign = value < 0 ? '-' : '';
  const digits = String(Math.abs(value)).padStart(3, '0');
  return `${sign}Rs. ${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

const DECIMAL = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/;
function scaled(text, label) {
  if (typeof text !== 'string' || !DECIMAL.test(text)) fail(400, `Enter a valid ${label}.`);
  const [whole, fraction = ''] = text.split('.');
  return { units: BigInt(whole + fraction), scale: 10n ** BigInt(fraction.length) };
}

/**
 * THE rounding rule: one line is quantity x rate, rounded half-up to a whole
 * paisa. A total is the SUM OF ROUNDED LINES, so the parts always add up.
 * Both inputs are decimal strings; `ratePaisa` is the price of one unit in paisa.
 */
export function lineAmountPaisa(quantity, ratePaisa) {
  const q = scaled(quantity, 'quantity'), r = scaled(ratePaisa, 'rate');
  const numerator = q.units * r.units, denominator = q.scale * r.scale;
  const rounded = (numerator * 2n + denominator) / (denominator * 2n);
  if (rounded > BigInt(MAX_PAISA)) fail(400, 'This amount is too large.');
  return Number(rounded);
}

/** Today's calendar date in Pakistan, whatever zone the server or device uses. */
export function businessToday(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** A real calendar date as text. Date.UTC is used only to check it exists. */
export function businessDate(value) {
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match) {
    const [, y, m, d] = match.map(Number);
    const check = new Date(Date.UTC(y, m - 1, d));
    if (y >= 2000 && y <= 2100 && check.getUTCMonth() === m - 1 && check.getUTCDate() === d) return value;
  }
  return fail(400, 'Use a valid date.');
}

export function id(value, label = 'record') {
  const n = typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 1) fail(400, `Choose a valid ${label}.`);
  return n;
}
export const optionalId = (value, label) => value === undefined || value === null ? null : id(value, label);

export function text(value, { max = 200, required = false, label = 'text' } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string' || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) {
    fail(400, `Check the ${label}.`);
  }
  const trimmed = value.trim();
  if (required && !trimmed) fail(400, `Enter the ${label}.`);
  return trimmed;
}

/** Refuses unknown fields, so a client cannot smuggle in farmId and the like. */
export function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) fail(400, 'Invalid request fields.');
  return value;
}

export function requestId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9-]{16,80}$/.test(value)) fail(400, 'Invalid save identifier.');
  return value;
}
