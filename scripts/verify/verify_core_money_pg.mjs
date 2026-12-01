// 2.0 money base against real PostgreSQL, with the real restricted logins.
// Everything lives in one scratch schema and two throwaway roles, all removed at
// the end. Made-up data only.
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadEnv, createScratchDb } from './lib/pg-harness.mjs';
import { migrate, readMigrations, MIGRATIONS_DIR } from '../../db/migration-runner.mjs';
import { provisionRuntimeRole } from '../../db/runtime-role.mjs';
import { provisionAuthRole, attestAuthRole } from '../../db/auth-role.mjs';
import { BUSINESS_TABLES, CORE_TABLES, FARM_READ_COLUMNS } from '../../db/tenant-tables.mjs';
import { attestRuntimeRole } from '../../server/src/db/runtime-role.js';
import { buildServer } from '../../server/src/server.js';
import { hashPassword } from '../../server/src/auth/password.js';
import { postDocument, lockBusiness } from '../../server/src/core/ledger.js';
import { PERMISSIONS } from '../../server/src/core/permissions.js';

if (!loadEnv()) { console.log('SKIP — no DATABASE_URL configured'); process.exit(0); }
const { Pool } = createRequire(new URL('../../server/package.json', import.meta.url))('pg');
const f = await createScratchDb('core'), q = (s, v = []) => f.pool.query(s, v);
const dir = mkdtempSync(join(tmpdir(), 'core-migration-'));
const suffix = randomBytes(6).toString('hex');
const role = 'vp_core_rt_' + suffix, authRole = 'vp_core_auth_' + suffix, upgradeRole = 'vp_core_up_' + suffix;
const password = 'Core verification password 2026', origin = 'http://localhost:4200';
let app, runtime, passed = 0;
const roles = [];
const check = async (label, fn) => { await fn(); passed++; console.log('  PASS  ' + label); };

const req = (method, url, payload, cookie) => app.inject({ method, url, payload, headers: { origin, ...(cookie ? { cookie } : {}) } });
const ok = r => { assert.equal(r.statusCode, 200, r.body); const b = r.json(); assert.equal(b.success, true, r.body); return b; };
const refused = (r, status) => { assert.equal(r.statusCode, status, r.body); assert.equal(r.json().success, false); return r.json().error; };
const login = async name => {
  const r = await req('POST', '/api/auth/login', { username: name, password });
  ok(r); return r.headers['set-cookie'].split(';')[0];
};

try {
  // ── Setup: upgrade an existing installation from 014 to 015 ────────────
  for (const m of readMigrations().filter(m => m.version <= 14)) copyFileSync(join(MIGRATIONS_DIR, m.filename), join(dir, m.filename));
  await q(readFileSync(join(MIGRATIONS_DIR, '001_initial_schema.sql'), 'utf8'));
  await migrate(f.pool, { schema: f.schema, historySchema: f.schema + '_meta', directory: dir, baseline: true });
  // A login that looks like one provisioned before 015, to prove the upgrade
  // gives existing logins exactly what the startup check then expects.
  const upgradeSecret = randomBytes(32).toString('base64url');
  await q(`CREATE ROLE ${upgradeRole} LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT PASSWORD '${upgradeSecret}'`); roles.push(upgradeRole);
  await q(`GRANT USAGE ON SCHEMA ${f.schema} TO ${upgradeRole}`);
  for (const table of BUSINESS_TABLES) {
    await q(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${f.schema}.${table} TO ${upgradeRole}`);
    for (const s of (await q(`SELECT pg_get_serial_sequence($1,a.attname) AS name FROM pg_attribute a
      WHERE a.attrelid=$1::regclass AND a.attidentity<>''`, [`${f.schema}.${table}`])).rows) {
      await q(`GRANT USAGE ON SEQUENCE ${s.name} TO ${upgradeRole}`);
    }
  }
  await q(`GRANT SELECT(${FARM_READ_COLUMNS.join(',')}) ON ${f.schema}.farms TO ${upgradeRole}`);
  await q(`ALTER ROLE ${upgradeRole} SET search_path TO ${f.schema},pg_catalog,public,pg_temp`);
  await migrate(f.pool, { schema: f.schema, historySchema: f.schema + '_meta' });

  const connect = (name, secret) => {
    const url = new URL(process.env.DATABASE_URL); url.username = name; url.password = secret; url.search = '';
    return new Pool({ connectionString: url.toString(), max: 8 });
  };
  await check('upgrading an installed database gives its existing login exactly the new grants', async () => {
    const upgraded = connect(upgradeRole, upgradeSecret);
    try { await attestRuntimeRole(upgraded, { schema: f.schema }); } finally { await upgraded.end(); }
  });

  const seed = await f.pool.connect();
  try {
    await seed.query("INSERT INTO farms(farm_id,farm_name,password_hash,business_type,staff_seat_limit) VALUES(1,'Test Business A','unused','all',3),(2,'Test Business B','unused','all',3)");
    const hp = await hashPassword(password);
    for (const [name, farm, kind] of [['owner', 1, 'farm_admin'], ['other', 2, 'farm_admin'], ['clerk', 1, 'staff'], ['otherclerk', 2, 'staff'], ['root', null, 'super_admin']]) {
      await seed.query('INSERT INTO users(username,farm_id,role,password_hash) VALUES($1,$2,$3,$4)', [name, farm, kind, hp]);
    }
    await seed.query("SELECT set_config('app.farm_id','1',false)");
    await seed.query("INSERT INTO farm_units(unit_id,farm_id,unit_name,module_type) VALUES(1,1,'North','broiler'),(2,1,'South','layer')");
    await seed.query("INSERT INTO flocks(flock_id,farm_id,flock_name,start_date,unit_id) VALUES(1,1,'Flock 1','2025-01-01',1)");
    await seed.query("INSERT INTO batches(batch_id,farm_id,batch_name,start_date,initial_birds,unit_id) VALUES(1,1,'Batch 1','2025-01-01',100,2)");
    await seed.query("SELECT set_config('app.farm_id','2',false)");
    await seed.query("INSERT INTO farm_units(unit_id,farm_id,unit_name,module_type) VALUES(9,2,'Elsewhere','broiler')");
    await seed.query("SELECT set_config('app.farm_id','',false)");
  } finally { seed.release(); }
  const userId = async name => (await q('SELECT user_id FROM users WHERE username=$1', [name])).rows[0].user_id;

  const secret = randomBytes(32).toString('base64url');
  await provisionRuntimeRole(f.pool, { role, password: secret, schema: f.schema }); roles.push(role);
  runtime = connect(role, secret);
  ({ app } = await buildServer({ env: { ...process.env, NODE_ENV: 'development', AUTH_MODE: 'session', APP_ORIGIN: origin,
    SESSION_SECRET: randomBytes(32).toString('hex'), DATABASE_SCHEMA: f.schema }, pool: f.pool, runtimePool: runtime }));
  const owner = await login('owner'), other = await login('other'), root = await login('root');
  let clerk = await login('clerk');

  const post = (url, body, cookie = owner) => req('POST', url, body, cookie);
  const get = (url, cookie = owner) => req('GET', url, undefined, cookie);
  const doc = (kind, amountPaisa, extra = {}, date = '2025-02-01') => ({ kind, amountPaisa, date, requestId: randomUUID(), ...extra });
  const save = async (body, cookie = owner) => ok(await post('/api/company/documents', body, cookie)).docId;
  const cash = { place: 'cash' }, bankSide = bankAccountId => ({ place: 'bank', bankAccountId });
  const balances = async () => ok(await get('/api/company/balances'));
  const statement = async key => ok(await get('/api/company/accounts/' + key));
  const account = async (kind, name, cookie = owner) => ok(await post('/api/company/accounts', { kind, name }, cookie)).accountId;
  const counts = async () => (await q(`SELECT (SELECT count(*) FROM core_documents) AS docs,(SELECT count(*) FROM core_money_entries) AS money,
    (SELECT count(*) FROM core_account_entries) AS ledger,(SELECT count(*) FROM core_allocations) AS alloc,(SELECT count(*) FROM core_history) AS history`)).rows[0];
  /** What later phases do: post a bill on the server, inside the business lock. */
  async function serverPost(kind, accountId, amount, date) {
    const c = await runtime.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.farm_id','1',true)");
      await lockBusiness(c, 1);
      const result = await postDocument(c, { farmId: 1, userId: await userId('owner') },
        { kind, accountId, amount, date, requestId: randomUUID() });
      await c.query('COMMIT'); return result.docId;
    } catch (error) { await c.query('ROLLBACK'); throw error; }
    finally { c.release(); }
  }

  // ── Login and permissions ──────────────────────────────────────────────
  const endpoints = [
    ['GET', '/api/company/balances'], ['GET', '/api/company/documents'], ['GET', '/api/company/history'],
    ['GET', '/api/company/accounts'], ['GET', '/api/company/accounts/1'], ['GET', '/api/company/bank-accounts'],
    ['GET', '/api/company/money-book?place=cash&from=2025-01-01&to=2025-12-31'], ['GET', '/api/company/check'],
    ['POST', '/api/company/rebuild', {}], ['POST', '/api/company/accounts', { kind: 'customer', name: 'x' }],
    ['PUT', '/api/company/accounts/1', { name: 'x', active: true, version: 1 }],
    ['POST', '/api/company/bank-accounts', { name: 'x' }], ['PUT', '/api/company/bank-accounts/1', { name: 'x', active: true, version: 1 }],
    ['POST', '/api/company/documents', doc('opening_cash', 100)], ['POST', '/api/company/documents/1/void', { reason: 'x' }],
  ];
  await check('every company action needs a signed-in business user from the app origin', async () => {
    for (const [method, url, body] of endpoints) {
      refused(await req(method, url, body), 401);
      refused(await req(method, url, body, root), 403);
      refused(await app.inject({ method, url, payload: body, headers: { origin: 'https://evil.example', cookie: owner } }), 403);
    }
    refused(await app.inject({ method: 'GET', url: '/api/company/balances', headers: { cookie: owner, 'x-fi-session-context': '999:2' } }), 409);
  });
  await check('staff start with no permission at all', async () => {
    assert.deepEqual(ok(await get('/api/company/me', clerk)).permissions, []);
    for (const [method, url, body] of endpoints) refused(await req(method, url, body, clerk), 403);
    assert.deepEqual(ok(await get('/api/company/me')).permissions, PERMISSIONS);
  });

  const bank = ok(await post('/api/company/bank-accounts', { name: 'Main account', bankName: 'Test Bank' })).bankAccountId;
  const second = ok(await post('/api/company/bank-accounts', { name: 'Second account' })).bankAccountId;
  const customer = await account('customer', 'Customer One');

  const setPermissions = async list => ok(await req('PUT', `/api/company/staff/${await userId('clerk')}/permissions`, { permissions: list }, owner));
  await check('only the owner grants permissions, only to their own staff, and only known ones', async () => {
    const clerkId = await userId('clerk'), foreign = await userId('otherclerk');
    const url = id => `/api/company/staff/${id}/permissions`;
    refused(await req('PUT', url(clerkId), { permissions: ['money.view'] }, clerk), 403);
    refused(await req('PUT', url(foreign), { permissions: ['money.view'] }, owner), 404);
    refused(await req('PUT', url(await userId('owner')), { permissions: [] }, owner), 404);
    refused(await req('PUT', url(clerkId), { permissions: ['money.everything'] }, owner), 400);
    await setPermissions(['money.receive']);
    assert.deepEqual(ok(await get(url(clerkId))).permissions, ['money.receive']);
    assert.equal((await q("SELECT count(*)::int AS n FROM audit_events WHERE action='user.permissions' AND target_id=$1", [clerkId])).rows[0].n, 1);
  });
  await check('a granted permission allows only its own action, and removal works at once', async () => {
    await save(doc('receipt', 5000, { accountId: customer, to: cash }), clerk);
    refused(await post('/api/company/documents', doc('payment', 1, { accountId: customer, from: cash }), clerk), 403);
    refused(await post('/api/company/documents', doc('transfer', 1, { from: cash, to: bankSide(bank) }), clerk), 403);
    refused(await post('/api/company/documents', doc('opening_cash', 1), clerk), 403);
    refused(await post('/api/company/documents', doc('receipt', 1, { accountId: customer, to: cash, replaces: { docId: 1, reason: 'x' } }), clerk), 403);
    refused(await get('/api/company/balances', clerk), 403);
    refused(await get('/api/company/accounts', clerk), 403);
    await setPermissions(['money.pay']);
    refused(await post('/api/company/documents', doc('receipt', 1, { accountId: customer, to: cash }), clerk), 403);
    const message = refused(await post('/api/company/documents', doc('payment', 999999, { accountId: customer, from: cash }), clerk), 409);
    assert.ok(!/\d/.test(message), 'no balance is shown without money.view: ' + message);
    await setPermissions([]);
    refused(await post('/api/company/documents', doc('payment', 1, { accountId: customer, from: cash }), clerk), 403);
  });
  await check('another business sees nothing and cannot use these records', async () => {
    assert.deepEqual(ok(await get('/api/company/accounts', other)).accounts, []);
    assert.deepEqual(ok(await get('/api/company/bank-accounts', other)).bankAccounts, []);
    assert.equal(ok(await get('/api/company/balances', other)).cashPaisa, 0);
    refused(await get('/api/company/accounts/' + customer, other), 404);
    refused(await post('/api/company/documents', doc('receipt', 1, { accountId: customer, to: cash }), other), 404);
    refused(await post('/api/company/documents', doc('opening_bank', 1, { bankAccountId: bank }), other), 404);
    refused(await post('/api/company/documents/1/void', { reason: 'not mine' }, other), 404);
    refused(await post('/api/company/documents', { ...doc('opening_cash', 1), farmId: 1 }, other), 400);
  });

  // ── The old SQL endpoint and the database itself ───────────────────────
  await check('the old SQL endpoint cannot read or write any 2.0 record', async () => {
    for (const table of [...CORE_TABLES, 'core_permissions']) {
      assert.equal(ok2(await post('/api/db/get', { sql: `SELECT * FROM ${table}` })).success, false, table);
      assert.equal(ok2(await post('/api/db/get', { sql: `WITH ${table} AS (SELECT * FROM ${table}) SELECT * FROM ${table}` })).success, false, table);
    }
    assert.equal(ok2(await post('/api/db/run', { sql: 'UPDATE core_money_entries SET amount_paisa=1' })).success, false);
  });
  function ok2(r) { assert.equal(r.statusCode, 200, r.body); return r.json(); }
  async function asRuntime(sql) {
    const c = await runtime.connect();
    try { await c.query('BEGIN'); await c.query("SELECT set_config('app.farm_id','1',true)"); await c.query(sql); await c.query('COMMIT'); }
    catch (error) { await c.query('ROLLBACK'); throw error; }
    finally { c.release(); }
  }
  const dbRefuses = (sql, code) => assert.rejects(asRuntime(sql), error => error.code === code, `${code} expected: ${sql}`);
  await check('the database itself refuses to delete or rewrite saved money records', async () => {
    for (const sql of ['DELETE FROM core_money_entries', 'UPDATE core_money_entries SET amount_paisa=1', 'DELETE FROM core_account_entries',
      'UPDATE core_account_entries SET amount_paisa=1', 'DELETE FROM core_documents', 'UPDATE core_documents SET amount_paisa=1',
      'DELETE FROM core_history', "UPDATE core_history SET reason=''", 'DELETE FROM core_accounts', 'SELECT * FROM core_permissions']) {
      await dbRefuses(sql, '42501');
    }
    await dbRefuses("UPDATE core_documents SET voided_at=NULL,voided_by=NULL,void_reason=NULL", '23514');
  });

  // ── Money book ─────────────────────────────────────────────────────────
  await check('cash and bank balances come from the money book after openings, receipts, payments and transfers', async () => {
    await save(doc('opening_cash', 100000, {}, '2025-01-01'));
    await save(doc('opening_bank', 200000, { bankAccountId: bank }, '2025-01-01'));
    refused(await post('/api/company/documents', doc('opening_cash', 1)), 409);
    refused(await post('/api/company/documents', doc('opening_bank', 1, { bankAccountId: bank })), 409);
    await save(doc('owner_cash_in', 1000, { to: cash }));
    await save(doc('payment', 2500, { accountId: customer, from: bankSide(bank) }));
    await save(doc('transfer', 40000, { from: bankSide(bank), to: bankSide(second) }));
    await save(doc('transfer', 6000, { from: cash, to: bankSide(second) }));
    const b = await balances();
    assert.equal(b.cashPaisa, 100000 + 5000 + 1000 - 6000);
    assert.deepEqual(b.banks.map(x => x.balancePaisa), [200000 - 2500 - 40000, 46000]);
    assert.equal(b.totalPaisa, 100000 + 200000 + 5000 + 1000 - 2500, 'a transfer is neither income nor expense');
    const book = ok(await get(`/api/company/money-book?place=bank&bankAccountId=${bank}&from=2025-02-01&to=2025-12-31`));
    assert.equal(book.openingPaisa, 200000);
    assert.deepEqual(book.entries.map(e => e.balancePaisa), [197500, 157500]);
    assert.equal(book.closingPaisa, b.banks[0].balancePaisa);
  });
  await check('a bank payment needs its account and is never changed to cash', async () => {
    const before = await counts(), start = await balances();
    for (const from of [{ place: 'bank' }, { place: 'bank', bankAccountId: 0 }, undefined]) {
      refused(await post('/api/company/documents', doc('payment', 100, { accountId: customer, from })), 400);
    }
    refused(await post('/api/company/documents', doc('payment', 100, { accountId: customer, from: bankSide(99999) })), 404);
    refused(await post('/api/company/documents', doc('transfer', 100, { from: cash, to: cash })), 400);
    assert.deepEqual(await counts(), before); assert.deepEqual(await balances(), start);
  });
  await check('nothing may take a bank account or cash below zero, and a refused save leaves no trace', async () => {
    const before = await counts();
    assert.match(refused(await post('/api/company/documents', doc('payment', 157501, { accountId: customer, from: bankSide(bank) })), 409), /Main account.*1575\.00/);
    refused(await post('/api/company/documents', doc('transfer', 46001, { from: bankSide(second), to: cash })), 409);
    refused(await post('/api/company/documents', doc('payment', 100001, { accountId: customer, from: cash })), 409);
    assert.deepEqual(await counts(), before);
  });
  await check('voiding or correcting money that was already spent is judged by the net result', async () => {
    const till = ok(await post('/api/company/bank-accounts', { name: 'Till account' })).bankAccountId;
    const received = await save(doc('receipt', 1000, { accountId: customer, to: bankSide(till) }));
    await save(doc('payment', 900, { accountId: customer, from: bankSide(till) }));
    refused(await post(`/api/company/documents/${received}/void`, { reason: 'wrong' }), 409);
    refused(await post('/api/company/documents', doc('receipt', 899, { accountId: customer, to: bankSide(till), replaces: { docId: received, reason: 'too low' } })), 409);
    const fixed = await save(doc('receipt', 950, { accountId: customer, to: bankSide(till), replaces: { docId: received, reason: 'typed wrong amount' } }));
    assert.equal((await balances()).banks.find(x => x.bankAccountId === till).balancePaisa, 50);
    const rows = (await q('SELECT doc_id,voided_at IS NOT NULL AS void,void_reason,replaces_doc_id FROM core_documents WHERE doc_id=ANY($1) ORDER BY doc_id', [[received, fixed]])).rows;
    assert.deepEqual(rows.map(r => [r.void, r.void_reason, r.replaces_doc_id]), [[true, 'typed wrong amount', null], [false, null, received]]);
    assert.equal((await q('SELECT count(*)::int AS n FROM core_money_entries WHERE doc_id=$1', [received])).rows[0].n, 1, 'the old entry is kept');
    refused(await post(`/api/company/documents/${received}/void`, { reason: 'again' }), 409);
    refused(await post('/api/company/documents', doc('receipt', 950, { accountId: customer, to: bankSide(till), replaces: { docId: received, reason: 'twice' } })), 409);
    refused(await post(`/api/company/documents/${fixed}/void`, { reason: '  ' }), 400);
  });
  await check('an account or bank account with a balance cannot be closed; a closed one takes no entries', async () => {
    refused(await req('PUT', '/api/company/bank-accounts/' + second, { name: 'Second account', active: false, version: 1 }, owner), 409);
    const idle = ok(await post('/api/company/bank-accounts', { name: 'Idle account' })).bankAccountId;
    ok(await req('PUT', '/api/company/bank-accounts/' + idle, { name: 'Idle account', active: false, version: 1 }, owner));
    refused(await post('/api/company/documents', doc('transfer', 1, { from: cash, to: bankSide(idle) })), 409);
    refused(await req('PUT', '/api/company/bank-accounts/' + idle, { name: 'Idle', active: true, version: 1 }, owner), 409);
    refused(await post('/api/company/bank-accounts', { name: ' main ACCOUNT ' }), 409);
    refused(await post('/api/company/accounts', { kind: 'customer', name: 'customer one' }), 409);
  });

  // ── Account ledger and allocations ─────────────────────────────────────
  const openByDate = s => s.entries.map(e => [e.date, e.amountPaisa, e.openPaisa]);
  await check('paying before or after the bill gives the same result', async () => {
    const first = await account('customer', 'Pays later'), early = await account('customer', 'Pays early');
    await serverPost('sale', first, 30000, '2025-03-01');
    await save(doc('receipt', 20000, { accountId: first, to: cash }, '2025-03-05'));
    await serverPost('sale', first, 5000, '2025-03-09');
    await serverPost('sale', early, 5000, '2025-03-09');
    await save(doc('receipt', 20000, { accountId: early, to: cash }, '2025-03-05'));
    await serverPost('sale', early, 30000, '2025-03-01');
    const a = await statement(first), b = await statement(early);
    assert.deepEqual(openByDate(a), openByDate(b));
    assert.deepEqual(openByDate(a), [['2025-03-01', 30000, 10000], ['2025-03-05', -20000, 0], ['2025-03-09', 5000, 5000]]);
    assert.equal(a.balancePaisa, 15000); assert.equal(b.balancePaisa, 15000);
  });
  await check('an advance is used by a later bill without adding any new cash, and is worked out again after changes', async () => {
    const supplier = await account('supplier', 'Feed Supplier');
    const cashBefore = (await balances()).cashPaisa;
    const advance = await save(doc('payment', 8000, { accountId: supplier, from: cash }, '2025-03-01'));
    assert.deepEqual(openByDate(await statement(supplier)), [['2025-03-01', 8000, 8000]]);
    const bill1 = await serverPost('purchase', supplier, 5000, '2025-03-02');
    const bill2 = await serverPost('purchase', supplier, 6000, '2025-03-03');
    let s = await statement(supplier);
    assert.deepEqual(s.entries.map(e => e.openPaisa), [0, 0, 3000]);
    assert.equal(s.balancePaisa, -3000);
    assert.equal((await balances()).cashPaisa, cashBefore - 8000);
    ok(await post(`/api/company/documents/${bill1}/void`, { reason: 'bill entered twice' }));
    assert.equal(ok(await post(`/api/company/documents/${bill1}/void`, { reason: 'bill entered twice' })).replayed, true);
    s = await statement(supplier);
    assert.deepEqual(s.entries.map(e => [e.docId, e.openPaisa]), [[advance, 2000], [bill2, 0]]);
    assert.equal(s.balancePaisa, 2000);
  });
  await check('a picked bill is paid first, and only a real open-side bill of that account can be picked', async () => {
    const buyer = await account('customer', 'Picks bills');
    const old = await serverPost('sale', buyer, 1000, '2025-04-01'), newer = await serverPost('sale', buyer, 700, '2025-04-02');
    const paid = await save(doc('receipt', 900, { accountId: buyer, to: cash, settlesDocId: newer }, '2025-04-03'));
    assert.deepEqual((await statement(buyer)).entries.map(e => [e.docId, e.openPaisa]), [[old, 800], [newer, 0], [paid, 0]]);
    for (const settlesDocId of [paid, 999999, 1]) {
      refused(await post('/api/company/documents', doc('receipt', 10, { accountId: buyer, to: cash, settlesDocId })), 400);
    }
  });
  await check('a broker paying a supplier lowers both debts and moves no cash or bank', async () => {
    const broker = await account('broker', 'Broker One'), supplier = await account('supplier', 'Chick Supplier');
    await serverPost('sale', broker, 10000, '2025-05-01');
    await serverPost('purchase', supplier, 9000, '2025-05-01');
    const money = await balances(), moneyRows = (await counts()).money;
    const direct = await save(doc('broker_to_supplier', 4000, { brokerId: broker, supplierId: supplier }, '2025-05-02'));
    assert.equal((await statement(broker)).balancePaisa, 6000);
    assert.equal((await statement(supplier)).balancePaisa, -5000);
    assert.deepEqual(await balances(), money); assert.equal((await counts()).money, moneyRows);
    refused(await post('/api/company/documents', doc('broker_to_supplier', 1, { brokerId: supplier, supplierId: broker })), 400);
    ok(await post(`/api/company/documents/${direct}/void`, { reason: 'cancelled' }));
    assert.equal((await statement(broker)).balancePaisa, 10000);
    assert.equal((await statement(supplier)).balancePaisa, -9000);
  });
  await check('opening amounts owed are one per account and move no money', async () => {
    const worker = await account('worker', 'Worker One'), money = await balances();
    await save(doc('opening_account', 2500, { accountId: worker, direction: 'we_owe_them' }));
    assert.equal((await statement(worker)).balancePaisa, -2500);
    refused(await post('/api/company/documents', doc('opening_account', 1, { accountId: worker, direction: 'they_owe_us' })), 409);
    assert.deepEqual(await balances(), money);
    refused(await req('PUT', '/api/company/accounts/' + worker, { name: 'Worker One', active: false, version: 1 }, owner), 409);
  });

  // ── Tags ───────────────────────────────────────────────────────────────
  await check('a tag must be a real farm of this business with its own flock or batch', async () => {
    const buyer = await account('other', 'Tag test');
    const send = tags => post('/api/company/documents', doc('receipt', 100, { accountId: buyer, to: cash, tags }));
    const flockDoc = ok(await send({ unitId: 1, flockId: 1 })).docId;
    ok(await send({ unitId: 2, batchId: 1 })); ok(await send({ unitId: 1 })); ok(await send(undefined));
    refused(await send({ unitId: 2, flockId: 1 }), 404);
    refused(await send({ unitId: 1, batchId: 1 }), 404);
    refused(await send({ unitId: 9 }), 404);
    refused(await send({ flockId: 1 }), 400);
    refused(await send({ unitId: 1, flockId: 1, batchId: 1 }), 400);
    refused(await post('/api/company/documents', doc('transfer', 1, { from: cash, to: bankSide(bank), tags: { unitId: 1 } })), 400);
    const listed = ok(await get('/api/company/documents')).documents.find(d => d.docId === flockDoc);
    assert.deepEqual([listed.unitId, listed.flockId, listed.batchId], [1, 1, null]);
    assert.deepEqual(listed.money, [{ place: 'cash', bankAccountId: null, amountPaisa: 100 }]);
  });
  await check('a flock or farm with recorded money cannot be deleted from under it', async () => {
    await dbRefuses('DELETE FROM flocks WHERE flock_id=1', '23503');
    await dbRefuses('DELETE FROM batches WHERE batch_id=1', '23503');
    await dbRefuses('DELETE FROM farm_units WHERE unit_id=1', '23503');
  });

  // ── Duplicates and simultaneous use ────────────────────────────────────
  await check('double clicks and retries of one save create one document', async () => {
    const buyer = await account('customer', 'Double clicker'), body = doc('receipt', 1234, { accountId: buyer, to: cash });
    const before = await counts();
    const results = (await Promise.all(Array.from({ length: 8 }, () => post('/api/company/documents', body)))).map(ok);
    assert.equal(new Set(results.map(r => r.docId)).size, 1);
    assert.equal(results.filter(r => !r.replayed).length, 1);
    const after = await counts();
    assert.deepEqual([after.docs - before.docs, after.money - before.money, after.ledger - before.ledger, after.history - before.history], [1, 1, 1, 1]);
    refused(await post('/api/company/documents', { ...body, amountPaisa: 1235 }), 409);
    ok(await post(`/api/company/documents/${results[0].docId}/void`, { reason: 'test' }));
    assert.deepEqual(ok(await post('/api/company/documents', body)), { success: true, docId: results[0].docId, replayed: true, voided: true });
  });
  await check('people saving at the same moment cannot spend the same bank balance', async () => {
    const race = ok(await post('/api/company/bank-accounts', { name: 'Race account' })).bankAccountId;
    await save(doc('opening_bank', 1000, { bankAccountId: race }));
    const buyer = await account('supplier', 'Race supplier');
    await setPermissions(['money.pay', 'money.transfer']);
    clerk = await login('clerk');
    const attempts = Array.from({ length: 12 }, (_, i) => post('/api/company/documents', i % 2
      ? doc('payment', 300, { accountId: buyer, from: bankSide(race) })
      : doc('transfer', 300, { from: bankSide(race), to: cash }), i % 3 ? owner : clerk));
    const statuses = (await Promise.all(attempts)).map(r => r.statusCode).sort();
    assert.deepEqual(statuses, [200, 200, 200, ...Array(9).fill(409)]);
    assert.equal((await balances()).banks.find(x => x.bankAccountId === race).balancePaisa, 100);
  });
  await check('simultaneous receipts on one account leave allocations exactly right', async () => {
    const buyer = await account('customer', 'Busy customer');
    for (let i = 1; i <= 5; i++) await serverPost('sale', buyer, 1000, `2025-06-0${i}`);
    (await Promise.all(Array.from({ length: 10 }, () => post('/api/company/documents',
      doc('receipt', 450, { accountId: buyer, to: cash }, '2025-06-10'))))).map(ok);
    const s = await statement(buyer);
    assert.equal(s.balancePaisa, 500);
    assert.equal(s.entries.filter(e => e.amountPaisa > 0).reduce((n, e) => n + e.openPaisa, 0), 500);
    assert.equal(s.entries.filter(e => e.amountPaisa < 0).reduce((n, e) => n + e.openPaisa, 0), 0);
  });

  // The two checks above depend on timing. These two force the overlap.
  const settled = promise => { const state = { done: false }; promise.finally(() => { state.done = true; }).catch(() => {}); return state; };
  const pause = () => new Promise(resolve => setTimeout(resolve, 500));
  await check('a second save waits for an unfinished first one and then sees what it spent', async () => {
    const forced = ok(await post('/api/company/bank-accounts', { name: 'Forced overlap account' })).bankAccountId;
    await save(doc('opening_bank', 500, { bankAccountId: forced }));
    const actor = { farmId: 1, userId: await userId('owner') };
    const spend = () => ({ kind: 'transfer', amount: 400, date: '2025-02-01', requestId: randomUUID(),
      from: { place: 'bank', bankAccountId: forced }, to: { place: 'cash', bankAccountId: null } });
    const [a, b] = [await runtime.connect(), await runtime.connect()];
    try {
      for (const c of [a, b]) { await c.query('BEGIN'); await c.query("SELECT set_config('app.farm_id','1',true)"); }
      await lockBusiness(a, 1);
      await postDocument(a, actor, spend());
      const later = (async () => { await lockBusiness(b, 1); return postDocument(b, actor, spend()); })();
      const state = settled(later);
      await pause();
      assert.equal(state.done, false, 'the second save must wait');
      await a.query('COMMIT');
      await assert.rejects(later, error => error.status === 409);
    } finally {
      for (const c of [a, b]) { await c.query('ROLLBACK').catch(() => {}); c.release(); }
    }
    assert.equal((await balances()).banks.find(x => x.bankAccountId === forced).balancePaisa, 100);
  });
  await check('every save through the API takes the business lock; reading does not wait for it', async () => {
    const holder = await f.pool.connect();
    try {
      await holder.query('BEGIN'); await lockBusiness(holder, 1);
      const pending = post('/api/company/documents', doc('owner_cash_in', 1, { to: cash })).then(r => r);
      const state = settled(pending);
      await pause();
      assert.equal(state.done, false, 'the save must wait for the lock');
      await balances();
      await holder.query('COMMIT');
      ok(await pending);
    } finally { await holder.query('ROLLBACK').catch(() => {}); holder.release(); }
  });

  // ── Invariants, self-check and history ─────────────────────────────────
  await check('every balance matches its entries, and every document has the right shape', async () => {
    for (const row of (await q('SELECT account_id FROM core_accounts WHERE farm_id=1')).rows) {
      const s = await statement(row.account_id);
      const side = sign => s.entries.filter(e => Math.sign(e.amountPaisa) === sign).reduce((n, e) => n + e.openPaisa, 0);
      assert.equal(s.balancePaisa, s.entries.reduce((n, e) => n + e.amountPaisa, 0));
      assert.equal(s.balancePaisa, side(1) - side(-1));
    }
    const live = (await q(`SELECT COALESCE(SUM(m.amount_paisa),0)::bigint AS n FROM core_money_entries m
      JOIN core_documents d USING(farm_id,doc_id) WHERE d.voided_at IS NULL AND d.farm_id=1`)).rows[0].n;
    assert.equal((await balances()).totalPaisa, live);
    // Money in minus accounts: what each kind may touch.
    const shapes = (await q(`SELECT d.doc_id,d.kind,d.amount_paisa,
      COALESCE((SELECT SUM(amount_paisa) FROM core_money_entries m WHERE m.doc_id=d.doc_id),0)::bigint AS money,
      (SELECT count(*) FROM core_money_entries m WHERE m.doc_id=d.doc_id) AS money_rows,
      COALESCE((SELECT SUM(amount_paisa) FROM core_account_entries e WHERE e.doc_id=d.doc_id),0)::bigint AS ledger,
      (SELECT count(*) FROM core_account_entries e WHERE e.doc_id=d.doc_id) AS ledger_rows FROM core_documents d`)).rows;
    for (const d of shapes) {
      const a = d.amount_paisa;
      const expected = {
        opening_cash: [a, 1, 0, 0], opening_bank: [a, 1, 0, 0], owner_cash_in: [a, 1, 0, 0], receipt: [a, 1, -a, 1],
        payment: [-a, 1, a, 1], transfer: [0, 2, 0, 0], broker_to_supplier: [0, 0, 0, 2], sale: [0, 0, a, 1], purchase: [0, 0, -a, 1],
      }[d.kind];
      const actual = [d.money, d.money_rows, d.ledger, d.ledger_rows];
      if (d.kind === 'opening_account') assert.deepEqual([d.money_rows, Math.abs(d.ledger), d.ledger_rows], [0, a, 1]);
      else assert.deepEqual(actual, expected, `${d.kind} #${d.doc_id}`);
    }
  });
  await check('stored allocations can be checked and rebuilt', async () => {
    assert.deepEqual(ok(await get('/api/company/check')).allocations.wrong, []);
    const damaged = (await q('SELECT account_id FROM core_allocations ORDER BY account_id LIMIT 1')).rows[0].account_id;
    await q('DELETE FROM core_allocations WHERE account_id=$1', [damaged]);
    assert.deepEqual(ok(await get('/api/company/check')).allocations.wrong, [damaged]);
    ok(await post('/api/company/rebuild', {}));
    assert.deepEqual(ok(await get('/api/company/check')).allocations.wrong, []);
  });
  await check('history records who saved, corrected and voided, with the reason', async () => {
    const rows = (await q(`SELECT h.action,h.reason,u.username FROM core_history h JOIN users u ON u.user_id=h.actor_id
      WHERE h.action IN ('document.voided','document.replaced')`)).rows;
    assert.ok(rows.some(r => r.action === 'document.replaced' && r.reason === 'typed wrong amount' && r.username === 'owner'));
    assert.ok(rows.some(r => r.action === 'document.voided' && r.reason === 'bill entered twice'));
    const unrecorded = (await q(`SELECT count(*)::int AS n FROM core_documents d WHERE NOT EXISTS(SELECT 1 FROM core_history h
      WHERE h.entity_id=d.doc_id AND h.action IN ('document.created','document.replaced'))`)).rows[0].n;
    assert.equal(unrecorded, 0);
    assert.ok(ok(await get('/api/company/history')).history.length > 0);
    assert.ok((await q("SELECT count(*)::int AS n FROM core_history h JOIN users u ON u.user_id=h.actor_id WHERE u.username='clerk'")).rows[0].n > 0);
  });
  await check('the owner export includes the 2.0 records, and no permission list', async () => {
    const data = ok2(await get('/api/account/export'));
    for (const table of CORE_TABLES) assert.ok(Array.isArray(data.tables[table]), table);
    assert.equal(data.tables.core_permissions, undefined);
  });
  await check('a suspended staff member loses access at once', async () => {
    ok2(await get('/api/company/me', clerk));
    await q("UPDATE users SET status='suspended' WHERE username='clerk'");
    refused(await get('/api/company/me', clerk), 401);
  });
  await check('the private auth login passes its startup check and can still delete a whole business', async () => {
    const authSecret = randomBytes(32).toString('base64url');
    await provisionAuthRole(f.pool, { role: authRole, password: authSecret, schema: f.schema }); roles.push(authRole);
    const auth = connect(authRole, authSecret);
    try {
      await attestAuthRole(auth, { schema: f.schema });
      await assert.rejects(auth.query('SELECT * FROM core_money_entries'), e => e.code === '42501');
      await auth.query('SELECT admin_delete_farm(1)');
    } finally { await auth.end(); }
    for (const table of [...CORE_TABLES, 'core_permissions']) {
      assert.equal((await q(`SELECT count(*)::int AS n FROM ${table} WHERE farm_id=1`)).rows[0].n, 0, table);
    }
  });

  console.log(`\nALL CHECKS PASSED — ${passed} checks (2.0 money base)`);
} finally {
  await app?.close().catch(() => {});
  await runtime?.end().catch(() => {});
  const c = await f.pool.connect();
  try {
    await c.query(`DROP SCHEMA IF EXISTS ${f.schema}_meta CASCADE`);
    for (const name of roles) {
      await c.query(`DROP OWNED BY ${name}`);
    }
  } finally { c.release(); }
  const pool = f.pool;
  await pool.query(`DROP SCHEMA IF EXISTS ${f.schema} CASCADE`);
  for (const name of roles) await pool.query(`DROP ROLE IF EXISTS ${name}`);
  await pool.end();
  rmSync(dir, { recursive: true, force: true });
}
