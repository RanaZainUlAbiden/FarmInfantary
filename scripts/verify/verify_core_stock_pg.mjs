// 2.0 stock against real PostgreSQL, through the API with the restricted login.
// One scratch schema and one throwaway role, removed at the end. Made-up data.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadEnv, createScratchDb } from './lib/pg-harness.mjs';
import { migrate, MIGRATIONS_DIR } from '../../db/migration-runner.mjs';
import { provisionRuntimeRole } from '../../db/runtime-role.mjs';
import { CORE_TABLES } from '../../db/tenant-tables.mjs';
import { buildServer } from '../../server/src/server.js';
import { hashPassword } from '../../server/src/auth/password.js';

if (!loadEnv()) { console.log('SKIP — no DATABASE_URL configured'); process.exit(0); }
const { Pool } = createRequire(new URL('../../server/package.json', import.meta.url))('pg');
const f = await createScratchDb('stock'), q = (s, v = []) => f.pool.query(s, v);
const role = 'vp_stock_rt_' + randomBytes(6).toString('hex');
const password = 'Stock verification password 2026', origin = 'http://localhost:4200';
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
    for (const [name, farm, kind] of [['owner', 1, 'farm_admin'], ['other', 2, 'farm_admin'], ['worker', 1, 'staff']]) {
      await seed.query('INSERT INTO users(username,farm_id,role,password_hash) VALUES($1,$2,$3,$4)', [name, farm, kind, hp]);
    }
    await seed.query("SELECT set_config('app.farm_id','1',false)");
    await seed.query("INSERT INTO farm_units(unit_id,farm_id,unit_name,module_type) VALUES(1,1,'North','broiler'),(2,1,'South','layer')");
    await seed.query("INSERT INTO flocks(flock_id,farm_id,flock_name,start_date,unit_id) VALUES(1,1,'Flock 1','2025-01-01',1),(2,1,'Flock 2','2025-01-01',1)");
    await seed.query("INSERT INTO batches(batch_id,farm_id,batch_name,start_date,initial_birds,unit_id) VALUES(1,1,'Batch 1','2025-01-01',100,2),(2,1,'Batch 2','2025-02-01',100,2)");
    await seed.query("SELECT set_config('app.farm_id','',false)");
  } finally { seed.release(); }

  const secret = randomBytes(32).toString('base64url');
  await provisionRuntimeRole(f.pool, { role, password: secret, schema: f.schema }); created = true;
  const url = new URL(process.env.DATABASE_URL); url.username = role; url.password = secret; url.search = '';
  runtime = new Pool({ connectionString: url.toString(), max: 8 });
  ({ app } = await buildServer({ env: { ...process.env, NODE_ENV: 'development', AUTH_MODE: 'session', APP_ORIGIN: origin,
    SESSION_SECRET: randomBytes(32).toString('hex'), DATABASE_SCHEMA: f.schema }, pool: f.pool, runtimePool: runtime }));
  const owner = await login('owner'), other = await login('other');
  let worker;

  // Several hundred requests follow. The per-user request limit is tested with
  // the login tests, so its counters are cleared as this script goes along.
  const calm = () => q('DELETE FROM auth_login_limits');
  const post = async (path, body, cookie = owner) => { await calm(); return req('POST', '/api/company' + path, body, cookie); };
  const get = async (path, cookie = owner) => { await calm(); return req('GET', '/api/company' + path, undefined, cookie); };
  const stockBody = (kind, lines, extra = {}, date = '2025-03-01') => ({ kind, date, requestId: randomUUID(), lines, ...extra });
  const save = async (body, cookie = owner) => ok(await post('/stock/documents', body, cookie)).docId;
  const tryStock = body => post('/stock/documents', body);
  const voidStock = (docId, reason = 'test correction') => post(`/stock/documents/${docId}/void`, { reason });
  const entry = async (docId, cookie = owner) => ok(await get('/stock/documents/' + docId, cookie));
  const onHand = async productId => ok(await get('/stock')).stock.find(s => s.productId === productId);
  const flockCost = async (query = 'flockId=1') => ok(await get('/stock/farm-costs?' + query));
  const balance = async accountId => ok(await get('/accounts/' + accountId)).balancePaisa;
  const cash = async () => ok(await get('/balances')).cashPaisa;
  const tableCounts = async () => (await q(`SELECT (SELECT count(*) FROM core_documents) AS docs,(SELECT count(*) FROM core_stock_moves) AS moves,
    (SELECT count(*) FROM core_money_entries) AS money,(SELECT count(*) FROM core_account_entries) AS ledger,
    (SELECT count(*) FROM core_history) AS history,(SELECT count(*) FROM core_egg_moves) AS eggs`)).rows[0];
  const flock = { tags: { unitId: 1, flockId: 1 } };
  const kg = (productId, quantity, extra = {}) => ({ productId, unit: 'kg', quantity, ...extra });
  const bags = (productId, quantity, rupeesPerBag, extra = {}) =>
    ({ productId, unit: 'bag', quantity, ratePaisa: String(rupeesPerBag * 100), ...extra });

  const supplier = ok(await post('/accounts', { kind: 'supplier', name: 'Feed Mill' })).accountId;
  const customer = ok(await post('/accounts', { kind: 'customer', name: 'A Customer' })).accountId;
  ok(await post('/documents', { kind: 'opening_cash', date: '2025-01-01', amountPaisa: 100_000_000, requestId: randomUUID() }));
  const product = async (name, extra = {}) => ok(await post('/products', { name, category: 'feed', baseUnit: 'kg',
    units: [{ name: 'bag', size: '50', stockUnit: true, salePricePaisa: 600000 }, { name: 'kg', size: '1', salePricePaisa: 13000 }], ...extra })).productId;
  const feed = await product('Starter Feed');

  /** Every lot sane, every document's lines adding to its total, ledger agreeing. */
  async function invariants() {
    const badLots = (await q(`SELECT l.lot_id FROM core_lots l JOIN core_documents o USING(farm_id,doc_id)
      LEFT JOIN core_stock_moves m USING(farm_id,lot_id) LEFT JOIN core_documents d ON d.doc_id=m.doc_id AND d.voided_at IS NULL
      WHERE o.voided_at IS NULL GROUP BY l.lot_id
      HAVING COALESCE(SUM(m.quantity_milli) FILTER (WHERE d.doc_id IS NOT NULL),0)<0
        OR COALESCE(SUM(m.cost_paisa) FILTER (WHERE d.doc_id IS NOT NULL),0)<0
        OR (COALESCE(SUM(m.quantity_milli) FILTER (WHERE d.doc_id IS NOT NULL),0)=0
            AND COALESCE(SUM(m.cost_paisa) FILTER (WHERE d.doc_id IS NOT NULL),0)<>0)`)).rows;
    assert.deepEqual(badLots, []);
    const orphaned = (await q(`SELECT m.move_id FROM core_stock_moves m JOIN core_documents d USING(farm_id,doc_id)
      JOIN core_lots l USING(farm_id,lot_id) JOIN core_documents o ON o.doc_id=l.doc_id
      WHERE d.voided_at IS NULL AND o.voided_at IS NOT NULL`)).rows;
    assert.deepEqual(orphaned, [], 'no live movement rests on a void lot');
    const wrongTotals = (await q(`SELECT d.doc_id,d.kind FROM core_documents d JOIN core_stock_lines s USING(farm_id,doc_id)
      GROUP BY d.doc_id HAVING SUM(s.amount_paisa)<>d.amount_paisa`)).rows;
    assert.deepEqual(wrongTotals, []);
    const lineMoves = (await q(`SELECT s.line_id FROM core_stock_lines s JOIN core_stock_moves m USING(farm_id,line_id)
      GROUP BY s.line_id HAVING abs(SUM(m.quantity_milli))<>s.quantity_milli OR abs(SUM(m.cost_paisa))<>s.amount_paisa`)).rows;
    assert.deepEqual(lineMoves, []);
    const ledger = (await q(`SELECT d.doc_id FROM core_documents d LEFT JOIN core_account_entries e USING(farm_id,doc_id)
      WHERE d.kind IN ('purchase','purchase_return') AND EXISTS(SELECT 1 FROM core_stock_lines s WHERE s.doc_id=d.doc_id)
      GROUP BY d.doc_id HAVING COALESCE(SUM(e.amount_paisa),0)<>CASE WHEN d.kind='purchase' THEN -d.amount_paisa ELSE d.amount_paisa END`)).rows;
    assert.deepEqual(ledger, []);
    const noMoney = (await q(`SELECT d.doc_id FROM core_documents d JOIN core_money_entries m USING(farm_id,doc_id)
      WHERE d.kind IN ('opening_stock','purchase','purchase_return','farm_issue','farm_return','egg_collection','opening_eggs')`)).rows;
    assert.deepEqual(noMoney, [], 'a stock entry never holds cash or bank');
    const issueLedger = (await q(`SELECT d.doc_id FROM core_documents d JOIN core_account_entries e USING(farm_id,doc_id)
      WHERE d.kind IN ('opening_stock','farm_issue','farm_return','egg_collection','opening_eggs')`)).rows;
    assert.deepEqual(issueLedger, [], 'issuing stock creates no bill or debt');
    assert.deepEqual(ok(await get('/check')).allocations.wrong, []);
  }

  // ── Products and opening stock ─────────────────────────────────────────
  await check('products keep one base unit, one stock unit and their own pack and loose prices', async () => {
    const [made] = ok(await get('/products')).products;
    assert.deepEqual(made.units.map(u => [u.name, u.sizeMilli, u.salePricePaisa, u.stockUnit]),
      [['kg', 1000, 13000, false], ['bag', 50000, 600000, true]]);
    refused(await post('/products', { name: ' starter feed ', category: 'feed', baseUnit: 'kg' }), 409);
    refused(await post('/products', { name: 'Bad', category: 'feed', baseUnit: 'kg', units: [{ name: 'kg', size: '2' }] }), 400);
  });
  let openingDoc;
  await check('opening stock needs a cost and creates no purchase, supplier debt or payment', async () => {
    refused(await tryStock(stockBody('opening_stock', [bags(feed, '2', 0)], {}, '2025-01-01')), 400);
    const before = await tableCounts(), money = await cash();
    openingDoc = await save(stockBody('opening_stock', [bags(feed, '2', 5000)], {}, '2025-01-01'));
    const after = await tableCounts();
    assert.deepEqual([after.money - before.money, after.ledger - before.ledger], [0, 0]);
    assert.equal(await cash(), money); assert.equal(await balance(supplier), 0);
    const stock = await onHand(feed);
    assert.deepEqual([stock.quantityMilli, stock.whole, stock.looseMilli, stock.costPaisa], [100000, 2, 0, 1000000]);
    refused(await tryStock(stockBody('opening_stock', [bags(feed, '1', 5000)])), 409);
  });

  // ── Loose units and cost ───────────────────────────────────────────────
  let issue1;
  await check('issuing 10 kg from a 50 kg bag takes exactly a fifth of its cost and moves no money', async () => {
    const before = await tableCounts(), money = await cash();
    issue1 = await save(stockBody('farm_issue', [kg(feed, '10')], flock, '2025-01-10'));
    const after = await tableCounts();
    assert.deepEqual([after.money - before.money, after.ledger - before.ledger], [0, 0]);
    assert.equal(await cash(), money);
    const stock = await onHand(feed);
    assert.deepEqual([stock.quantityMilli, stock.whole, stock.looseMilli, stock.costPaisa], [90000, 1, 40000, 900000]);
    const saved = await entry(issue1);
    assert.deepEqual([saved.lines[0].quantity, saved.lines[0].unit, saved.lines[0].unitSizeMilli, saved.lines[0].amountPaisa],
      ['10', 'kg', 1000, 100000], 'the entry still says 10 kg');
    assert.equal((await flockCost()).totalPaisa, 100000);
    assert.equal((await flockCost('flockId=2')).totalPaisa, 0);
  });
  await check('issuing needs a flock or batch, enough stock, and stock already received on that date', async () => {
    const before = await tableCounts();
    refused(await tryStock(stockBody('farm_issue', [kg(feed, '1')])), 400);
    refused(await tryStock(stockBody('farm_issue', [kg(feed, '1')], { tags: { unitId: 1 } })), 400);
    refused(await tryStock(stockBody('farm_issue', [kg(feed, '1')], { tags: { unitId: 2, flockId: 1 } })), 404);
    assert.match(refused(await tryStock(stockBody('farm_issue', [kg(feed, '90.001')], flock)), 409), /Usable: 90 kg/);
    refused(await tryStock(stockBody('farm_issue', [kg(feed, '1')], flock, '2024-12-31')), 409);
    refused(await tryStock(stockBody('farm_issue', [kg(feed, '50'), kg(feed, '40.001')], flock)), 409);
    refused(await tryStock(stockBody('farm_issue', [{ productId: feed, unit: 'sack', quantity: '1' }], flock)), 400);
    assert.deepEqual(await tableCounts(), before);
  });

  let purchase1;
  await check('a purchase on credit adds the sum of its rounded lines to the supplier, with no money moved', async () => {
    const money = await cash();
    purchase1 = await save(stockBody('purchase', [bags(feed, '3', 6000, { batchCode: 'B-1' }),
      { productId: feed, unit: 'kg', quantity: '1.5', ratePaisa: '100.333' }], { accountId: supplier }, '2025-02-01'));
    const saved = await entry(purchase1);
    assert.deepEqual(saved.lines.map(l => l.amountPaisa), [1800000, 150]);
    assert.equal(saved.document.amountPaisa, 1800150);
    assert.equal(await balance(supplier), -1800150);
    assert.equal(await cash(), money);
    refused(await tryStock(stockBody('purchase', [bags(feed, '1', 6000)], { accountId: customer })), 400);
    refused(await tryStock(stockBody('purchase', [bags(feed, '1', 0)], { accountId: supplier })), 400);
  });
  await check('a later price never changes what was already issued, and oldest stock is used first', async () => {
    assert.equal((await entry(issue1)).lines[0].amountPaisa, 100000);
    const before = (await flockCost()).totalPaisa;
    const doc = await save(stockBody('farm_issue', [{ productId: feed, unit: 'bag', quantity: '2' }], flock, '2025-02-10'));
    // 90 kg left from the opening lot at Rs.100 a kg, then 10 kg of the newer bags at Rs.120 a kg.
    assert.equal((await entry(doc)).lines[0].amountPaisa, 900000 + 120000);
    assert.equal((await flockCost()).totalPaisa, before + 1020000);
    ok(await voidStock(doc));
    assert.equal((await flockCost()).totalPaisa, before);
  });
  await check('stock already used cannot be removed from under later entries', async () => {
    assert.match(refused(await voidStock(openingDoc), 409), /issue to farm number 1 of 2025-01-10/);
    refused(await tryStock(stockBody('opening_stock', [bags(feed, '2', 7000)], { replaces: { docId: openingDoc, reason: 'price' } }, '2025-01-01')), 409);
    assert.equal((await onHand(feed)).quantityMilli, 90000 + 151500);
    await invariants();
  });

  await check('a cost split into uneven parts still adds up to the paisa', async () => {
    const odd = await product('Odd Lot', { baseUnit: 'g', units: [{ name: 'pack', size: '3', stockUnit: true }] });
    await save(stockBody('opening_stock', [{ productId: odd, unit: 'pack', quantity: '1', ratePaisa: '100' }], {}, '2025-01-01'));
    const parts = [];
    for (let i = 0; i < 3; i++) {
      const doc = await save(stockBody('farm_issue', [{ productId: odd, unit: 'g', quantity: '1' }], { tags: { unitId: 1, flockId: 2 } }));
      parts.push((await entry(doc)).lines[0].amountPaisa);
    }
    assert.equal(parts.reduce((a, b) => a + b), 100, parts.join());
    assert.equal((await flockCost('flockId=2')).totalPaisa, 100);
    assert.deepEqual([(await onHand(odd)).quantityMilli, (await onHand(odd)).costPaisa], [0, 0]);
  });

  await check('lots: earliest expiry first, expired stock is not issued, a picked lot is never swapped', async () => {
    const medicine = await product('Medicine', { category: 'medicine' });
    const line = (rate, expiryDate) => ({ productId: medicine, unit: 'kg', quantity: '10', ratePaisa: rate, expiryDate });
    await save(stockBody('opening_stock', [line('100', '2025-12-31'), line('200', '2025-06-30'), line('300', '2025-02-01')], {}, '2025-01-01'));
    const lots = (await onHand(medicine)).lots;
    const byCost = cost => lots.find(l => l.costPaisa === cost).lotId;
    const first = await save(stockBody('farm_issue', [kg(medicine, '12')], flock, '2025-03-01'));
    assert.equal((await entry(first)).lines[0].amountPaisa, 10 * 200 + 2 * 100, 'the expired 300 lot is skipped');
    assert.match(refused(await tryStock(stockBody('farm_issue', [kg(medicine, '9')], flock, '2025-03-01')), 409), /Usable: 8 kg/);
    refused(await tryStock(stockBody('farm_issue', [kg(medicine, '1', { lotId: byCost(3000) })], flock, '2025-03-01')), 409);
    refused(await tryStock(stockBody('farm_issue', [kg(medicine, '9', { lotId: byCost(1000) })], flock, '2025-03-01')), 409);
    ok(await voidStock(first));
    const picked = await save(stockBody('farm_issue', [kg(medicine, '1', { lotId: byCost(1000) })], flock, '2025-03-01'));
    assert.equal((await entry(picked)).lines[0].amountPaisa, 100);
  });

  // ── Returns from the farm ──────────────────────────────────────────────
  await check('stock coming back from a farm takes the same cost off the same flock and returns to the same lots', async () => {
    const item = await product('Returnable');
    await save(stockBody('opening_stock', [bags(item, '1', 5000)], {}, '2025-01-01'));
    await save(stockBody('purchase', [bags(item, '1', 7000)], { accountId: supplier }, '2025-01-05'));
    const start = (await flockCost()).totalPaisa, whole = await onHand(item);
    const issued = await save(stockBody('farm_issue', [{ productId: item, unit: 'bag', quantity: '1.5' }], flock, '2025-02-01'));
    assert.equal((await flockCost()).totalPaisa, start + 500000 + 350000);
    const line = (await entry(issued)).lines[0].lineId;
    // A new price in between must not change what comes back.
    await save(stockBody('purchase', [bags(item, '1', 9999)], { accountId: supplier }, '2025-02-02'));
    const back = quantity => stockBody('farm_return', [{ sourceLineId: line, unit: 'kg', quantity }], { sourceDocId: issued }, '2025-02-03');
    refused(await tryStock(back('75.001')), 409);
    refused(await tryStock({ ...back('1'), date: '2025-01-31' }), 400);
    refused(await tryStock({ ...back('1'), sourceDocId: openingDoc }), 404);
    const partial = await save(back('10'));
    const saved = await entry(partial);
    assert.deepEqual([saved.document.flockId, saved.document.unitId], [1, 1]);
    assert.equal(saved.lines[0].amountPaisa, 100000, '10 kg of the first lot at Rs.100');
    assert.match(refused(await voidStock(issued), 409), /return from farm number \d+ of 2025-02-03/);
    const rest = await save(back('65'));
    assert.equal((await flockCost()).totalPaisa, start);
    refused(await tryStock(back('0.001')), 409);
    ok(await voidStock(rest)); ok(await voidStock(partial)); ok(await voidStock(issued));
    assert.equal((await onHand(item)).quantityMilli, whole.quantityMilli + 50000);
    assert.equal((await onHand(item)).costPaisa, whole.costPaisa + 999900);
    await invariants();
  });

  await check('old entries keep their pack size after the pack changes, including their returns', async () => {
    const item = await product('Repacked');
    await save(stockBody('opening_stock', [bags(item, '4', 5000)], {}, '2025-01-01'));
    const issued = await save(stockBody('farm_issue', [{ productId: item, unit: 'bag', quantity: '1' }], flock, '2025-02-01'));
    ok(await req('PUT', '/api/company/products/' + item, { name: 'Repacked', category: 'feed', active: true, version: 1,
      units: [{ name: 'bag', size: '40', stockUnit: true }] }, owner));
    const old = (await entry(issued)).lines[0];
    assert.deepEqual([old.unit, old.unitSizeMilli, old.quantityMilli, old.amountPaisa], ['bag', 50000, 50000, 500000]);
    const back = await save(stockBody('farm_return', [{ sourceLineId: old.lineId, unit: 'bag', quantity: '1' }], { sourceDocId: issued }, '2025-02-02'));
    assert.deepEqual([(await entry(back)).lines[0].quantityMilli, (await entry(back)).lines[0].amountPaisa], [50000, 500000]);
    const fresh = await save(stockBody('farm_issue', [{ productId: item, unit: 'bag', quantity: '1' }], flock, '2025-02-03'));
    assert.equal((await entry(fresh)).lines[0].quantityMilli, 40000, 'new entries use the new pack');
    assert.deepEqual([(await onHand(item)).whole, (await onHand(item)).looseMilli], [4, 0]);
    refused(await req('PUT', '/api/company/products/' + item, { name: 'Repacked', category: 'feed', active: false, version: 2, units: [] }, owner), 409);
    refused(await req('PUT', '/api/company/products/' + item, { name: 'Repacked', category: 'feed', active: true, version: 2,
      baseUnit: 'g', units: [] }, owner), 400);
  });

  // ── Corrections ────────────────────────────────────────────────────────
  await check('correcting an issue or an unused purchase recalculates stock, cost and supplier debt exactly', async () => {
    const item = await product('Editable');
    const bought = await save(stockBody('purchase', [bags(item, '2', 5000)], { accountId: supplier }, '2025-01-01'));
    const debt = await balance(supplier);
    const fixed = await save(stockBody('purchase', [bags(item, '2', 5500)], { accountId: supplier, replaces: { docId: bought, reason: 'wrong rate' } }, '2025-01-01'));
    assert.equal(await balance(supplier), debt - 100000);
    assert.deepEqual([(await onHand(item)).quantityMilli, (await onHand(item)).costPaisa], [100000, 1100000]);
    const start = (await flockCost()).totalPaisa;
    const issued = await save(stockBody('farm_issue', [kg(item, '100')], flock, '2025-02-01'));
    // The correction may use what the entry it replaces had taken.
    const edited = await save(stockBody('farm_issue', [kg(item, '60')], { ...flock, replaces: { docId: issued, reason: 'typed 100' } }, '2025-02-01'));
    assert.equal((await flockCost()).totalPaisa, start + 660000);
    assert.equal((await onHand(item)).quantityMilli, 40000);
    const before = await tableCounts();
    refused(await tryStock(stockBody('farm_issue', [kg(item, '101')], { ...flock, replaces: { docId: edited, reason: 'too many' } })), 409);
    assert.deepEqual(await tableCounts(), before, 'a failed correction leaves the old entry in place');
    refused(await tryStock(stockBody('farm_return', [{ sourceLineId: 1, unit: 'kg', quantity: '1' }],
      { sourceDocId: edited, replaces: { docId: edited, reason: 'other kind' } })), 409);
    ok(await voidStock(edited));
    ok(await voidStock(fixed));
    assert.equal((await onHand(item)).quantityMilli, 0);
    assert.equal(await balance(supplier), debt + 1000000);
    await invariants();
  });

  // ── Purchase returns and paying while buying ───────────────────────────
  await check('a purchase return lowers stock and the supplier debt, and only unused stock can go back', async () => {
    const mill = ok(await post('/accounts', { kind: 'supplier', name: 'Return Mill' })).accountId;
    const item = await product('Sent back');
    const bought = await save(stockBody('purchase', [bags(item, '3', 5000)], { accountId: mill }, '2025-01-01'));
    await save(stockBody('farm_issue', [kg(item, '60')], flock, '2025-01-05'));
    const line = (await entry(bought)).lines[0].lineId;
    const send = quantity => stockBody('purchase_return', [{ sourceLineId: line, unit: 'bag', quantity }], { sourceDocId: bought }, '2025-01-10');
    refused(await tryStock(send('2')), 409);
    const returned = await save(send('1'));
    assert.equal(await balance(mill), -1000000);
    assert.equal((await onHand(item)).quantityMilli, 40000);
    assert.equal((await entry(returned)).document.accountId, mill);
    ok(await voidStock(returned));
    assert.equal(await balance(mill), -1500000); assert.equal((await onHand(item)).quantityMilli, 90000);
    await invariants();
  });
  await check('returning goods already paid for leaves money owed to us, with cash unchanged by the return', async () => {
    const mill = ok(await post('/accounts', { kind: 'supplier', name: 'Cash Mill' })).accountId;
    const item = await product('Paid then returned');
    const money = await cash();
    const body = stockBody('purchase', [bags(item, '2', 5000)], { accountId: mill,
      payment: { from: { place: 'cash' }, amountPaisa: 1000000, requestId: randomUUID() } }, '2025-01-01');
    const results = (await Promise.all([1, 2, 3, 4].map(() => post('/stock/documents', body)))).map(ok);
    assert.equal(new Set(results.map(r => r.docId)).size, 1, 'a double click saves one purchase');
    assert.equal(new Set(results.map(r => r.paymentDocId)).size, 1, 'and one payment');
    assert.equal(await cash(), money - 1000000); assert.equal(await balance(mill), 0);
    assert.equal((await onHand(item)).quantityMilli, 100000);
    refused(await post('/stock/documents', { ...body, payment: { ...body.payment, amountPaisa: 1 } }), 409);
    const line = (await entry(results[0].docId)).lines[0].lineId;
    await save(stockBody('purchase_return', [{ sourceLineId: line, unit: 'bag', quantity: '1' }], { sourceDocId: results[0].docId }, '2025-01-02'));
    assert.equal(await balance(mill), 500000);
    assert.equal(await cash(), money - 1000000);
  });
  await check('if the payment cannot be made, the purchase and its stock are not saved either', async () => {
    const before = await tableCounts(), debt = await balance(supplier);
    refused(await tryStock(stockBody('purchase', [bags(feed, '1', 5000)], { accountId: supplier,
      payment: { from: { place: 'cash' }, amountPaisa: 999_999_999_999, requestId: randomUUID() } })), 409);
    assert.deepEqual(await tableCounts(), before); assert.equal(await balance(supplier), debt);
  });
  await check('free goods are marked as free, never silently costed at zero', async () => {
    const item = await product('Bonus');
    const doc = await save(stockBody('purchase', [bags(item, '1', 0, { free: true })], { accountId: supplier }));
    assert.equal((await entry(doc)).document.amountPaisa, 0);
    refused(await tryStock(stockBody('purchase', [{ productId: item, unit: 'kg', quantity: '0.001', ratePaisa: '1' }], { accountId: supplier })), 400);
  });

  // ── Eggs ───────────────────────────────────────────────────────────────
  const eggStock = async () => ok(await get('/eggs'));
  const batch1 = { tags: { unitId: 2, batchId: 1 } }, batch2 = { tags: { unitId: 2, batchId: 2 } };
  await check('egg collection saves the true count of five types once, in one store that remembers the batch', async () => {
    const body = stockBody('egg_collection', [{ grade: 'normal', cartons: 2, trays: 3, loose: 7 }, { grade: 'broken', loose: 12 },
      { grade: 'goli', trays: 1 }, { grade: 'dirty', loose: 5 }, { grade: 'jumbo', cartons: 1 }], batch1);
    const money = await cash(), before = await tableCounts();
    const results = (await Promise.all([1, 2, 3, 4].map(() => post('/stock/documents', body)))).map(ok);
    assert.equal(new Set(results.map(r => r.docId)).size, 1);
    assert.equal((await tableCounts()).eggs - before.eggs, 5);
    await save(stockBody('egg_collection', [{ grade: 'normal', cartons: 1 }], { ...batch2, eggsPerCarton: 180 }));
    const eggs = await eggStock();
    assert.deepEqual(eggs.totals, { broken: 12, goli: 30, dirty: 5, normal: 997, jumbo: 360 });
    assert.deepEqual(eggs.batches.filter(r => r.grade === 'normal').map(r => [r.batchId, r.eggs]), [[1, 817], [2, 180]]);
    assert.deepEqual([eggs.costPaisa, eggs.costMissing], [null, true], 'egg cost is flagged missing, not zero');
    assert.equal(await cash(), money);
    const saved = await entry(results[0].docId);
    assert.deepEqual(saved.eggs[0], { batchId: 1, grade: 'normal', cartons: 2, trays: 3, loose: 7, eggsPerCarton: 360, eggs: 817 });
    const fixed = await save(stockBody('egg_collection', [{ grade: 'normal', loose: 800 }],
      { ...batch1, replaces: { docId: results[0].docId, reason: 'recount' } }));
    assert.deepEqual((await eggStock()).totals, { broken: 0, goli: 0, dirty: 0, normal: 980, jumbo: 0 });
    ok(await voidStock(fixed));
    assert.equal((await eggStock()).totals.normal, 180);
  });
  await check('eggs need a real batch of that farm, and opening eggs are entered once per batch', async () => {
    const eggs = [{ grade: 'normal', loose: 1 }];
    refused(await tryStock(stockBody('egg_collection', eggs)), 400);
    refused(await tryStock(stockBody('egg_collection', eggs, { tags: { unitId: 1, flockId: 1 } })), 400);
    refused(await tryStock(stockBody('egg_collection', eggs, { tags: { unitId: 1, batchId: 1 } })), 404);
    refused(await tryStock(stockBody('egg_collection', eggs, batch2, '2025-01-31')), 400);
    await save(stockBody('opening_eggs', [{ grade: 'normal', cartons: 1 }], batch1));
    refused(await tryStock(stockBody('opening_eggs', eggs, batch1)), 409);
  });

  // ── Permissions and separation ─────────────────────────────────────────
  const workerId = (await q("SELECT user_id FROM users WHERE username='worker'")).rows[0].user_id;
  const grant = async list => ok(await req('PUT', `/api/company/staff/${workerId}/permissions`, { permissions: list }, owner));
  worker = await login('worker');
  const moneyKeys = value => JSON.stringify(value).match(/"[A-Za-z]*(Paisa|paisa)":(?!null)/g) ?? [];
  await check('a farm login can record quantities and never receives a cost or price', async () => {
    refused(await get('/stock', worker), 403);
    refused(await post('/stock/documents', stockBody('egg_collection', [{ grade: 'normal', loose: 1 }], batch1), worker), 403);
    await grant(['stock.view', 'stock.issue', 'eggs.collect']);
    await save(stockBody('egg_collection', [{ grade: 'normal', loose: 30 }], batch1), worker);
    const issued = await save(stockBody('farm_issue', [kg(feed, '1')], flock), worker);
    for (const path of ['/stock', '/products', '/eggs', '/stock/documents', '/stock/documents/' + issued,
      '/stock/documents/' + purchase1, `/stock/products/${feed}/movements`]) {
      const body = ok(await get(path, worker));
      assert.deepEqual(moneyKeys(body), [], path);
      assert.ok(!JSON.stringify(body).includes('Feed Mill'), 'no supplier name: ' + path);
    }
    refused(await get('/stock/farm-costs?flockId=1', worker), 403);
    refused(await get('/documents', worker), 403);
    refused(await post('/stock/documents', stockBody('purchase', [bags(feed, '1', 1)], { accountId: supplier }), worker), 403);
    refused(await post('/stock/documents', stockBody('opening_eggs', [{ grade: 'normal', loose: 1 }], batch2), worker), 403);
    refused(await post('/products', { name: 'x', category: 'feed', baseUnit: 'kg' }, worker), 403);
    refused(await post(`/stock/documents/${issued}/void`, { reason: 'x' }, worker), 403);
    refused(await post('/stock/documents', stockBody('farm_issue', [kg(feed, '1')], { ...flock, replaces: { docId: issued, reason: 'x' } }), worker), 403);
  });
  await check('buying does not allow paying, and money and stock screens cannot void each other\'s entries', async () => {
    await grant(['stock.purchase']);
    const paying = stockBody('purchase', [bags(feed, '1', 5000)], { accountId: supplier,
      payment: { from: { place: 'cash' }, amountPaisa: 1, requestId: randomUUID() } });
    refused(await post('/stock/documents', paying, worker), 403);
    await grant(['money.void', 'money.pay', 'money.receive']);
    refused(await post(`/stock/documents/${purchase1}/void`, { reason: 'x' }, worker), 403);
    assert.match(refused(await post(`/documents/${purchase1}/void`, { reason: 'x' }, worker), 409), /stock screen/);
    assert.match(refused(await post('/documents', { kind: 'receipt', date: '2025-03-01', amountPaisa: 1, requestId: randomUUID(),
      accountId: customer, to: { place: 'cash' }, replaces: { docId: purchase1, reason: 'x' } }, worker), 409), /stock screen/);
    const receipt = ok(await post('/documents', { kind: 'receipt', date: '2025-03-01', amountPaisa: 1, requestId: randomUUID(),
      accountId: customer, to: { place: 'cash' } })).docId;
    assert.match(refused(await voidStock(receipt), 409), /money screen/);
    assert.match(refused(await tryStock(stockBody('purchase', [bags(feed, '1', 5)], { accountId: supplier, replaces: { docId: receipt, reason: 'x' } })), 409), /money screen/);
  });
  await check('another business cannot see or use this stock', async () => {
    assert.deepEqual(ok(await get('/stock', other)).stock, []);
    assert.deepEqual(ok(await get('/eggs', other)).batches, []);
    refused(await get('/stock/documents/' + purchase1, other), 404);
    const mine = ok(await post('/accounts', { kind: 'supplier', name: 'Other supplier' }, other)).accountId;
    refused(await post('/stock/documents', stockBody('purchase', [bags(feed, '1', 1)], { accountId: mine }), other), 404);
    refused(await post(`/stock/documents/${purchase1}/void`, { reason: 'x' }, other), 404);
    refused(await req('PUT', '/api/company/products/' + feed, { name: 'x', category: 'feed', active: true, version: 1, units: [] }, other), 404);
  });
  await check('the old SQL endpoint and direct changes cannot touch the stock book', async () => {
    for (const table of CORE_TABLES) {
      const r = await req('POST', '/api/db/get', { sql: `SELECT * FROM ${table}` }, owner);
      assert.equal(r.json().success, false, table);
    }
    for (const sql of ['DELETE FROM core_stock_moves', 'UPDATE core_stock_moves SET cost_paisa=0', 'UPDATE core_stock_lines SET amount_paisa=0',
      'DELETE FROM core_egg_moves', 'UPDATE core_egg_moves SET eggs=1', 'DELETE FROM core_lots', 'DELETE FROM core_products']) {
      const c = await runtime.connect();
      try { await assert.rejects(c.query(sql), error => error.code === '42501', sql); } finally { c.release(); }
    }
  });

  // ── Simultaneous use ───────────────────────────────────────────────────
  await check('people issuing or returning at the same moment cannot take the same last stock', async () => {
    const item = await product('Last bags');
    const bought = await save(stockBody('purchase', [bags(item, '3', 5000)], { accountId: supplier }, '2025-01-01'));
    const line = (await entry(bought)).lines[0].lineId;
    await calm();
    const attempts = Array.from({ length: 10 }, (_, i) => req('POST', '/api/company/stock/documents', i % 2
      ? stockBody('farm_issue', [{ productId: item, unit: 'bag', quantity: '1' }], flock)
      : stockBody('purchase_return', [{ sourceLineId: line, unit: 'bag', quantity: '1' }], { sourceDocId: bought }), owner));
    const statuses = (await Promise.all(attempts)).map(r => r.statusCode).sort();
    assert.deepEqual(statuses, [200, 200, 200, ...Array(7).fill(409)]);
    assert.deepEqual([(await onHand(item)).quantityMilli, (await onHand(item)).costPaisa], [0, 0]);
    await invariants();
  });

  // ── Many random edits ──────────────────────────────────────────────────
  await check('after 160 random issues, returns, corrections and voids, every total still adds up', async () => {
    const item = await product('Random');
    await save(stockBody('opening_stock', [{ productId: item, unit: 'kg', quantity: '97', ratePaisa: '33.333333' }], {}, '2025-01-01'));
    await save(stockBody('purchase', [{ productId: item, unit: 'bag', quantity: '3', ratePaisa: '500001' }], { accountId: supplier }, '2025-01-02'));
    const bought = (await onHand(item)).costPaisa, startCost = (await flockCost()).totalPaisa;
    let seed = 20261201;
    const random = n => (seed = (seed * 48271) % 2147483647) % n;
    const issues = [], returns = [];
    let accepted = 0, rejected = 0;
    const attempt = async (promise, onOk) => {
      const r = await promise;
      if (r.statusCode === 200) { accepted++; onOk(r.json()); } else { assert.equal(r.statusCode, 409, r.body); rejected++; }
    };
    for (let step = 0; step < 160; step++) {
      const quantity = String((1 + random(40000)) / 1000), action = random(6);
      if (action <= 1 || !issues.length) {
        await attempt(tryStock(stockBody('farm_issue', [kg(item, quantity)], flock, '2025-02-01')), r => issues.push(r.docId));
      } else if (action === 2) {
        const source = issues[random(issues.length)];
        const line = (await entry(source)).lines[0].lineId;
        await attempt(tryStock(stockBody('farm_return', [{ sourceLineId: line, unit: 'kg', quantity }], { sourceDocId: source }, '2025-02-02')),
          r => returns.push(r.docId));
      } else if (action === 3 && returns.length) {
        const i = random(returns.length);
        await attempt(voidStock(returns[i]), () => returns.splice(i, 1));
      } else if (action === 4) {
        const i = random(issues.length);
        await attempt(voidStock(issues[i]), () => issues.splice(i, 1));
      } else {
        const i = random(issues.length);
        await attempt(tryStock(stockBody('farm_issue', [kg(item, quantity)], { ...flock, replaces: { docId: issues[i], reason: 'random edit' } }, '2025-02-01')),
          r => { issues[i] = r.docId; });
      }
      const stock = await onHand(item);
      assert.equal(stock.costPaisa + (await flockCost()).totalPaisa - startCost, bought, `value is never made or lost (step ${step})`);
      if (step % 20 === 19) await invariants();
    }
    assert.ok(accepted > 60 && rejected > 0, `accepted ${accepted}, refused ${rejected}`);
    await invariants();
  });

  await check('deleting a whole business still removes its stock records', async () => {
    await q('SELECT admin_delete_farm(1)');
    for (const table of CORE_TABLES) {
      assert.equal((await q(`SELECT count(*)::int AS n FROM ${table} WHERE farm_id=1`)).rows[0].n, 0, table);
    }
  });

  console.log(`\nALL CHECKS PASSED — ${passed} checks (2.0 stock)`);
} finally {
  await app?.close().catch(() => {});
  await runtime?.end().catch(() => {});
  await f.pool.query(`DROP SCHEMA IF EXISTS ${f.schema}_meta CASCADE`);
  if (created) await f.pool.query(`DROP OWNED BY ${role}`);
  await f.pool.query(`DROP SCHEMA IF EXISTS ${f.schema} CASCADE`);
  if (created) await f.pool.query(`DROP ROLE ${role}`);
  await f.pool.end();
}
