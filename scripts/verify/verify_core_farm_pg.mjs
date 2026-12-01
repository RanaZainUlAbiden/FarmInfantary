// 2.0 farm work against real PostgreSQL, through the API with the restricted
// login. Farms record work and can never create money. One scratch schema and
// one throwaway role, removed at the end. Made-up data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { loadEnv, createScratchDb, ROOT } from './lib/pg-harness.mjs';
import { migrate, MIGRATIONS_DIR } from '../../db/migration-runner.mjs';
import { provisionRuntimeRole } from '../../db/runtime-role.mjs';
import { buildServer } from '../../server/src/server.js';
import { hashPassword } from '../../server/src/auth/password.js';
import { latestFcr, shownFcr, feedPerDozen } from '../../server/src/core/farm-figures.js';

// The client's own formula file, unchanged from the desktop app, run as it is.
function clientFormula() {
  const ts = createRequire(join(ROOT, 'package.json'))('typescript');
  const load = (file, imports) => {
    const js = ts.transpileModule(readFileSync(join(ROOT, 'src/app/shared/utils', file), 'utf8'),
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    const exports = {};
    vm.runInNewContext(js, { exports, module: { exports }, require: name => imports[name] });
    return exports;
  };
  return load('fcr.util.ts', { './health-day.util': load('health-day.util.ts', {}) });
}

if (!loadEnv()) { console.log('SKIP — no DATABASE_URL configured'); process.exit(0); }
const { Pool } = createRequire(new URL('../../server/package.json', import.meta.url))('pg');
const f = await createScratchDb('farm'), q = (s, v = []) => f.pool.query(s, v);
const role = 'vp_farm_rt_' + randomBytes(6).toString('hex');
const password = 'Farm verification password 2026', origin = 'http://localhost:4200';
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
    VALUES(1,'Test Business A','unused','all',3),(2,'Broiler Only','unused','broiler_distribution',3)`);
  for (const [name, farm, kind] of [['owner', 1, 'farm_admin'], ['broileronly', 2, 'farm_admin'], ['hand', 1, 'staff']]) {
    await q('INSERT INTO users(username,farm_id,role,password_hash) VALUES($1,$2,$3,$4)', [name, farm, kind, hp]);
  }
  const secret = randomBytes(32).toString('base64url');
  await provisionRuntimeRole(f.pool, { role, password: secret, schema: f.schema }); created = true;
  const url = new URL(process.env.DATABASE_URL); url.username = role; url.password = secret; url.search = '';
  runtime = new Pool({ connectionString: url.toString(), max: 8 });
  ({ app } = await buildServer({ env: { ...process.env, NODE_ENV: 'development', AUTH_MODE: 'session', APP_ORIGIN: origin,
    SESSION_SECRET: randomBytes(32).toString('hex'), DATABASE_SCHEMA: f.schema }, pool: f.pool, runtimePool: runtime }));
  const owner = await login('owner'), broilerOnly = await login('broileronly');
  let hand;

  const calm = () => q('DELETE FROM auth_login_limits');
  const call = async (method, path, body, cookie = owner) => { await calm(); return req(method, '/api/company' + path, body, cookie); };
  const post = (path, body, cookie) => call('POST', path, body, cookie);
  const put = (path, body, cookie) => call('PUT', path, body, cookie);
  const get = (path, cookie) => call('GET', path, undefined, cookie);
  const overview = async module => ok(await get('/farm/overview?module=' + module));
  const sheet = async query => ok(await get('/farm/health?' + query));
  /** Everything that could hold money, debts or stock. */
  const books = async () => (await q(`SELECT (SELECT count(*) FROM core_documents) AS documents,(SELECT count(*) FROM core_money_entries) AS money,
    (SELECT count(*) FROM core_account_entries) AS ledger,(SELECT count(*) FROM core_allocations) AS allocations,
    (SELECT count(*) FROM core_stock_moves) AS stock,(SELECT count(*) FROM core_accounts) AS accounts`)).rows[0];
  const moneyKeys = value => JSON.stringify(value).match(/"[A-Za-z_]*(paisa|cost|price|amount|salary|balance)[A-Za-z_]*":(?!null)/gi) ?? [];

  const empty = await books();
  let north, south, flock, batch;

  // ── Farms, flocks and batches ──────────────────────────────────────────
  await check('farms, flocks and batches are added and edited with no money field and no money entry', async () => {
    north = ok(await post('/farm/farms', { module: 'broiler', name: 'North', location: 'Village' })).unitId;
    south = ok(await post('/farm/farms', { module: 'layer', name: 'South' })).unitId;
    flock = ok(await post('/farm/flocks', { unitId: north, name: 'Flock 1', startDate: '2025-01-01' })).id;
    batch = ok(await post('/farm/batches', { unitId: south, name: 'Batch 1', startDate: '2025-01-01', initialBirds: 100, breed: 'Test' })).id;
    refused(await post('/farm/farms', { module: 'broiler', name: ' north ' }), 409);
    refused(await post('/farm/farms', { module: 'broiler', name: 'x', openingBalance: 5 }), 400);
    refused(await post('/farm/flocks', { unitId: south, name: 'Wrong farm', startDate: '2025-01-01' }), 404);
    refused(await post('/farm/flocks', { unitId: north, name: 'flock 1', startDate: '2025-01-01' }), 409);
    refused(await post('/farm/flocks', { unitId: north, name: 'Future', startDate: '2999-01-01' }), 400);
    const seen = await overview('broiler');
    assert.deepEqual([seen.farms.map(x => x.name), seen.groups.map(x => [x.name, x.status])], [['North'], [['Flock 1', 'active']]]);
    assert.deepEqual(moneyKeys(seen), []);
    assert.deepEqual(await books(), empty);
  });
  await check('a business only reaches the farm modules in its own plan', async () => {
    refused(await get('/farm/overview?module=layer', broilerOnly), 403);
    refused(await post('/farm/farms', { module: 'layer', name: 'x' }, broilerOnly), 403);
    assert.deepEqual(ok(await get('/farm/modules', broilerOnly)).modules, ['broiler']);
    assert.deepEqual(ok(await get('/farm/overview?module=broiler', broilerOnly)).farms, []);
    refused(await get('/farm/health?flockId=' + flock, broilerOnly), 404);
  });

  // ── Broiler health and FCR ─────────────────────────────────────────────
  const day = (n, totalBirds, mortality, feedBags, avgWeight, extra = {}) =>
    ({ flockId: flock, day: n, totalBirds, mortality, feedBags, avgWeight, ...extra });
  await check('FCR is the client formula with feed added from day 1, and blank when data is missing', async () => {
    ok(await post('/farm/health', day(1, 1000, 10, '2', '45')));
    ok(await post('/farm/health', day(2, 990, 5, '2.5', '')));
    ok(await post('/farm/health', day(3, 985, 0, '3', '120.5')));
    const s = await sheet('flockId=' + flock);
    // day 1: ((990/1000) x 45) / 2 ; day 3: ((985/1000) x 120.5) / (2 + 2.5 + 3)
    assert.deepEqual(s.rows.map(r => r.fcr), [22.275, null, 15.826]);
    assert.deepEqual([s.totals.placed, s.totals.deaths, s.totals.left, s.totals.feedBagsMilli, s.totals.fcr], [1000, 15, 985, 7500, 15.826]);
    const none = ok(await post('/farm/flocks', { unitId: north, name: 'No data', startDate: '2025-01-01' })).id;
    assert.equal((await sheet('flockId=' + none)).totals.fcr, null);
  });
  await check('the server FCR matches the unchanged client formula file on 2,000 random sheets', async () => {
    const client = clientFormula();
    let seed = 99;
    const random = n => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 2000; round++) {
      const days = [...new Set(Array.from({ length: 1 + random(10) }, () => 1 + random(45)))];
      const rows = days.map(d => ({ day: d, totalBirds: random(20000), mortality: 0, feedBagsMilli: random(3) ? random(90000) : 0,
        avgWeightMilli: random(3) ? random(3_000_000) : 0, fcrManualMilli: random(8) ? null : 1 + random(40000) }));
      for (const r of rows) r.mortality = random(r.totalBirds + 1);
      const theirs = rows.map(r => ({ week_number: r.day, total_birds: r.totalBirds, mortality: r.mortality,
        feed_used: r.feedBagsMilli / 1000, avg_weight: r.avgWeightMilli / 1000,
        fcr: r.fcrManualMilli === null ? 0 : r.fcrManualMilli / 1000, fcr_manual: r.fcrManualMilli === null ? 0 : 1 }));
      rows.forEach((row, i) => {
        const mine = shownFcr(row, rows) ?? 0, theirValue = client.displayFcr(theirs[i], theirs);
        assert.ok(Math.abs(mine - theirValue) <= 0.0011, `sheet ${round} day ${row.day}: ${mine} vs ${theirValue}`);
      });
      const mine = latestFcr(rows), theirLatest = client.latestFlockFcr(theirs);
      // The brief says to show a blank, not 0. The client file answers 0 for a flock
      // with no birds left; that, and only that, is shown blank here.
      assert.equal(mine === null, !theirLatest, 'blank exactly when the client formula gives nothing or zero');
      if (mine !== null) assert.ok(Math.abs(mine - theirLatest) <= 0.0011);
    }
  });
  await check('daily rows are checked, can be corrected or removed with history, and a typed FCR is kept', async () => {
    refused(await post('/farm/health', day(1, 1000, 0, '1', '1')), 409);
    refused(await post('/farm/health', day(4, 10, 11, '1', '1')), 400);
    refused(await post('/farm/health', day(0, 10, 0, '1', '1')), 400);
    refused(await post('/farm/health', day(4, 10, 0, '-1', '1')), 400);
    refused(await post('/farm/health', day(4, 10, 0, '1', '1', { date: '2024-12-31' })), 400);
    refused(await post('/farm/health', { ...day(4, 10, 0, '1', '1'), cost: 5 }), 400);
    const added = ok(await post('/farm/health', day(4, 985, 1, '1', '150', { fcrManual: '20.5' }))).healthDayId;
    assert.equal((await sheet('flockId=' + flock)).rows.at(-1).fcr, 20.5);
    ok(await put('/farm/health/' + added, { day: 4, totalBirds: 985, mortality: 2, feedBags: '1', avgWeight: '150', version: 1 }));
    refused(await put('/farm/health/' + added, { day: 4, totalBirds: 985, mortality: 2, version: 1 }), 409);
    ok(await put('/farm/health/' + added, { version: 2, remove: true }));
    assert.equal((await sheet('flockId=' + flock)).rows.length, 3);
    ok(await post('/farm/health', day(4, 985, 0, '1', '150')));
    const kept = (await q("SELECT action FROM core_history WHERE entity_id=$1 AND action LIKE 'health.%' ORDER BY history_id", [added])).rows.map(r => r.action);
    assert.deepEqual(kept.slice(0, 3), ['health.created', 'health.updated', 'health.removed']);
  });
  await check('a closed flock takes no new work, and flocks are closed, never deleted', async () => {
    const spare = ok(await post('/farm/flocks', { unitId: north, name: 'Spare', startDate: '2025-01-01' })).id;
    ok(await put('/farm/flocks/' + spare, { name: 'Spare', startDate: '2025-01-01', status: 'closed' }));
    refused(await post('/farm/health', { flockId: spare, day: 1, totalBirds: 5 }), 409);
    ok(await put('/farm/flocks/' + spare, { name: 'Spare', startDate: '2025-01-01', status: 'active' }));
    ok(await post('/farm/health', { flockId: spare, day: 1, totalBirds: 5, date: '2025-01-02' }));
    refused(await put('/farm/flocks/' + spare, { name: 'Spare', startDate: '2025-01-03', status: 'active' }), 409);
    refused(await req('DELETE', '/api/company/farm/flocks/' + spare, undefined, owner), 404);
  });

  // ── Layer health ───────────────────────────────────────────────────────
  const eggs = (extra = {}, date = '2025-01-02') => ({ kind: 'egg_collection', date, requestId: randomUUID(),
    tags: { unitId: south, batchId: batch }, lines: [{ grade: 'normal', trays: 4 }], ...extra });
  const eggTotal = async () => ok(await get('/eggs')).totals.normal;
  await check('egg collection updates central stock exactly once', async () => {
    const entry = eggs();
    const results = (await Promise.all([1, 2, 3, 4, 5].map(() => post('/stock/documents', entry)))).map(ok);
    assert.equal(new Set(results.map(r => r.docId)).size, 1);
    assert.equal(await eggTotal(), 120);
    // The same batch and day typed again, even by another person, is refused...
    assert.match(refused(await post('/stock/documents', eggs()), 409), /second collection/);
    const raced = await Promise.all([post('/stock/documents', eggs({}, '2025-01-03')), post('/stock/documents', eggs({}, '2025-01-03'))]);
    assert.deepEqual(raced.map(r => r.statusCode).sort(), [200, 409]);
    assert.equal(await eggTotal(), 240);
    // ...unless it is said to be a second collection.
    const extra = ok(await post('/stock/documents', eggs({ another: true }))).docId;
    assert.equal(await eggTotal(), 360);
    ok(await post(`/stock/documents/${extra}/void`, { reason: 'test' }));
    assert.equal(await eggTotal(), 240);
    ok(await post('/stock/documents', eggs({ replaces: { docId: results[0].docId, reason: 'recount' }, lines: [{ grade: 'normal', trays: 5 }] })));
    assert.equal(await eggTotal(), 270);
  });
  await check('layer rows have no FCR, show feed per dozen eggs, and cannot lose more birds than were placed', async () => {
    const row = (n, mortality, extra = {}) => ({ batchId: batch, day: n, date: `2025-01-0${n}`, totalBirds: 100, mortality, feedBags: '1', ...extra });
    ok(await post('/farm/health', row(2, 10)));
    const s = await sheet('batchId=' + batch);
    // One 50 kg bag for 150 eggs collected by 2 January = 4 kg a dozen.
    assert.equal(s.rows[0].feedPerDozen, feedPerDozen(1000, 150));
    assert.equal(s.rows[0].feedPerDozen, 4);
    assert.equal(s.rows[0].fcr, undefined);
    refused(await post('/farm/health', row(3, 0, { fcrManual: '5' })), 400);
    refused(await post('/farm/health', { ...row(3, 0), date: undefined }), 400);
    refused(await post('/farm/health', row(3, 91)), 409);
    assert.equal(ok(await get('/hens-alive?batchId=' + batch)).alive, 90);
    const buyer = ok(await post('/accounts', { kind: 'broker', name: 'Broker' })).accountId;
    ok(await post('/sales', { kind: 'hen_sale', date: '2025-01-05', requestId: randomUUID(), accountId: buyer,
      tags: { unitId: south, batchId: batch }, basis: 'hen', hens: 80, ratePaisa: '1000' }));
    refused(await post('/farm/health', row(3, 11)), 409);
    ok(await post('/farm/health', row(3, 10)));
    refused(await put('/farm/batches/' + batch, { name: 'Batch 1', startDate: '2025-01-01', initialBirds: 79, status: 'active' }), 409);
  });

  // ── Received and used ──────────────────────────────────────────────────
  const product = async (name, category) => ok(await post('/products', { name, category, baseUnit: 'kg',
    units: [{ name: 'bag', size: '50', stockUnit: true }] })).productId;
  const stockEntry = async (kind, extra, date = '2025-01-05') => ok(await post('/stock/documents', { kind, date, requestId: randomUUID(), ...extra })).docId;
  await check('what a farm received is exactly what Distribution issued less returns, with no cost', async () => {
    const feed = await product('Feed', 'feed'), medicine = await product('Medicine A', 'medicine');
    await stockEntry('opening_stock', { lines: [{ productId: feed, unit: 'bag', quantity: '20', ratePaisa: '500000' },
      { productId: medicine, unit: 'kg', quantity: '10', ratePaisa: '90000' }] }, '2025-01-01');
    const issued = await stockEntry('farm_issue', { tags: { unitId: north, flockId: flock },
      lines: [{ productId: feed, unit: 'bag', quantity: '8' }, { productId: medicine, unit: 'kg', quantity: '2' }] });
    const line = ok(await get('/stock/documents/' + issued)).lines[0].lineId;
    await stockEntry('farm_return', { sourceDocId: issued, lines: [{ sourceLineId: line, unit: 'bag', quantity: '1' }] }, '2025-01-06');
    const supplies = ok(await get(`/farm/supplies?flockId=${flock}&category=feed`));
    assert.deepEqual(supplies.received.map(r => [r.name, r.quantityMilli]), [['Feed', 350000]]);
    assert.deepEqual(supplies.deliveries.map(r => [r.kind, r.quantity, r.unit]), [['farm_return', '1', 'bag'], ['farm_issue', '8', 'bag']]);
    assert.equal(supplies.feedUsedBagsMilli, 8500, 'feed used is the daily sheet, typed once');
    assert.deepEqual(moneyKeys(supplies), []);
    assert.deepEqual(ok(await get(`/farm/supplies?flockId=${flock}&category=chicks`)).received, []);
  });
  await check('medicine and vaccine use is saved once, changes no stock or money, and is removed only with a reason', async () => {
    const before = await books();
    const use = { flockId: flock, category: 'vaccine', date: '2025-01-07', item: 'Vaccine X', quantity: '2.5', unit: 'dose', requestId: randomUUID() };
    const results = (await Promise.all([1, 2, 3].map(() => post('/farm/records', use)))).map(ok);
    assert.equal(new Set(results.map(r => r.recordId)).size, 1);
    refused(await post('/farm/records', { ...use, quantity: '3' }), 409);
    refused(await post('/farm/records', { ...use, requestId: randomUUID(), category: 'feed' }), 400);
    refused(await post('/farm/records', { ...use, requestId: randomUUID(), cost: 10 }), 400);
    assert.equal(ok(await get(`/farm/supplies?flockId=${flock}&category=vaccine`)).used.length, 1);
    refused(await post(`/farm/records/${results[0].recordId}/remove`, { reason: ' ' }), 400);
    ok(await post(`/farm/records/${results[0].recordId}/remove`, { reason: 'typed twice' }));
    assert.deepEqual(ok(await get(`/farm/supplies?flockId=${flock}&category=vaccine`)).used, []);
    assert.deepEqual(await books(), before);
  });

  // ── Reports ────────────────────────────────────────────────────────────
  await check('farm reports show work and quantities only', async () => {
    const one = ok(await get('/farm/report?flockId=' + flock)).report;
    assert.deepEqual([one.placed, one.deaths, one.left, one.feedBagsMilli], [1000, 15, 985, 8500]);
    assert.equal(one.fcr, (await sheet('flockId=' + flock)).totals.fcr, 'report and sheet agree');
    const layer = ok(await get('/farm/report?batchId=' + batch)).report;
    assert.deepEqual([layer.eggsCollected, layer.eggs.normal, layer.hensSold, layer.hensLeft], [270, 270, 80, 0]);
    const whole = ok(await get('/farm/farm-report?unitId=' + north));
    assert.ok(whole.groups.length >= 3);
    for (const body of [one, layer, whole]) assert.deepEqual(moneyKeys(body), []);
  });

  // ── The main rule ──────────────────────────────────────────────────────
  await check('a farm login can record all farm work and can create no money, debt, sale or purchase', async () => {
    const handId = (await q("SELECT user_id FROM users WHERE username='hand'")).rows[0].user_id;
    ok(await put(`/staff/${handId}/permissions`, { permissions: ['farm.view', 'farm.record', 'farm.manage', 'eggs.collect'] }));
    hand = await login('hand');
    const before = await books();
    const mine = ok(await post('/farm/flocks', { unitId: north, name: 'Hand flock', startDate: '2025-01-01' }, hand)).id;
    ok(await post('/farm/health', { flockId: mine, day: 1, totalBirds: 10, feedBags: '1', avgWeight: '40' }, hand));
    ok(await post('/farm/records', { flockId: mine, category: 'medicine', date: '2025-01-02', item: 'M', quantity: '1', unit: 'g', requestId: randomUUID() }, hand));
    for (const path of ['/farm/overview?module=broiler', '/farm/overview?module=layer', '/farm/health?flockId=' + flock,
      '/farm/health?batchId=' + batch, `/farm/supplies?flockId=${flock}&category=feed`, '/farm/report?flockId=' + flock,
      '/farm/report?batchId=' + batch, '/farm/farm-report?unitId=' + north, '/lookups']) {
      assert.deepEqual(moneyKeys(ok(await get(path, hand))), [], path);
    }
    assert.deepEqual(await books(), before, 'farm work created nothing in any book');
    // Egg collection adds one stock document and nothing in any money book.
    ok(await post('/stock/documents', eggs({}, '2025-01-08'), hand));
    const after = await books();
    assert.deepEqual({ ...after, documents: before.documents }, before);
    const base = () => ({ date: '2025-01-08', requestId: randomUUID() });
    const money = [
      ['/documents', { kind: 'receipt', amountPaisa: 1, to: { place: 'cash' }, accountId: 1, ...base() }],
      ['/documents', { kind: 'expense', amountPaisa: 1, from: { place: 'cash' }, categoryId: 1, ...base() }],
      ['/documents', { kind: 'wage', amountPaisa: 1, accountId: 1, ...base() }],
      ['/documents', { kind: 'other_income', amountPaisa: 1, to: { place: 'cash' }, categoryId: 1, ...base() }],
      ['/sales', { kind: 'bird_sale', accountId: 1, tags: { unitId: north, flockId: flock }, emptyWeight: '1', loadedWeight: '2', ratePaisa: '1', ...base() }],
      ['/stock/documents', { kind: 'purchase', accountId: 1, lines: [{ productId: 1, unit: 'kg', quantity: '1', ratePaisa: '1' }], ...base() }],
      ['/accounts', { kind: 'customer', name: 'x' }], ['/bank-accounts', { name: 'x' }],
    ];
    for (const [path, body] of money) refused(await post(path, body, hand), 403);
    for (const path of ['/balances', '/documents', '/accounts', '/sales', '/stock/farm-costs?flockId=' + flock]) refused(await get(path, hand), 403);
  });
  await check('farm permissions are separate and the old SQL route cannot reach farm records', async () => {
    const handId = (await q("SELECT user_id FROM users WHERE username='hand'")).rows[0].user_id;
    ok(await put(`/staff/${handId}/permissions`, { permissions: ['farm.view'] }));
    refused(await post('/farm/health', { flockId: flock, day: 9, totalBirds: 1 }, hand), 403);
    refused(await post('/farm/farms', { module: 'broiler', name: 'y' }, hand), 403);
    ok(await get('/farm/health?flockId=' + flock, hand));
    ok(await put(`/staff/${handId}/permissions`, { permissions: [] }));
    refused(await get('/farm/health?flockId=' + flock, hand), 403);
    for (const table of ['core_health_days', 'core_farm_records']) {
      const c = await runtime.connect();
      try { await assert.rejects(c.query(`DELETE FROM ${table}`), e => e.code === '42501'); } finally { c.release(); }
    }
    await q('SELECT admin_delete_farm(1)');
    assert.equal((await q('SELECT count(*)::int AS n FROM core_health_days WHERE farm_id=1')).rows[0].n, 0);
  });

  console.log(`\nALL CHECKS PASSED — ${passed} checks (2.0 farm work)`);
} finally {
  await app?.close().catch(() => {});
  await runtime?.end().catch(() => {});
  await f.pool.query(`DROP SCHEMA IF EXISTS ${f.schema}_meta CASCADE`);
  if (created) await f.pool.query(`DROP OWNED BY ${role}`);
  await f.pool.query(`DROP SCHEMA IF EXISTS ${f.schema} CASCADE`);
  if (created) await f.pool.query(`DROP ROLE ${role}`);
  await f.pool.end();
}
