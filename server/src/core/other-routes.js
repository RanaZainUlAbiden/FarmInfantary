/**
 * /api/company: categories, assets, the lists behind the other money screens,
 * and the private Debt Payment notebook. SECURITY CRITICAL.
 *
 * The entries themselves are saved through POST /api/company/documents.
 */
import { history } from './ledger.js';
import { fail, fields, id, text, businessDate, businessToday, MAX_PAISA } from './values.js';

const TYPE_PERMISSION = { expense: 'expenses.manage', income: 'income.manage', personal: 'personal.manage' };
/** Who may list each kind of entry, besides people who see all money. */
const LIST_KINDS = {
  expense: 'expenses.manage', other_income: 'income.manage', wage: 'wages.record',
  personal_expense: 'personal.manage', ushr_payment: 'personal.manage',
};
const NOTE_STATUS = ['outstanding', 'recovered', 'written_off'];

export function registerOtherRoutes(app, { scope, need, needAny, read, write }) {
  // ── Categories ───────────────────────────────────────────
  const typeOf = value => Object.hasOwn(TYPE_PERMISSION, value) ? value : fail(400, 'Choose a valid category type.');
  app.get('/api/company/categories', scope, req => {
    const type = typeOf(req.query.type);
    need(req, TYPE_PERMISSION[type]);
    return read(req, async (c, a) => ({ categories: (await c.query(`SELECT category_id AS "categoryId",type,name,
      is_active=1 AS active,version FROM core_categories WHERE farm_id=$1 AND type=$2 ORDER BY lower(name),category_id`,
    [a.farmId, type])).rows }));
  });
  app.post('/api/company/categories', scope, req => {
    const b = fields(req.body, ['type', 'name']), type = typeOf(b.type);
    const name = text(b.name, { max: 80, required: true, label: 'category name' });
    return write(req, [TYPE_PERMISSION[type]], async (c, a) => {
      const categoryId = (await c.query('INSERT INTO core_categories(farm_id,type,name,created_by) VALUES($1,$2,$3,$4) RETURNING category_id',
        [a.farmId, type, name, a.userId])).rows[0].category_id;
      await history(c, a, 'category.created', categoryId, { type, name });
      return { categoryId };
    });
  });
  app.put('/api/company/categories/:id', scope, req => {
    const b = fields(req.body, ['type', 'name', 'active', 'version']), type = typeOf(b.type), key = id(req.params.id, 'category');
    const name = text(b.name, { max: 80, required: true, label: 'category name' });
    if (typeof b.active !== 'boolean') fail(400, 'Choose a valid status.');
    return write(req, [TYPE_PERMISSION[type]], async (c, a) => {
      const old = (await c.query('SELECT type,name,version FROM core_categories WHERE farm_id=$1 AND category_id=$2', [a.farmId, key])).rows[0];
      if (!old || old.type !== type) fail(404, 'Category not found.');
      if (old.version !== id(b.version, 'version')) fail(409, 'This category changed. Reload before saving.');
      await c.query('UPDATE core_categories SET name=$3,is_active=$4,version=version+1 WHERE farm_id=$1 AND category_id=$2',
        [a.farmId, key, name, Number(b.active)]);
      await history(c, a, 'category.updated', key, { before: old.name, name, active: b.active });
      return { categoryId: key, version: old.version + 1 };
    });
  });

  // ── Entry lists with their totals ─────────────────────────
  /** Live entries of one kind between two dates, with the total of exactly those. */
  app.get('/api/company/entries', scope, req => {
    const kind = req.query.kind;
    if (!Object.hasOwn(LIST_KINDS, kind)) fail(400, 'Choose a valid list.');
    needAny(req, LIST_KINDS[kind], 'money.view');
    // The personal list needs its own permission. This is not secrecy: anyone
    // with money.view still sees these payments in the cash book, which would
    // not add up without them.
    if (LIST_KINDS[kind] === 'personal.manage') need(req, 'personal.manage');
    const from = businessDate(req.query.from), to = businessDate(req.query.to);
    if (from > to) fail(400, 'The start date is after the end date.');
    return read(req, async (c, a) => {
      const rows = (await c.query(`SELECT d.doc_id AS "docId",d.doc_number AS number,d.kind,d.business_date AS date,d.note,
          d.amount_paisa AS "amountPaisa",d.unit_id AS "unitId",d.flock_id AS "flockId",d.batch_id AS "batchId",
          k.name AS category,p.name AS "accountName",
          (SELECT CASE WHEN m.place='cash' THEN 'Cash' ELSE b.name END FROM core_money_entries m
            LEFT JOIN core_bank_accounts b ON b.farm_id=m.farm_id AND b.bank_account_id=m.bank_account_id
            WHERE m.farm_id=d.farm_id AND m.doc_id=d.doc_id LIMIT 1) AS "paidWith"
        FROM core_documents d
        LEFT JOIN core_categories k ON k.farm_id=d.farm_id AND k.category_id=d.category_id
        LEFT JOIN core_accounts p ON p.farm_id=d.farm_id AND p.account_id=d.party_account_id
        WHERE d.farm_id=$1 AND d.kind=$2 AND d.voided_at IS NULL AND d.business_date BETWEEN $3 AND $4
        ORDER BY d.business_date DESC,d.doc_id DESC LIMIT 2001`, [a.farmId, kind, from, to])).rows;
      if (rows.length > 2000) fail(413, 'Choose a shorter date range.');
      return { entries: rows, totalPaisa: rows.reduce((sum, r) => sum + r.amountPaisa, 0) };
    });
  });

  // ── Assets ───────────────────────────────────────────────
  app.get('/api/company/assets', scope, req => {
    need(req, 'assets.manage');
    return read(req, async (c, a) => {
      const assets = (await c.query(`SELECT asset_id AS "assetId",name,notes,version FROM core_assets
        WHERE farm_id=$1 ORDER BY lower(name),asset_id`, [a.farmId])).rows;
      const docs = (await c.query(`SELECT asset_id AS "assetId",doc_id AS "docId",doc_number AS number,kind,business_date AS date,
          amount_paisa AS "amountPaisa" FROM core_documents WHERE farm_id=$1 AND asset_id IS NOT NULL AND voided_at IS NULL`,
      [a.farmId])).rows;
      for (const asset of assets) {
        const mine = docs.filter(d => d.assetId === asset.assetId);
        asset.cost = mine.find(d => d.kind === 'asset_purchase' || d.kind === 'asset_opening') ?? null;
        asset.sale = mine.find(d => d.kind === 'asset_sale') ?? null;
        asset.status = asset.sale ? 'sold' : asset.cost ? 'owned' : 'no cost entered';
        // A report figure only: a sale is not income and a purchase is not an expense.
        asset.gainPaisa = asset.sale && asset.cost ? asset.sale.amountPaisa - asset.cost.amountPaisa : null;
      }
      return { assets };
    });
  });
  const assetInput = b => ({ name: text(b.name, { max: 120, required: true, label: 'asset name' }), notes: text(b.notes, { max: 500, label: 'notes' }) });
  app.post('/api/company/assets', scope, req => write(req, ['assets.manage'], async (c, a) => {
    const v = assetInput(fields(req.body, ['name', 'notes']));
    const assetId = (await c.query('INSERT INTO core_assets(farm_id,name,notes,created_by) VALUES($1,$2,$3,$4) RETURNING asset_id',
      [a.farmId, v.name, v.notes, a.userId])).rows[0].asset_id;
    await history(c, a, 'asset.created', assetId, v);
    return { assetId };
  }));
  app.put('/api/company/assets/:id', scope, req => write(req, ['assets.manage'], async (c, a) => {
    const b = fields(req.body, ['name', 'notes', 'version']), key = id(req.params.id, 'asset'), v = assetInput(b);
    const old = (await c.query('SELECT name,notes,version FROM core_assets WHERE farm_id=$1 AND asset_id=$2', [a.farmId, key])).rows[0];
    if (!old) fail(404, 'Asset not found.');
    if (old.version !== id(b.version, 'version')) fail(409, 'This asset changed. Reload before saving.');
    await c.query('UPDATE core_assets SET name=$3,notes=$4,version=version+1 WHERE farm_id=$1 AND asset_id=$2', [a.farmId, key, v.name, v.notes]);
    await history(c, a, 'asset.updated', key, { before: old, after: v });
    return { assetId: key, version: old.version + 1 };
  }));

  // ── Debt Payment: notes only ─────────────────────────────
  const noteInput = b => {
    const amount = b.amountPaisa ?? 0;
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > MAX_PAISA) fail(400, 'Check the amount.');
    if (!NOTE_STATUS.includes(b.status)) fail(400, 'Choose a valid status.');
    const date = businessDate(b.date);
    if (date > businessToday()) fail(400, 'The date cannot be after today in Pakistan.');
    return { person: text(b.person, { max: 120, required: true, label: 'name' }), phone: text(b.phone, { max: 40, label: 'phone' }),
      date, amount, status: b.status, notes: text(b.notes, { max: 500, label: 'notes' }) };
  };
  app.get('/api/company/debt-notes', scope, req => {
    need(req, 'notes.manage');
    return read(req, async (c, a) => ({ notes: (await c.query(`SELECT note_id AS "noteId",person,phone,note_date AS date,
      amount_paisa AS "amountPaisa",status,notes,version FROM core_debt_notes WHERE farm_id=$1 AND is_archived=0
      ORDER BY note_date DESC,note_id DESC LIMIT 1000`, [a.farmId])).rows }));
  });
  app.post('/api/company/debt-notes', scope, req => write(req, ['notes.manage'], async (c, a) => {
    const v = noteInput(fields(req.body, ['person', 'phone', 'date', 'amountPaisa', 'status', 'notes']));
    const noteId = (await c.query(`INSERT INTO core_debt_notes(farm_id,person,phone,note_date,amount_paisa,status,notes,created_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING note_id`,
    [a.farmId, v.person, v.phone, v.date, v.amount, v.status, v.notes, a.userId])).rows[0].note_id;
    await history(c, a, 'note.created', noteId, v);
    return { noteId };
  }));
  app.put('/api/company/debt-notes/:id', scope, req => write(req, ['notes.manage'], async (c, a) => {
    const b = fields(req.body, ['person', 'phone', 'date', 'amountPaisa', 'status', 'notes', 'archived', 'version']);
    const key = id(req.params.id, 'note'), v = noteInput(b);
    if (b.archived !== undefined && typeof b.archived !== 'boolean') fail(400, 'Choose a valid status.');
    const old = (await c.query('SELECT * FROM core_debt_notes WHERE farm_id=$1 AND note_id=$2 AND is_archived=0', [a.farmId, key])).rows[0];
    if (!old) fail(404, 'Note not found.');
    if (old.version !== id(b.version, 'version')) fail(409, 'This note changed. Reload before saving.');
    await c.query(`UPDATE core_debt_notes SET person=$3,phone=$4,note_date=$5,amount_paisa=$6,status=$7,notes=$8,is_archived=$9,
      version=version+1 WHERE farm_id=$1 AND note_id=$2`,
    [a.farmId, key, v.person, v.phone, v.date, v.amount, v.status, v.notes, Number(b.archived === true)]);
    await history(c, a, b.archived ? 'note.archived' : 'note.updated', key,
      { before: { person: old.person, amountPaisa: old.amount_paisa, status: old.status, notes: old.notes }, after: v });
    return { noteId: key, version: old.version + 1 };
  }));
}
