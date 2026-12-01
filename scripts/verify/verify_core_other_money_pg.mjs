// 2.0 "other money": every kind of entry changes only the figures it should.
// Real PostgreSQL, through the API with the restricted login. One scratch schema
// and one throwaway role, removed at the end. Made-up data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadEnv, createScratchDb } from './lib/pg-harness.mjs';
import { migrate, MIGRATIONS_DIR } from '../../db/migration-runner.mjs';
import { provisionRuntimeRole } from '../../db/runtime-role.mjs';
import { buildServer } from '../../server/src/server.js';
import { hashPassword } from '../../server/src/auth/password.js';
import { BUSINESS_EXPENSE_KINDS, BUSINESS_INCOME_KINDS } from '../../server/src/core/other-money.js';

if (!loadEnv()) { console.log('SKIP — no DATABASE_URL configured'); process.exit(0); }
const { Pool } = createRequire(new URL('../../server/package.json', import.meta.url))('pg');
const f = await createScratchDb('other'), q = (s, v = []) => f.pool.query(s, v);
const role = 'vp_other_rt_' + randomBytes(6).toString('hex');
const password = 'Other money verification password 2026', origin = 'http://localhost:4200';
let app, runtime, created = false, passed = 0;
const check = async (label, fn) => { await fn(); passed++; console.log('  PASS  ' + label); };
const req = (method, url, payload, cookie) => app.inject({ method, url, payload, headers: { origin, ...(cookie ? { cookie } : {}) } });
const ok = r => { assert.equal(r.statusCode, 200, r.body); const b = r.json(); assert.equal(b.success, true, r.body); return b; };
const refused = (r, status) => { assert.equal(r.statusCode, status, r.body); assert.equal(r.json().success, false); return r.json().error; };
const login = async name => { const r = await req('POST', '/api/auth/login', { username: name, password }); ok(r); return r.headers['set-cookie'].split(';')[0]; };

try {
  await q(readFileSync(join(MIGRATIONS_DIR, '001_initial_schema.sql'), 'utf8'));
  await migrate(f.pool, { schema: f.schema, historySchema: f.schema + '_meta', baseline: true });
  const seed = await f.pool.connect();
  try {
    await seed.query("INSERT INTO farms(farm_id,farm_name,password_hash,business_type,staff_seat_limit) VALUES(1,'Test Business A','unused','all',3),(2,'Test Business B','unused','all',3)");
    const hp = await hashPassword(password);
    for (const [name, farm, kind] of [['owner', 1, 'farm_admin'], ['other', 2, 'farm_admin'], ['clerk', 1, 'staff']]) {
      await seed.query('INSERT INTO users(username,farm_id,role,password_hash) VALUES($1,$2,$3,$4)', [name, farm, kind, hp]);
    }
    await seed.query("SELECT set_config('app.farm_id','1',false)");
    await seed.query("INSERT INTO farm_units(unit_id,farm_id,unit_name,module_type) VALUES(1,1,'North','broiler'),(2,1,'South','layer')");
    await seed.query("INSERT INTO flocks(flock_id,farm_id,flock_name,start_date,unit_id) VALUES(1,1,'Flock 1','2025-01-01',1)");
    await seed.query("INSERT INTO batches(batch_id,farm_id,batch_name,start_date,initial_birds,unit_id) VALUES(1,1,'Batch 1','2025-01-01',100,2)");
    await seed.query("SELECT set_config('app.farm_id','',false)");
  } finally { seed.release(); }
  const secret = randomBytes(32).toString('base64url');
  await provisionRuntimeRole(f.pool, { role, password: secret, schema: f.schema }); created = true;
  const url = new URL(process.env.DATABASE_URL); url.username = role; url.password = secret; url.search = '';
  runtime = new Pool({ connectionString: url.toString(), max: 8 });
  ({ app } = await buildServer({ env: { ...process.env, NODE_ENV: 'development', AUTH_MODE: 'session', APP_ORIGIN: origin,
    SESSION_SECRET: randomBytes(32).toString('hex'), DATABASE_SCHEMA: f.schema }, pool: f.pool, runtimePool: runtime }));
  const owner = await login('owner'), other = await login('other');
  let clerk;

  // The request limit is tested with the login tests; clear its counters here.
  const calm = () => q('DELETE FROM auth_login_limits');
  const post = async (path, body, cookie = owner) => { await calm(); return req('POST', '/api/company' + path, body, cookie); };
  const put = async (path, body, cookie = owner) => { await calm(); return req('PUT', '/api/company' + path, body, cookie); };
  const get = async (path, cookie = owner) => { await calm(); return req('GET', '/api/company' + path, undefined, cookie); };
  const body = (kind, amountPaisa, extra = {}, date = '2025-03-01') => ({ kind, amountPaisa, date, requestId: randomUUID(), ...extra });
  const save = async (b, cookie = owner) => ok(await post('/documents', b, cookie)).docId;
  const voidDoc = (docId, reason = 'test') => post(`/documents/${docId}/void`, { reason });
  const account = async (kind, name) => ok(await post('/accounts', { kind, name })).accountId;
  const category = async (type, name) => ok(await post('/categories', { type, name })).categoryId;
  const asset = async name => ok(await post('/assets', { name })).assetId;
  const assetRow = async key => ok(await get('/assets')).assets.find(a => a.assetId === key);

  const bank = ok(await post('/bank-accounts', { name: 'Main bank' })).bankAccountId;
  const supplier = await account('supplier', 'Supplier'), worker = await account('worker', 'Worker');
  const customer = await account('customer', 'Customer'), loanParty = await account('loan', 'Friend');
  const power = await category('expense', 'Electricity'), rent = await category('income', 'Rent'), house = await category('personal', 'Household');
  const cash = { place: 'cash' }, viaBank = { place: 'bank', bankAccountId: bank };
  const flock = { tags: { unitId: 1, flockId: 1 } };
  await save(body('opening_cash', 1_000_000, {}, '2025-01-01'));
  await save(body('opening_bank', 2_000_000, { bankAccountId: bank }, '2025-01-01'));
  const product = ok(await post('/products', { name: 'Feed', category: 'feed', baseUnit: 'kg' })).productId;
  ok(await post('/stock/documents', { kind: 'opening_stock', date: '2025-01-01', requestId: randomUUID(),
    lines: [{ productId: product, unit: 'kg', quantity: '100', ratePaisa: '1000' }] }));

  /** Every figure the business has, in one flat object. */
  async function figures() {
    const b = ok(await get('/balances'));
    const out = { cash: b.cashPaisa, bank: b.banks[0].balancePaisa };
    for (const [name, key] of [['supplier', supplier], ['worker', worker], ['customer', customer], ['loan', loanParty]]) {
      out[name] = ok(await get('/accounts/' + key)).balancePaisa;
    }
    const sum = async kinds => (await q(`SELECT COALESCE(SUM(amount_paisa),0)::bigint AS n FROM core_documents
      WHERE farm_id=1 AND voided_at IS NULL AND kind=ANY($1)`, [kinds])).rows[0].n;
    out.expense = await sum(BUSINESS_EXPENSE_KINDS);
    out.income = await sum(BUSINESS_INCOME_KINDS);
    out.personal = await sum(['personal_expense']);
    out.ushr = await sum(['ushr_payment']);
    const stock = ok(await get('/stock')).stock[0];
    out.stockQuantity = stock.quantityMilli; out.stockCost = stock.costPaisa;
    out.flockStockCost = ok(await get('/stock/farm-costs?flockId=1')).totalPaisa;
    out.assetsOwned = ok(await get('/assets')).assets.filter(a => a.status === 'owned').reduce((n, a) => n + a.cost.amountPaisa, 0);
    return out;
  }
  const changed = (before, after) => Object.fromEntries(Object.keys(after).filter(k => after[k] !== before[k]).map(k => [k, after[k] - before[k]]));

  /** Saves, compares exactly what moved, voids, and requires everything back. */
  async function only(label, entry, expected, { keep = false } = {}) {
    const before = await figures();
    const docId = await save(entry);
    assert.deepEqual(changed(before, await figures()), expected, label);
    if (keep) return docId;
    ok(await voidDoc(docId));
    assert.deepEqual(await figures(), before, label + ' (void puts every figure back)');
    return docId;
  }

  // ── Each entry changes only the figures it should ──────────────────────
  await check('an expense paid now changes money and business expense only', async () => {
    await only('cash expense', body('expense', 700, { from: cash, categoryId: power, ...flock }), { cash: -700, expense: 700 });
    await only('bank expense', body('expense', 900, { from: viaBank, categoryId: power }), { bank: -900, expense: 900 });
  });
  await check('an expense on account changes what we owe and business expense, with no money', async () => {
    await only('credit expense', body('expense', 1200, { accountId: supplier, categoryId: power }), { supplier: -1200, expense: 1200 });
  });
  await check('other income changes money or a debt to us, and business income only', async () => {
    await only('income now', body('other_income', 400, { to: viaBank, categoryId: rent }), { bank: 400, income: 400 });
    await only('income on account', body('other_income', 500, { accountId: customer, categoryId: rent }), { customer: 500, income: 500 });
  });
  await check('wages add to what we owe the worker and to expense; paying them moves money only', async () => {
    const before = await figures();
    const wage = await only('wage', body('wage', 5000, { accountId: worker, ...flock }), { worker: -5000, expense: 5000 }, { keep: true });
    await only('pay wage', body('payment', 5000, { accountId: worker, from: cash }), { cash: -5000, worker: 5000 }, { keep: true });
    assert.deepEqual(changed(before, await figures()), { cash: -5000, expense: 5000 }, 'paying a wage never counts the expense twice');
    const statement = ok(await get('/accounts/' + worker));
    assert.ok(statement.entries.every(e => e.openPaisa === 0));
    assert.equal((await q('SELECT flock_id FROM core_documents WHERE doc_id=$1', [wage])).rows[0].flock_id, 1);
  });
  await check('an advance to a worker is not an expense, and a later wage uses it', async () => {
    await only('advance', body('payment', 3000, { accountId: worker, from: cash }), { cash: -3000, worker: 3000 }, { keep: true });
    await only('wage after advance', body('wage', 3000, { accountId: worker }), { worker: -3000, expense: 3000 }, { keep: true });
    assert.equal(ok(await get('/accounts/' + worker)).balancePaisa, 0);
  });
  await check('lending, borrowing and repaying a loan are never income or expense', async () => {
    await only('lend', body('payment', 10000, { accountId: loanParty, from: cash }), { cash: -10000, loan: 10000 }, { keep: true });
    await only('repaid to us', body('receipt', 4000, { accountId: loanParty, to: viaBank }), { bank: 4000, loan: -4000 }, { keep: true });
    await only('borrow', body('receipt', 20000, { accountId: loanParty, to: cash }), { cash: 20000, loan: -20000 }, { keep: true });
    await only('we repay', body('payment', 14000, { accountId: loanParty, from: cash }), { cash: -14000, loan: 14000 }, { keep: true });
    assert.equal(ok(await get('/accounts/' + loanParty)).balancePaisa, 0);
  });
  await check('a loan that existed before is entered without moving cash or bank', async () => {
    await only('old loan', body('opening_account', 8000, { accountId: loanParty, direction: 'we_owe_them' }), { loan: -8000 });
  });
  await check('owner money, openings and transfers are not income or expense', async () => {
    await only('owner adds money', body('owner_cash_in', 600, { to: cash }), { cash: 600 });
    await only('transfer', body('transfer', 800, { from: viaBank, to: cash }), { bank: -800, cash: 800 });
  });
  await check('personal expenses and ushr leave money only, and are not business expenses', async () => {
    await only('personal', body('personal_expense', 1500, { from: cash, categoryId: house }), { cash: -1500, personal: 1500 });
    await only('ushr', body('ushr_payment', 2500, { from: viaBank, ...flock }), { bank: -2500, ushr: 2500 });
    refused(await post('/documents', body('ushr_payment', 1, { from: cash })), 400);
    refused(await post('/documents', body('ushr_payment', 1, { from: cash, tags: { unitId: 2, batchId: 1 } })), 400);
    refused(await post('/documents', body('personal_expense', 1, { from: cash, categoryId: house, ...flock })), 400);
    refused(await post('/documents', body('personal_expense', 1, { accountId: supplier, from: cash, categoryId: house })), 400);
  });

  // ── Assets ─────────────────────────────────────────────────────────────
  await check('buying, owning and selling an asset is neither income nor expense', async () => {
    const truck = await asset('Truck'), scale = await asset('Scale'), shed = await asset('Old shed');
    await only('asset for cash', body('asset_purchase', 30000, { assetId: truck, from: cash }), { cash: -30000, assetsOwned: 30000 });
    await only('asset on credit', body('asset_purchase', 40000, { assetId: scale, accountId: supplier }), { supplier: -40000, assetsOwned: 40000 });
    await only('asset owned before', body('asset_opening', 50000, { assetId: shed }), { assetsOwned: 50000 });
    const bought = await only('truck kept', body('asset_purchase', 30000, { assetId: truck, from: cash }, '2025-02-01'),
      { cash: -30000, assetsOwned: 30000 }, { keep: true });
    refused(await post('/documents', body('asset_opening', 1, { assetId: truck })), 409);
    refused(await post('/documents', body('asset_sale', 1, { assetId: scale, to: cash })), 409);
    refused(await post('/documents', body('asset_sale', 1, { assetId: truck, to: cash }, '2025-01-31')), 400);
    const sold = await only('truck sold', body('asset_sale', 36000, { assetId: truck, to: viaBank }, '2025-02-10'),
      { bank: 36000, assetsOwned: -30000 }, { keep: true });
    assert.deepEqual([(await assetRow(truck)).status, (await assetRow(truck)).gainPaisa], ['sold', 6000]);
    refused(await post('/documents', body('asset_sale', 1, { assetId: truck, to: cash })), 409);
    assert.match(refused(await voidDoc(bought), 409), /Void the sale first/);
    // Correcting the cost in one step is allowed, but not to a date after the sale.
    refused(await post('/documents', body('asset_purchase', 31000, { assetId: truck, from: cash,
      replaces: { docId: bought, reason: 'late date' } }, '2025-02-11')), 400);
    const fixed = await save(body('asset_purchase', 31000, { assetId: truck, from: cash, replaces: { docId: bought, reason: 'price' } }, '2025-02-01'));
    assert.equal((await assetRow(truck)).gainPaisa, 5000);
    ok(await voidDoc(sold)); ok(await voidDoc(fixed));
    assert.equal((await assetRow(truck)).status, 'no cost entered');
  });
  await check('nothing is settled automatically when an asset is sold', async () => {
    const van = await asset('Van');
    const owed = ok(await get('/accounts/' + supplier)).balancePaisa;
    await save(body('asset_purchase', 70000, { assetId: van, accountId: supplier }));
    const before = await figures();
    await save(body('asset_sale', 60000, { assetId: van, accountId: customer }));
    assert.deepEqual(changed(before, await figures()), { customer: 60000, assetsOwned: -70000 });
    assert.equal(ok(await get('/accounts/' + supplier)).balancePaisa, owed - 70000, 'what we owe the seller stays owed');
  });

  // ── Debt Payment notes ─────────────────────────────────────────────────
  await check('Debt Payment notes change no figure, ledger or document, whatever is done to them', async () => {
    const records = async () => (await q(`SELECT (SELECT count(*) FROM core_documents) AS d,(SELECT count(*) FROM core_money_entries) AS m,
      (SELECT count(*) FROM core_account_entries) AS l,(SELECT count(*) FROM core_accounts) AS a`)).rows[0];
    const before = await figures(), count = await records();
    const note = { person: 'Somebody', phone: '', date: '2025-03-01', amountPaisa: 999999, status: 'outstanding', notes: 'lent long ago' };
    const noteId = ok(await post('/debt-notes', note)).noteId;
    ok(await put('/debt-notes/' + noteId, { ...note, status: 'recovered', version: 1 }));
    refused(await put('/debt-notes/' + noteId, { ...note, version: 1 }), 409);
    assert.equal(ok(await get('/debt-notes')).notes[0].status, 'recovered');
    ok(await put('/debt-notes/' + noteId, { ...note, status: 'recovered', archived: true, version: 2 }));
    assert.deepEqual(ok(await get('/debt-notes')).notes, []);
    assert.deepEqual(await figures(), before);
    assert.deepEqual(await records(), count);
    const kept = (await q("SELECT action FROM core_history WHERE action LIKE 'note.%' ORDER BY history_id")).rows.map(r => r.action);
    assert.deepEqual(kept, ['note.created', 'note.updated', 'note.archived']);
    assert.equal((await q('SELECT count(*)::int AS n FROM core_debt_notes')).rows[0].n, 1, 'put away, not deleted');
  });

  // ── Rules ──────────────────────────────────────────────────────────────
  await check('an entry is paid now or put on an account, never both or neither, and only on a fitting account', async () => {
    const before = await figures();
    refused(await post('/documents', body('expense', 1, { categoryId: power })), 400);
    refused(await post('/documents', body('expense', 1, { categoryId: power, from: cash, accountId: supplier })), 400);
    refused(await post('/documents', body('expense', 1, { categoryId: power, from: { place: 'bank' } })), 400);
    refused(await post('/documents', body('expense', 1, { categoryId: power, accountId: customer })), 400);
    refused(await post('/documents', body('other_income', 1, { categoryId: rent, accountId: supplier })), 400);
    refused(await post('/documents', body('wage', 1, { accountId: supplier })), 400);
    refused(await post('/documents', body('expense', 1, { from: cash, categoryId: rent })), 404);
    refused(await post('/documents', body('expense', 1, { from: cash })), 400);
    assert.match(refused(await post('/documents', body('expense', 999_999_999, { from: cash, categoryId: power })), 409), /Cash does not have enough/);
    assert.deepEqual(await figures(), before);
  });
  await check('each list shows the live entries of one kind and a total that matches them', async () => {
    const mine = await category('expense', 'Repairs');
    const a = await save(body('expense', 111, { from: cash, categoryId: mine }, '2025-04-01'));
    await save(body('expense', 222, { accountId: supplier, categoryId: mine, ...flock }, '2025-04-02'));
    let list = ok(await get('/entries?kind=expense&from=2025-04-01&to=2025-04-30'));
    assert.deepEqual([list.totalPaisa, list.entries.map(e => [e.amountPaisa, e.category, e.paidWith, e.accountName])],
      [333, [[222, 'Repairs', null, 'Supplier'], [111, 'Repairs', 'Cash', null]]]);
    ok(await voidDoc(a));
    list = ok(await get('/entries?kind=expense&from=2025-04-01&to=2025-04-30'));
    assert.equal(list.totalPaisa, 222);
    refused(await get('/entries?kind=receipt&from=2025-04-01&to=2025-04-30'), 400);
  });
  await check('categories are unique per list and a switched-off one takes no new entry', async () => {
    refused(await post('/categories', { type: 'expense', name: ' electricity ' }), 409);
    ok(await post('/categories', { type: 'income', name: 'Electricity' }));
    const spare = await category('expense', 'Spare');
    ok(await put('/categories/' + spare, { type: 'expense', name: 'Spare', active: false, version: 1 }));
    refused(await post('/documents', body('expense', 1, { from: cash, categoryId: spare })), 409);
    refused(await put('/categories/' + spare, { type: 'income', name: 'x', active: true, version: 2 }), 404);
  });
  await check('a double click saves one expense', async () => {
    const entry = body('expense', 50, { from: cash, categoryId: power });
    const before = await figures();
    const results = (await Promise.all([1, 2, 3, 4, 5].map(() => post('/documents', entry)))).map(ok);
    assert.equal(new Set(results.map(r => r.docId)).size, 1);
    assert.deepEqual(changed(before, await figures()), { cash: -50, expense: 50 });
  });

  // ── Permissions and separation ─────────────────────────────────────────
  const clerkId = (await q("SELECT user_id FROM users WHERE username='clerk'")).rows[0].user_id;
  const grant = async list => ok(await put(`/staff/${clerkId}/permissions`, { permissions: list }));
  clerk = await login('clerk');
  await check('recording and paying are separate permissions, and the personal list needs its own', async () => {
    await grant(['expenses.manage']);
    await save(body('expense', 10, { accountId: supplier, categoryId: power }), clerk);
    refused(await post('/documents', body('expense', 10, { from: cash, categoryId: power }), clerk), 403);
    refused(await post('/documents', body('wage', 10, { accountId: worker }), clerk), 403);
    refused(await post('/documents', body('personal_expense', 10, { from: cash, categoryId: house }), clerk), 403);
    refused(await post('/categories', { type: 'personal', name: 'x' }, clerk), 403);
    refused(await get('/entries?kind=personal_expense&from=2025-01-01&to=2025-12-31', clerk), 403);
    refused(await get('/debt-notes', clerk), 403);
    refused(await get('/assets', clerk), 403);
    refused(await get('/balances', clerk), 403);
    const lookups = ok(await get('/lookups', clerk));
    assert.deepEqual([...new Set(lookups.categories.map(c => c.type))], ['expense']);
    await grant(['money.view']);
    ok(await get('/entries?kind=expense&from=2025-01-01&to=2025-12-31', clerk));
    refused(await get('/entries?kind=personal_expense&from=2025-01-01&to=2025-12-31', clerk), 403);
    await grant(['expenses.manage', 'money.pay']);
    await save(body('expense', 10, { from: cash, categoryId: power }), clerk);
    await grant(['income.manage']);
    refused(await post('/documents', body('other_income', 10, { to: cash, categoryId: rent }), clerk), 403);
  });
  await check('another business cannot use these categories, assets or notes', async () => {
    assert.deepEqual(ok(await get('/assets', other)).assets, []);
    assert.deepEqual(ok(await get('/categories?type=expense', other)).categories, []);
    refused(await post('/documents', body('expense', 1, { from: cash, categoryId: power }), other), 404);
    const theirs = ok(await post('/assets', { name: 'Theirs' }, other)).assetId;
    refused(await post('/documents', body('asset_opening', 1, { assetId: theirs })), 404);
    assert.deepEqual(ok(await get('/debt-notes', other)).notes, []);
  });
  await check('the old SQL route and direct deletes cannot reach the new records', async () => {
    for (const table of ['core_categories', 'core_assets', 'core_debt_notes']) {
      assert.equal((await req('POST', '/api/db/get', { sql: `SELECT * FROM ${table}` }, owner)).json().success, false, table);
      const c = await runtime.connect();
      try { await assert.rejects(c.query(`DELETE FROM ${table}`), e => e.code === '42501'); } finally { c.release(); }
    }
    assert.deepEqual(ok(await get('/check')).allocations.wrong, []);
    await q('SELECT admin_delete_farm(1)');
    assert.equal((await q('SELECT count(*)::int AS n FROM core_debt_notes WHERE farm_id=1')).rows[0].n, 0);
  });

  console.log(`\nALL CHECKS PASSED — ${passed} checks (2.0 other money)`);
} finally {
  await app?.close().catch(() => {});
  await runtime?.end().catch(() => {});
  await f.pool.query(`DROP SCHEMA IF EXISTS ${f.schema}_meta CASCADE`);
  if (created) await f.pool.query(`DROP OWNED BY ${role}`);
  await f.pool.query(`DROP SCHEMA IF EXISTS ${f.schema} CASCADE`);
  if (created) await f.pool.query(`DROP ROLE ${role}`);
  await f.pool.end();
}
