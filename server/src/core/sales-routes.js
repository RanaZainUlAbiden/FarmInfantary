/**
 * /api/company sales actions, the lists the screens need, and account links.
 * SECURITY CRITICAL.
 */
import { parseSale } from './sales-documents.js';
import { postDocument, voidDocument, history } from './ledger.js';
import { domainOf, SALE_KINDS } from './domain.js';
import { hensAlive } from './sales.js';
import { fail, fields, id, optionalId, text } from './values.js';

const PAGE = 50;

export function registerSalesRoutes(app, { scope, need, read, write }) {
  app.post('/api/company/sales', scope, req => {
    const { spec, needs, receipt } = parseSale(req.body);
    return write(req, needs, async (c, a) => {
      const showAmounts = req.coreCan.has('money.view');
      const result = await postDocument(c, a, spec, { showAmounts });
      if (!receipt) return result;
      const received = await postDocument(c, a, { kind: 'receipt', date: spec.date, amount: receipt.amount,
        requestId: receipt.requestId, accountId: spec.accountId, to: receipt.to, settlesDocId: result.docId, note: '' },
      { showAmounts });
      return { ...result, receiptDocId: received.docId };
    });
  });
  app.post('/api/company/sales/:id/void', scope, req => write(req, ['sales.void'], async (c, a) => {
    const b = fields(req.body, ['reason']), key = id(req.params.id, 'document');
    const reason = text(b.reason, { max: 500, required: true, label: 'reason' });
    const old = (await c.query('SELECT doc_id,kind,voided_by,void_reason FROM core_documents WHERE farm_id=$1 AND doc_id=$2',
      [a.farmId, key])).rows[0];
    if (old?.voided_by === a.userId && old.void_reason === reason && await domainOf(c, a.farmId, old) === 'sales') {
      return { docId: key, replayed: true };
    }
    await voidDocument(c, a, key, reason, { showAmounts: req.coreCan.has('money.view'), domain: 'sales' });
    return { docId: key, replayed: false };
  }));

  // A 'sale' without goods or sale lines is a bare ledger bill, not shown here.
  const isSale = `d.kind=ANY($2) AND (d.kind<>'sale' OR EXISTS(SELECT 1 FROM core_stock_lines s WHERE s.farm_id=d.farm_id AND s.doc_id=d.doc_id))`;
  app.get('/api/company/sales', scope, req => {
    need(req, 'sales.view');
    const kind = req.query.kind ?? null;
    if (kind !== null && !SALE_KINDS.includes(kind)) fail(400, 'Choose a valid sale type.');
    const before = req.query.before === undefined ? null : id(req.query.before, 'page');
    return read(req, async (c, a) => {
      const rows = (await c.query(`SELECT d.doc_id AS "docId",d.kind,d.doc_number AS number,d.business_date AS date,d.note,
          d.amount_paisa AS "amountPaisa",d.party_account_id AS "accountId",p.name AS "accountName",
          d.voided_at IS NOT NULL AS voided,d.void_reason AS "voidReason"
        FROM core_documents d LEFT JOIN core_accounts p ON p.farm_id=d.farm_id AND p.account_id=d.party_account_id
        WHERE d.farm_id=$1 AND ${isSale} AND ($3::text IS NULL OR d.kind=$3) AND ($4::bigint IS NULL OR d.doc_id<$4)
        ORDER BY d.doc_id DESC LIMIT ${PAGE + 1}`, [a.farmId, SALE_KINDS, kind, before])).rows;
      return { sales: rows.slice(0, PAGE), more: rows.length > PAGE };
    });
  });

  /** One sale as entered, for the printed bill and for returns. */
  app.get('/api/company/sales/:id', scope, req => {
    need(req, 'sales.view');
    const key = id(req.params.id, 'document');
    return read(req, async (c, a) => {
      const sale = (await c.query(`SELECT d.doc_id AS "docId",d.kind,d.doc_number AS number,d.business_date AS date,d.note,d.details,
          d.amount_paisa AS "amountPaisa",d.party_account_id AS "accountId",p.name AS "accountName",p.phone AS "accountPhone",
          d.unit_id AS "unitId",u.unit_name AS "unitName",d.flock_id AS "flockId",f.flock_name AS "flockName",
          d.batch_id AS "batchId",b.batch_name AS "batchName",d.voided_at AS "voidedAt",d.void_reason AS "voidReason"
        FROM core_documents d
        LEFT JOIN core_accounts p ON p.farm_id=d.farm_id AND p.account_id=d.party_account_id
        LEFT JOIN farm_units u ON u.farm_id=d.farm_id AND u.unit_id=d.unit_id
        LEFT JOIN flocks f ON f.farm_id=d.farm_id AND f.flock_id=d.flock_id
        LEFT JOIN batches b ON b.farm_id=d.farm_id AND b.batch_id=d.batch_id
        WHERE d.farm_id=$1 AND d.doc_id=$3 AND ${isSale}`, [a.farmId, SALE_KINDS, key])).rows[0];
      if (!sale) fail(404, 'Sale not found.');
      const goods = (await c.query(`SELECT s.line_id AS "lineId",p.name AS product,s.entered_quantity AS quantity,s.unit_name AS unit,
          s.unit_size_milli AS "unitSizeMilli",s.quantity_milli AS "quantityMilli",s.rate_paisa AS "ratePaisa",
          s.sale_paisa AS "amountPaisa",s.amount_paisa AS "costPaisa"
        FROM core_stock_lines s JOIN core_products p ON p.farm_id=s.farm_id AND p.product_id=s.product_id
        WHERE s.farm_id=$1 AND s.doc_id=$2 ORDER BY s.line_no`, [a.farmId, key])).rows;
      if (!req.coreCan.has('costs.view')) for (const line of goods) delete line.costPaisa;
      const items = (await c.query(`SELECT item,grade,price_basis AS basis,quantity,eggs_per_carton AS "eggsPerCarton",eggs,hens,
          empty_weight AS "emptyWeight",loaded_weight AS "loadedWeight",net_weight AS "netWeight",rate_paisa AS "ratePaisa",
          amount_paisa AS "amountPaisa" FROM core_sale_lines WHERE farm_id=$1 AND doc_id=$2 ORDER BY line_no`, [a.farmId, key])).rows;
      const received = (await c.query(`SELECT COALESCE(SUM(x.amount_paisa),0)::bigint AS paid
        FROM core_allocations x JOIN core_account_entries e ON e.farm_id=x.farm_id AND e.entry_id=x.debit_entry_id
        WHERE e.farm_id=$1 AND e.doc_id=$2`, [a.farmId, key])).rows[0].paid;
      return { sale, goods, items, settledPaisa: sale.amountPaisa > 0 && sale.kind !== 'sales_return' ? received : null };
    });
  });

  /**
   * Names to fill the forms' pick lists. No balance or cost is included. Account
   * names go only to people who record or see money, purchases or sales.
   */
  app.get('/api/company/lookups', scope, req => {
    const can = (...names) => names.some(n => req.coreCan.has(n));
    const otherMoney = ['expenses.manage', 'income.manage', 'wages.record', 'assets.manage', 'personal.manage'];
    if (!req.coreCan.size) fail(403, 'You do not have permission for this.');
    return read(req, async (c, a) => {
      const accounts = can('accounts.view', 'accounts.manage', 'money.receive', 'money.pay', 'money.opening', 'sales.create',
        'sales.view', 'stock.purchase', 'expenses.manage', 'income.manage', 'wages.record', 'assets.manage')
        ? (await c.query(`SELECT account_id AS "accountId",kind,name FROM core_accounts WHERE farm_id=$1 AND is_active=1
            ORDER BY lower(name),account_id`, [a.farmId])).rows : [];
      const bankAccounts = can('money.view', 'money.receive', 'money.pay', 'money.transfer', 'money.opening', 'banks.manage')
        ? (await c.query(`SELECT bank_account_id AS "bankAccountId",name FROM core_bank_accounts WHERE farm_id=$1 AND is_active=1
            ORDER BY lower(name),bank_account_id`, [a.farmId])).rows : [];
      const farms = (await c.query('SELECT unit_id AS "unitId",unit_name AS name,module_type AS module FROM farm_units WHERE farm_id=$1 ORDER BY lower(unit_name),unit_id', [a.farmId])).rows;
      const flocks = (await c.query(`SELECT flock_id AS "flockId",unit_id AS "unitId",flock_name AS name,status FROM flocks
        WHERE farm_id=$1 ORDER BY flock_id DESC`, [a.farmId])).rows;
      const batches = (await c.query(`SELECT batch_id AS "batchId",unit_id AS "unitId",batch_name AS name,status FROM batches
        WHERE farm_id=$1 ORDER BY batch_id DESC`, [a.farmId])).rows;
      const prices = can('sales.create', 'stock.manage', 'costs.view');
      const products = can('stock.view', 'stock.manage', 'stock.purchase', 'stock.issue', 'stock.opening', 'sales.create')
        ? (await c.query(`SELECT p.product_id AS "productId",p.name,p.base_unit AS "baseUnit",p.category,
            (SELECT json_agg(json_build_object('name',u.name,'sizeMilli',u.size_milli,'stockUnit',u.is_stock_unit=1,
              'salePricePaisa',CASE WHEN $2 THEN u.sale_price_paisa END) ORDER BY u.size_milli,u.unit_row_id)
             FROM core_product_units u WHERE u.farm_id=p.farm_id AND u.product_id=p.product_id AND u.is_active=1) AS units
          FROM core_products p WHERE p.farm_id=$1 AND p.is_active=1 ORDER BY lower(p.name),p.product_id`, [a.farmId, prices])).rows : [];
      // A category list goes only to those who record that kind of entry.
      const types = [can('expenses.manage') && 'expense', can('income.manage') && 'income', can('personal.manage') && 'personal'].filter(Boolean);
      const categories = can(...otherMoney) ? (await c.query(`SELECT category_id AS "categoryId",type,name FROM core_categories
        WHERE farm_id=$1 AND is_active=1 AND type=ANY($2) ORDER BY lower(name),category_id`, [a.farmId, types])).rows : [];
      return { accounts, bankAccounts, farms, flocks, batches, products, categories };
    });
  });

  app.get('/api/company/hens-alive', scope, req => {
    need(req, 'sales.create');
    const batchId = id(req.query.batchId, 'batch');
    return read(req, async (c, a) => ({ alive: (await hensAlive(c, a.farmId, batchId)).alive }));
  });

  // ── A broker who is also a customer ───────────────────────
  app.put('/api/company/accounts/:id/link', scope, req => write(req, ['accounts.manage'], async (c, a) => {
    const key = id(req.params.id, 'account');
    const otherId = optionalId(fields(req.body, ['otherId']).otherId, 'account');
    const find = async accountId => (await c.query(`SELECT account_id,kind,linked_account_id FROM core_accounts
      WHERE farm_id=$1 AND account_id=$2`, [a.farmId, accountId])).rows[0] ?? fail(404, 'Account not found.');
    const set = (accountId, value) => c.query(`UPDATE core_accounts SET linked_account_id=$3,version=version+1
      WHERE farm_id=$1 AND account_id=$2`, [a.farmId, accountId, value]);
    const account = await find(key);
    if (account.linked_account_id === otherId) return { accountId: key, linkedAccountId: otherId };
    if (otherId !== null) {
      const other = await find(otherId);
      if ([account.kind, other.kind].sort().join() !== 'broker,customer') fail(400, 'Link a broker to a customer.');
      if (account.linked_account_id || other.linked_account_id) fail(409, 'Remove the existing link first.');
      await set(otherId, key);
    } else await set(account.linked_account_id, null);
    await set(key, otherId);
    await history(c, a, 'account.linked', key, { linkedAccountId: otherId, previous: account.linked_account_id });
    return { accountId: key, linkedAccountId: otherId };
  }));
}
