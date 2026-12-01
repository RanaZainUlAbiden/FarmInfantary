/**
 * /api/company stock actions. SECURITY CRITICAL.
 *
 * Quantities and money are separate permissions: without `costs.view` a response
 * carries no cost, rate, price or total.
 */
import { parseStockDocument, parseProduct } from './stock-documents.js';
import { postDocument, voidDocument, history } from './ledger.js';
import { lotBalances } from './stock.js';
import { domainOf } from './domain.js';
import { inUnits, EGG_GRADES } from './quantity.js';
import { fail, fields, id, text } from './values.js';

const PAGE = 100;
const liveDoc = 'd.farm_id=m.farm_id AND d.doc_id=m.doc_id AND d.voided_at IS NULL';

export function registerStockRoutes(app, { scope, need, needAny, read, write }) {
  const money = (req, values) => req.coreCan.has('costs.view') ? values : {};

  // ── Products and units ───────────────────────────────────
  const productRows = async (c, farmId, productId = null) => (await c.query(`SELECT p.product_id AS "productId",p.name,p.category,
      p.base_unit AS "baseUnit",p.is_active=1 AS active,p.version,
      (SELECT json_agg(json_build_object('name',u.name,'sizeMilli',u.size_milli,'salePricePaisa',u.sale_price_paisa,
        'stockUnit',u.is_stock_unit=1) ORDER BY u.size_milli,u.unit_row_id)
       FROM core_product_units u WHERE u.farm_id=p.farm_id AND u.product_id=p.product_id AND u.is_active=1) AS units
    FROM core_products p WHERE p.farm_id=$1 AND ($2::bigint IS NULL OR p.product_id=$2)
    ORDER BY lower(p.name),p.product_id`, [farmId, productId])).rows;
  const visibleProducts = (req, rows) => {
    if (req.coreCan.has('costs.view') || req.coreCan.has('stock.manage')) return rows;
    for (const row of rows) for (const unit of row.units) delete unit.salePricePaisa;
    return rows;
  };

  app.get('/api/company/products', scope, req => {
    needAny(req, 'stock.view', 'stock.manage', 'stock.purchase', 'stock.issue', 'stock.opening');
    return read(req, async (c, a) => ({ products: visibleProducts(req, await productRows(c, a.farmId)) }));
  });

  async function saveUnits(c, farmId, productId, units) {
    // Old rows are switched off, never removed; saved entries keep their own copy.
    await c.query('UPDATE core_product_units SET is_stock_unit=0,is_active=0 WHERE farm_id=$1 AND product_id=$2', [farmId, productId]);
    for (const u of units) {
      const values = [farmId, productId, u.name, u.sizeMilli, u.salePricePaisa, Number(u.stockUnit)];
      const updated = await c.query(`UPDATE core_product_units SET name=$3,size_milli=$4,sale_price_paisa=$5,is_stock_unit=$6,is_active=1
        WHERE farm_id=$1 AND product_id=$2 AND lower(btrim(name))=lower($3)`, values);
      if (!updated.rowCount) {
        await c.query(`INSERT INTO core_product_units(farm_id,product_id,name,size_milli,sale_price_paisa,is_stock_unit)
          VALUES($1,$2,$3,$4,$5,$6)`, values);
      }
    }
  }
  app.post('/api/company/products', scope, req => write(req, ['stock.manage'], async (c, a) => {
    const v = parseProduct(req.body);
    const productId = (await c.query(`INSERT INTO core_products(farm_id,name,category,base_unit,created_by)
      VALUES($1,$2,$3,$4,$5) RETURNING product_id`, [a.farmId, v.name, v.category, v.baseUnit, a.userId])).rows[0].product_id;
    await saveUnits(c, a.farmId, productId, v.units);
    await history(c, a, 'product.created', productId, v);
    return { productId };
  }));
  app.put('/api/company/products/:id', scope, req => write(req, ['stock.manage'], async (c, a) => {
    const key = id(req.params.id, 'product');
    const [old] = await productRows(c, a.farmId, key);
    if (!old) fail(404, 'Product not found.');
    const v = parseProduct(req.body, { editing: true, baseUnit: old.baseUnit });
    if (typeof req.body.active !== 'boolean') fail(400, 'Choose a valid status.');
    if (old.version !== id(req.body.version, 'version')) fail(409, 'This product changed. Reload before saving.');
    if (!req.body.active && (await lotBalances(c, a.farmId, key)).some(l => l.quantityMilli)) {
      fail(409, 'This product still has stock.');
    }
    await c.query(`UPDATE core_products SET name=$3,category=$4,is_active=$5,version=version+1 WHERE farm_id=$1 AND product_id=$2`,
      [a.farmId, key, v.name, v.category, Number(req.body.active)]);
    await saveUnits(c, a.farmId, key, v.units);
    await history(c, a, 'product.updated', key, { before: old, after: { ...v, active: req.body.active } });
    return { productId: key, version: old.version + 1 };
  }));

  // ── Stock documents ──────────────────────────────────────
  app.post('/api/company/stock/documents', scope, req => {
    const { spec, needs, payment } = parseStockDocument(req.body);
    return write(req, needs, async (c, a) => {
      const showAmounts = req.coreCan.has('money.view');
      const result = await postDocument(c, a, spec, { showAmounts });
      if (!payment) return result;
      // Same transaction: if the payment cannot be made, the purchase is not saved.
      const paid = await postDocument(c, a, { kind: 'payment', date: spec.date, amount: payment.amount,
        requestId: payment.requestId, accountId: spec.accountId, from: payment.from, settlesDocId: result.docId, note: '' },
      { showAmounts });
      return { ...result, paymentDocId: paid.docId };
    });
  });
  app.post('/api/company/stock/documents/:id/void', scope, req => write(req, ['stock.void'], async (c, a) => {
    const b = fields(req.body, ['reason']), key = id(req.params.id, 'document');
    const reason = text(b.reason, { max: 500, required: true, label: 'reason' });
    const old = (await c.query('SELECT doc_id,kind,voided_by,void_reason FROM core_documents WHERE farm_id=$1 AND doc_id=$2',
      [a.farmId, key])).rows[0];
    if (old?.voided_by === a.userId && old.void_reason === reason && await domainOf(c, a.farmId, old) === 'stock') {
      return { docId: key, replayed: true };
    }
    await voidDocument(c, a, key, reason, { showAmounts: req.coreCan.has('money.view'), domain: 'stock' });
    return { docId: key, replayed: false };
  }));

  /** One entry exactly as it was typed, for editing, returns and printed bills. */
  app.get('/api/company/stock/documents/:id', scope, req => {
    need(req, 'stock.view');
    const key = id(req.params.id, 'document');
    return read(req, async (c, a) => {
      const doc = (await c.query(`SELECT d.doc_id AS "docId",d.doc_number AS number,d.kind,d.business_date AS date,d.note,d.unit_id AS "unitId",
          d.flock_id AS "flockId",d.batch_id AS "batchId",d.party_account_id AS "accountId",p.name AS "accountName",
          d.amount_paisa AS "amountPaisa",d.voided_at AS "voidedAt",d.void_reason AS "voidReason",d.replaces_doc_id AS "replacesDocId"
        FROM core_documents d LEFT JOIN core_accounts p ON p.farm_id=d.farm_id AND p.account_id=d.party_account_id
        WHERE d.farm_id=$1 AND d.doc_id=$2 AND (EXISTS(SELECT 1 FROM core_stock_lines s WHERE s.farm_id=d.farm_id AND s.doc_id=d.doc_id)
          OR EXISTS(SELECT 1 FROM core_egg_moves e WHERE e.farm_id=d.farm_id AND e.doc_id=d.doc_id))`, [a.farmId, key])).rows[0];
      if (!doc) fail(404, 'Stock entry not found.');
      const lines = (await c.query(`SELECT s.line_id AS "lineId",s.line_no AS "lineNo",s.product_id AS "productId",p.name AS product,
          p.base_unit AS "baseUnit",s.entered_quantity AS quantity,s.unit_name AS unit,s.unit_size_milli AS "unitSizeMilli",
          s.quantity_milli AS "quantityMilli",s.rate_paisa AS "ratePaisa",s.amount_paisa AS "amountPaisa",s.source_line_id AS "sourceLineId"
        FROM core_stock_lines s JOIN core_products p ON p.farm_id=s.farm_id AND p.product_id=s.product_id
        WHERE s.farm_id=$1 AND s.doc_id=$2 ORDER BY s.line_no`, [a.farmId, key])).rows;
      const eggs = (await c.query(`SELECT batch_id AS "batchId",grade,cartons,trays,loose,eggs_per_carton AS "eggsPerCarton",eggs
        FROM core_egg_moves WHERE farm_id=$1 AND doc_id=$2 ORDER BY egg_move_id`, [a.farmId, key])).rows;
      if (!req.coreCan.has('costs.view')) {
        delete doc.amountPaisa;
        for (const line of lines) { delete line.amountPaisa; delete line.ratePaisa; }
        if (!req.coreCan.has('stock.purchase')) { delete doc.accountId; delete doc.accountName; }
      }
      return { document: doc, lines, eggs };
    });
  });

  app.get('/api/company/stock/documents', scope, req => {
    need(req, 'stock.view');
    const before = req.query.before === undefined ? null : id(req.query.before, 'page');
    return read(req, async (c, a) => {
      const rows = (await c.query(`SELECT d.doc_id AS "docId",d.doc_number AS number,d.kind,d.business_date AS date,d.note,d.unit_id AS "unitId",
          d.flock_id AS "flockId",d.batch_id AS "batchId",d.amount_paisa AS "amountPaisa",d.voided_at IS NOT NULL AS voided
        FROM core_documents d WHERE d.farm_id=$1 AND ($2::bigint IS NULL OR d.doc_id<$2)
         AND (EXISTS(SELECT 1 FROM core_stock_lines s WHERE s.farm_id=d.farm_id AND s.doc_id=d.doc_id)
           OR EXISTS(SELECT 1 FROM core_egg_moves e WHERE e.farm_id=d.farm_id AND e.doc_id=d.doc_id))
        ORDER BY d.doc_id DESC LIMIT ${PAGE + 1}`, [a.farmId, before])).rows;
      if (!req.coreCan.has('costs.view')) for (const row of rows) delete row.amountPaisa;
      return { documents: rows.slice(0, PAGE), more: rows.length > PAGE };
    });
  });

  // ── What is on hand, calculated from the movements ────────
  app.get('/api/company/stock', scope, req => {
    need(req, 'stock.view');
    return read(req, async (c, a) => {
      const stock = [];
      for (const product of await productRows(c, a.farmId)) {
        const lots = (await lotBalances(c, a.farmId, product.productId)).filter(l => l.quantityMilli);
        const quantityMilli = lots.reduce((sum, l) => sum + l.quantityMilli, 0);
        const unit = product.units.find(u => u.stockUnit);
        stock.push({
          productId: product.productId, name: product.name, baseUnit: product.baseUnit, active: product.active,
          quantityMilli, stockUnit: { name: unit.name, sizeMilli: unit.sizeMilli }, ...inUnits(quantityMilli, unit.sizeMilli),
          ...money(req, { costPaisa: lots.reduce((sum, l) => sum + l.costPaisa, 0) }),
          lots: lots.map(l => ({ lotId: l.lotId, docId: l.docId, receivedDate: l.receivedDate, batchCode: l.batchCode,
            expiryDate: l.expiryDate, quantityMilli: l.quantityMilli, ...money(req, { costPaisa: l.costPaisa }) })),
        });
      }
      return { stock };
    });
  });

  /** Every movement of one product, each traceable to its lot and document. */
  app.get('/api/company/stock/products/:id/movements', scope, req => {
    need(req, 'stock.view');
    const key = id(req.params.id, 'product');
    const before = req.query.before === undefined ? null : id(req.query.before, 'page');
    return read(req, async (c, a) => {
      const rows = (await c.query(`SELECT m.move_id AS "moveId",d.doc_id AS "docId",d.kind,d.business_date AS date,m.lot_id AS "lotId",
          l.doc_id AS "lotSourceDocId",m.quantity_milli AS "quantityMilli",m.cost_paisa AS "costPaisa",
          d.unit_id AS "unitId",d.flock_id AS "flockId",d.batch_id AS "batchId"
        FROM core_stock_moves m JOIN core_documents d ON ${liveDoc}
        JOIN core_lots l ON l.farm_id=m.farm_id AND l.lot_id=m.lot_id
        WHERE m.farm_id=$1 AND l.product_id=$2 AND ($3::bigint IS NULL OR m.move_id<$3)
        ORDER BY m.move_id DESC LIMIT ${PAGE + 1}`, [a.farmId, key, before])).rows;
      if (!req.coreCan.has('costs.view')) for (const row of rows) delete row.costPaisa;
      return { movements: rows.slice(0, PAGE), more: rows.length > PAGE };
    });
  });

  /** What a flock or batch has been charged for stock: issues less returns. */
  app.get('/api/company/stock/farm-costs', scope, req => {
    need(req, 'stock.view'); need(req, 'costs.view');
    const flockId = req.query.flockId === undefined ? null : id(req.query.flockId, 'flock');
    const batchId = req.query.batchId === undefined ? null : id(req.query.batchId, 'batch');
    if ((flockId === null) === (batchId === null)) fail(400, 'Choose a flock or a batch.');
    return read(req, async (c, a) => {
      const products = (await c.query(`SELECT p.product_id AS "productId",p.name,p.category,p.base_unit AS "baseUnit",
          (-SUM(m.quantity_milli))::bigint AS "quantityMilli",(-SUM(m.cost_paisa))::bigint AS "costPaisa"
        FROM core_stock_moves m JOIN core_documents d ON ${liveDoc}
        JOIN core_stock_lines s ON s.farm_id=m.farm_id AND s.line_id=m.line_id
        JOIN core_products p ON p.farm_id=s.farm_id AND p.product_id=s.product_id
        WHERE m.farm_id=$1 AND d.kind IN ('farm_issue','farm_return')
          AND ($2::bigint IS NULL OR d.flock_id=$2) AND ($3::bigint IS NULL OR d.batch_id=$3)
        GROUP BY p.product_id,p.farm_id ORDER BY lower(p.name)`, [a.farmId, flockId, batchId])).rows;
      return { products, totalPaisa: products.reduce((sum, p) => sum + p.costPaisa, 0) };
    });
  });

  /** Central egg stock by batch and type. Egg cost is not agreed, so it is shown as missing. */
  app.get('/api/company/eggs', scope, req => {
    need(req, 'stock.view');
    return read(req, async (c, a) => {
      const batches = (await c.query(`SELECT m.batch_id AS "batchId",b.batch_name AS "batchName",m.grade,SUM(m.eggs)::bigint AS eggs
        FROM core_egg_moves m JOIN core_documents d ON ${liveDoc}
        JOIN batches b ON b.farm_id=m.farm_id AND b.batch_id=m.batch_id
        WHERE m.farm_id=$1 GROUP BY m.batch_id,b.batch_name,m.grade HAVING SUM(m.eggs)<>0
        ORDER BY m.batch_id,m.grade`, [a.farmId])).rows;
      const totals = Object.fromEntries(EGG_GRADES.map(g => [g, 0]));
      for (const row of batches) totals[row.grade] += row.eggs;
      return { totals, batches, costPaisa: null, costMissing: true };
    });
  });
}
