// 2.0 reports against real PostgreSQL, through the API with the restricted login.
// One WORKED EXAMPLE: every expected figure below was added up by hand from the
// entries, in paisa, and is written as a number rather than recalculated. One
// scratch schema and one throwaway role, removed at the end. Made-up data only.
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
const f = await createScratchDb('reports'), q = (s, v = []) => f.pool.query(s, v);
const role = 'vp_reports_rt_' + randomBytes(6).toString('hex');
const password = 'Reports verification password 2026', origin = 'http://localhost:4200';
let app, runtime, created = false, passed = 0;
const check = async (label, fn) => { await fn(); passed++; console.log('  PASS  ' + label); };
const req = (method, url, payload, cookie) => app.inject({ method, url, payload, headers: { origin, ...(cookie ? { cookie } : {}) } });
const ok = r => { assert.equal(r.statusCode, 200, r.body); const b = r.json(); assert.equal(b.success, true, r.body); return b; };
const refused = (r, status) => { assert.equal(r.statusCode, status, r.body); assert.equal(r.json().success, false); return r.json().error; };
const login = async name => { const r = await req('POST', '/api/auth/login', { username: name, password }); ok(r); return r.headers['set-cookie'].split(';')[0]; };

try {
  await q(readFileSync(join(MIGRATIONS_DIR, '001_initial_schema.sql'), 'utf8'));
  await migrate(f.pool, { schema: f.schema, historySchema: f.schema + '_meta', baseline: true });
  const hp = await hashPassword(password);
  await q(`INSERT INTO farms(farm_id,farm_name,password_hash,business_type,staff_seat_limit)
    VALUES(1,'Test Business A','unused','all',3),(2,'Test Business B','unused','all',3)`);
  for (const [name, farm, kind] of [['owner', 1, 'farm_admin'], ['other', 2, 'farm_admin'], ['clerk', 1, 'staff']]) {
    await q('INSERT INTO users(username,farm_id,role,password_hash) VALUES($1,$2,$3,$4)', [name, farm, kind, hp]);
  }
  const secret = randomBytes(32).toString('base64url');
  await provisionRuntimeRole(f.pool, { role, password: secret, schema: f.schema }); created = true;
  const url = new URL(process.env.DATABASE_URL); url.username = role; url.password = secret; url.search = '';
  runtime = new Pool({ connectionString: url.toString(), max: 8 });
  ({ app } = await buildServer({ env: { ...process.env, NODE_ENV: 'development', AUTH_MODE: 'session', APP_ORIGIN: origin,
    SESSION_SECRET: randomBytes(32).toString('hex'), DATABASE_SCHEMA: f.schema }, pool: f.pool, runtimePool: runtime }));
  const owner = await login('owner'), other = await login('other');

  const calm = () => q('DELETE FROM auth_login_limits');
  const call = async (method, path, body, cookie = owner) => { await calm(); return req(method, '/api/company' + path, body, cookie); };
  const post = (path, body, cookie) => call('POST', path, body, cookie);
  const get = (path, cookie) => call('GET', path, undefined, cookie);
  const entry = (kind, date, extra) => ({ kind, date, requestId: randomUUID(), ...extra });
  const money = async (kind, date, extra) => ok(await post('/documents', entry(kind, date, extra))).docId;
  const stock = async (kind, date, extra) => ok(await post('/stock/documents', entry(kind, date, extra))).docId;
  const sale = async (kind, date, extra) => ok(await post('/sales', entry(kind, date, extra))).docId;
  const lineIds = async docId => ok(await get('/stock/documents/' + docId)).lines.map(l => l.lineId);
  const cash = { place: 'cash' };

  // ── The business ───────────────────────────────────────────────────────
  const north = ok(await post('/farm/farms', { module: 'broiler', name: 'North' })).unitId;
  const south = ok(await post('/farm/farms', { module: 'layer', name: 'South' })).unitId;
  const flock = ok(await post('/farm/flocks', { unitId: north, name: 'Flock 1', startDate: '2025-01-01' })).id;
  const batch = ok(await post('/farm/batches', { unitId: south, name: 'Batch 1', startDate: '2025-01-01', initialBirds: 500, breed: '' })).id;
  const toFlock = { unitId: north, flockId: flock }, toBatch = { unitId: south, batchId: batch };
  const account = async (kind, name) => ok(await post('/accounts', { kind, name })).accountId;
  const supplier = await account('supplier', 'Mill'), broker = await account('broker', 'Broker');
  const eggBuyer = await account('customer', 'Egg Buyer'), feedBuyer = await account('customer', 'Feed Buyer');
  const worker = await account('worker', 'Worker'), friend = await account('loan', 'Friend');
  const category = async (type, name) => ok(await post('/categories', { type, name })).categoryId;
  const power = await category('expense', 'Power'), scrap = await category('income', 'Scrap'), home = await category('personal', 'Home');
  const bank = ok(await post('/bank-accounts', { name: 'Test Bank', bankName: '', accountNumber: '' })).bankAccountId;
  const product = async (name, kind, baseUnit, units = []) => ok(await post('/products', { name, category: kind, baseUnit, units })).productId;
  const feed = await product('Feed', 'feed', 'kg', [{ name: 'bag', size: '50', stockUnit: true }]);
  const chicks = await product('Chicks', 'chicks', 'chick');
  const medicine = await product('Medicine', 'medicine', 'ml');

  await money('opening_cash', '2025-01-01', { amountPaisa: 10_000_000 });
  await stock('purchase', '2025-01-02', { accountId: supplier, lines: [
    { productId: feed, unit: 'bag', quantity: '10', ratePaisa: '500000' },
    { productId: chicks, unit: 'chick', quantity: '1000', ratePaisa: '10000' },
    { productId: medicine, unit: 'ml', quantity: '100', ratePaisa: '200' }] });

  // Flock 1: stock, running costs, one bird load, part paid.
  const issued = await stock('farm_issue', '2025-01-03', { tags: toFlock, lines: [
    { productId: chicks, unit: 'chick', quantity: '1000' }, { productId: feed, unit: 'bag', quantity: '4' },
    { productId: medicine, unit: 'ml', quantity: '50' }] });
  await stock('farm_return', '2025-01-20', { sourceDocId: issued,
    lines: [{ sourceLineId: (await lineIds(issued))[1], unit: 'bag', quantity: '1' }] });
  await money('expense', '2025-01-21', { amountPaisa: 300_000, from: cash, categoryId: power, tags: toFlock });
  await money('wage', '2025-01-22', { amountPaisa: 100_000, accountId: worker, tags: toFlock });
  await money('other_income', '2025-01-23', { amountPaisa: 50_000, to: cash, categoryId: scrap, tags: toFlock });
  const birds = await sale('bird_sale', '2025-01-30', { accountId: broker, tags: toFlock, emptyWeight: '1000', loadedWeight: '3000', ratePaisa: '10000' });
  const brokerPaid = await money('receipt', '2025-01-31', { amountPaisa: 5_000_000, accountId: broker, to: cash, settlesDocId: birds });

  // Batch 1: feed, eggs, one egg sale paid and one hen sale not paid.
  await stock('farm_issue', '2025-01-04', { tags: toBatch, lines: [{ productId: feed, unit: 'bag', quantity: '2' }] });
  await stock('egg_collection', '2025-01-25', { tags: toBatch, lines: [{ grade: 'normal', loose: 1000 }, { grade: 'broken', loose: 100 }] });
  await sale('egg_sale', '2025-02-01', { accountId: eggBuyer, lines: [{ grade: 'normal', basis: 'egg', quantity: 600, ratePaisa: '2000' }] });
  await sale('hen_sale', '2025-02-02', { accountId: eggBuyer, tags: toBatch, basis: 'hen', hens: 10, ratePaisa: '50000' });
  await money('receipt', '2025-02-03', { amountPaisa: 1_200_000, accountId: eggBuyer, to: cash });

  // Office: a feed sale, half a bag back, and entries that must NOT count.
  const feedSale = await sale('sale', '2025-02-10', { accountId: feedBuyer,
    lines: [{ productId: feed, unit: 'bag', quantity: '2', ratePaisa: '600000' }],
    receipt: { to: cash, amountPaisa: 450_000, requestId: randomUUID() } });
  const feedSaleLine = ok(await get('/stock/documents/' + feedSale)).lines[0].lineId;
  await sale('sales_return', '2025-02-11', { sourceDocId: feedSale, lines: [{ sourceLineId: feedSaleLine, unit: 'bag', quantity: '0.5' }] });
  await money('expense', '2025-02-15', { amountPaisa: 40_000, from: cash, categoryId: power });
  const mistake = await money('expense', '2025-02-15', { amountPaisa: 999_999, from: cash, categoryId: power });
  ok(await post(`/documents/${mistake}/void`, { reason: 'typed twice' }));
  await money('personal_expense', '2025-02-16', { amountPaisa: 70_000, from: cash, categoryId: home });
  await money('payment', '2025-02-17', { amountPaisa: 20_000, accountId: friend, from: cash });
  const truck = ok(await post('/assets', { name: 'Truck' })).assetId;
  await money('asset_purchase', '2025-02-18', { amountPaisa: 500_000, from: cash, assetId: truck });
  await money('transfer', '2025-02-20', { amountPaisa: 1_000_000, from: cash, to: { place: 'bank', bankAccountId: bank } });

  const year = '?from=2025-01-01&to=2025-12-31';
  const profit = async (query = year) => ok(await get('/reports/profit' + query)).report;
  const group = async query => ok(await get('/reports/group?' + query));
  const pick = (lines, ...keys) => keys.map(k => lines[k]);

  // ── Company and farms ──────────────────────────────────────────────────
  await check('company profit matches the worked example, line by line', async () => {
    const r = await profit();
    assert.deepEqual(pick(r.lines, 'productSales', 'birdSales', 'eggSales', 'henSales', 'otherIncome'),
      [900_000, 20_000_000, 1_200_000, 500_000, 50_000]);
    assert.deepEqual(pick(r.lines, 'productCost', 'chicksCost', 'feedCost', 'medicineCost', 'vaccineCost', 'otherStockCost', 'expenses', 'wages'),
      [750_000, 10_000_000, 2_500_000, 10_000, 0, 0, 340_000, 100_000]);
    assert.deepEqual([r.incomePaisa, r.costPaisa, r.profitPaisa], [22_650_000, 13_700_000, 8_950_000]);
    // Still to come: bird load 15,000,000 + hens 500,000 + feed sale 450,000.
    assert.equal(r.unpaidPaisa, 15_950_000);
  });
  await check('product sales show profit on all sales and on money received, with the cost matched to the share paid', async () => {
    assert.deepEqual((await profit()).products, { valuePaisa: 900_000, costPaisa: 750_000, profitPaisa: 150_000,
      unpaidPaisa: 450_000, profitOnReceivedPaisa: 75_000 });
  });
  await check('dates are respected: a later range holds only its own entries', async () => {
    const r = await profit('?from=2025-02-10&to=2025-02-28');
    assert.deepEqual([r.incomePaisa, r.costPaisa, r.profitPaisa], [900_000, 790_000, 110_000]);
    assert.equal((await profit('?from=2024-01-01&to=2024-12-31')).profitPaisa, 0);
    refused(await get('/reports/profit?from=2025-02-02&to=2025-02-01'), 400);
    refused(await get('/reports/profit?from=2025-02-30&to=2025-03-01'), 400);
  });
  await check('the farm summary adds up to the company: North, South and the office', async () => {
    const r = ok(await get('/reports/farms' + year));
    assert.deepEqual(r.farms.map(x => [x.name, x.incomePaisa, x.costPaisa, x.profitPaisa]),
      [['North', 20_050_000, 11_910_000, 8_140_000], ['South', 1_700_000, 1_000_000, 700_000]]);
    assert.deepEqual([r.office.incomePaisa, r.office.costPaisa, r.office.profitPaisa], [900_000, 790_000, 110_000]);
    assert.equal(r.total.profitPaisa, 8_950_000);
    for (const key of Object.keys(r.total.lines)) {
      assert.equal(r.farms.reduce((n, x) => n + x.lines[key], r.office.lines[key]), r.total.lines[key], key);
    }
  });

  // ── Flocks and batches ─────────────────────────────────────────────────
  await check('an open flock shows its profit but no profit on money received', async () => {
    const { report } = await group('flockId=' + flock);
    assert.deepEqual([report.incomePaisa, report.costPaisa, report.profitPaisa], [20_050_000, 11_910_000, 8_140_000]);
    assert.deepEqual([report.unpaidPaisa, report.profitOnReceivedPaisa, report.warnings], [15_000_000, null, ['open']]);
  });
  await check('a closed flock also shows profit on money received', async () => {
    ok(await call('PUT', '/farm/flocks/' + flock, { name: 'Flock 1', startDate: '2025-01-01', status: 'closed', endDate: '2025-01-31' }));
    // 8,140,000 profit; 5,050,000 of 20,050,000 income received.
    const { report } = await group('flockId=' + flock);
    assert.deepEqual([report.profitOnReceivedPaisa, report.warnings], [2_050_224, []]);
  });
  await check('a batch has its egg and hen sales and its own costs, and says what is not counted', async () => {
    const { report, ushr } = await group('batchId=' + batch);
    assert.deepEqual([report.lines.eggSales, report.lines.henSales, report.lines.feedCost, report.profitPaisa, report.unpaidPaisa],
      [1_200_000, 500_000, 1_000_000, 700_000, 500_000]);
    assert.deepEqual(report.warnings, ['open', 'eggs_in_stock']);
    assert.equal(ushr, null, 'ushr is for broiler flocks only');
    const list = ok(await get('/reports/groups')).groups;
    assert.deepEqual(list.map(g => [g.type, g.name, g.profitPaisa]), [['flock', 'Flock 1', 8_140_000], ['batch', 'Batch 1', 700_000]]);
    refused(await get('/reports/group?flockId=999999'), 404);
    refused(await get('/reports/group?flockId=1&batchId=1'), 400);
  });
  await check('missing costs are named, never passed off as zero', async () => {
    const empty = ok(await post('/farm/flocks', { unitId: north, name: 'No costs', startDate: '2025-01-01' })).id;
    assert.deepEqual((await group('flockId=' + empty)).report.warnings, ['open', 'no_chicks_cost', 'no_feed_cost']);
  });

  // ── Ushr ───────────────────────────────────────────────────────────────
  const assess = (rate, expected = 8_140_000, extra = {}) =>
    post('/reports/ushr', { flockId: flock, ratePercent: rate, expectedProfitPaisa: expected, requestId: randomUUID(), ...extra });
  const pay = amountPaisa => post('/documents', entry('ushr_payment', '2025-03-01', { amountPaisa, from: cash, tags: toFlock }));
  let assessment;
  await check('ushr is worked out once on the profit seen, saved, and not saved twice', async () => {
    refused(await assess('5', 1), 409);
    refused(await assess('0', 8_140_000), 400);
    refused(await assess('101', 8_140_000), 400);
    const body = { flockId: flock, ratePercent: '5', expectedProfitPaisa: 8_140_000, requestId: randomUUID() };
    const results = (await Promise.all([1, 2, 3].map(() => post('/reports/ushr', body)))).map(ok);
    assert.equal(new Set(results.map(r => r.assessmentId)).size, 1);
    assessment = results[0].assessmentId;
    refused(await assess('5'), 409);
    const { ushr } = await group('flockId=' + flock);
    assert.deepEqual([ushr.assessment.amountPaisa, ushr.assessment.profitPaisa, ushr.paidPaisa, ushr.duePaisa], [407_000, 8_140_000, 0, 407_000]);
  });
  await check('ushr payments reduce what is due, cannot pass it, and never change profit', async () => {
    ok(await pay(100_000));
    refused(await pay(307_001), 409);
    const last = ok(await pay(307_000)).docId;
    assert.equal((await group('flockId=' + flock)).ushr.duePaisa, 0);
    refused(await pay(1), 409);
    ok(await post(`/documents/${last}/void`, { reason: 'wrong day' }));
    assert.equal((await group('flockId=' + flock)).ushr.duePaisa, 307_000);
    assert.equal((await profit()).profitPaisa, 8_950_000);
  });
  await check('a saved ushr stays as it was until voided with a reason; a loss owes nothing', async () => {
    refused(await post(`/reports/ushr/${assessment}/void`, { reason: ' ' }), 400);
    ok(await post(`/reports/ushr/${assessment}/void`, { reason: 'rate was wrong' }));
    ok(await assess('2.5'));
    const { ushr } = await group('flockId=' + flock);
    assert.deepEqual([ushr.assessment.amountPaisa, ushr.paidPaisa, ushr.duePaisa], [203_500, 100_000, 103_500]);
    const loser = ok(await post('/farm/flocks', { unitId: north, name: 'Loss', startDate: '2025-01-01' })).id;
    await money('expense', '2025-03-02', { amountPaisa: 5_000, from: cash, categoryId: power, tags: { unitId: north, flockId: loser } });
    refused(await post('/reports/ushr', { flockId: loser, ratePercent: '5', expectedProfitPaisa: -5_000, requestId: randomUUID() }), 409);
    const rows = (await q('SELECT count(*)::int AS n,count(voided_at)::int AS voided FROM core_ushr_assessments')).rows[0];
    assert.deepEqual([rows.n, rows.voided], [2, 1]);
  });

  // ── Stock, amounts owed and the daily cash book ────────────────────────
  await check('the stock report gives quantity and cost on any date', async () => {
    const now = ok(await get('/reports/stock'));
    // Feed: 10 - 4 + 1 - 2 - 2 + 0.5 = 3.5 bags at 500,000.
    assert.deepEqual(now.products.map(p => [p.name, p.quantityMilli, p.costPaisa]),
      [['Feed', 175_000, 1_750_000], ['Medicine', 50_000, 10_000]]);
    assert.equal(now.totalPaisa, 1_760_000);
    assert.deepEqual([now.eggs.normal, now.eggs.broken], [400, 100]);
    const start = ok(await get('/reports/stock?asOf=2025-01-02'));
    assert.deepEqual([start.totalPaisa, start.eggs.normal], [15_020_000, 0]);
  });
  await check('amounts owed are shown both ways without netting, and agree with the account statements', async () => {
    const r = ok(await get('/reports/owed'));
    assert.deepEqual([r.theyOweUsPaisa, r.weOweThemPaisa], [15_970_000, 15_120_000]);
    for (const row of r.accounts) assert.equal(row.balancePaisa, ok(await get('/accounts/' + row.accountId)).balancePaisa, row.name);
    assert.equal(ok(await get('/reports/owed?asOf=2025-01-02')).weOweThemPaisa, 15_020_000);
  });
  await check('the daily cash book carries each day forward and ends at the real balances', async () => {
    const r = ok(await get('/reports/cash-book?from=2025-01-01&to=2025-02-28'));
    assert.equal(r.openingPaisa, 0);
    // 10,000,000 - 300,000 + 50,000 + 5,000,000 + 1,200,000 + 450,000 - 40,000 - 70,000 - 20,000 - 500,000
    assert.equal(r.closingPaisa, 15_770_000);
    assert.deepEqual(r.closing.map(p => [p.name, p.paisa]), [['Cash', 14_770_000], ['Test Bank', 1_000_000]]);
    let running = r.openingPaisa;
    for (const day of r.days) {
      assert.equal(day.openingPaisa, running, day.date);
      assert.equal(day.closingPaisa, running += day.inPaisa - day.outPaisa, day.date);
    }
    const moved = r.days.find(d => d.date === '2025-02-20');
    assert.deepEqual([moved.inPaisa, moved.outPaisa, moved.movedPaisa], [0, 0, 1_000_000]);
    const later = ok(await get('/reports/cash-book?from=2025-02-01&to=2025-02-28'));
    assert.deepEqual([later.openingPaisa, later.closingPaisa], [14_750_000, 15_770_000]);
  });

  // ── Corrections ────────────────────────────────────────────────────────
  await check('voiding a receipt or a sale changes every report at once', async () => {
    ok(await post(`/documents/${brokerPaid}/void`, { reason: 'cheque returned' }));
    assert.equal((await profit()).unpaidPaisa, 20_950_000);
    assert.equal((await group('flockId=' + flock)).report.profitOnReceivedPaisa, 20_299);
    ok(await post(`/sales/${birds}/void`, { reason: 'load cancelled' }));
    const { report, ushr } = await group('flockId=' + flock);
    assert.deepEqual([report.profitPaisa, ushr.assessment.profitPaisa], [-11_860_000, 8_140_000], 'saved ushr stays frozen');
  });

  // ── Overview, permissions and separation ───────────────────────────────
  const clerkId = (await q("SELECT user_id FROM users WHERE username='clerk'")).rows[0].user_id;
  const grant = async list => ok(await call('PUT', `/staff/${clerkId}/permissions`, { permissions: list }));
  const clerk = await login('clerk');
  const paisaKeys = value => JSON.stringify(value).match(/"[A-Za-z]*Paisa":/g) ?? [];
  await check('each report needs its own permission, and the overview shows only permitted parts', async () => {
    for (const path of ['/reports/profit' + year, '/reports/farms' + year, '/reports/groups', '/reports/group?flockId=' + flock,
      '/reports/stock', '/reports/owed', '/reports/cash-book' + year]) refused(await get(path, clerk), 403);
    assert.deepEqual(Object.keys(ok(await get('/overview', clerk)).overview), ['today']);
    await grant(['farm.view', 'stock.view']);
    const farmView = ok(await get('/overview', clerk)).overview;
    assert.deepEqual(Object.keys(farmView).sort(), ['batches', 'flocks', 'stock', 'today']);
    assert.deepEqual(paisaKeys(farmView), []);
    assert.deepEqual(paisaKeys(ok(await get('/reports/stock', clerk))), []);
    refused(await get('/reports/profit' + year, clerk), 403);
    await grant(['reports.view']);
    assert.equal((await group('flockId=' + flock)).ushr !== null, true);
    assert.equal(ok(await get('/reports/group?flockId=' + flock, clerk)).ushr, null);
    refused(await post('/reports/ushr', { flockId: flock, ratePercent: '5', expectedProfitPaisa: 1, requestId: randomUUID() }, clerk), 403);
    assert.deepEqual(Object.keys(ok(await get('/overview', clerk)).overview).sort(), ['month', 'today']);
  });
  await check('the owner overview agrees with the money book, the accounts and the stock report', async () => {
    const o = ok(await get('/overview')).overview;
    assert.equal(o.money.totalPaisa, ok(await get('/balances')).totalPaisa);
    const owed = ok(await get('/reports/owed'));
    assert.deepEqual([o.owed.theyOweUsPaisa, o.owed.weOweThemPaisa], [owed.theyOweUsPaisa, owed.weOweThemPaisa]);
    assert.equal(o.stock.costPaisa, ok(await get('/reports/stock')).totalPaisa);
    assert.deepEqual(o.batches.map(b => [b.name, b.hensLeft, b.eggsToday]), [['Batch 1', 490, 0]]);
  });
  await check('another business sees none of it', async () => {
    assert.equal(ok(await get('/reports/profit' + year, other)).report.profitPaisa, 0);
    assert.deepEqual(ok(await get('/reports/groups', other)).groups, []);
    assert.deepEqual(ok(await get('/reports/owed', other)).accounts, []);
    assert.deepEqual(ok(await get('/reports/cash-book' + year, other)).days, []);
    refused(await get('/reports/group?flockId=' + flock, other), 404);
    refused(await post('/reports/ushr', { flockId: flock, ratePercent: '5', expectedProfitPaisa: 1, requestId: randomUUID() }, other), 404);
    const exported = (await req('GET', '/api/account/export', undefined, owner)).json();
    assert.equal(exported.tables.core_ushr_assessments.length, 2);
    await assert.rejects(runtime.query('DELETE FROM core_ushr_assessments'), e => e.code === '42501');
    await q('SELECT admin_delete_farm(1)');
    assert.equal((await q('SELECT count(*)::int AS n FROM core_ushr_assessments WHERE farm_id=1')).rows[0].n, 0);
  });

  console.log(`\nALL CHECKS PASSED — ${passed} checks (2.0 reports)`);
} finally {
  await app?.close();
  await runtime?.end();
  await f.pool.query(`DROP SCHEMA IF EXISTS ${f.schema}_meta CASCADE`);
  await f.close();
  if (created) {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try { await pool.query('DROP ROLE ' + role); } finally { await pool.end(); }
  }
}
