/**
 * The money book and the account ledger. SECURITY AND MONEY CRITICAL.
 *
 * Every function takes a database client that is already inside a transaction
 * with the tenant context set. Writers must also hold the business lock (see
 * `lockBusiness`): that is what makes balance checks, duplicate detection and
 * allocation rebuilds safe when two people save at once.
 *
 * A document with `spec.stock` also moves stock (stock.js): the document, its
 * ledger entries and its stock movements are saved together or not at all.
 */
import { createHash } from 'node:crypto';
import { allocate } from './allocate.js';
import { planStock, writeStock, checkStockAfterVoid } from './stock.js';
import { planSales } from './sales.js';
import { checkOtherMoney, checkAssetsAfter, ACCOUNT_KINDS_FOR } from './other-money.js';
import { domainOf, SALE_KINDS, DOMAIN_NAMES } from './domain.js';
import { checkAfterOpening } from './opening-routes.js';
import { fail, rupees } from './values.js';

export const lockBusiness = (c, farmId) =>
  c.query("SELECT pg_advisory_xact_lock(hashtextextended('core:'||$1::text,0))", [String(farmId)]);

export async function history(c, actor, action, entityId, details = {}, reason = '') {
  await c.query('INSERT INTO core_history(farm_id,actor_id,action,entity_id,reason,details) VALUES($1,$2,$3,$4,$5,$6)',
    [actor.farmId, actor.userId, action, entityId, reason, JSON.stringify(details)]);
}

export async function cashBalance(c, farmId) {
  return (await c.query(`SELECT COALESCE(SUM(m.amount_paisa),0)::bigint AS balance
    FROM core_money_entries m JOIN core_documents d ON d.farm_id=m.farm_id AND d.doc_id=m.doc_id
    WHERE m.farm_id=$1 AND m.place='cash' AND d.voided_at IS NULL`, [farmId])).rows[0].balance;
}
export async function bankBalance(c, farmId, bankAccountId) {
  return (await c.query(`SELECT COALESCE(SUM(m.amount_paisa),0)::bigint AS balance
    FROM core_money_entries m JOIN core_documents d ON d.farm_id=m.farm_id AND d.doc_id=m.doc_id
    WHERE m.farm_id=$1 AND m.place='bank' AND m.bank_account_id=$2 AND d.voided_at IS NULL`,
  [farmId, bankAccountId])).rows[0].balance;
}
export async function accountBalance(c, farmId, accountId) {
  return (await c.query(`SELECT COALESCE(SUM(e.amount_paisa),0)::bigint AS balance
    FROM core_account_entries e JOIN core_documents d ON d.farm_id=e.farm_id AND d.doc_id=e.doc_id
    WHERE e.farm_id=$1 AND e.account_id=$2 AND d.voided_at IS NULL`, [farmId, accountId])).rows[0].balance;
}

async function liveEntries(c, farmId, accountId) {
  return (await c.query(`SELECT e.entry_id AS "entryId",e.doc_id AS "docId",d.business_date AS date,
     e.amount_paisa AS amount,e.settles_doc_id AS "settlesDocId"
    FROM core_account_entries e JOIN core_documents d ON d.farm_id=e.farm_id AND d.doc_id=e.doc_id
    WHERE e.farm_id=$1 AND e.account_id=$2 AND d.voided_at IS NULL`, [farmId, accountId])).rows;
}

export async function rebuildAllocations(c, farmId, accountId) {
  const rows = allocate(await liveEntries(c, farmId, accountId));
  await c.query('DELETE FROM core_allocations WHERE farm_id=$1 AND account_id=$2', [farmId, accountId]);
  if (!rows.length) return;
  await c.query(`INSERT INTO core_allocations(farm_id,account_id,debit_entry_id,credit_entry_id,amount_paisa)
    SELECT $1,$2,* FROM unnest($3::bigint[],$4::bigint[],$5::bigint[])`,
  [farmId, accountId, rows.map(r => r.debitEntryId), rows.map(r => r.creditEntryId), rows.map(r => r.amount)]);
}

/** Accounts whose stored allocations differ from a fresh rebuild. Read-only. */
export async function checkAllocations(c, farmId) {
  const accounts = (await c.query('SELECT account_id FROM core_accounts WHERE farm_id=$1 ORDER BY account_id', [farmId])).rows;
  const key = r => `${r.debitEntryId}:${r.creditEntryId}:${r.amount}`;
  const wrong = [];
  for (const { account_id: accountId } of accounts) {
    const stored = (await c.query(`SELECT debit_entry_id AS "debitEntryId",credit_entry_id AS "creditEntryId",
      amount_paisa AS amount FROM core_allocations WHERE farm_id=$1 AND account_id=$2`, [farmId, accountId])).rows;
    const fresh = allocate(await liveEntries(c, farmId, accountId));
    if (JSON.stringify(stored.map(key).sort()) !== JSON.stringify(fresh.map(key).sort())) wrong.push(accountId);
  }
  return { accountsChecked: accounts.length, wrong };
}

/**
 * The entries each kind of document makes. This is the ONLY place that decides
 * which way money and debts move.
 */
function entriesFor(spec) {
  const a = spec.amount;
  const money = (side, amount) => ({ place: side.place, bankAccountId: side.bankAccountId, amount });
  const account = (accountId, amount, settlesDocId = null) => ({ accountId, amount, settlesDocId });
  switch (spec.kind) {
    case 'opening_cash': case 'opening_bank': case 'owner_cash_in':
      return { money: [money(spec.to, a)], accounts: [] };
    case 'opening_account':
      return { money: [], accounts: [account(spec.accountId, spec.direction === 'they_owe_us' ? a : -a)] };
    case 'receipt':
      return { money: [money(spec.to, a)], accounts: [account(spec.accountId, -a, spec.settlesDocId)] };
    case 'payment':
      return { money: [money(spec.from, -a)], accounts: [account(spec.accountId, a, spec.settlesDocId)] };
    case 'transfer':
      return { money: [money(spec.from, -a), money(spec.to, a)], accounts: [] };
    case 'broker_to_supplier': // No cash or bank movement.
      return { money: [], accounts: [account(spec.brokerId, -a, spec.brokerSettlesDocId),
        account(spec.supplierId, a, spec.supplierSettlesDocId)] };
    // Each of these moves money OR a debt, never both: paid now, or on account.
    case 'expense':
      return spec.from ? { money: [money(spec.from, -a)], accounts: [] } : { money: [], accounts: [account(spec.accountId, -a)] };
    case 'asset_purchase':
      return spec.from ? { money: [money(spec.from, -a)], accounts: [] } : { money: [], accounts: [account(spec.accountId, -a)] };
    case 'other_income': case 'asset_sale':
      return spec.to ? { money: [money(spec.to, a)], accounts: [] } : { money: [], accounts: [account(spec.accountId, a)] };
    case 'wage':
      return { money: [], accounts: [account(spec.accountId, -a)] };
    case 'personal_expense': case 'ushr_payment':
      return { money: [money(spec.from, -a)], accounts: [] };
    case 'asset_opening':
      return { money: [], accounts: [] };
    case 'sale':
      return { money: [], accounts: [account(spec.accountId, a)] };
    case 'purchase':
      return { money: [], accounts: [account(spec.accountId, -a)] };
    default:
      return fail(400, 'Unknown document type.');
  }
}

async function checkTags(c, farmId, tags) {
  const { unitId = null, flockId = null, batchId = null } = tags ?? {};
  if (unitId === null) {
    if (flockId !== null || batchId !== null) fail(400, 'Choose the farm for this flock or batch.');
    return { unitId, flockId, batchId };
  }
  if (flockId !== null && batchId !== null) fail(400, 'Choose a flock or a batch, not both.');
  if (!(await c.query('SELECT 1 FROM farm_units WHERE farm_id=$1 AND unit_id=$2 FOR SHARE', [farmId, unitId])).rowCount) {
    fail(404, 'Farm not found.');
  }
  if (flockId !== null && !(await c.query('SELECT 1 FROM flocks WHERE farm_id=$1 AND flock_id=$2 AND unit_id=$3 FOR SHARE',
    [farmId, flockId, unitId])).rowCount) fail(404, 'That flock is not in this farm.');
  if (batchId !== null && !(await c.query('SELECT 1 FROM batches WHERE farm_id=$1 AND batch_id=$2 AND unit_id=$3 FOR SHARE',
    [farmId, batchId, unitId])).rowCount) fail(404, 'That batch is not in this farm.');
  return { unitId, flockId, batchId };
}

async function checkReferences(c, farmId, spec, entries) {
  for (const m of entries.money) {
    if (m.place !== 'bank') continue;
    const bank = (await c.query('SELECT is_active FROM core_bank_accounts WHERE farm_id=$1 AND bank_account_id=$2',
      [farmId, m.bankAccountId])).rows[0];
    if (!bank) fail(404, 'Bank account not found.');
    if (!bank.is_active) fail(409, 'This bank account is closed.');
  }
  for (const e of entries.accounts) {
    const row = (await c.query('SELECT kind,is_active FROM core_accounts WHERE farm_id=$1 AND account_id=$2',
      [farmId, e.accountId])).rows[0];
    if (!row) fail(404, 'Account not found.');
    if (!row.is_active) fail(409, 'This account is inactive.');
    if (ACCOUNT_KINDS_FOR[spec.kind] && !ACCOUNT_KINDS_FOR[spec.kind].includes(row.kind)) {
      fail(400, `Choose a ${ACCOUNT_KINDS_FOR[spec.kind].join(' or ')} account.`);
    }
    if (spec.kind === 'broker_to_supplier' && row.kind !== (e.accountId === spec.brokerId ? 'broker' : 'supplier')) {
      fail(400, 'Choose a broker account and a supplier account.');
    }
    if (e.settlesDocId !== null && e.settlesDocId !== undefined) {
      const target = (await c.query(`SELECT e.amount_paisa FROM core_account_entries e
        JOIN core_documents d ON d.farm_id=e.farm_id AND d.doc_id=e.doc_id
        WHERE e.farm_id=$1 AND e.doc_id=$2 AND e.account_id=$3 AND d.voided_at IS NULL`,
      [farmId, e.settlesDocId, e.accountId])).rows[0];
      if (!target || Math.sign(target.amount_paisa) === Math.sign(e.amount)) {
        fail(400, 'The selected bill cannot be settled by this entry.');
      }
    }
  }
}

/**
 * One live opening figure for cash, for each bank account and for each account,
 * so it cannot be counted twice. To change it, replace or void the first one.
 */
async function checkSingleOpening(c, farmId, kind, entries) {
  if (!['opening_cash', 'opening_bank', 'opening_account'].includes(kind)) return;
  // opening_stock and opening_eggs have their own one-per-product/batch rule.
  const live = 'd.farm_id=$1 AND d.kind=$2 AND d.voided_at IS NULL';
  const found = kind === 'opening_account'
    ? await c.query(`SELECT 1 FROM core_documents d JOIN core_account_entries e ON e.farm_id=d.farm_id AND e.doc_id=d.doc_id
        WHERE ${live} AND e.account_id=$3`, [farmId, kind, entries.accounts[0].accountId])
    : await c.query(`SELECT 1 FROM core_documents d JOIN core_money_entries m ON m.farm_id=d.farm_id AND m.doc_id=d.doc_id
        WHERE ${live} AND m.bank_account_id IS NOT DISTINCT FROM $3::bigint`, [farmId, kind, entries.money[0].bankAccountId]);
  if (found.rowCount) fail(409, 'This opening figure is already entered. Correct or void the first one.');
}

/**
 * No cash or bank figure may be left below zero by a change that takes money out.
 * `deltas` maps a place to the net change this transaction made. Runs AFTER the
 * writes, in the same transaction, so a replacement is judged by its net effect.
 */
async function checkMoney(c, farmId, deltas, showAmounts) {
  for (const { place, bankAccountId, amount } of deltas.values()) {
    if (amount >= 0) continue;
    const balance = place === 'cash' ? await cashBalance(c, farmId) : await bankBalance(c, farmId, bankAccountId);
    if (balance >= 0) continue;
    let name = 'Cash';
    if (place === 'bank') {
      name = (await c.query('SELECT name FROM core_bank_accounts WHERE farm_id=$1 AND bank_account_id=$2',
        [farmId, bankAccountId])).rows[0].name;
    }
    // Only people allowed to see money are told the figure.
    fail(409, `${name} does not have enough money for this.` +
      (showAmounts ? ` Available: ${rupees(balance - amount)}.` : ''));
  }
}
function addDelta(deltas, m, amount) {
  const key = m.place === 'cash' ? 'cash' : 'bank:' + m.bankAccountId;
  const row = deltas.get(key) ?? { place: m.place, bankAccountId: m.bankAccountId, amount: 0 };
  row.amount += amount;
  deltas.set(key, row);
}

/** Marks one document void and records what it changed. No checks of its own. */
async function markVoid(c, actor, docId, reason, deltas, touched, expect = {}) {
  const doc = (await c.query('SELECT doc_id,kind,voided_at,asset_id FROM core_documents WHERE farm_id=$1 AND doc_id=$2',
    [actor.farmId, docId])).rows[0];
  if (!doc) fail(404, 'Document not found.');
  if (doc.voided_at) fail(409, 'This document is already void.');
  if (expect.domain !== undefined) {
    const actual = await domainOf(c, actor.farmId, doc);
    if (actual !== expect.domain) fail(409, `This entry belongs to the ${DOMAIN_NAMES[actual]} screen. Void or correct it there.`);
  }
  if (expect.kind !== undefined && doc.kind !== expect.kind) fail(409, 'A correction must be the same kind of entry.');
  const money = (await c.query(`SELECT place,bank_account_id AS "bankAccountId",amount_paisa AS amount
    FROM core_money_entries WHERE farm_id=$1 AND doc_id=$2`, [actor.farmId, docId])).rows;
  for (const m of money) addDelta(deltas, m, -m.amount);
  for (const e of (await c.query('SELECT account_id FROM core_account_entries WHERE farm_id=$1 AND doc_id=$2',
    [actor.farmId, docId])).rows) touched.add(e.account_id);
  await c.query('UPDATE core_documents SET voided_at=now(),voided_by=$3,void_reason=$4 WHERE farm_id=$1 AND doc_id=$2',
    [actor.farmId, docId, actor.userId, reason]);
  await checkStockAfterVoid(c, actor.farmId, docId);
  if (doc.asset_id) expect.assets?.add(doc.asset_id);
  await history(c, actor, 'document.voided', docId, { kind: doc.kind }, reason);
  return doc;
}

export async function voidDocument(c, actor, docId, reason, { showAmounts = false, domain } = {}) {
  const deltas = new Map(), touched = new Set(), assets = new Set();
  await markVoid(c, actor, docId, reason, deltas, touched, { domain, assets });
  for (const accountId of touched) await rebuildAllocations(c, actor.farmId, accountId);
  await checkMoney(c, actor.farmId, deltas, showAmounts);
  await checkAssetsAfter(c, actor.farmId, assets);
}

const stable = value => Array.isArray(value) ? value.map(stable)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])])) : value;

/**
 * Saves one document with all its entries, or nothing. `spec` must already have
 * passed input validation. A repeat of the same `requestId` returns the first
 * result; the same id with different content is refused.
 */
export async function postDocument(c, actor, spec, { showAmounts = false } = {}) {
  const { requestId, ...content } = spec;
  const requestHash = createHash('sha256').update(JSON.stringify(stable(content))).digest('hex');
  const old = (await c.query('SELECT doc_id,request_hash,voided_at FROM core_documents WHERE farm_id=$1 AND request_id=$2',
    [actor.farmId, requestId])).rows[0];
  if (old) {
    if (old.request_hash !== requestHash) fail(409, 'This save identifier was already used for something else. Reload and check.');
    return { docId: old.doc_id, replayed: true, voided: old.voided_at !== null };
  }
  const deltas = new Map(), touched = new Set(), assets = new Set();
  if (spec.assetId) assets.add(spec.assetId);
  // Replacing voids the old document first, so its numbers do not block the new
  // one, and both are saved or neither is.
  // A stock or sales entry is corrected only by the same kind of entry.
  if (spec.replaces) {
    await markVoid(c, actor, spec.replaces.docId, spec.replaces.reason, deltas, touched,
      !spec.stock ? { domain: 'money', assets }
        : { domain: SALE_KINDS.includes(spec.kind) ? 'sales' : 'stock', kind: spec.kind, assets });
  }
  // Worked out after any old entry is void, so its stock is available again.
  const planner = SALE_KINDS.includes(spec.kind) ? planSales : planStock;
  const plan = spec.stock ? await planner(c, actor.farmId, spec) : null;
  const entries = plan ? { money: [], accounts: plan.accounts } : entriesFor(spec);
  const amount = plan ? plan.amount : spec.amount;
  await checkReferences(c, actor.farmId, spec, entries);
  await checkSingleOpening(c, actor.farmId, spec.kind, entries);
  await checkOtherMoney(c, actor.farmId, spec);
  const tags = await checkTags(c, actor.farmId, plan?.tags ?? spec.tags);
  await checkAfterOpening(c, actor.farmId, spec.kind, spec.date, tags, (plan?.eggs ?? []).map(e => e.batchId));
  const docId = (await c.query(`INSERT INTO core_documents(farm_id,kind,business_date,amount_paisa,note,unit_id,flock_id,batch_id,
      request_id,request_hash,replaces_doc_id,created_by,party_account_id,details,category_id,asset_id,doc_number)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
      (SELECT COALESCE(MAX(doc_number),0)+1 FROM core_documents WHERE farm_id=$1 AND kind=$2)) RETURNING doc_id`,
  [actor.farmId, spec.kind, spec.date, amount, spec.note ?? '', tags.unitId, tags.flockId, tags.batchId,
    requestId, requestHash, spec.replaces?.docId ?? null, actor.userId, plan?.partyId ?? spec.accountId ?? null,
    JSON.stringify(spec.details ?? {}), spec.categoryId ?? null, spec.assetId ?? null])).rows[0].doc_id;
  if (plan) await writeStock(c, actor.farmId, docId, spec.date, plan);
  for (const m of entries.money) {
    addDelta(deltas, m, m.amount);
    await c.query('INSERT INTO core_money_entries(farm_id,doc_id,place,bank_account_id,amount_paisa) VALUES($1,$2,$3,$4,$5)',
      [actor.farmId, docId, m.place, m.bankAccountId ?? null, m.amount]);
  }
  for (const e of entries.accounts) {
    touched.add(e.accountId);
    await c.query('INSERT INTO core_account_entries(farm_id,doc_id,account_id,amount_paisa,settles_doc_id) VALUES($1,$2,$3,$4,$5)',
      [actor.farmId, docId, e.accountId, e.amount, e.settlesDocId ?? null]);
  }
  for (const accountId of touched) await rebuildAllocations(c, actor.farmId, accountId);
  await checkMoney(c, actor.farmId, deltas, showAmounts);
  await checkAssetsAfter(c, actor.farmId, assets);
  await history(c, actor, spec.replaces ? 'document.replaced' : 'document.created', docId,
    { ...content, replaces: spec.replaces?.docId ?? null }, spec.replaces?.reason ?? '');
  return { docId, replayed: false, voided: false };
}
