/**
 * THE stock book. MONEY AND STOCK CRITICAL.
 *
 * `planStock` works out what a stock document moves and what it costs, without
 * writing; `postDocument` in ledger.js then saves the document, its ledger
 * entries and these movements in ONE transaction under the business lock. The
 * lock is what stops two people selling or issuing the same last item.
 *
 * Rules:
 * - Every movement names the lot it came from or went back to.
 * - Cost comes from the lots actually used, and is saved on the movement. A later
 *   price never changes it.
 * - A return goes back to the same lot at the same cost.
 * - Stock that has been used cannot be pulled out from under later entries: those
 *   must be voided first.
 */
import { eggCount, milliText, shareOf, toBaseMilli } from './quantity.js';
import { fail, lineAmountPaisa, MAX_PAISA } from './values.js';

const live = 'JOIN core_documents d ON d.farm_id=m.farm_id AND d.doc_id=m.doc_id AND d.voided_at IS NULL';

/** Lots of one product with what is left in each. `balances` come from movements only. */
export async function lotBalances(c, farmId, productId) {
  return (await c.query(`SELECT l.lot_id AS "lotId",l.product_id AS "productId",l.doc_id AS "docId",l.line_id AS "lineId",
      l.received_date AS "receivedDate",l.batch_code AS "batchCode",l.expiry_date AS "expiryDate",
      COALESCE(SUM(m.quantity_milli) FILTER (WHERE d.doc_id IS NOT NULL),0)::bigint AS "quantityMilli",
      COALESCE(SUM(m.cost_paisa) FILTER (WHERE d.doc_id IS NOT NULL),0)::bigint AS "costPaisa"
    FROM core_lots l
    JOIN core_documents origin ON origin.farm_id=l.farm_id AND origin.doc_id=l.doc_id AND origin.voided_at IS NULL
    LEFT JOIN core_stock_moves m ON m.farm_id=l.farm_id AND m.lot_id=l.lot_id
    LEFT JOIN core_documents d ON d.farm_id=m.farm_id AND d.doc_id=m.doc_id AND d.voided_at IS NULL
    WHERE l.farm_id=$1 AND l.product_id=$2
    GROUP BY l.lot_id
    ORDER BY l.expiry_date NULLS LAST,l.received_date,l.lot_id`, [farmId, productId])).rows;
}

export async function findProduct(c, farmId, productId, { mustBeActive = true } = {}) {
  const row = (await c.query('SELECT product_id,name,base_unit,is_active FROM core_products WHERE farm_id=$1 AND product_id=$2',
    [farmId, productId])).rows[0];
  if (!row) fail(404, 'Product not found.');
  if (mustBeActive && !row.is_active) fail(409, `${row.name} is no longer in use.`);
  return row;
}

/**
 * The unit a line was typed in. A return in the unit of the original line keeps
 * the ORIGINAL pack size, even if the product's pack has since changed.
 */
export async function findUnit(c, farmId, productId, name, original = null) {
  if (original && original.unit_name.toLowerCase() === name.toLowerCase()) {
    return { name: original.unit_name, sizeMilli: original.unit_size_milli };
  }
  const row = (await c.query(`SELECT name,size_milli AS "sizeMilli" FROM core_product_units
    WHERE farm_id=$1 AND product_id=$2 AND lower(btrim(name))=lower($3) AND is_active=1`, [farmId, productId, name])).rows[0];
  return row ?? fail(400, `"${name}" is not a unit of this product.`);
}

export const sourceDocument = async (c, farmId, docId, kind, date, label) => {
  const row = (await c.query(`SELECT doc_id,kind,business_date,voided_at,party_account_id,unit_id,flock_id,batch_id
    FROM core_documents WHERE farm_id=$1 AND doc_id=$2`, [farmId, docId])).rows[0];
  if (!row || row.kind !== kind) fail(404, `${label} not found.`);
  if (row.voided_at) fail(409, `That ${label.toLowerCase()} is void.`);
  if (date < row.business_date) fail(400, `The date cannot be before the ${label.toLowerCase()} (${row.business_date}).`);
  return row;
};

const sourceLine = async (c, farmId, docId, lineId) => (await c.query(
  `SELECT line_id,product_id,unit_name,unit_size_milli FROM core_stock_lines WHERE farm_id=$1 AND doc_id=$2 AND line_id=$3`,
  [farmId, docId, lineId])).rows[0] ?? fail(404, 'That line is not on the original entry.');

function totalOf(lines) {
  const total = lines.reduce((sum, line) => sum + line.amount, 0);
  if (!Number.isSafeInteger(total) || total > MAX_PAISA) fail(400, 'This total is too large.');
  return total;
}

/** Purchases and opening stock: each line makes a new lot worth the line's value. */
async function planReceive(c, farmId, spec) {
  const opening = spec.kind === 'opening_stock';
  const lines = [];
  for (const input of spec.stock.lines) {
    const product = await findProduct(c, farmId, input.productId);
    const unit = await findUnit(c, farmId, input.productId, input.unit);
    const quantityMilli = toBaseMilli(input.quantity, unit.sizeMilli);
    const amount = input.free ? 0 : lineAmountPaisa(input.quantity, input.ratePaisa);
    // A missing or vanishing price is never quietly saved as zero cost.
    if (!input.free && amount === 0) fail(400, `Enter the cost of ${product.name}, or mark it as free goods.`);
    if (input.expiryDate && input.expiryDate < spec.date && !opening) fail(400, `${product.name} has already expired on that date.`);
    lines.push({ productId: input.productId, unit, entered: input.quantity, quantityMilli, rate: input.ratePaisa, amount,
      newLot: { batchCode: input.batchCode, expiryDate: input.expiryDate }, moves: [{ quantityMilli, costPaisa: amount }] });
  }
  if (opening) {
    const productIds = [...new Set(lines.map(l => l.productId))];
    const found = await c.query(`SELECT 1 FROM core_stock_lines s JOIN core_documents d ON d.farm_id=s.farm_id AND d.doc_id=s.doc_id
      WHERE s.farm_id=$1 AND d.kind='opening_stock' AND d.voided_at IS NULL AND s.product_id=ANY($2)`, [farmId, productIds]);
    if (found.rowCount) fail(409, 'Opening stock for this product is already entered. Correct or void the first one.');
    return { amount: totalOf(lines), lines, accounts: [], partyId: null };
  }
  const supplier = (await c.query('SELECT kind FROM core_accounts WHERE farm_id=$1 AND account_id=$2', [farmId, spec.accountId])).rows[0];
  if (!supplier) fail(404, 'Account not found.');
  if (supplier.kind !== 'supplier') fail(400, 'Choose a supplier.');
  const amount = totalOf(lines);
  return { amount, lines, partyId: spec.accountId,
    accounts: amount ? [{ accountId: spec.accountId, amount: -amount, settlesDocId: null }] : [] };
}

/**
 * Takes stock out: earliest expiry first, then oldest. A picked lot is used
 * alone; stock is never taken from a different lot than the one the user chose.
 * Only lots already received, and not expired, on the document's date count.
 */
export async function planIssue(c, farmId, spec) {
  const cache = new Map(), lines = [];
  for (const input of spec.stock.lines) {
    const product = await findProduct(c, farmId, input.productId);
    const unit = await findUnit(c, farmId, input.productId, input.unit);
    const quantityMilli = toBaseMilli(input.quantity, unit.sizeMilli);
    if (!cache.has(input.productId)) cache.set(input.productId, await lotBalances(c, farmId, input.productId));
    let lots = cache.get(input.productId).filter(l => l.quantityMilli > 0 && l.receivedDate <= spec.date &&
      (!l.expiryDate || l.expiryDate >= spec.date));
    if (input.lotId !== null) {
      lots = lots.filter(l => l.lotId === input.lotId);
      if (!lots.length) fail(409, `That lot of ${product.name} has no usable stock on that date.`);
    }
    const available = lots.reduce((sum, l) => sum + l.quantityMilli, 0);
    if (available < quantityMilli) {
      fail(409, `Not enough ${product.name} on that date. Usable: ${milliText(available)} ${product.base_unit}.`);
    }
    const moves = [];
    let remaining = quantityMilli;
    for (const lot of lots) {
      if (!remaining) break;
      const take = Math.min(remaining, lot.quantityMilli);
      const cost = shareOf(lot.costPaisa, take, lot.quantityMilli);
      moves.push({ lotId: lot.lotId, quantityMilli: -take, costPaisa: 0 - cost });
      // Later lines of this same document see what is left.
      lot.quantityMilli -= take; lot.costPaisa -= cost; remaining -= take;
    }
    lines.push({ productId: input.productId, unit, entered: input.quantity, quantityMilli, rate: null,
      amount: moves.reduce((sum, m) => sum - m.costPaisa, 0), moves });
  }
  return { amount: totalOf(lines), lines, accounts: [], partyId: null };
}

/**
 * Goods back to the supplier, out of the lot that purchase made, so stock already
 * used cannot be sent back. The supplier's debt falls by the value removed.
 */
async function planPurchaseReturn(c, farmId, spec) {
  const purchase = await sourceDocument(c, farmId, spec.stock.sourceDocId, 'purchase', spec.date, 'Purchase');
  const cache = new Map(), lines = [];
  for (const input of spec.stock.lines) {
    const original = await sourceLine(c, farmId, purchase.doc_id, input.sourceLineId);
    const product = await findProduct(c, farmId, original.product_id, { mustBeActive: false });
    const unit = await findUnit(c, farmId, original.product_id, input.unit, original);
    const quantityMilli = toBaseMilli(input.quantity, unit.sizeMilli);
    if (!cache.has(original.product_id)) cache.set(original.product_id, await lotBalances(c, farmId, original.product_id));
    const lot = cache.get(original.product_id).find(l => l.lineId === original.line_id);
    if (!lot || lot.quantityMilli < quantityMilli) {
      fail(409, `Only ${milliText(lot?.quantityMilli ?? 0)} ${product.base_unit} of ${product.name} is left from that purchase.`);
    }
    const cost = shareOf(lot.costPaisa, quantityMilli, lot.quantityMilli);
    lot.quantityMilli -= quantityMilli; lot.costPaisa -= cost;
    lines.push({ productId: original.product_id, unit, entered: input.quantity, quantityMilli, rate: null, amount: cost,
      sourceLineId: original.line_id, moves: [{ lotId: lot.lotId, quantityMilli: -quantityMilli, costPaisa: 0 - cost }] });
  }
  const amount = totalOf(lines);
  return { amount, lines, partyId: purchase.party_account_id,
    accounts: amount ? [{ accountId: purchase.party_account_id, amount, settlesDocId: purchase.doc_id }] : [] };
}

/** Goods coming back go to the same lots, at the cost they went out at. */
export async function takeBack(c, farmId, spec, issue, label) {
  const cache = new Map(), lines = [];
  for (const input of spec.stock.lines) {
    const original = await sourceLine(c, farmId, issue.doc_id, input.sourceLineId);
    const product = await findProduct(c, farmId, original.product_id, { mustBeActive: false });
    const unit = await findUnit(c, farmId, original.product_id, input.unit, original);
    const quantityMilli = toBaseMilli(input.quantity, unit.sizeMilli);
    if (!cache.has(original.line_id)) {
      cache.set(original.line_id, (await c.query(`SELECT o.move_id AS "moveId",o.lot_id AS "lotId",
          (-o.quantity_milli - COALESCE(SUM(m.quantity_milli) FILTER (WHERE d.doc_id IS NOT NULL),0))::bigint AS "quantityMilli",
          (-o.cost_paisa - COALESCE(SUM(m.cost_paisa) FILTER (WHERE d.doc_id IS NOT NULL),0))::bigint AS "costPaisa"
        FROM core_stock_moves o
        LEFT JOIN core_stock_moves m ON m.farm_id=o.farm_id AND m.source_move_id=o.move_id
        LEFT JOIN core_documents d ON d.farm_id=m.farm_id AND d.doc_id=m.doc_id AND d.voided_at IS NULL
        WHERE o.farm_id=$1 AND o.line_id=$2 AND o.doc_id=$3
        GROUP BY o.move_id ORDER BY o.move_id`, [farmId, original.line_id, issue.doc_id])).rows);
    }
    const outstanding = cache.get(original.line_id);
    const available = outstanding.reduce((sum, m) => sum + m.quantityMilli, 0);
    if (quantityMilli > available) {
      fail(409, `Only ${milliText(available)} ${product.base_unit} of ${product.name} from that ${label} can still come back.`);
    }
    const moves = [];
    let remaining = quantityMilli;
    for (const part of outstanding) {
      if (!remaining) break;
      if (!part.quantityMilli) continue;
      const take = Math.min(remaining, part.quantityMilli);
      const cost = shareOf(part.costPaisa, take, part.quantityMilli);
      moves.push({ lotId: part.lotId, quantityMilli: take, costPaisa: cost, sourceMoveId: part.moveId });
      part.quantityMilli -= take; part.costPaisa -= cost; remaining -= take;
    }
    lines.push({ productId: original.product_id, unit, entered: input.quantity, quantityMilli, rate: null,
      amount: moves.reduce((sum, m) => sum + m.costPaisa, 0), sourceLineId: original.line_id, moves });
  }
  return lines;
}

async function planFarmReturn(c, farmId, spec) {
  const issue = await sourceDocument(c, farmId, spec.stock.sourceDocId, 'farm_issue', spec.date, 'Issue to farm');
  const lines = await takeBack(c, farmId, spec, issue, 'issue');
  return { amount: totalOf(lines), lines, accounts: [], partyId: null,
    // The cost comes off the same flock or batch it was added to.
    tags: { unitId: issue.unit_id, flockId: issue.flock_id, batchId: issue.batch_id } };
}

/** Collected (or opening) eggs go into the central store and remember their batch. */
async function planEggs(c, farmId, spec) {
  const batchId = spec.tags?.batchId;
  if (!batchId) fail(400, 'Choose the farm and batch these eggs came from.');
  const batch = (await c.query('SELECT start_date FROM batches WHERE farm_id=$1 AND batch_id=$2', [farmId, batchId])).rows[0];
  if (!batch) fail(404, 'Batch not found.');
  if (spec.date < batch.start_date) fail(400, 'The date is before this batch started.');
  if (spec.kind === 'opening_eggs') {
    const found = await c.query(`SELECT 1 FROM core_documents WHERE farm_id=$1 AND kind='opening_eggs' AND batch_id=$2
      AND voided_at IS NULL`, [farmId, batchId]);
    if (found.rowCount) fail(409, 'Opening eggs for this batch are already entered. Correct or void the first entry.');
  }
  // A batch's collection enters the central store once. A real second round on
  // the same day must be said to be one, so the same eggs are not typed twice.
  if (spec.kind === 'egg_collection' && !spec.stock.another) {
    const same = await c.query(`SELECT doc_number FROM core_documents WHERE farm_id=$1 AND kind='egg_collection' AND batch_id=$2
      AND business_date=$3 AND voided_at IS NULL LIMIT 1`, [farmId, batchId, spec.date]);
    if (same.rowCount) {
      fail(409, `Eggs of this batch are already entered for this date (collection number ${same.rows[0].doc_number}). ` +
        'If this is another collection, mark it as a second collection.');
    }
  }
  const eggs = spec.stock.lines.map(line => ({ ...line, batchId, eggsPerCarton: spec.stock.eggsPerCarton,
    eggs: eggCount(line, spec.stock.eggsPerCarton) }));
  return { amount: 0, lines: [], eggs, accounts: [], partyId: null };
}

const planners = {
  opening_stock: planReceive, purchase: planReceive, farm_issue: planIssue,
  purchase_return: planPurchaseReturn, farm_return: planFarmReturn,
  egg_collection: planEggs, opening_eggs: planEggs,
};

export async function planStock(c, farmId, spec) {
  if (spec.kind === 'farm_issue' && !spec.tags?.flockId && !spec.tags?.batchId) {
    fail(400, 'Choose the flock or batch that receives this stock.');
  }
  const planner = planners[spec.kind];
  return planner ? planner(c, farmId, spec) : fail(400, 'Unknown stock document.');
}

export async function writeStock(c, farmId, docId, date, plan) {
  let lineNo = 0;
  for (const line of plan.lines) {
    const lineId = (await c.query(`INSERT INTO core_stock_lines(farm_id,doc_id,line_no,product_id,unit_name,unit_size_milli,
        entered_quantity,quantity_milli,rate_paisa,amount_paisa,source_line_id,sale_paisa)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING line_id`,
    [farmId, docId, ++lineNo, line.productId, line.unit.name, line.unit.sizeMilli, line.entered, line.quantityMilli,
      line.rate ?? null, line.amount, line.sourceLineId ?? null, line.salePaisa ?? null])).rows[0].line_id;
    let newLotId = null;
    if (line.newLot) {
      newLotId = (await c.query(`INSERT INTO core_lots(farm_id,product_id,doc_id,line_id,received_date,batch_code,expiry_date)
        VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING lot_id`,
      [farmId, line.productId, docId, lineId, date, line.newLot.batchCode, line.newLot.expiryDate])).rows[0].lot_id;
    }
    for (const move of line.moves) {
      await c.query(`INSERT INTO core_stock_moves(farm_id,doc_id,line_id,lot_id,quantity_milli,cost_paisa,source_move_id)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [farmId, docId, lineId, move.lotId ?? newLotId, move.quantityMilli, move.costPaisa, move.sourceMoveId ?? null]);
    }
  }
  for (const egg of plan.eggs ?? []) {
    await c.query(`INSERT INTO core_egg_moves(farm_id,doc_id,batch_id,grade,cartons,trays,loose,eggs_per_carton,eggs,sale_paisa)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [farmId, docId, egg.batchId, egg.grade, egg.cartons, egg.trays, egg.loose, egg.eggsPerCarton, egg.eggs, egg.salePaisa ?? 0]);
  }
  let saleLineNo = 0;
  for (const s of plan.saleLines ?? []) {
    await c.query(`INSERT INTO core_sale_lines(farm_id,doc_id,line_no,item,grade,price_basis,quantity,eggs_per_carton,eggs,hens,
        empty_weight,loaded_weight,net_weight,rate_paisa,amount_paisa) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [farmId, docId, ++saleLineNo, s.item, s.grade ?? null, s.basis, s.quantity ?? null, s.eggsPerCarton ?? null, s.eggs ?? null,
      s.hens ?? null, s.emptyWeight ?? null, s.loadedWeight ?? null, s.netWeight ?? null, s.ratePaisa, s.amount]);
  }
}

export async function hasStock(c, farmId, docId) {
  return (await c.query(`SELECT 1 FROM core_stock_moves WHERE farm_id=$1 AND doc_id=$2
    UNION ALL SELECT 1 FROM core_egg_moves WHERE farm_id=$1 AND doc_id=$2 LIMIT 1`, [farmId, docId])).rowCount > 0;
}

const ENTRY_NAMES = { farm_issue: 'issue to farm', farm_return: 'return from farm', purchase_return: 'purchase return',
  sale: 'product sale', sales_return: 'sales return' };

/**
 * Called right after a document is marked void, in the same transaction. Refuses
 * when anything saved later depends on it; the whole change is then rolled back.
 */
export async function checkStockAfterVoid(c, farmId, docId) {
  const dependent = await c.query(`SELECT d.kind,d.doc_number,d.business_date FROM core_stock_moves m ${live}
    WHERE m.farm_id=$1 AND (
      m.lot_id IN (SELECT lot_id FROM core_lots WHERE farm_id=$1 AND doc_id=$2)
      OR m.source_move_id IN (SELECT move_id FROM core_stock_moves WHERE farm_id=$1 AND doc_id=$2))
    GROUP BY d.doc_id,d.kind,d.doc_number,d.business_date ORDER BY d.doc_id LIMIT 5`, [farmId, docId]);
  if (dependent.rowCount) {
    fail(409, 'Later entries use this stock. Void them first: ' +
      dependent.rows.map(r => `${ENTRY_NAMES[r.kind] ?? 'entry'} number ${r.doc_number} of ${r.business_date}`).join(', ') + '.');
  }
  const broken = await c.query(`SELECT 1 FROM (
      SELECT COALESCE(SUM(m.quantity_milli) FILTER (WHERE d.doc_id IS NOT NULL),0) AS quantity,
        COALESCE(SUM(m.cost_paisa) FILTER (WHERE d.doc_id IS NOT NULL),0) AS cost
      FROM core_stock_moves m
      LEFT JOIN core_documents d ON d.farm_id=m.farm_id AND d.doc_id=m.doc_id AND d.voided_at IS NULL
      WHERE m.farm_id=$1 AND m.lot_id IN (SELECT lot_id FROM core_stock_moves WHERE farm_id=$1 AND doc_id=$2)
      GROUP BY m.lot_id) lot
    WHERE quantity<0 OR cost<0 OR (quantity=0 AND cost<>0) LIMIT 1`, [farmId, docId]);
  if (broken.rowCount) fail(409, 'Later entries use this stock. Void the newer issues and returns of it first.');
  const eggs = await c.query(`SELECT m.grade,m.batch_id FROM core_egg_moves m
    LEFT JOIN core_documents d ON d.farm_id=m.farm_id AND d.doc_id=m.doc_id AND d.voided_at IS NULL
    WHERE m.farm_id=$1 AND (m.batch_id,m.grade) IN (SELECT batch_id,grade FROM core_egg_moves WHERE farm_id=$1 AND doc_id=$2)
    GROUP BY m.grade,m.batch_id HAVING COALESCE(SUM(m.eggs) FILTER (WHERE d.doc_id IS NOT NULL),0)<0 LIMIT 1`, [farmId, docId]);
  if (eggs.rowCount) fail(409, 'These eggs have already been used.');
}
