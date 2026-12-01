/**
 * /api/company opening figures. SECURITY AND MONEY CRITICAL.
 *
 * Two things: the figures of flocks and batches already running when the business
 * switches (reports only, never money), and one sheet of every opening figure to
 * check and agree before launch.
 */
import { createHash } from 'node:crypto';
import { history } from './ledger.js';
import { EGG_GRADES } from './quantity.js';
import { fail, fields, id, text, businessDate, businessToday, requestId, MAX_PAISA } from './values.js';

/** [input name, column]. Costs first, then income. */
export const OPENING_AMOUNTS = Object.freeze([
  ['chicksCost', 'chicks_cost'], ['feedCost', 'feed_cost'], ['medicineCost', 'medicine_cost'], ['vaccineCost', 'vaccine_cost'],
  ['otherStockCost', 'other_stock_cost'], ['expenses', 'expenses'], ['wages', 'wages'],
  ['birdSales', 'bird_sales'], ['eggSales', 'egg_sales'], ['henSales', 'hen_sales'], ['otherIncome', 'other_income'],
]);
/** Entry kinds that are a flock's or batch's cost or income. */
const PROFIT_KINDS = ['expense', 'wage', 'other_income', 'bird_sale', 'hen_sale', 'farm_issue', 'farm_return'];

/**
 * An entry dated before a group's start would count the same cost or income
 * twice. Called inside the saving transaction, for the tags and the egg batches.
 */
export async function checkAfterOpening(c, farmId, kind, date, { flockId = null, batchId = null } = {}, eggBatchIds = []) {
  const batches = kind === 'egg_sale' ? eggBatchIds : PROFIT_KINDS.includes(kind) && batchId ? [batchId] : [];
  const flock = PROFIT_KINDS.includes(kind) ? flockId : null;
  if (!flock && !batches.length) return;
  const row = (await c.query(`SELECT start_date FROM core_group_openings WHERE farm_id=$1 AND voided_at IS NULL AND start_date>$2
    AND (flock_id=$3 OR batch_id=ANY($4)) ORDER BY start_date DESC LIMIT 1`, [farmId, date, flock, batches])).rows[0];
  if (row) {
    fail(409, `This flock or batch has opening figures up to ${row.start_date}. An earlier entry would be counted twice.`);
  }
}

const amount = value => {
  if (value === undefined || value === null) return 0;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_PAISA) fail(400, 'Check the opening amounts.');
  return value;
};

const openingColumns = `o.opening_id AS "openingId",o.flock_id AS "flockId",o.batch_id AS "batchId",o.start_date AS "startDate",
  o.hens_sold AS "hensSold",o.note,COALESCE(f.flock_name,b.batch_name) AS name,
  ${OPENING_AMOUNTS.map(([name, column]) => `o.${column} AS "${name}"`).join(',')}`;
const openings = async (c, farmId) => (await c.query(`SELECT ${openingColumns} FROM core_group_openings o
  LEFT JOIN flocks f ON f.farm_id=o.farm_id AND f.flock_id=o.flock_id
  LEFT JOIN batches b ON b.farm_id=o.farm_id AND b.batch_id=o.batch_id
  WHERE o.farm_id=$1 AND o.voided_at IS NULL ORDER BY o.flock_id NULLS LAST,o.batch_id`, [farmId])).rows;
const runningGroups = async (c, farmId) => (await c.query(`SELECT 'flock' AS type,flock_id AS id,flock_name AS name,start_date AS "startDate"
    FROM flocks WHERE farm_id=$1 AND status='active'
  UNION ALL SELECT 'batch',batch_id,batch_name,start_date FROM batches WHERE farm_id=$1 AND status='active'
  ORDER BY 1 DESC,2`, [farmId])).rows;

export function registerOpeningRoutes(app, { scope, need, read, write }) {
  app.get('/api/company/openings/groups', scope, req => {
    need(req, 'money.opening');
    return read(req, async (c, a) => ({ openings: await openings(c, a.farmId), groups: await runningGroups(c, a.farmId) }));
  });

  app.post('/api/company/openings/groups', scope, req => {
    const b = fields(req.body, ['flockId', 'batchId', 'startDate', 'hensSold', 'note', 'requestId', ...OPENING_AMOUNTS.map(x => x[0])]);
    const given = value => value !== undefined && value !== null;
    if (given(b.flockId) === given(b.batchId)) fail(400, 'Choose a flock or a batch.');
    const type = given(b.flockId) ? 'flock' : 'batch', key = id(b[type + 'Id'], type);
    const values = Object.fromEntries(OPENING_AMOUNTS.map(([name]) => [name, amount(b[name])]));
    const hensSold = b.hensSold ?? 0;
    if (!Number.isSafeInteger(hensSold) || hensSold < 0 || hensSold > 10_000_000) fail(400, 'Enter the hens sold as a whole number.');
    if (type === 'flock' && (values.eggSales || values.henSales || hensSold)) fail(400, 'A flock has no egg or hen sales.');
    if (type === 'batch' && values.birdSales) fail(400, 'A batch has no bird sales.');
    if (!hensSold && !Object.values(values).some(Boolean)) fail(400, 'Enter at least one opening figure.');
    const startDate = businessDate(b.startDate);
    if (startDate > businessToday()) fail(400, 'The date cannot be after today in Pakistan.');
    const note = text(b.note, { max: 500, label: 'note' }), save = requestId(b.requestId);
    const hash = createHash('sha256').update(JSON.stringify({ type, key, values, hensSold, startDate, note })).digest('hex');
    return write(req, ['money.opening'], async (c, a) => {
      const old = (await c.query('SELECT opening_id,request_hash FROM core_group_openings WHERE farm_id=$1 AND request_id=$2',
        [a.farmId, save])).rows[0];
      if (old) {
        if (old.request_hash !== hash) fail(409, 'This save identifier was already used for something else. Reload and check.');
        return { openingId: old.opening_id, replayed: true };
      }
      const group = (await c.query(type === 'flock'
        ? 'SELECT start_date,status,0 AS initial_birds FROM flocks WHERE farm_id=$1 AND flock_id=$2'
        : 'SELECT start_date,status,initial_birds FROM batches WHERE farm_id=$1 AND batch_id=$2', [a.farmId, key])).rows[0];
      if (!group) fail(404, type === 'flock' ? 'Flock not found.' : 'Batch not found.');
      if (group.status !== 'active') fail(409, 'Opening figures are for flocks and batches that are still open.');
      if (startDate < group.start_date) fail(400, `The date is before this ${type} started.`);
      if ((await c.query(`SELECT 1 FROM core_group_openings WHERE farm_id=$1 AND ${type}_id=$2 AND voided_at IS NULL`, [a.farmId, key])).rowCount) {
        fail(409, `This ${type} already has opening figures. Void them to enter them again.`);
      }
      const early = await c.query(`SELECT 1 FROM core_documents d WHERE d.farm_id=$1 AND d.voided_at IS NULL AND d.business_date<$3
        AND ((d.${type}_id=$2 AND d.kind=ANY($4)) OR ($5 AND d.kind='egg_sale' AND EXISTS(SELECT 1 FROM core_egg_moves m
          WHERE m.farm_id=d.farm_id AND m.doc_id=d.doc_id AND m.batch_id=$2))) LIMIT 1`,
      [a.farmId, key, startDate, PROFIT_KINDS, type === 'batch']);
      if (early.rowCount) fail(409, 'There are entries dated before that day. They would be counted twice.');
      const columns = OPENING_AMOUNTS.map(x => x[1]);
      const openingId = (await c.query(`INSERT INTO core_group_openings(farm_id,${type}_id,start_date,hens_sold,note,request_id,request_hash,
          created_by,${columns.join(',')}) VALUES($1,$2,$3,$4,$5,$6,$7,$8,${columns.map((_, i) => '$' + (i + 9)).join(',')}) RETURNING opening_id`,
      [a.farmId, key, startDate, hensSold, note, save, hash, a.userId, ...OPENING_AMOUNTS.map(x => values[x[0]])])).rows[0].opening_id;
      if (type === 'batch') {
        const left = (await c.query(`SELECT (b.initial_birds - $3
            - COALESCE((SELECT SUM(h.mortality) FROM core_health_days h WHERE h.farm_id=b.farm_id AND h.batch_id=b.batch_id AND h.is_removed=0),0)
            - COALESCE((SELECT SUM(s.hens) FROM core_sale_lines s JOIN core_documents d ON d.farm_id=s.farm_id AND d.doc_id=s.doc_id AND d.voided_at IS NULL
                WHERE d.farm_id=b.farm_id AND d.batch_id=b.batch_id AND s.item='hen'),0))::bigint AS n
          FROM batches b WHERE b.farm_id=$1 AND b.batch_id=$2`, [a.farmId, key, hensSold])).rows[0].n;
        if (left < 0) fail(409, 'Deaths and hens sold would be more than the birds placed in this batch.');
      }
      await history(c, a, 'opening.saved', openingId, { type, id: key, startDate, hensSold, ...values });
      return { openingId, replayed: false };
    });
  });

  app.post('/api/company/openings/groups/:id/void', scope, req => {
    const key = id(req.params.id, 'opening record');
    const reason = text(fields(req.body, ['reason']).reason, { max: 500, required: true, label: 'reason' });
    return write(req, ['money.opening', 'money.void'], async (c, a) => {
      const old = (await c.query('SELECT voided_by,void_reason FROM core_group_openings WHERE farm_id=$1 AND opening_id=$2',
        [a.farmId, key])).rows[0];
      if (!old) fail(404, 'Opening record not found.');
      if (old.voided_by === a.userId && old.void_reason === reason) return { openingId: key, replayed: true };
      if (old.voided_by !== null) fail(409, 'These opening figures are already void.');
      await c.query('UPDATE core_group_openings SET voided_at=now(),voided_by=$3,void_reason=$4 WHERE farm_id=$1 AND opening_id=$2',
        [a.farmId, key, a.userId, reason]);
      await history(c, a, 'opening.voided', key, {}, reason);
      return { openingId: key, replayed: false };
    });
  });

  /** Every opening figure in the books, and what has none, to check and agree. */
  app.get('/api/company/openings/sheet', scope, req => {
    for (const name of ['reports.view', 'accounts.view', 'money.view', 'costs.view']) need(req, name);
    return read(req, async (c, a) => {
      const live = 'd.farm_id=$1 AND d.voided_at IS NULL';
      const joined = (table, alias) => `core_documents d JOIN ${table} ${alias} ON ${alias}.farm_id=d.farm_id AND ${alias}.doc_id=d.doc_id`;
      const q = async (sql, values = []) => (await c.query(sql, [a.farmId, ...values])).rows;
      const places = await q(`SELECT x.bank_account_id AS "bankAccountId",x.name,o.amount AS "amountPaisa",o.date FROM
          (SELECT NULL::bigint AS bank_account_id,'Cash' AS name,0 AS ordering
           UNION ALL SELECT bank_account_id,name,1 FROM core_bank_accounts WHERE farm_id=$1 AND is_active=1) x
        LEFT JOIN LATERAL (SELECT m.amount_paisa AS amount,d.business_date AS date FROM ${joined('core_money_entries', 'm')}
          WHERE ${live} AND d.kind IN ('opening_cash','opening_bank') AND m.bank_account_id IS NOT DISTINCT FROM x.bank_account_id) o ON true
        ORDER BY x.ordering,lower(x.name)`);
      const accounts = await q(`SELECT p.account_id AS "accountId",p.kind,p.name,e.amount_paisa AS "amountPaisa",d.business_date AS date
        FROM ${joined('core_account_entries', 'e')} JOIN core_accounts p ON p.farm_id=e.farm_id AND p.account_id=e.account_id
        WHERE ${live} AND d.kind='opening_account' ORDER BY p.kind,lower(p.name),p.account_id`);
      const stock = await q(`SELECT p.name,s.entered_quantity AS quantity,s.unit_name AS unit,s.amount_paisa AS "amountPaisa",d.business_date AS date
        FROM ${joined('core_stock_lines', 's')} JOIN core_products p ON p.farm_id=s.farm_id AND p.product_id=s.product_id
        WHERE ${live} AND d.kind='opening_stock' ORDER BY lower(p.name),s.line_id`);
      const eggs = await q(`SELECT b.batch_name AS batch,m.grade,m.eggs,d.business_date AS date
        FROM ${joined('core_egg_moves', 'm')} JOIN batches b ON b.farm_id=m.farm_id AND b.batch_id=m.batch_id
        WHERE ${live} AND d.kind='opening_eggs' ORDER BY b.batch_id,m.egg_move_id`);
      const assets = await q(`SELECT s.name,d.amount_paisa AS "amountPaisa",d.business_date AS date FROM core_documents d
        JOIN core_assets s ON s.farm_id=d.farm_id AND s.asset_id=d.asset_id WHERE ${live} AND d.kind='asset_opening' ORDER BY lower(s.name)`);
      const groups = await openings(c, a.farmId), running = await runningGroups(c, a.farmId);
      const missingAccounts = await q(`SELECT kind,name FROM core_accounts p WHERE p.farm_id=$1 AND p.is_active=1 AND NOT EXISTS(
          SELECT 1 FROM ${joined('core_account_entries', 'e')} WHERE d.farm_id=p.farm_id AND d.voided_at IS NULL
            AND d.kind='opening_account' AND e.account_id=p.account_id) ORDER BY kind,lower(name)`);
      const sum = (list, pick = r => r.amountPaisa) => list.reduce((total, row) => total + pick(row), 0);
      const money = places.filter(p => p.amountPaisa !== null);
      // Loans are listed with the other accounts but totalled apart.
      const ordinary = accounts.filter(r => r.kind !== 'loan'), loans = accounts.filter(r => r.kind === 'loan');
      const sides = list => ({ theyOweUsPaisa: sum(list.filter(r => r.amountPaisa > 0)),
        weOweThemPaisa: -sum(list.filter(r => r.amountPaisa < 0)) });
      const dates = [...new Set([...money, ...accounts, ...stock, ...eggs, ...assets].map(r => r.date)
        .concat(groups.map(g => g.startDate)))].sort();
      return {
        printedOn: businessToday(), dates, places, accounts, stock, eggs, assets, groups,
        eggGrades: Object.fromEntries(EGG_GRADES.map(g => [g, sum(eggs.filter(e => e.grade === g), e => e.eggs)])),
        totals: { moneyPaisa: sum(money), ...sides(ordinary), loans: sides(loans), stockPaisa: sum(stock), assetsPaisa: sum(assets) },
        missing: {
          places: places.filter(p => p.amountPaisa === null).map(p => p.name),
          accounts: missingAccounts,
          groups: running.filter(g => !groups.some(o => o[g.type + 'Id'] === g.id)).map(g => ({ type: g.type, name: g.name })),
        },
      };
    });
  });
}
