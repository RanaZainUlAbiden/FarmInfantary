/**
 * /api/company reports, the overview and ushr. SECURITY AND MONEY CRITICAL.
 *
 * Reports are calculated from the saved entries every time; no total is stored
 * (a saved ushr amount is a decision, not a report). A void entry counts nowhere.
 * Each report asks for the permission that covers what it shows.
 */
import { history } from './ledger.js';
import { figures, signedShare, profitOnReceived, splitByValue, ushrAmount } from './report-figures.js';
import { latestFcr, sheetTotals } from './farm-figures.js';
import { thousandths, inUnits, EGG_GRADES } from './quantity.js';
import { OPENING_AMOUNTS } from './opening-routes.js';
import { fail, fields, id, text, businessDate, businessToday, requestId } from './values.js';

const live = (d, m) => `${d}.farm_id=${m}.farm_id AND ${d}.doc_id=${m}.doc_id AND ${d}.voided_at IS NULL`;

/**
 * THE profit lines. $1 business, $2/$3 first and last date (or null for all
 * time), $4 flock, $5 batch (or null for everything). Each row keeps its farm,
 * flock and batch; a row without a farm is an office figure.
 */
const PROFIT_LINES = `
WITH docs AS (
  SELECT * FROM core_documents WHERE farm_id=$1 AND voided_at IS NULL
    AND ($2::text IS NULL OR business_date>=$2) AND ($3::text IS NULL OR business_date<=$3)
), rows AS (
  SELECT 'productSales' AS line,NULL::bigint AS unit_id,NULL::bigint AS flock_id,NULL::bigint AS batch_id,
      CASE WHEN d.kind='sale' THEN s.sale_paisa ELSE -s.sale_paisa END AS amount
    FROM docs d JOIN core_stock_lines s ON s.farm_id=d.farm_id AND s.doc_id=d.doc_id
    WHERE d.kind IN ('sale','sales_return')
  UNION ALL
  SELECT 'productCost',NULL,NULL,NULL,-m.cost_paisa
    FROM docs d JOIN core_stock_moves m ON m.farm_id=d.farm_id AND m.doc_id=d.doc_id
    WHERE d.kind IN ('sale','sales_return')
  UNION ALL
  SELECT 'eggSales',b.unit_id,NULL,e.batch_id,e.sale_paisa
    FROM docs d JOIN core_egg_moves e ON e.farm_id=d.farm_id AND e.doc_id=d.doc_id
    JOIN batches b ON b.farm_id=e.farm_id AND b.batch_id=e.batch_id
    WHERE d.kind='egg_sale'
  UNION ALL
  SELECT CASE d.kind WHEN 'bird_sale' THEN 'birdSales' WHEN 'hen_sale' THEN 'henSales' WHEN 'other_income' THEN 'otherIncome'
      WHEN 'expense' THEN 'expenses' ELSE 'wages' END,d.unit_id,d.flock_id,d.batch_id,d.amount_paisa
    FROM docs d WHERE d.kind IN ('bird_sale','hen_sale','other_income','expense','wage')
  UNION ALL
  SELECT CASE p.category WHEN 'chicks' THEN 'chicksCost' WHEN 'feed' THEN 'feedCost' WHEN 'medicine' THEN 'medicineCost'
      WHEN 'vaccine' THEN 'vaccineCost' ELSE 'otherStockCost' END,d.unit_id,d.flock_id,d.batch_id,-m.cost_paisa
    FROM docs d JOIN core_stock_moves m ON m.farm_id=d.farm_id AND m.doc_id=d.doc_id
    JOIN core_stock_lines s ON s.farm_id=m.farm_id AND s.line_id=m.line_id
    JOIN core_products p ON p.farm_id=s.farm_id AND p.product_id=s.product_id
    WHERE d.kind IN ('farm_issue','farm_return')
  UNION ALL
  -- Figures from before the switch: flock and batch reports only ($6), because
  -- company profit starts when the business starts using the app.
  SELECT v.line,CASE WHEN o.flock_id IS NULL THEN b.unit_id ELSE f.unit_id END,o.flock_id,o.batch_id,v.amount
    FROM core_group_openings o
    LEFT JOIN flocks f ON f.farm_id=o.farm_id AND f.flock_id=o.flock_id
    LEFT JOIN batches b ON b.farm_id=o.farm_id AND b.batch_id=o.batch_id
    CROSS JOIN LATERAL (VALUES ${OPENING_AMOUNTS.map(([line, column]) => `('${line}',o.${column})`).join(',')}) v(line,amount)
    WHERE o.farm_id=$1 AND o.voided_at IS NULL AND $6::boolean AND v.amount<>0
)
SELECT line,unit_id AS "unitId",flock_id AS "flockId",batch_id AS "batchId",SUM(amount)::bigint AS amount
FROM rows WHERE ($4::bigint IS NULL OR flock_id=$4) AND ($5::bigint IS NULL OR batch_id=$5)
GROUP BY line,unit_id,flock_id,batch_id`;

const profitRows = async (c, farmId, { from = null, to = null, flockId = null, batchId = null, openings = false } = {}) =>
  (await c.query(PROFIT_LINES, [farmId, from, to, flockId, batchId, openings])).rows;

/** Which flocks and batches have figures from before the switch, and any income among them. */
const openingFlags = async (c, farmId) => (await c.query(`SELECT flock_id AS "flockId",batch_id AS "batchId",
    (bird_sales+egg_sales+hen_sales+other_income)>0 AS "hasIncome" FROM core_group_openings WHERE farm_id=$1 AND voided_at IS NULL`,
  [farmId])).rows;

/**
 * What is still unpaid on sales and on other income put on account: the part of
 * each bill that no payment, advance or return has been matched to. An egg bill
 * is split across the batches its eggs came from.
 */
async function unpaidParts(c, farmId, { from = null, to = null } = {}) {
  const bills = (await c.query(`SELECT d.doc_id AS "docId",d.kind,d.unit_id AS "unitId",d.flock_id AS "flockId",d.batch_id AS "batchId",
      (e.amount_paisa - COALESCE((SELECT SUM(x.amount_paisa) FROM core_allocations x
        WHERE x.farm_id=e.farm_id AND x.debit_entry_id=e.entry_id),0))::bigint AS open
    FROM core_documents d JOIN core_account_entries e ON e.farm_id=d.farm_id AND e.doc_id=d.doc_id AND e.amount_paisa>0
    WHERE d.farm_id=$1 AND d.voided_at IS NULL AND d.kind IN ('sale','bird_sale','egg_sale','hen_sale','other_income')
      AND ($2::text IS NULL OR d.business_date>=$2) AND ($3::text IS NULL OR d.business_date<=$3)`, [farmId, from, to])).rows
    .filter(b => b.open > 0);
  const eggBills = bills.filter(b => b.kind === 'egg_sale');
  const shares = eggBills.length ? (await c.query(`SELECT doc_id AS "docId",batch_id AS "batchId",SUM(sale_paisa)::bigint AS value
    FROM core_egg_moves WHERE farm_id=$1 AND doc_id=ANY($2) GROUP BY doc_id,batch_id ORDER BY doc_id,batch_id`,
  [farmId, eggBills.map(b => b.docId)])).rows : [];
  return bills.flatMap(bill => bill.kind !== 'egg_sale' ? [bill]
    : splitByValue(bill.open, shares.filter(s => s.docId === bill.docId))
      .map(s => ({ ...bill, batchId: s.batchId, open: s.share })));
}

/**
 * Product sales made between two dates, each with its own cost, its returns up
 * to today and what is still unpaid. This is where profit on money received is
 * exact: every sale has its own cost.
 */
async function productSaleResult(c, farmId, from, to) {
  const rows = (await c.query(`SELECT d.doc_id AS "docId",d.amount_paisa AS value,
      (SELECT COALESCE(-SUM(m.cost_paisa),0)::bigint FROM core_stock_moves m WHERE m.farm_id=d.farm_id AND m.doc_id=d.doc_id) AS cost,
      (SELECT COALESCE(SUM(r.sale_paisa),0)::bigint FROM core_stock_lines s
        JOIN core_stock_lines r ON r.farm_id=s.farm_id AND r.source_line_id=s.line_id
        JOIN core_documents rd ON ${live('rd', 'r')} AND rd.kind='sales_return'
        WHERE s.farm_id=d.farm_id AND s.doc_id=d.doc_id) AS "returnedValue",
      (SELECT COALESCE(SUM(m.cost_paisa),0)::bigint FROM core_stock_lines s
        JOIN core_stock_lines r ON r.farm_id=s.farm_id AND r.source_line_id=s.line_id
        JOIN core_documents rd ON ${live('rd', 'r')} AND rd.kind='sales_return'
        JOIN core_stock_moves m ON m.farm_id=r.farm_id AND m.line_id=r.line_id
        WHERE s.farm_id=d.farm_id AND s.doc_id=d.doc_id) AS "returnedCost"
    FROM core_documents d WHERE d.farm_id=$1 AND d.voided_at IS NULL AND d.kind='sale' AND d.business_date BETWEEN $2 AND $3`,
  [farmId, from, to])).rows;
  const open = new Map((await unpaidParts(c, farmId, { from, to })).filter(b => b.kind === 'sale').map(b => [b.docId, b.open]));
  const total = { valuePaisa: 0, costPaisa: 0, profitPaisa: 0, unpaidPaisa: 0, profitOnReceivedPaisa: 0 };
  for (const row of rows) {
    const value = row.value - row.returnedValue, cost = row.cost - row.returnedCost;
    const unpaid = Math.min(open.get(row.docId) ?? 0, value);
    total.valuePaisa += value; total.costPaisa += cost; total.profitPaisa += value - cost; total.unpaidPaisa += unpaid;
    total.profitOnReceivedPaisa += profitOnReceived(value, cost, unpaid);
  }
  return total;
}

const range = req => {
  const from = businessDate(req.query.from), to = businessDate(req.query.to);
  if (from > to) fail(400, 'The start date is after the end date.');
  return { from, to };
};
const asOfDate = req => req.query.asOf === undefined ? businessToday() : businessDate(req.query.asOf);

const sumOf = (list, key) => list.reduce((sum, row) => sum + row[key], 0);

export async function companyProfit(c, farmId, from, to) {
  const result = figures(await profitRows(c, farmId, { from, to }));
  return { from, to, ...result, unpaidPaisa: sumOf(await unpaidParts(c, farmId, { from, to }), 'open'),
    products: await productSaleResult(c, farmId, from, to) };
}

const groupsSql = {
  flock: `SELECT f.flock_id AS id,f.flock_name AS name,f.start_date AS "startDate",f.end_date AS "endDate",f.status,
      f.unit_id AS "unitId",u.unit_name AS farm FROM flocks f
    LEFT JOIN farm_units u ON u.farm_id=f.farm_id AND u.unit_id=f.unit_id
    WHERE f.farm_id=$1 AND ($2::bigint IS NULL OR f.flock_id=$2) ORDER BY f.flock_id DESC`,
  batch: `SELECT b.batch_id AS id,b.batch_name AS name,b.start_date AS "startDate",b.end_date AS "endDate",b.status,
      b.unit_id AS "unitId",u.unit_name AS farm FROM batches b
    LEFT JOIN farm_units u ON u.farm_id=b.farm_id AND u.unit_id=b.unit_id
    WHERE b.farm_id=$1 AND ($2::bigint IS NULL OR b.batch_id=$2) ORDER BY b.batch_id DESC`,
};

/**
 * One flock's or batch's profit over its whole life. Profit on money received is
 * only given once it is closed: until then its costs are not complete, and
 * matching part of them to part of its sales would mislead.
 */
function groupProfit(type, group, rows, unpaid, extra = {}) {
  const result = figures(rows);
  const unpaidPaisa = sumOf(unpaid, 'open');
  const closed = group.status !== 'active';
  const warnings = [];
  if (!closed) warnings.push('open');
  if (type === 'flock' && !result.lines.chicksCost) warnings.push('no_chicks_cost');
  if (!result.lines.feedCost) warnings.push('no_feed_cost');
  if (extra.openingEggs) warnings.push('opening_eggs');
  if (extra.eggsInStock) warnings.push('eggs_in_stock');
  if (extra.opening) warnings.push('opening_figures');
  return { type, ...group, ...result, unpaidPaisa, warnings,
    // How much of the income from before the switch was paid is not recorded.
    profitOnReceivedPaisa: closed && result.incomePaisa > 0 && !extra.opening?.hasIncome
      ? result.profitPaisa - signedShare(result.profitPaisa, unpaidPaisa, result.incomePaisa) : null };
}

async function oneGroup(c, farmId, type, key) {
  const group = (await c.query(groupsSql[type], [farmId, key])).rows[0];
  if (!group) fail(404, type === 'flock' ? 'Flock not found.' : 'Batch not found.');
  const column = type + 'Id';
  const rows = await profitRows(c, farmId, { [column]: key, openings: true });
  const opening = (await openingFlags(c, farmId)).find(o => o[column] === key);
  const unpaid = (await unpaidParts(c, farmId)).filter(b => b[column] === key);
  let extra = { opening };
  if (type === 'batch') {
    const eggs = (await c.query(`SELECT COALESCE(SUM(m.eggs),0)::bigint AS "inStock",
        COALESCE(BOOL_OR(d.kind='opening_eggs'),false) AS "openingEggs"
      FROM core_egg_moves m JOIN core_documents d ON ${live('d', 'm')} WHERE m.farm_id=$1 AND m.batch_id=$2`, [farmId, key])).rows[0];
    extra = { opening, openingEggs: eggs.openingEggs, eggsInStock: eggs.inStock > 0 };
  }
  return groupProfit(type, group, rows, unpaid, extra);
}

/** The saved ushr of a flock, what has been paid, and what is still due. */
export async function ushrOf(c, farmId, flockId) {
  const assessment = (await c.query(`SELECT assessment_id AS "assessmentId",assessed_date AS date,profit_paisa AS "profitPaisa",
      rate_milli AS "rateMilli",amount_paisa AS "amountPaisa" FROM core_ushr_assessments
    WHERE farm_id=$1 AND flock_id=$2 AND voided_at IS NULL`, [farmId, flockId])).rows[0] ?? null;
  const paidPaisa = (await c.query(`SELECT COALESCE(SUM(amount_paisa),0)::bigint AS n FROM core_documents
    WHERE farm_id=$1 AND flock_id=$2 AND kind='ushr_payment' AND voided_at IS NULL`, [farmId, flockId])).rows[0].n;
  return { assessment, paidPaisa, duePaisa: assessment ? Math.max(0, assessment.amountPaisa - paidPaisa) : null };
}

export function registerReportRoutes(app, { scope, need, read, write }) {
  // ── Company and farms ────────────────────────────────────
  app.get('/api/company/reports/profit', scope, req => {
    need(req, 'reports.view');
    const { from, to } = range(req);
    return read(req, async (c, a) => ({ report: await companyProfit(c, a.farmId, from, to) }));
  });

  /** Each farm side by side, then the office. The rows add up to company profit. */
  app.get('/api/company/reports/farms', scope, req => {
    need(req, 'reports.view');
    const { from, to } = range(req);
    return read(req, async (c, a) => {
      const rows = await profitRows(c, a.farmId, { from, to });
      const units = (await c.query(`SELECT unit_id AS "unitId",unit_name AS name,module_type AS module FROM farm_units
        WHERE farm_id=$1 ORDER BY lower(unit_name),unit_id`, [a.farmId])).rows;
      const farms = units.map(u => ({ ...u, ...figures(rows.filter(r => r.unitId === u.unitId)) }));
      const office = figures(rows.filter(r => !units.some(u => u.unitId === r.unitId)));
      return { from, to, farms, office, total: figures(rows) };
    });
  });

  // ── Flocks and batches ───────────────────────────────────
  app.get('/api/company/reports/groups', scope, req => {
    need(req, 'reports.view');
    return read(req, async (c, a) => {
      const rows = await profitRows(c, a.farmId, { openings: true }), unpaid = await unpaidParts(c, a.farmId);
      const flags = await openingFlags(c, a.farmId);
      const groups = [];
      for (const type of ['flock', 'batch']) {
        const column = type + 'Id';
        for (const group of (await c.query(groupsSql[type], [a.farmId, null])).rows) {
          const { lines, warnings, ...summary } = groupProfit(type, group,
            rows.filter(r => r[column] === group.id), unpaid.filter(b => b[column] === group.id),
            { opening: flags.find(o => o[column] === group.id) });
          groups.push(summary);
        }
      }
      return { groups };
    });
  });
  app.get('/api/company/reports/group', scope, req => {
    need(req, 'reports.view');
    const hasFlock = req.query.flockId !== undefined, hasBatch = req.query.batchId !== undefined;
    if (hasFlock === hasBatch) fail(400, 'Choose a flock or a batch.');
    const type = hasFlock ? 'flock' : 'batch', key = id(req.query[type + 'Id'], type);
    return read(req, async (c, a) => {
      const report = await oneGroup(c, a.farmId, type, key);
      const ushr = type === 'flock' && req.coreCan.has('personal.manage') ? await ushrOf(c, a.farmId, key) : null;
      return { report, ushr };
    });
  });

  // ── Ushr: worked out once, saved, then paid ──────────────
  app.post('/api/company/reports/ushr', scope, req => {
    const b = fields(req.body, ['flockId', 'ratePercent', 'expectedProfitPaisa', 'requestId']);
    const flockId = id(b.flockId, 'flock'), rate = thousandths(b.ratePercent, 'rate', 100_000), save = requestId(b.requestId);
    if (!Number.isSafeInteger(b.expectedProfitPaisa)) fail(400, 'Reload the flock report before saving.');
    return write(req, ['reports.view', 'personal.manage'], async (c, a) => {
      const old = (await c.query('SELECT assessment_id,flock_id,rate_milli FROM core_ushr_assessments WHERE farm_id=$1 AND request_id=$2',
        [a.farmId, save])).rows[0];
      if (old) {
        if (old.flock_id !== flockId || old.rate_milli !== rate) fail(409, 'This save identifier was already used for something else. Reload and check.');
        return { assessmentId: old.assessment_id, replayed: true };
      }
      const report = await oneGroup(c, a.farmId, 'flock', flockId);
      // The figure the user looked at must still be the figure being saved.
      if (report.profitPaisa !== b.expectedProfitPaisa) fail(409, 'The flock profit has changed. Reload and check it before saving.');
      if (report.profitPaisa <= 0) fail(409, 'This flock has no profit, so no ushr is due.');
      if ((await ushrOf(c, a.farmId, flockId)).assessment) fail(409, 'Ushr is already saved for this flock. Void it first to work it out again.');
      const amount = ushrAmount(report.profitPaisa, rate);
      if (amount < 1) fail(409, 'The ushr rounds to nothing.');
      const assessmentId = (await c.query(`INSERT INTO core_ushr_assessments(farm_id,flock_id,assessed_date,profit_paisa,rate_milli,
          amount_paisa,request_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING assessment_id`,
      [a.farmId, flockId, businessToday(), report.profitPaisa, rate, amount, save, a.userId])).rows[0].assessment_id;
      await history(c, a, 'ushr.saved', assessmentId, { flockId, profitPaisa: report.profitPaisa, rateMilli: rate, amountPaisa: amount });
      return { assessmentId, replayed: false };
    });
  });
  app.post('/api/company/reports/ushr/:id/void', scope, req => {
    const key = id(req.params.id, 'ushr record');
    const reason = text(fields(req.body, ['reason']).reason, { max: 500, required: true, label: 'reason' });
    return write(req, ['reports.view', 'personal.manage'], async (c, a) => {
      const old = (await c.query('SELECT flock_id,voided_by,void_reason FROM core_ushr_assessments WHERE farm_id=$1 AND assessment_id=$2',
        [a.farmId, key])).rows[0];
      if (!old) fail(404, 'Ushr record not found.');
      if (old.voided_by === a.userId && old.void_reason === reason) return { assessmentId: key, replayed: true };
      if (old.voided_by !== null) fail(409, 'This ushr record is already void.');
      await c.query('UPDATE core_ushr_assessments SET voided_at=now(),voided_by=$3,void_reason=$4 WHERE farm_id=$1 AND assessment_id=$2',
        [a.farmId, key, a.userId, reason]);
      await history(c, a, 'ushr.voided', key, { flockId: old.flock_id }, reason);
      return { assessmentId: key, replayed: false };
    });
  });

  // ── Stock on a date ──────────────────────────────────────
  app.get('/api/company/reports/stock', scope, req => {
    need(req, 'stock.view');
    const asOf = asOfDate(req), costs = req.coreCan.has('costs.view');
    return read(req, async (c, a) => {
      const products = (await c.query(`SELECT p.product_id AS "productId",p.name,p.category,p.base_unit AS "baseUnit",
          u.name AS "unitName",u.size_milli AS "unitSizeMilli",SUM(m.quantity_milli)::bigint AS "quantityMilli",
          SUM(m.cost_paisa)::bigint AS "costPaisa"
        FROM core_stock_moves m JOIN core_documents d ON ${live('d', 'm')}
        JOIN core_lots l ON l.farm_id=m.farm_id AND l.lot_id=m.lot_id
        JOIN core_products p ON p.farm_id=l.farm_id AND p.product_id=l.product_id
        JOIN core_product_units u ON u.farm_id=p.farm_id AND u.product_id=p.product_id AND u.is_stock_unit=1
        WHERE m.farm_id=$1 AND d.business_date<=$2
        GROUP BY p.product_id,p.farm_id,u.unit_row_id HAVING SUM(m.quantity_milli)<>0
        ORDER BY lower(p.name),p.product_id`, [a.farmId, asOf])).rows;
      const totalPaisa = sumOf(products, 'costPaisa');
      for (const row of products) {
        Object.assign(row, inUnits(row.quantityMilli, row.unitSizeMilli));
        if (!costs) delete row.costPaisa;
      }
      const eggs = Object.fromEntries(EGG_GRADES.map(g => [g, 0]));
      for (const row of (await c.query(`SELECT m.grade,SUM(m.eggs)::bigint AS eggs FROM core_egg_moves m
        JOIN core_documents d ON ${live('d', 'm')} WHERE m.farm_id=$1 AND d.business_date<=$2 GROUP BY m.grade`,
      [a.farmId, asOf])).rows) eggs[row.grade] = row.eggs;
      return { asOf, products, eggs, ...(costs ? { totalPaisa } : {}) };
    });
  });

  // ── Who owes what on a date ──────────────────────────────
  const owedOn = async (c, farmId, asOf) => {
    const accounts = (await c.query(`SELECT a.account_id AS "accountId",a.kind,a.name,a.phone,SUM(e.amount_paisa)::bigint AS "balancePaisa"
      FROM core_account_entries e JOIN core_documents d ON ${live('d', 'e')}
      JOIN core_accounts a ON a.farm_id=e.farm_id AND a.account_id=e.account_id
      WHERE e.farm_id=$1 AND d.business_date<=$2 GROUP BY a.account_id,a.farm_id HAVING SUM(e.amount_paisa)<>0
      ORDER BY a.kind,lower(a.name),a.account_id`, [farmId, asOf])).rows;
    // The two directions are never netted against each other.
    return { asOf, accounts,
      theyOweUsPaisa: sumOf(accounts.filter(r => r.balancePaisa > 0), 'balancePaisa'),
      weOweThemPaisa: -sumOf(accounts.filter(r => r.balancePaisa < 0), 'balancePaisa') };
  };
  app.get('/api/company/reports/owed', scope, req => {
    need(req, 'accounts.view');
    const asOf = asOfDate(req);
    return read(req, (c, a) => owedOn(c, a.farmId, asOf));
  });

  // ── Daily cash book: cash and every bank together ────────
  const placesBefore = async (c, farmId, date, inclusive) => {
    const sums = (await c.query(`SELECT m.bank_account_id AS "bankAccountId",SUM(m.amount_paisa)::bigint AS n
      FROM core_money_entries m JOIN core_documents d ON ${live('d', 'm')}
      WHERE m.farm_id=$1 AND d.business_date${inclusive ? '<=' : '<'}$2 GROUP BY m.bank_account_id`, [farmId, date])).rows;
    const banks = (await c.query(`SELECT bank_account_id AS "bankAccountId",name FROM core_bank_accounts
      WHERE farm_id=$1 ORDER BY lower(name),bank_account_id`, [farmId])).rows;
    return [{ bankAccountId: null, name: 'Cash' }, ...banks]
      .map(place => ({ ...place, paisa: sums.find(s => s.bankAccountId === place.bankAccountId)?.n ?? 0 }));
  };
  app.get('/api/company/reports/cash-book', scope, req => {
    need(req, 'money.view');
    const { from, to } = range(req);
    return read(req, async (c, a) => {
      const opening = await placesBefore(c, a.farmId, from, false), closing = await placesBefore(c, a.farmId, to, true);
      const entries = (await c.query(`SELECT d.doc_id AS "docId",d.doc_number AS number,d.kind,d.business_date AS date,d.note,
          m.bank_account_id AS "bankAccountId",m.amount_paisa AS "amountPaisa",
          COALESCE((SELECT string_agg(p.name,', ' ORDER BY e.entry_id) FROM core_account_entries e
            JOIN core_accounts p ON p.farm_id=e.farm_id AND p.account_id=e.account_id
            WHERE e.farm_id=d.farm_id AND e.doc_id=d.doc_id),
            (SELECT p.name FROM core_accounts p WHERE p.farm_id=d.farm_id AND p.account_id=d.party_account_id),
            (SELECT k.name FROM core_categories k WHERE k.farm_id=d.farm_id AND k.category_id=d.category_id),'') AS party
        FROM core_money_entries m JOIN core_documents d ON ${live('d', 'm')}
        WHERE m.farm_id=$1 AND d.business_date BETWEEN $2 AND $3
        ORDER BY d.business_date,d.doc_id,m.entry_id LIMIT 2001`, [a.farmId, from, to])).rows;
      if (entries.length > 2000) fail(413, 'Choose a shorter date range.');
      let running = sumOf(opening, 'paisa');
      const days = [];
      for (const entry of entries) {
        let day = days.at(-1);
        if (day?.date !== entry.date) {
          days.push(day = { date: entry.date, openingPaisa: running, inPaisa: 0, outPaisa: 0, movedPaisa: 0, entries: [] });
        }
        // Money moved between the company's own accounts is neither in nor out.
        if (entry.kind === 'transfer') { if (entry.amountPaisa > 0) day.movedPaisa += entry.amountPaisa; }
        else if (entry.amountPaisa > 0) day.inPaisa += entry.amountPaisa;
        else day.outPaisa -= entry.amountPaisa;
        running += entry.amountPaisa;
        day.closingPaisa = running;
        day.entries.push(entry);
      }
      return { from, to, opening, closing, openingPaisa: sumOf(opening, 'paisa'), closingPaisa: sumOf(closing, 'paisa'), days };
    });
  });

  // ── Overview: view only. Each part needs its own permission ─
  app.get('/api/company/overview', scope, req => {
    const can = name => req.coreCan.has(name), today = businessToday();
    return read(req, async (c, a) => {
      const result = { today };
      if (can('money.view')) {
        const places = await placesBefore(c, a.farmId, '9999-12-31', true);
        result.money = { places, totalPaisa: sumOf(places, 'paisa') };
      }
      if (can('accounts.view')) {
        const { theyOweUsPaisa, weOweThemPaisa } = await owedOn(c, a.farmId, '9999-12-31');
        result.owed = { theyOweUsPaisa, weOweThemPaisa };
      }
      if (can('reports.view')) {
        const from = today.slice(0, 8) + '01';
        const { incomePaisa, costPaisa, profitPaisa } = figures(await profitRows(c, a.farmId, { from, to: today }));
        result.month = { from, to: today, incomePaisa, costPaisa, profitPaisa };
      }
      if (can('stock.view')) {
        const stock = (await c.query(`SELECT COUNT(DISTINCT x.product_id)::int AS products,COALESCE(SUM(x.cost),0)::bigint AS cost
          FROM (SELECT l.product_id,SUM(m.quantity_milli) AS quantity,SUM(m.cost_paisa) AS cost
            FROM core_stock_moves m JOIN core_documents d ON ${live('d', 'm')}
            JOIN core_lots l ON l.farm_id=m.farm_id AND l.lot_id=m.lot_id
            WHERE m.farm_id=$1 GROUP BY l.product_id HAVING SUM(m.quantity_milli)<>0) x`, [a.farmId])).rows[0];
        const eggs = (await c.query(`SELECT COALESCE(SUM(m.eggs),0)::bigint AS n FROM core_egg_moves m
          JOIN core_documents d ON ${live('d', 'm')} WHERE m.farm_id=$1`, [a.farmId])).rows[0].n;
        result.stock = { products: stock.products, eggs, ...(can('costs.view') ? { costPaisa: stock.cost } : {}) };
      }
      if (can('farm.view')) {
        const type = a.farm?.business_type;
        const modules = type === 'layer' || type === 'layer_distribution' ? ['layer']
          : type === 'all' || type === 'distribution' ? ['broiler', 'layer'] : ['broiler'];
        const sheet = async (column, key) => (await c.query(`SELECT day_number AS day,total_birds AS "totalBirds",mortality,
            feed_bags_milli AS "feedBagsMilli",avg_weight_milli AS "avgWeightMilli",fcr_manual_milli AS "fcrManualMilli"
          FROM core_health_days WHERE farm_id=$1 AND ${column}=$2 AND is_removed=0 ORDER BY day_number`, [a.farmId, key])).rows;
        if (modules.includes('broiler')) {
          result.flocks = [];
          for (const g of (await c.query(groupsSql.flock, [a.farmId, null])).rows.filter(g => g.status === 'active').slice(0, 50)) {
            const rows = await sheet('flock_id', g.id), totals = sheetTotals(rows);
            result.flocks.push({ id: g.id, name: g.name, farm: g.farm, left: totals.left, deaths: totals.deaths, fcr: latestFcr(rows) });
          }
        }
        if (modules.includes('layer')) {
          result.batches = [];
          for (const g of (await c.query(groupsSql.batch, [a.farmId, null])).rows.filter(g => g.status === 'active').slice(0, 50)) {
            const row = (await c.query(`SELECT (b.initial_birds
                - COALESCE((SELECT SUM(o.hens_sold) FROM core_group_openings o WHERE o.farm_id=b.farm_id AND o.batch_id=b.batch_id AND o.voided_at IS NULL),0)
                - COALESCE((SELECT SUM(h.mortality) FROM core_health_days h WHERE h.farm_id=b.farm_id AND h.batch_id=b.batch_id AND h.is_removed=0),0)
                - COALESCE((SELECT SUM(s.hens) FROM core_sale_lines s JOIN core_documents d ON ${live('d', 's')}
                    WHERE d.farm_id=b.farm_id AND d.batch_id=b.batch_id AND s.item='hen'),0))::bigint AS "hensLeft",
                (SELECT COALESCE(SUM(m.eggs),0)::bigint FROM core_egg_moves m JOIN core_documents d ON ${live('d', 'm')}
                  WHERE m.farm_id=b.farm_id AND m.batch_id=b.batch_id AND d.kind='egg_collection' AND d.business_date=$3) AS "eggsToday"
              FROM batches b WHERE b.farm_id=$1 AND b.batch_id=$2`, [a.farmId, g.id, today])).rows[0];
            result.batches.push({ id: g.id, name: g.name, farm: g.farm, ...row });
          }
        }
      }
      return { overview: result };
    });
  });
}
