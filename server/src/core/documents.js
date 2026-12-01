/**
 * Turns an HTTP body into a validated document. SECURITY CRITICAL.
 *
 * Each kind lists exactly the fields it accepts and the permissions it needs.
 * `sale` and `purchase` are deliberately absent: they are posted only by server
 * code together with their stock changes (phases 2 and 3), never from a body.
 */
import { fail, fields, id, optionalId, paisa, text, businessDate, businessToday, requestId } from './values.js';

const common = ['kind', 'date', 'amountPaisa', 'note', 'requestId', 'replaces'];
/** Kinds that are paid now (a money side) or put on an account, never both. */
const EITHER = { expense: 'from', other_income: 'to', asset_purchase: 'from', asset_sale: 'to' };
export const KINDS = Object.freeze({
  opening_cash: { needs: ['money.opening'], accepts: [] },
  opening_bank: { needs: ['money.opening'], accepts: ['bankAccountId'] },
  owner_cash_in: { needs: ['money.opening'], accepts: ['to'] },
  opening_account: { needs: ['money.opening'], accepts: ['accountId', 'direction'] },
  receipt: { needs: ['money.receive'], accepts: ['to', 'accountId', 'settlesDocId', 'tags'] },
  payment: { needs: ['money.pay'], accepts: ['from', 'accountId', 'settlesDocId', 'tags'] },
  transfer: { needs: ['money.transfer'], accepts: ['from', 'to'] },
  // Money one party owes us goes straight to someone we owe: both sides need it.
  broker_to_supplier: { needs: ['money.receive', 'money.pay'],
    accepts: ['brokerId', 'supplierId', 'brokerSettlesDocId', 'supplierSettlesDocId', 'tags'] },
  // Moving cash or bank also needs money.pay or money.receive (added below).
  expense: { needs: ['expenses.manage'], accepts: ['from', 'accountId', 'categoryId', 'tags'] },
  other_income: { needs: ['income.manage'], accepts: ['to', 'accountId', 'categoryId', 'tags'] },
  wage: { needs: ['wages.record'], accepts: ['accountId', 'tags'] },
  personal_expense: { needs: ['personal.manage', 'money.pay'], accepts: ['from', 'categoryId'] },
  ushr_payment: { needs: ['personal.manage', 'money.pay'], accepts: ['from', 'tags'] },
  asset_purchase: { needs: ['assets.manage'], accepts: ['from', 'accountId', 'assetId'] },
  asset_opening: { needs: ['assets.manage'], accepts: ['assetId'] },
  asset_sale: { needs: ['assets.manage'], accepts: ['to', 'accountId', 'assetId'] },
});

/** A bank movement names its account. It is never silently turned into cash. */
function side(value, label) {
  fields(value, ['place', 'bankAccountId']);
  if (value.place === 'cash') {
    if (value.bankAccountId !== undefined && value.bankAccountId !== null) fail(400, `Cash has no bank account (${label}).`);
    return { place: 'cash', bankAccountId: null };
  }
  if (value.place === 'bank') return { place: 'bank', bankAccountId: id(value.bankAccountId, `bank account (${label})`) };
  return fail(400, `Choose cash or a bank account (${label}).`);
}

export function parseDocument(body, now = new Date()) {
  const kind = body?.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(KINDS, kind)) fail(400, 'Choose a valid document type.');
  const rule = KINDS[kind];
  fields(body, [...common, ...rule.accepts]);
  const spec = {
    kind,
    date: businessDate(body.date),
    amount: paisa(body.amountPaisa),
    note: text(body.note, { max: 500, label: 'note' }),
    requestId: requestId(body.requestId),
  };
  if (spec.date > businessToday(now)) fail(400, 'The date cannot be after today in Pakistan.');
  if (body.replaces !== undefined && body.replaces !== null) {
    fields(body.replaces, ['docId', 'reason']);
    spec.replaces = { docId: id(body.replaces.docId, 'document'),
      reason: text(body.replaces.reason, { max: 500, required: true, label: 'reason for the correction' }) };
  }
  if (body.tags !== undefined && body.tags !== null) {
    fields(body.tags, ['unitId', 'flockId', 'batchId']);
    spec.tags = { unitId: optionalId(body.tags.unitId, 'farm'), flockId: optionalId(body.tags.flockId, 'flock'),
      batchId: optionalId(body.tags.batchId, 'batch') };
  }
  switch (kind) {
    case 'opening_cash': spec.to = { place: 'cash', bankAccountId: null }; break;
    case 'opening_bank': spec.to = { place: 'bank', bankAccountId: id(body.bankAccountId, 'bank account') }; break;
    case 'owner_cash_in': spec.to = side(body.to, 'received into'); break;
    case 'opening_account':
      spec.accountId = id(body.accountId, 'account');
      if (!['they_owe_us', 'we_owe_them'].includes(body.direction)) fail(400, 'Choose who owes whom.');
      spec.direction = body.direction;
      break;
    case 'receipt': case 'payment':
      if (kind === 'receipt') spec.to = side(body.to, 'received into');
      else spec.from = side(body.from, 'paid from');
      spec.accountId = id(body.accountId, 'account');
      spec.settlesDocId = optionalId(body.settlesDocId, 'bill');
      break;
    case 'transfer':
      spec.from = side(body.from, 'from');
      spec.to = side(body.to, 'to');
      if (spec.from.place === spec.to.place && spec.from.bankAccountId === spec.to.bankAccountId) {
        fail(400, 'Choose two different places for a transfer.');
      }
      break;
    case 'broker_to_supplier':
      spec.brokerId = id(body.brokerId, 'broker');
      spec.supplierId = id(body.supplierId, 'supplier');
      if (spec.brokerId === spec.supplierId) fail(400, 'Choose two different accounts.');
      spec.brokerSettlesDocId = optionalId(body.brokerSettlesDocId, 'broker bill');
      spec.supplierSettlesDocId = optionalId(body.supplierSettlesDocId, 'supplier bill');
      break;
    case 'expense': case 'other_income': case 'asset_purchase': case 'asset_sale': {
      const key = EITHER[kind];
      const paidNow = body[key] !== undefined && body[key] !== null, onAccount = body.accountId !== undefined && body.accountId !== null;
      if (paidNow === onAccount) fail(400, 'Choose either cash or a bank account, or put it on an account.');
      if (paidNow) spec[key] = side(body[key], key === 'from' ? 'paid from' : 'received into');
      else spec.accountId = id(body.accountId, 'account');
      break;
    }
    case 'wage': spec.accountId = id(body.accountId, 'worker'); break;
    case 'personal_expense': case 'ushr_payment': spec.from = side(body.from, 'paid from'); break;
    case 'asset_opening': break;
  }
  if (rule.accepts.includes('categoryId')) spec.categoryId = id(body.categoryId, 'category');
  if (rule.accepts.includes('assetId')) spec.assetId = id(body.assetId, 'asset');
  const needs = spec.replaces ? [...rule.needs, 'money.void'] : [...rule.needs];
  // Taking money out or in is its own permission, whatever the screen.
  if (kind in EITHER && spec.from) needs.push('money.pay');
  if (kind in EITHER && spec.to) needs.push('money.receive');
  return { spec, needs };
}
