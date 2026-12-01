/**
 * Turns an HTTP body into a validated sale. SECURITY CRITICAL.
 *
 * The browser sends what was sold and the agreed rate. It never sends a total,
 * a cost, a lot's cost or a ledger entry.
 */
import { fail, fields, id, optionalId, paisa, text, businessDate, businessToday, requestId } from './values.js';
import { thousandths, eggCount, EGG_GRADES } from './quantity.js';

const common = ['kind', 'date', 'note', 'requestId', 'replaces'];
const trip = ['vehicle', 'driverName', 'driverPhone'];
const rules = {
  sale: ['accountId', 'lines', 'receipt'],
  sales_return: ['sourceDocId', 'lines'],
  bird_sale: ['accountId', 'tags', 'emptyWeight', 'loadedWeight', 'ratePaisa', 'receipt', ...trip],
  egg_sale: ['accountId', 'lines', 'receipt', ...trip],
  egg_return: ['accountId', 'tags', 'eggsPerCarton', 'lines'],
  hen_sale: ['accountId', 'tags', 'basis', 'hens', 'emptyWeight', 'loadedWeight', 'ratePaisa', 'receipt', ...trip],
};

const whole = (value, label, { min = 1, max = 1_000_000 } = {}) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(400, `Enter ${label} as a whole number.`);
  return value;
};
const rate = value => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/.test(value)) fail(400, 'Enter a valid rate.');
  return value;
};
const unitName = value => text(value, { max: 20, required: true, label: 'unit' });
const perCartonOf = value => whole(value ?? 360, 'eggs per carton', { min: 30, max: 3600 });
/** Vehicle weights in kilograms with up to 3 decimals. An empty weight may be zero. */
const weight = (value, label) => value === '0' ? 0 : thousandths(value, label);

const lineList = (body, allowed) => {
  if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > 100) fail(400, 'Enter between 1 and 100 lines.');
  return body.lines.map(line => fields(line, allowed));
};

export function parseSale(body, now = new Date()) {
  const kind = body?.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(rules, kind)) fail(400, 'Choose a valid sale type.');
  fields(body, [...common, ...rules[kind]]);
  const spec = { kind, date: businessDate(body.date), note: text(body.note, { max: 500, label: 'note' }),
    requestId: requestId(body.requestId), stock: {}, details: {} };
  if (spec.date > businessToday(now)) fail(400, 'The date cannot be after today in Pakistan.');
  const needs = ['sales.create'];
  if (body.replaces !== undefined && body.replaces !== null) {
    fields(body.replaces, ['docId', 'reason']);
    spec.replaces = { docId: id(body.replaces.docId, 'document'),
      reason: text(body.replaces.reason, { max: 500, required: true, label: 'reason for the correction' }) };
    needs.push('sales.void');
  }
  if (body.tags !== undefined && body.tags !== null) {
    fields(body.tags, ['unitId', 'flockId', 'batchId']);
    spec.tags = { unitId: optionalId(body.tags.unitId, 'farm'), flockId: optionalId(body.tags.flockId, 'flock'),
      batchId: optionalId(body.tags.batchId, 'batch') };
  }
  if (rules[kind].includes('vehicle')) {
    for (const [key, max] of [['vehicle', 40], ['driverName', 80], ['driverPhone', 40]]) {
      const value = text(body[key], { max, label: key });
      if (value) spec.details[key] = value;
    }
  }
  if (kind !== 'sales_return' && kind !== 'egg_return') spec.accountId = id(body.accountId, 'buyer');

  switch (kind) {
    case 'sale':
      spec.stock.lines = lineList(body, ['productId', 'unit', 'quantity', 'ratePaisa', 'free', 'lotId']).map(l => {
        if (l.free !== undefined && typeof l.free !== 'boolean') fail(400, 'Check the free mark.');
        const free = l.free === true, ratePaisa = rate(l.ratePaisa);
        if (free === /[1-9]/.test(ratePaisa)) fail(400, free ? 'A free line has a zero rate.' : 'Enter a selling price, or mark it free.');
        thousandths(l.quantity);
        return { productId: id(l.productId, 'product'), unit: unitName(l.unit), quantity: l.quantity, ratePaisa, free,
          lotId: optionalId(l.lotId, 'lot') };
      });
      break;
    case 'sales_return':
      spec.stock.sourceDocId = id(body.sourceDocId, 'sale');
      spec.stock.lines = lineList(body, ['sourceLineId', 'unit', 'quantity']).map(l => {
        thousandths(l.quantity);
        return { sourceLineId: id(l.sourceLineId, 'sale line'), unit: unitName(l.unit), quantity: l.quantity };
      });
      break;
    case 'egg_sale':
      spec.stock.lines = lineList(body, ['grade', 'basis', 'quantity', 'eggsPerCarton', 'ratePaisa', 'batchId']).map(l => {
        if (!EGG_GRADES.includes(l.grade)) fail(400, 'Choose a valid egg type.');
        if (!['egg', 'tray', 'carton'].includes(l.basis)) fail(400, 'Choose per egg, per tray or per carton.');
        return { grade: l.grade, basis: l.basis, quantity: whole(l.quantity, 'the quantity'),
          eggsPerCarton: l.basis === 'carton' ? perCartonOf(l.eggsPerCarton) : null, ratePaisa: rate(l.ratePaisa),
          batchId: optionalId(l.batchId, 'batch') };
      });
      break;
    case 'egg_return': {
      spec.stock.accountId = optionalId(body.accountId, 'buyer');
      spec.stock.eggsPerCarton = perCartonOf(body.eggsPerCarton);
      const lines = lineList(body, ['grade', 'cartons', 'trays', 'loose']).map(l => {
        // Normal eggs are what is handed over, so they are never entered.
        if (!['broken', 'goli', 'dirty', 'jumbo'].includes(l.grade)) fail(400, 'Only Broken, Goli, Dirty or Jumbo eggs can be returned.');
        return { grade: l.grade, cartons: whole(l.cartons ?? 0, 'cartons', { min: 0 }),
          trays: whole(l.trays ?? 0, 'trays', { min: 0 }), loose: whole(l.loose ?? 0, 'loose eggs', { min: 0 }) };
      }).filter(l => l.cartons || l.trays || l.loose);
      if (!lines.length) fail(400, 'Enter the eggs that came back.');
      if (new Set(lines.map(l => l.grade)).size !== lines.length) fail(400, 'Enter each egg type once.');
      spec.stock.lines = lines;
      // Kept on the entry itself, because broken eggs make no stock movement.
      spec.details = { eggsPerCarton: spec.stock.eggsPerCarton,
        returned: lines.map(l => ({ ...l, eggs: eggCount(l, spec.stock.eggsPerCarton) })) };
      break;
    }
    case 'bird_sale':
      spec.stock.lines = [{ emptyWeight: weight(body.emptyWeight, 'empty weight'),
        loadedWeight: thousandths(body.loadedWeight, 'loaded weight'), ratePaisa: rate(body.ratePaisa) }];
      break;
    case 'hen_sale': {
      if (!['hen', 'kg'].includes(body.basis)) fail(400, 'Choose a rate per hen or per kg.');
      const byWeight = body.basis === 'kg';
      if (!byWeight && (body.emptyWeight !== undefined || body.loadedWeight !== undefined)) fail(400, 'Weights are only for a rate per kg.');
      spec.stock.lines = [{ basis: body.basis, hens: whole(body.hens, 'the number of hens'), ratePaisa: rate(body.ratePaisa),
        emptyWeight: byWeight ? weight(body.emptyWeight, 'empty weight') : null,
        loadedWeight: byWeight ? thousandths(body.loadedWeight, 'loaded weight') : null }];
      break;
    }
  }

  // Money received with the sale is a separate receipt in the same transaction.
  let receipt = null;
  if (body.receipt !== undefined && body.receipt !== null) {
    if (spec.replaces) fail(400, 'Correct the sale without a receipt. The earlier receipt is still saved.');
    const r = fields(body.receipt, ['to', 'amountPaisa', 'requestId']), to = fields(r.to, ['place', 'bankAccountId']);
    let side;
    if (to.place === 'cash' && (to.bankAccountId === undefined || to.bankAccountId === null)) side = { place: 'cash', bankAccountId: null };
    else if (to.place === 'bank') side = { place: 'bank', bankAccountId: id(to.bankAccountId, 'bank account') };
    else fail(400, 'Choose cash or a bank account to receive into.');
    receipt = { to: side, amount: paisa(r.amountPaisa, 'amount received'), requestId: requestId(r.requestId) };
    if (receipt.requestId === spec.requestId) fail(400, 'The receipt needs its own save identifier.');
    spec.receipt = receipt;
    needs.push('money.receive');
  }
  return { spec, needs, receipt };
}
