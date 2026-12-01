// 2.0 sales and accounts against real PostgreSQL, through the API with the
// restricted login. One scratch schema and one throwaway role, removed at the
// end. Made-up data only.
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

if (!loadEnv()) { console.log('SKIP — no DATABASE_URL configured'); process.exit(0); }
const { Pool } = createRequire(new URL('../../server/package.json', import.meta.url))('pg');
const f = await createScratchDb('sales'), q = (s, v = []) => f.pool.query(s, v);
const role = 'vp_sales_rt_' + randomBytes(6).toString('hex');
const password = 'Sales verification password 2026', origin = 'http://localhost:4200';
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
    await seed.query("INSERT INTO batches(batch_id,farm_id,batch_name,start_date,initial_birds,unit_id) VALUES(1,1,'Batch 1','2025-01-01',100,2),(2,1,'Batch 2','2025-01-01',50,2)");
    await seed.query("INSERT INTO core_health_days(farm_id,batch_id,day_number,business_date,total_birds,mortality,created_by) VALUES(1,1,10,'2025-01-10',100,10,1)");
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
  const get = async (path, cookie = owner) => { await calm(); return req('GET', '/api/company' + path, undefined, cookie); };
  const body = (kind, extra, date = '2025-03-01') => ({ kind, date, requestId: randomUUID(), ...extra });
  const sell = async (b, cookie = owner) => ok(await post('/sales', b, cookie)).docId;
  const stock = async b => ok(await post('/stock/documents', b)).docId;
  const money = async b => ok(await post('/documents', b)).docId;
  const sale = async docId => ok(await get('/sales/' + docId));
  const voidSale = (docId, reason = 'test correction') => post(`/sales/${docId}/void`, { reason });
  const account = async (kind, name) => ok(await post('/accounts', { kind, name })).accountId;
  const statement = async key => ok(await get('/accounts/' + key));
  const balance = async key => (await statement(key)).balancePaisa;
  const balances = async () => ok(await get('/balances'));
  const eggs = async () => ok(await get('/eggs'));
  const onHand = async productId => ok(await get('/stock')).stock.find(s => s.productId === productId);
  const moneyRows = async () => (await q('SELECT count(*)::int AS n FROM core_money_entries')).rows[0].n;
  const counts = async () => (await q(`SELECT (SELECT count(*) FROM core_documents) AS docs,(SELECT count(*) FROM core_stock_moves) AS moves,
    (SELECT count(*) FROM core_egg_moves) AS eggs,(SELECT count(*) FROM core_account_entries) AS ledger,
    (SELECT count(*) FROM core_money_entries) AS money,(SELECT count(*) FROM core_sale_lines) AS lines`)).rows[0];
  const flockTag = { tags: { unitId: 1, flockId: 1 } };
  const batchTag = batchId => ({ tags: { unitId: 2, batchId } });
  const cash = { place: 'cash' };

  async function invariants() {
    const wrong = (await q(`SELECT d.doc_id,d.kind FROM core_documents d WHERE d.kind IN ('sale','sales_return','bird_sale','egg_sale','hen_sale')
      AND d.amount_paisa<>COALESCE((SELECT SUM(sale_paisa) FROM core_stock_lines s WHERE s.doc_id=d.doc_id),0)
        + COALESCE((SELECT SUM(amount_paisa) FROM core_sale_lines s WHERE s.doc_id=d.doc_id),0)`)).rows;
    assert.deepEqual(wrong, [], 'every sale total is the sum of its lines');
    const ledger = (await q(`SELECT d.doc_id FROM core_documents d LEFT JOIN core_account_entries e USING(farm_id,doc_id)
      WHERE d.kind IN ('sale','sales_return','bird_sale','egg_sale','hen_sale') GROUP BY d.doc_id
      HAVING COALESCE(SUM(e.amount_paisa),0)<>CASE WHEN d.kind='sales_return' THEN -d.amount_paisa ELSE d.amount_paisa END`)).rows;
    assert.deepEqual(ledger, [], 'the buyer owes exactly the total');
    const cashInSales = (await q(`SELECT 1 FROM core_documents d JOIN core_money_entries m USING(farm_id,doc_id)
      WHERE d.kind IN ('sale','sales_return','bird_sale','egg_sale','hen_sale','egg_return')`)).rows;
    assert.deepEqual(cashInSales, [], 'money received is always its own receipt');
    const eggValue = (await q(`SELECT d.doc_id FROM core_documents d JOIN core_egg_moves m USING(farm_id,doc_id)
      WHERE d.kind='egg_sale' GROUP BY d.doc_id HAVING SUM(m.sale_paisa)<>d.amount_paisa`)).rows;
    assert.deepEqual(eggValue, [], 'batch shares add back to the egg sale');
    const negative = (await q(`SELECT m.batch_id,m.grade FROM core_egg_moves m JOIN core_documents d USING(farm_id,doc_id)
      WHERE d.voided_at IS NULL GROUP BY m.batch_id,m.grade HAVING SUM(m.eggs)<0`)).rows;
    assert.deepEqual(negative, []);
    assert.deepEqual(ok(await get('/check')).allocations.wrong, []);
  }

  const customer = await account('customer', 'Retail Customer');
  const broker = await account('broker', 'Broker One');
  const supplier = await account('supplier', 'Feed Mill');
  const feed = ok(await post('/products', { name: 'Layer Feed', category: 'feed', baseUnit: 'kg',
    units: [{ name: 'bag', size: '50', stockUnit: true, salePricePaisa: 600000 }, { name: 'kg', size: '1', salePricePaisa: 13000 }] })).productId;
  await stock(body('opening_stock', { lines: [{ productId: feed, unit: 'bag', quantity: '2', ratePaisa: '500000' }] }, '2025-01-01'));
  await stock(body('purchase', { accountId: supplier, lines: [{ productId: feed, unit: 'bag', quantity: '2', ratePaisa: '550000' }] }, '2025-01-05'));
  await money(body('opening_cash', { amountPaisa: 10_000_000 }, '2025-01-01'));
  const feedLine = (quantity, unit, ratePaisa, extra = {}) => ({ productId: feed, unit, quantity, ratePaisa, ...extra });

  // ── Product sales ──────────────────────────────────────────────────────
  let first;
  await check('a loose sale takes a fifth of a bag at a fifth of its cost, at its own loose price, with no money', async () => {
    const before = await moneyRows();
    first = await sell(body('sale', { accountId: customer, lines: [feedLine('10', 'kg', '13000')] }));
    const saved = await sale(first);
    assert.equal(saved.sale.amountPaisa, 130000);
    assert.deepEqual([saved.goods[0].quantity, saved.goods[0].unit, saved.goods[0].amountPaisa, saved.goods[0].costPaisa],
      ['10', 'kg', 130000, 100000]);
    assert.equal(await balance(customer), 130000);
    assert.deepEqual([(await onHand(feed)).whole, (await onHand(feed)).looseMilli], [3, 40000]);
    assert.equal(await moneyRows(), before);
    assert.equal(saved.sale.number, 1);
  });
  await check('only a customer or broker can buy, totals come from the server, and stock cannot be oversold', async () => {
    const before = await counts();
    refused(await post('/sales', body('sale', { accountId: supplier, lines: [feedLine('1', 'kg', '1')] })), 400);
    refused(await post('/sales', body('sale', { accountId: customer, amountPaisa: 1, lines: [feedLine('1', 'kg', '1')] })), 400);
    refused(await post('/sales', body('sale', { accountId: customer, lines: [feedLine('1', 'kg', '0')] })), 400);
    refused(await post('/sales', body('sale', { accountId: customer, lines: [feedLine('190.001', 'kg', '1')] })), 409);
    refused(await post('/sales', body('sale', { accountId: customer, lines: [feedLine('100', 'kg', '1'), feedLine('90.001', 'kg', '1')] })), 409);
    assert.deepEqual(await counts(), before);
  });
  await check('a sale paid on the spot saves the sale and one receipt together, once, and a failed receipt saves neither', async () => {
    const walkIn = await account('customer', 'Counter Customer');
    const start = (await balances()).cashPaisa;
    const b = body('sale', { accountId: walkIn, lines: [feedLine('1', 'bag', '600000')],
      receipt: { to: cash, amountPaisa: 600000, requestId: randomUUID() } });
    const results = (await Promise.all([1, 2, 3, 4].map(() => post('/sales', b)))).map(ok);
    assert.equal(new Set(results.map(r => r.docId)).size, 1);
    assert.equal(new Set(results.map(r => r.receiptDocId)).size, 1);
    assert.equal((await balances()).cashPaisa, start + 600000);
    assert.equal(await balance(walkIn), 0);
    assert.equal((await sale(results[0].docId)).settledPaisa, 600000);
    const before = await counts();
    refused(await post('/sales', body('sale', { accountId: walkIn, lines: [feedLine('1', 'kg', '13000')],
      receipt: { to: { place: 'bank', bankAccountId: 999 }, amountPaisa: 1, requestId: randomUUID() } })), 404);
    assert.deepEqual(await counts(), before);
  });
  await check('paying before the sale or after it leaves the same account', async () => {
    const early = await account('customer', 'Pays First'), late = await account('customer', 'Pays Later');
    const receipt = who => body('receipt', { accountId: who, amountPaisa: 50000, to: cash }, '2025-02-01');
    const goods = who => body('sale', { accountId: who, lines: [feedLine('10', 'kg', '13000')] }, '2025-02-02');
    await money(receipt(early)); await sell(goods(early));
    await sell(goods(late)); await money(receipt(late));
    const shape = s => s.entries.map(e => [e.kind, e.date, e.amountPaisa, e.openPaisa]);
    assert.deepEqual(shape(await statement(early)), shape(await statement(late)));
    assert.equal(await balance(early), 80000);
  });

  // ── Sales returns ──────────────────────────────────────────────────────
  await check('goods returned by a buyer go back at their old cost and lower the account by what they were charged', async () => {
    const buyer = await account('customer', 'Returner');
    const before = await onHand(feed);
    const sold = await sell(body('sale', { accountId: buyer, lines: [feedLine('3', 'kg', '33.333333')],
      receipt: { to: cash, amountPaisa: 100, requestId: randomUUID() } }));
    const line = (await sale(sold)).goods[0];
    assert.equal(line.amountPaisa, 100);
    const money0 = await moneyRows();
    const back = quantity => body('sales_return', { sourceDocId: sold, lines: [{ sourceLineId: line.lineId, unit: 'kg', quantity }] }, '2025-03-02');
    refused(await post('/sales', back('3.001')), 409);
    const parts = [];
    for (let i = 0; i < 3; i++) parts.push(await sell(back('1')));
    const values = [];
    for (const doc of parts) values.push((await sale(doc)).sale.amountPaisa);
    assert.equal(values.reduce((a, b) => a + b), 100, values.join());
    refused(await post('/sales', back('0.001')), 409);
    assert.equal(await balance(buyer), -100, 'they had paid, so it is now their advance');
    assert.equal(await moneyRows(), money0, 'a return moves no money');
    assert.deepEqual([(await onHand(feed)).quantityMilli, (await onHand(feed)).costPaisa], [before.quantityMilli, before.costPaisa]);
    assert.match(refused(await voidSale(sold), 409), /Void them first/);
    for (const doc of parts) ok(await voidSale(doc));
    ok(await voidSale(sold));
    assert.equal(await balance(buyer), -100);
    await invariants();
  });

  // ── Bird sales ─────────────────────────────────────────────────────────
  let birdSale;
  await check('a bird sale is loaded weight minus empty weight, times the rate, tagged to its flock', async () => {
    const b = body('bird_sale', { accountId: broker, ...flockTag, emptyWeight: '2150.5', loadedWeight: '5320.75', ratePaisa: '38550',
      vehicle: 'ABC-123', driverName: 'Test Driver' });
    birdSale = await sell(b);
    const saved = await sale(birdSale);
    assert.equal(saved.items[0].netWeight, 3170250);
    assert.equal(saved.sale.amountPaisa, 122213138, '3170.25 kg x 38550 paisa = 122213137.5, rounded half-up');
    assert.deepEqual([saved.sale.flockName, saved.sale.details.vehicle, saved.sale.details.driverName], ['Flock 1', 'ABC-123', 'Test Driver']);
    assert.equal(await balance(broker), 122213138);
    assert.equal(ok(await post('/sales', b)).replayed, true);
    refused(await post('/sales', body('bird_sale', { accountId: broker, emptyWeight: '1', loadedWeight: '2', ratePaisa: '1' })), 400);
    refused(await post('/sales', body('bird_sale', { accountId: broker, ...flockTag, emptyWeight: '2', loadedWeight: '2', ratePaisa: '1' })), 400);
  });
  await check('a broker paying our supplier directly lowers both debts and leaves cash and bank alone', async () => {
    const figures = await balances(), owedToMill = await balance(supplier), owedByBroker = await balance(broker), rows = await moneyRows();
    await money(body('broker_to_supplier', { brokerId: broker, supplierId: supplier, amountPaisa: 500000, brokerSettlesDocId: birdSale }));
    assert.equal(await balance(broker), owedByBroker - 500000);
    assert.equal(await balance(supplier), owedToMill + 500000);
    assert.deepEqual(await balances(), figures); assert.equal(await moneyRows(), rows);
    assert.equal((await sale(birdSale)).settledPaisa, 500000);
  });

  // ── Eggs ───────────────────────────────────────────────────────────────
  const collect = (batchId, lines, date) => stock(body('egg_collection', { ...batchTag(batchId), lines }, date));
  await collect(1, [{ grade: 'normal', cartons: 2 }, { grade: 'broken', loose: 40 }, { grade: 'goli', loose: 100 }], '2025-02-01');
  await collect(2, [{ grade: 'normal', cartons: 1 }], '2025-02-02');
  await collect(1, [{ grade: 'normal', cartons: 1 }], '2025-02-03');
  const byBatch = async grade => (await eggs()).batches.filter(r => r.grade === grade).map(r => [r.batchId, r.eggs]);
  const eggLine = (grade, basis, quantity, ratePaisa, extra = {}) => ({ grade, basis, quantity, ratePaisa, ...extra });

  let eggSale;
  await check('one egg sale prices several types per egg, per tray or per carton and takes the oldest eggs first', async () => {
    // 720 from batch 1 (1 Feb), then batch 2 (2 Feb) before batch 1's later eggs.
    eggSale = await sell(body('egg_sale', { accountId: customer, lines: [
      eggLine('normal', 'carton', 2, '1000000'), eggLine('normal', 'tray', 4, '90000'),
      eggLine('broken', 'egg', 15, '1000'), eggLine('goli', 'tray', 1, '75000')] }));
    const saved = await sale(eggSale);
    assert.deepEqual(saved.items.map(i => [i.grade, i.basis, i.quantity, i.eggs, i.amountPaisa]),
      [['normal', 'carton', 2, 720, 2000000], ['normal', 'tray', 4, 120, 360000], ['broken', 'egg', 15, 15, 15000], ['goli', 'tray', 1, 30, 75000]]);
    assert.equal(saved.sale.amountPaisa, 2450000);
    assert.deepEqual(await byBatch('normal'), [[1, 360], [2, 240]]);
    assert.deepEqual(await byBatch('broken'), [[1, 25]]);
    assert.deepEqual(await byBatch('goli'), [[1, 70]]);
    const shares = (await q(`SELECT batch_id,SUM(sale_paisa)::bigint AS value FROM core_egg_moves WHERE doc_id=$1 GROUP BY batch_id ORDER BY batch_id`, [eggSale])).rows;
    assert.deepEqual(shares.map(r => [r.batch_id, r.value]), [[1, 2090000], [2, 360000]]);
    await invariants();
  });
  await check('egg stock is limited by type, date and the picked batch, and broken eggs are a separate stock', async () => {
    const before = await counts();
    refused(await post('/sales', body('egg_sale', { accountId: customer, lines: [eggLine('broken', 'egg', 26, '1')] })), 409);
    refused(await post('/sales', body('egg_sale', { accountId: customer, lines: [eggLine('normal', 'egg', 601, '1')] })), 409);
    refused(await post('/sales', body('egg_sale', { accountId: customer, lines: [eggLine('normal', 'egg', 1, '1')] }, '2025-01-31')), 409);
    refused(await post('/sales', body('egg_sale', { accountId: customer, lines: [eggLine('normal', 'egg', 241, '1', { batchId: 2 })] })), 409);
    refused(await post('/sales', body('egg_sale', { accountId: customer, lines: [eggLine('normal', 'egg', 300, '1'), eggLine('normal', 'egg', 301, '1')] })), 409);
    refused(await post('/sales', body('egg_sale', { accountId: customer, lines: [eggLine('jumbo', 'egg', 1, '1')] })), 409);
    assert.deepEqual(await counts(), before);
  });
  await check('an egg return is a swap: Normal goes out, other eggs come back, broken are waste and no money moves', async () => {
    const before = await counts(), account0 = await balance(customer), cash0 = await balances();
    const swap = await sell(body('egg_return', { accountId: customer, ...batchTag(1), lines: [
      { grade: 'broken', loose: 10 }, { grade: 'goli', trays: 1 }, { grade: 'dirty', loose: 5 }, { grade: 'jumbo', loose: 2 }] }, '2025-03-02'));
    assert.deepEqual(await byBatch('normal'), [[1, 313], [2, 240]]);
    assert.deepEqual(await byBatch('goli'), [[1, 100]]);
    assert.deepEqual(await byBatch('dirty'), [[1, 5]]);
    assert.deepEqual(await byBatch('jumbo'), [[1, 2]]);
    assert.deepEqual(await byBatch('broken'), [[1, 25]], 'returned broken eggs are not restocked');
    const after = await counts();
    assert.deepEqual([after.ledger - before.ledger, after.money - before.money], [0, 0]);
    assert.equal(await balance(customer), account0); assert.deepEqual(await balances(), cash0);
    assert.equal((await sale(swap)).sale.details.returned.find(r => r.grade === 'broken').eggs, 10);
    refused(await post('/sales', body('egg_return', { ...batchTag(1), lines: [{ grade: 'broken', loose: 314 }] }, '2025-03-02')), 409);
    refused(await post('/sales', body('egg_return', { ...batchTag(1), lines: [{ grade: 'normal', loose: 1 }] })), 400);
    refused(await post('/sales', body('egg_return', { lines: [{ grade: 'broken', loose: 1 }] })), 400);
    const used = await sell(body('egg_sale', { accountId: customer, lines: [eggLine('jumbo', 'egg', 2, '2000')] }, '2025-03-03'));
    refused(await voidSale(swap), 409);
    ok(await voidSale(used)); ok(await voidSale(swap));
    assert.deepEqual(await byBatch('normal'), [[1, 360], [2, 240]]);
    await invariants();
  });
  await check('correcting an egg sale puts its eggs back first, and eggs already sold cannot be un-collected', async () => {
    const fixed = await sell(body('egg_sale', { accountId: customer, lines: [eggLine('normal', 'carton', 3, '1000000')],
      replaces: { docId: eggSale, reason: 'wrong quantity' } }));
    assert.deepEqual(await byBatch('normal'), [[1, 360]]);
    const collection = (await q("SELECT doc_id FROM core_documents WHERE kind='egg_collection' ORDER BY doc_id LIMIT 1")).rows[0].doc_id;
    refused(await post(`/stock/documents/${collection}/void`, { reason: 'x' }), 409);
    ok(await voidSale(fixed));
    assert.deepEqual(await byBatch('normal'), [[1, 1080], [2, 360]]);
    await invariants();
  });

  // ── Hen sales ──────────────────────────────────────────────────────────
  await check('hens are sold per hen or by net weight, and never more than the batch has left', async () => {
    assert.equal(ok(await get('/hens-alive?batchId=1')).alive, 90, '100 placed less 10 dead');
    const perHen = await sell(body('hen_sale', { accountId: broker, ...batchTag(1), basis: 'hen', hens: 40, ratePaisa: '45000' }));
    assert.equal((await sale(perHen)).sale.amountPaisa, 1800000);
    const byWeight = await sell(body('hen_sale', { accountId: broker, ...batchTag(1), basis: 'kg', hens: 50, emptyWeight: '1000',
      loadedWeight: '1090.5', ratePaisa: '30000' }));
    assert.deepEqual([(await sale(byWeight)).items[0].netWeight, (await sale(byWeight)).sale.amountPaisa], [90500, 2715000]);
    assert.equal(ok(await get('/hens-alive?batchId=1')).alive, 0);
    assert.match(refused(await post('/sales', body('hen_sale', { accountId: broker, ...batchTag(1), basis: 'hen', hens: 1, ratePaisa: '1' })), 409), /Only 0 hens/);
    refused(await post('/sales', body('hen_sale', { accountId: broker, ...batchTag(2), basis: 'hen', hens: 1, ratePaisa: '1', loadedWeight: '2' })), 400);
    ok(await voidSale(perHen));
    assert.equal(ok(await get('/hens-alive?batchId=1')).alive, 40);
    await calm();
    const rush = Array.from({ length: 8 }, () => req('POST', '/api/company/sales',
      body('hen_sale', { accountId: broker, ...batchTag(1), basis: 'hen', hens: 20, ratePaisa: '45000' }), owner));
    assert.deepEqual((await Promise.all(rush)).map(r => r.statusCode).sort(), [200, 200, ...Array(6).fill(409)]);
  });

  // ── Numbers, screens and permissions ───────────────────────────────────
  await check('bill and voucher numbers are never repeated or reused, even when saved at the same moment', async () => {
    await calm();
    const many = (await Promise.all(Array.from({ length: 6 }, () => req('POST', '/api/company/documents',
      body('receipt', { accountId: customer, amountPaisa: 1, to: cash }), owner)))).map(ok);
    const numbers = (await q("SELECT doc_number FROM core_documents WHERE kind='receipt' ORDER BY doc_number")).rows.map(r => r.doc_number);
    assert.deepEqual(numbers, numbers.map((_, i) => i + 1));
    const last = Math.max(...numbers);
    ok(await post(`/documents/${many[0].docId}/void`, { reason: 'x' }));
    const next = await money(body('receipt', { accountId: customer, amountPaisa: 1, to: cash }));
    assert.equal((await q('SELECT doc_number FROM core_documents WHERE doc_id=$1', [next])).rows[0].doc_number, last + 1);
    assert.equal(ok(await get('/sales?kind=bird_sale')).sales[0].number, 1);
  });
  await check('money, stock and sales screens can only void their own entries', async () => {
    assert.match(refused(await post(`/documents/${birdSale}/void`, { reason: 'x' }), 409), /sales screen/);
    assert.match(refused(await post(`/stock/documents/${first}/void`, { reason: 'x' }), 409), /sales screen/);
    const receipt = await money(body('receipt', { accountId: customer, amountPaisa: 1, to: cash }));
    assert.match(refused(await voidSale(receipt), 409), /money screen/);
    const opening = (await q("SELECT doc_id FROM core_documents WHERE kind='opening_stock'")).rows[0].doc_id;
    assert.match(refused(await voidSale(opening), 409), /stock screen/);
    refused(await post('/sales', body('hen_sale', { accountId: broker, ...batchTag(2), basis: 'hen', hens: 1, ratePaisa: '1',
      replaces: { docId: birdSale, reason: 'x' } })), 409);
  });
  await check('a broker who is also a customer can be linked and both balances seen, without merging them', async () => {
    const alsoCustomer = await account('customer', 'Broker One (shop)');
    refused(await req('PUT', `/api/company/accounts/${broker}/link`, { otherId: supplier }, owner), 400);
    ok(await req('PUT', `/api/company/accounts/${broker}/link`, { otherId: alsoCustomer }, owner));
    const seen = await statement(alsoCustomer);
    assert.deepEqual([seen.balancePaisa, seen.linked.accountId, seen.linked.balancePaisa], [0, broker, await balance(broker)]);
    refused(await req('PUT', `/api/company/accounts/${customer}/link`, { otherId: broker }, owner), 409);
    ok(await req('PUT', `/api/company/accounts/${broker}/link`, { otherId: null }, owner));
    assert.equal((await statement(alsoCustomer)).linked, null);
  });
  const clerkId = (await q("SELECT user_id FROM users WHERE username='clerk'")).rows[0].user_id;
  const grant = async list => ok(await req('PUT', `/api/company/staff/${clerkId}/permissions`, { permissions: list }, owner));
  clerk = await login('clerk');
  await check('sales permissions are separate: selling is not receiving, viewing shows no cost, a farm login sees no names or prices', async () => {
    refused(await get('/sales', clerk), 403);
    refused(await get('/lookups', clerk), 403);
    await grant(['sales.create', 'sales.view']);
    const mine = await sell(body('sale', { accountId: customer, lines: [feedLine('1', 'kg', '13000')] }), clerk);
    refused(await post('/sales', body('sale', { accountId: customer, lines: [feedLine('1', 'kg', '13000')],
      receipt: { to: cash, amountPaisa: 1, requestId: randomUUID() } }), clerk), 403);
    refused(await post(`/sales/${mine}/void`, { reason: 'x' }, clerk), 403);
    assert.equal(ok(await get('/sales/' + mine, clerk)).goods[0].costPaisa, undefined);
    refused(await get('/balances', clerk), 403);
    await grant(['eggs.collect', 'stock.view', 'stock.issue']);
    const farmView = ok(await get('/lookups', clerk));
    assert.deepEqual([farmView.accounts, farmView.bankAccounts], [[], []]);
    assert.ok(farmView.products.every(p => p.units.every(u => u.salePricePaisa === null)));
    assert.equal(farmView.flocks.length, 1);
    refused(await get('/sales', clerk), 403);
    refused(await post('/sales', body('sale', { accountId: customer, lines: [feedLine('1', 'kg', '13000')] }), clerk), 403);
  });
  await check('another business cannot see or use these sales', async () => {
    assert.deepEqual(ok(await get('/sales', other)).sales, []);
    refused(await get('/sales/' + birdSale, other), 404);
    refused(await post(`/sales/${birdSale}/void`, { reason: 'x' }, other), 404);
    refused(await post('/sales', body('bird_sale', { accountId: broker, ...flockTag, emptyWeight: '1', loadedWeight: '2', ratePaisa: '1' }), other), 404);
    assert.deepEqual(ok(await get('/lookups', other)).accounts, []);
    await invariants();
  });

  console.log(`\nALL CHECKS PASSED — ${passed} checks (2.0 sales)`);
} finally {
  await app?.close().catch(() => {});
  await runtime?.end().catch(() => {});
  await f.pool.query(`DROP SCHEMA IF EXISTS ${f.schema}_meta CASCADE`);
  if (created) await f.pool.query(`DROP OWNED BY ${role}`);
  await f.pool.query(`DROP SCHEMA IF EXISTS ${f.schema} CASCADE`);
  if (created) await f.pool.query(`DROP ROLE ${role}`);
  await f.pool.end();
}
