/**
 * Turns an HTTP body into a validated stock document. SECURITY CRITICAL.
 *
 * The browser sends only WHAT happened: products, units, quantities and, when
 * buying, the price. Costs, totals, lots used and ledger entries are all worked
 * out on the server. Sales are not here: they arrive in phase 3.
 */
import { fail, fields, id, optionalId, paisa, text, businessDate, businessToday, requestId } from './values.js';
import { thousandths, EGG_GRADES, EGGS_PER_TRAY } from './quantity.js';

const MAX_LINES = 100;
const common = ['kind', 'date', 'note', 'requestId', 'replaces', 'lines'];

export const STOCK_KINDS = Object.freeze({
  opening_stock: { needs: ['stock.opening'], accepts: [], line: ['productId', 'unit', 'quantity', 'ratePaisa', 'batchCode', 'expiryDate'] },
  purchase: { needs: ['stock.purchase'], accepts: ['accountId', 'payment'],
    line: ['productId', 'unit', 'quantity', 'ratePaisa', 'free', 'batchCode', 'expiryDate'] },
  purchase_return: { needs: ['stock.purchase'], accepts: ['sourceDocId'], line: ['sourceLineId', 'unit', 'quantity'] },
  farm_issue: { needs: ['stock.issue'], accepts: ['tags'], line: ['productId', 'unit', 'quantity', 'lotId'] },
  farm_return: { needs: ['stock.issue'], accepts: ['sourceDocId'], line: ['sourceLineId', 'unit', 'quantity'] },
  egg_collection: { needs: ['eggs.collect'], accepts: ['tags', 'eggsPerCarton', 'another'], line: ['grade', 'cartons', 'trays', 'loose'] },
  opening_eggs: { needs: ['stock.opening'], accepts: ['tags', 'eggsPerCarton'], line: ['grade', 'cartons', 'trays', 'loose'] },
});

const count = (value, label) => {
  if (value === undefined || value === null) return 0;
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000) fail(400, `Enter ${label} as a whole number.`);
  return value;
};

/** A price per entered unit, in paisa, as text: up to 6 decimal places. */
const rate = value => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/.test(value)) fail(400, 'Enter a valid rate.');
  return value;
};

const quantity = value => { thousandths(value); return value; };
const unitName = value => text(value, { max: 20, required: true, label: 'unit' });

function purchaseLine(input, opening) {
  const free = input.free === true;
  if (input.free !== undefined && typeof input.free !== 'boolean') fail(400, 'Check the free goods mark.');
  const ratePaisa = rate(input.ratePaisa);
  const zero = !/[1-9]/.test(ratePaisa);
  if (opening && zero) fail(400, 'Opening stock needs a cost.');
  if (zero !== free) fail(400, free ? 'Free goods must have a zero rate.' : 'Enter the cost, or mark the line as free goods.');
  return {
    productId: id(input.productId, 'product'), unit: unitName(input.unit), quantity: quantity(input.quantity),
    ratePaisa, free,
    batchCode: text(input.batchCode, { max: 60, label: 'batch number' }),
    expiryDate: input.expiryDate ? businessDate(input.expiryDate) : null,
  };
}

function eggLines(lines, eggsPerCarton) {
  const result = lines.map(input => {
    if (!EGG_GRADES.includes(input.grade)) fail(400, 'Choose a valid egg type.');
    return { grade: input.grade, cartons: count(input.cartons, 'cartons'), trays: count(input.trays, 'trays'),
      loose: count(input.loose, 'loose eggs') };
  });
  if (new Set(result.map(l => l.grade)).size !== result.length) fail(400, 'Enter each egg type once.');
  const filled = result.filter(l => l.cartons || l.trays || l.loose);
  if (!filled.length) fail(400, 'Enter at least one carton, tray or egg.');
  for (const line of filled) {
    const eggs = line.cartons * eggsPerCarton + line.trays * EGGS_PER_TRAY + line.loose;
    if (eggs > 100_000_000) fail(400, 'This egg count is too large.');
  }
  return filled;
}

export function parseStockDocument(body, now = new Date()) {
  const kind = body?.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(STOCK_KINDS, kind)) fail(400, 'Choose a valid stock entry type.');
  const rule = STOCK_KINDS[kind];
  fields(body, [...common, ...rule.accepts]);
  const spec = { kind, date: businessDate(body.date), note: text(body.note, { max: 500, label: 'note' }),
    requestId: requestId(body.requestId) };
  if (spec.date > businessToday(now)) fail(400, 'The date cannot be after today in Pakistan.');
  if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > MAX_LINES) {
    fail(400, `Enter between 1 and ${MAX_LINES} lines.`);
  }
  for (const line of body.lines) fields(line, rule.line);
  const needs = [...rule.needs];
  if (body.replaces !== undefined && body.replaces !== null) {
    fields(body.replaces, ['docId', 'reason']);
    spec.replaces = { docId: id(body.replaces.docId, 'document'),
      reason: text(body.replaces.reason, { max: 500, required: true, label: 'reason for the correction' }) };
    needs.push('stock.void');
  }
  if (body.tags !== undefined && body.tags !== null) {
    fields(body.tags, ['unitId', 'flockId', 'batchId']);
    spec.tags = { unitId: optionalId(body.tags.unitId, 'farm'), flockId: optionalId(body.tags.flockId, 'flock'),
      batchId: optionalId(body.tags.batchId, 'batch') };
  }
  spec.stock = {};
  switch (kind) {
    case 'opening_stock':
      spec.stock.lines = body.lines.map(l => purchaseLine(l, true));
      break;
    case 'purchase':
      spec.accountId = id(body.accountId, 'supplier');
      spec.stock.lines = body.lines.map(l => purchaseLine(l, false));
      break;
    case 'purchase_return': case 'farm_return':
      spec.stock.sourceDocId = id(body.sourceDocId, 'original entry');
      spec.stock.lines = body.lines.map(l => ({ sourceLineId: id(l.sourceLineId, 'original line'), unit: unitName(l.unit),
        quantity: quantity(l.quantity) }));
      break;
    case 'farm_issue':
      spec.stock.lines = body.lines.map(l => ({ productId: id(l.productId, 'product'), unit: unitName(l.unit),
        quantity: quantity(l.quantity), lotId: optionalId(l.lotId, 'lot') }));
      break;
    case 'egg_collection': case 'opening_eggs': {
      const eggsPerCarton = body.eggsPerCarton ?? 360;
      if (!Number.isSafeInteger(eggsPerCarton) || eggsPerCarton < 30 || eggsPerCarton > 3600) fail(400, 'Check the eggs per carton.');
      spec.stock.eggsPerCarton = eggsPerCarton;
      if (body.another !== undefined && typeof body.another !== 'boolean') fail(400, 'Check the second collection mark.');
      if (body.another) spec.stock.another = true;
      spec.stock.lines = eggLines(body.lines, eggsPerCarton);
      break;
    }
  }
  // Paying while buying is a separate money entry saved in the same transaction.
  let payment = null;
  if (body.payment !== undefined && body.payment !== null) {
    if (spec.replaces) fail(400, 'Correct the purchase without a payment. The earlier payment is still saved.');
    const p = fields(body.payment, ['from', 'amountPaisa', 'requestId']);
    const from = fields(p.from, ['place', 'bankAccountId']);
    let side;
    if (from.place === 'cash' && (from.bankAccountId === undefined || from.bankAccountId === null)) side = { place: 'cash', bankAccountId: null };
    else if (from.place === 'bank') side = { place: 'bank', bankAccountId: id(from.bankAccountId, 'bank account') };
    else fail(400, 'Choose cash or a bank account to pay from.');
    payment = { from: side, amount: paisa(p.amountPaisa, 'payment'), requestId: requestId(p.requestId) };
    if (payment.requestId === spec.requestId) fail(400, 'The payment needs its own save identifier.');
    // Part of the purchase's fingerprint, so a retry cannot change the payment.
    spec.payment = payment;
    needs.push('money.pay');
  }
  return { spec, needs, payment };
}

const CATEGORIES = ['feed', 'medicine', 'vaccine', 'chicks', 'other'];

/** A product and its units. The base unit is always present with size 1. */
export function parseProduct(body, { editing = false, baseUnit = null } = {}) {
  fields(body, editing ? ['name', 'category', 'units', 'active', 'version'] : ['name', 'category', 'baseUnit', 'units']);
  const base = editing ? baseUnit : text(body.baseUnit, { max: 20, required: true, label: 'base unit' });
  if (!CATEGORIES.includes(body.category)) fail(400, 'Choose a product category.');
  const list = body.units ?? [];
  if (!Array.isArray(list) || list.length > 10) fail(400, 'A product can have up to 10 units.');
  const units = list.map(u => {
    fields(u, ['name', 'size', 'salePricePaisa', 'stockUnit']);
    if (u.stockUnit !== undefined && typeof u.stockUnit !== 'boolean') fail(400, 'Check the stock unit mark.');
    return { name: unitName(u.name), sizeMilli: thousandths(u.size, 'unit size', 1_000_000_000),
      salePricePaisa: u.salePricePaisa === undefined || u.salePricePaisa === null || u.salePricePaisa === 0
        ? u.salePricePaisa ?? null : paisa(u.salePricePaisa, 'selling price'),
      stockUnit: u.stockUnit === true };
  });
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  if (units.some((u, i) => units.findIndex(v => same(v.name, u.name)) !== i)) fail(400, 'Each unit needs a different name.');
  let baseRow = units.find(u => same(u.name, base));
  if (!baseRow) units.push(baseRow = { name: base, sizeMilli: 1000, salePricePaisa: null, stockUnit: false });
  if (baseRow.sizeMilli !== 1000) fail(400, `The base unit "${base}" must have size 1.`);
  baseRow.name = base;
  const chosen = units.filter(u => u.stockUnit).length;
  if (chosen > 1) fail(400, 'Choose one stock unit.');
  if (!chosen) baseRow.stockUnit = true;
  return { name: text(body.name, { max: 120, required: true, label: 'product name' }), category: body.category,
    baseUnit: base, units };
}
