// 2.0 opening figures against real PostgreSQL, through the API with the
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
const f = await createScratchDb('opening'), q = (s, v = []) => f.pool.query(s, v);
const role = 'vp_opening_rt_' + randomBytes(6).toString('hex');
const password = 'Opening verification password 2026', origin = 'http://localhost:4200';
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
  const doc = (kind, date, extra) => post('/documents', entry(kind, date, extra));
  const stock = (kind, date, extra) => post('/stock/documents', entry(kind, date, extra));
  const sale = (kind, date, extra) => post('/sales', entry(kind, date, extra));
  const opening = (extra, cookie) => post('/openings/groups', { startDate: '2025-03-01', requestId: randomUUID(), ...extra }, cookie);
  const books = async () => (await q(`SELECT (SELECT count(*) FROM core_documents) AS documents,(SELECT count(*) FROM core_money_entries) AS money,
    (SELECT count(*) FROM core_account_entries) AS ledger,(SELECT count(*) FROM core_stock_moves) AS stock,
    (SELECT count(*) FROM core_egg_moves) AS eggs`)).rows[0];

  const north = ok(await post('/farm/farms', { module: 'broiler', name: 'North' })).unitId;
  const south = ok(await post('/farm/farms', { module: 'layer', name: 'South' })).unitId;
  const flock = ok(await post('/farm/flocks', { unitId: north, name: 'Flock 1', startDate: '2025-01-01' })).id;
  const batch = ok(await post('/farm/batches', { unitId: south, name: 'Batch 1', startDate: '2025-01-01', initialBirds: 500, breed: '' })).id;
  const toFlock = { unitId: north, flockId: flock }, toBatch = { unitId: south, batchId: batch };
  const account = async (kind, name) => ok(await post('/accounts', { kind, name })).accountId;
  const buyer = await account('customer', 'Buyer'), supplier = await account('supplier', 'Mill');
  const friend = await account('loan', 'Friend'); await account('worker', 'No opening');
  const power = ok(await post('/categories', { type: 'expense', name: 'Power' })).categoryId;
  const bank = ok(await post('/bank-accounts', { name: 'Test Bank', bankName: '', accountNumber: '' })).bankAccountId;
  const feed = ok(await post('/products', { name: 'Feed', category: 'feed', baseUnit: 'kg', units: [{ name: 'bag', size: '50', stockUnit: true }] })).productId;
  const truck = ok(await post('/assets', { name: 'Truck' })).assetId;
  const cash = { place: 'cash' };
  const profit = async () => ok(await get('/reports/profit?from=2025-01-01&to=2025-12-31')).report.profitPaisa;
  const group = async query => ok(await get('/reports/group?' + query));

  // ── Flock and batch figures from before the switch ─────────────────────
  const flockFigures = { flockId: flock, chicksCost: 1_000_000, feedCost: 400_000, wages: 50_000, birdSales: 2_000_000 };
  let first;
  await check('opening figures of a flock make no money, debt or stock entry and change no company figure', async () => {
    const before = await books(), cashBefore = ok(await get('/balances')), body = { startDate: '2025-03-01', requestId: randomUUID(), ...flockFigures };
    const results = (await Promise.all([1, 2, 3].map(() => post('/openings/groups', body)))).map(ok);
    assert.equal(new Set(results.map(r => r.openingId)).size, 1);
    first = results[0].openingId;
    assert.deepEqual(await books(), before);
    assert.deepEqual(ok(await get('/balances')), cashBefore);
    assert.equal(await profit(), 0);
    assert.equal(ok(await get('/reports/farms?from=2025-01-01&to=2025-12-31')).total.profitPaisa, 0);
    assert.equal(ok(await get('/overview')).overview.month.profitPaisa, 0);
  });
  await check('they appear in the flock report and its list, named as figures from before', async () => {
    const { report } = await group('flockId=' + flock);
    assert.deepEqual([report.lines.chicksCost, report.lines.feedCost, report.lines.wages, report.lines.birdSales, report.profitPaisa],
      [1_000_000, 400_000, 50_000, 2_000_000, 550_000]);
    assert.deepEqual(report.warnings, ['open', 'opening_figures']);
    assert.equal(ok(await get('/reports/groups')).groups.find(g => g.type === 'flock').profitPaisa, 550_000);
  });
  await check('one set per flock; wrong, empty and misplaced figures are refused', async () => {
    refused(await opening(flockFigures), 409);
    for (const bad of [{ flockId: flock }, { flockId: flock, batchId: batch, wages: 1 }, { wages: 1 }, { flockId: flock, eggSales: 5 },
      { batchId: batch, birdSales: 5 }, { batchId: batch, wages: -1 }, { batchId: batch, wages: 1.5 }, { batchId: batch, wages: 1, amountPaisa: 5 }]) {
      refused(await opening(bad), 400);
    }
    refused(await opening({ batchId: batch, wages: 1, startDate: '2999-01-01' }), 400);
    refused(await opening({ batchId: batch, wages: 1, startDate: '2024-12-31' }), 400);
    refused(await opening({ batchId: 999999, wages: 1 }), 404);
    refused(await opening({ batchId: batch, hensSold: 501 }), 409);
  });
  await check('an entry dated before the start day is refused, so nothing is counted twice', async () => {
    ok(await doc('opening_cash', '2025-01-01', { amountPaisa: 5_000_000 }));
    ok(await stock('opening_stock', '2025-01-01', { lines: [{ productId: feed, unit: 'bag', quantity: '10', ratePaisa: '500000' }] }));
    const before = await books();
    const expense = date => doc('expense', date, { amountPaisa: 1000, from: cash, categoryId: power, tags: toFlock });
    assert.match(refused(await expense('2025-02-28'), 409), /counted twice/);
    refused(await stock('farm_issue', '2025-02-01', { tags: toFlock, lines: [{ productId: feed, unit: 'bag', quantity: '1' }] }), 409);
    refused(await sale('bird_sale', '2025-02-01', { accountId: buyer, tags: toFlock, emptyWeight: '0', loadedWeight: '10', ratePaisa: '100' }), 409);
    assert.deepEqual(await books(), before, 'a refused entry leaves nothing behind');
    ok(await expense('2025-03-01'));
    // Entries that are not a flock cost or income are not affected.
    ok(await doc('expense', '2025-02-01', { amountPaisa: 1000, from: cash, categoryId: power, tags: { unitId: north } }));
  });
  await check('opening figures are refused when the app already holds earlier entries', async () => {
    ok(await stock('farm_issue', '2025-02-10', { tags: toBatch, lines: [{ productId: feed, unit: 'bag', quantity: '1' }] }));
    assert.match(refused(await opening({ batchId: batch, wages: 1 }), 409), /counted twice/);
  });
  await check('hens sold before the switch are gone from every hen count', async () => {
    ok(await post('/farm/health', { batchId: batch, day: 60, date: '2025-03-01', totalBirds: 500, mortality: 40 }));
    ok(await opening({ batchId: batch, startDate: '2025-02-10', hensSold: 100, henSales: 300_000 }));
    assert.equal(ok(await get('/hens-alive?batchId=' + batch)).alive, 360);
    refused(await sale('hen_sale', '2025-03-02', { accountId: buyer, tags: toBatch, basis: 'hen', hens: 361, ratePaisa: '1000' }), 409);
    assert.equal(ok(await get('/farm/report?batchId=' + batch)).report.hensLeft, 360);
    assert.equal(ok(await get('/overview')).overview.batches[0].hensLeft, 360);
    refused(await call('PUT', '/farm/batches/' + batch, { name: 'Batch 1', startDate: '2025-01-01', initialBirds: 139, breed: '', status: 'active' }), 409);
    refused(await post('/farm/health', { batchId: batch, day: 61, date: '2025-03-02', totalBirds: 360, mortality: 360 + 1 }), 400);
  });
  await check('an egg sale dated before a batch\'s start day is refused', async () => {
    ok(await stock('egg_collection', '2025-02-01', { tags: toBatch, lines: [{ grade: 'normal', loose: 100 }] }));
    const eggs = date => sale('egg_sale', date, { accountId: buyer, lines: [{ grade: 'normal', basis: 'egg', quantity: 10, ratePaisa: '100' }] });
    refused(await eggs('2025-02-05'), 409);
    ok(await eggs('2025-02-10'));
  });
  await check('when income before the switch was paid is unknown, so no profit on money received is claimed', async () => {
    ok(await call('PUT', '/farm/flocks/' + flock, { name: 'Flock 1', startDate: '2025-01-01', status: 'closed' }));
    assert.equal((await group('flockId=' + flock)).report.profitOnReceivedPaisa, null);
    refused(await opening({ flockId: flock, wages: 1 }), 409);
  });
  await check('opening figures are corrected by voiding with a reason', async () => {
    refused(await post(`/openings/groups/${first}/void`, { reason: ' ' }), 400);
    ok(await post(`/openings/groups/${first}/void`, { reason: 'wrong feed figure' }));
    ok(await post(`/openings/groups/${first}/void`, { reason: 'wrong feed figure' }));
    refused(await post(`/openings/groups/${first}/void`, { reason: 'again' }), 409);
    assert.equal((await group('flockId=' + flock)).report.lines.chicksCost, 0);
    await assert.rejects(runtime.query('DELETE FROM core_group_openings'), e => e.code === '42501');
    await assert.rejects(runtime.query('UPDATE core_group_openings SET wages=1'), e => e.code === '42501');
  });

  // ── The sheet to agree ─────────────────────────────────────────────────
  await check('the opening sheet lists every opening figure with totals, and names what has none', async () => {
    ok(await doc('opening_account', '2025-02-10', { accountId: buyer, amountPaisa: 70_000, direction: 'they_owe_us' }));
    ok(await doc('opening_account', '2025-02-10', { accountId: supplier, amountPaisa: 30_000, direction: 'we_owe_them' }));
    ok(await doc('opening_account', '2025-02-10', { accountId: friend, amountPaisa: 20_000, direction: 'they_owe_us' }));
    ok(await stock('opening_eggs', '2025-02-10', { tags: toBatch, lines: [{ grade: 'broken', loose: 7 }] }));
    ok(await doc('asset_opening', '2025-02-10', { amountPaisa: 900_000, assetId: truck }));
    const s = ok(await get('/openings/sheet'));
    assert.deepEqual(s.totals, { moneyPaisa: 5_000_000, theyOweUsPaisa: 70_000, weOweThemPaisa: 30_000,
      loans: { theyOweUsPaisa: 20_000, weOweThemPaisa: 0 }, stockPaisa: 5_000_000, assetsPaisa: 900_000 });
    assert.deepEqual([s.eggGrades.broken, s.groups.map(g => [g.name, g.henSales, g.hensSold])], [7, [['Batch 1', 300_000, 100]]]);
    assert.deepEqual(s.missing, { places: ['Test Bank'], accounts: [{ kind: 'worker', name: 'No opening' }], groups: [] });
    assert.ok(s.dates.length > 1, 'different dates are shown so they can be checked');
    ok(await doc('opening_bank', '2025-02-10', { bankAccountId: bank, amountPaisa: 100 }));
    assert.deepEqual(ok(await get('/openings/sheet')).missing.places, []);
  });

  // ── Permissions and separation ─────────────────────────────────────────
  const clerkId = (await q("SELECT user_id FROM users WHERE username='clerk'")).rows[0].user_id;
  const grant = async list => ok(await call('PUT', `/staff/${clerkId}/permissions`, { permissions: list }));
  const clerk = await login('clerk');
  await check('staff need the opening permission to enter figures, and four permissions to see the whole sheet', async () => {
    refused(await get('/openings/groups', clerk), 403);
    refused(await opening({ batchId: batch, wages: 1 }, clerk), 403);
    refused(await get('/openings/sheet', clerk), 403);
    await grant(['money.opening']);
    ok(await get('/openings/groups', clerk));
    refused(await get('/openings/sheet', clerk), 403);
    refused(await post(`/openings/groups/${first}/void`, { reason: 'x' }, clerk), 403);
    const all = ['reports.view', 'accounts.view', 'money.view', 'costs.view'];
    for (const missing of all) {
      await grant(all.filter(p => p !== missing));
      refused(await get('/openings/sheet', clerk), 403);
    }
    await grant(all);
    ok(await get('/openings/sheet', clerk));
  });
  await check('another business sees none of it, the export includes it, and deleting a business clears it', async () => {
    assert.deepEqual(ok(await get('/openings/groups', other)), { success: true, openings: [], groups: [] });
    assert.equal(ok(await get('/openings/sheet', other)).totals.moneyPaisa, 0);
    refused(await opening({ batchId: batch, wages: 1 }, other), 404);
    refused(await post(`/openings/groups/${first}/void`, { reason: 'x' }, other), 404);
    const exported = (await req('GET', '/api/account/export', undefined, owner)).json();
    assert.equal(exported.tables.core_group_openings.length, 2);
    await q('SELECT admin_delete_farm(1)');
    assert.equal((await q('SELECT count(*)::int AS n FROM core_group_openings WHERE farm_id=1')).rows[0].n, 0);
  });

  console.log(`\nALL CHECKS PASSED — ${passed} checks (2.0 opening figures)`);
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
