// RESTORE DRILL. A business with 2.0 records is backed up, restored into a NEW
// empty database, given new application logins, and the real app is started on
// that copy. Every table and every report must match. Two throwaway databases and
// four throwaway logins, removed at the end. Made-up data only.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import * as fs from 'node:fs/promises';
import { resolve, join, dirname, basename } from 'node:path';
import { loadEnv, ROOT } from './lib/pg-harness.mjs';
import { migrate } from '../../db/migration-runner.mjs';
import { provisionRuntimeRole } from '../../db/runtime-role.mjs';
import { provisionAuthRole, attestAuthRole } from '../../db/auth-role.mjs';
import { buildServer } from '../../server/src/server.js';
import { hashPassword } from '../../server/src/auth/password.js';
import { createBackup, restoreBackup } from '../ops/backup.mjs';

if (!loadEnv()) throw new Error('DATABASE_URL required');
const require = createRequire(new URL('../../server/package.json', import.meta.url));
const pg = require('pg'), { Pool } = pg;
const admin = new Pool({ connectionString: process.env.DATABASE_URL });
const suffix = randomBytes(6).toString('hex');
const databases = ['vp_drill_source_' + suffix, 'vp_drill_target_' + suffix];
const urlFor = (database, user, secret) => {
  const u = new URL(process.env.DATABASE_URL); u.pathname = '/' + database; u.search = '';
  if (user) { u.username = user; u.password = secret; }
  return u.toString();
};
const directory = resolve(ROOT, 'qa-results', 'backup-' + suffix), key = randomBytes(32);
const password = 'Restore drill password 2026', origin = 'http://localhost:4200', sessionSecret = randomBytes(32).toString('hex');
const pools = [], roles = [], created = [], apps = [];
let passed = 0;
const check = async (label, fn) => { await fn(); passed++; console.log('  PASS  ' + label); };
const pool = (connectionString, max = 4) => { const p = new Pool({ connectionString, max }); pools.push(p); return p; };

/** New application logins for one database, and the app running on it. */
async function startApp(database, owner, tag) {
  const logins = {};
  for (const [kind, provision] of [['auth', provisionAuthRole], ['runtime', provisionRuntimeRole]]) {
    const role = `vp_drill_${tag}_${kind}_${suffix}`, secret = randomBytes(32).toString('base64url');
    await provision(owner, { role, password: secret, schema: 'public' });
    roles.push({ role, database });
    logins[kind] = pool(urlFor(database, role, secret), kind === 'auth' ? 4 : 6);
  }
  await attestAuthRole(logins.auth, { schema: 'public' });
  const { app } = await buildServer({ env: { ...process.env, NODE_ENV: 'development', AUTH_MODE: 'session', APP_ORIGIN: origin,
    SESSION_SECRET: sessionSecret, DATABASE_SCHEMA: 'public', DATABASE_URL: urlFor(database) },
  pool: logins.auth, runtimePool: logins.runtime });
  apps.push(app);
  const req = (method, url, payload, cookie) => app.inject({ method, url, payload, headers: { origin, ...(cookie ? { cookie } : {}) } });
  const ok = r => { assert.equal(r.statusCode, 200, r.body); const b = r.json(); assert.equal(b.success, true, r.body); return b; };
  const login = async name => {
    await owner.query('DELETE FROM auth_login_limits');
    const r = await req('POST', '/api/auth/login', { username: name, password }); ok(r); return r.headers['set-cookie'].split(';')[0];
  };
  const cookie = await login('drill.owner');
  const call = async (method, path, body, as = cookie) => {
    await owner.query('DELETE FROM auth_login_limits');
    return req(method, '/api/company' + path, body, as);
  };
  return { req, ok, login, runtime: logins.runtime,
    get: async (path, as) => ok(await call('GET', path, undefined, as)),
    post: async (path, body, as) => ok(await call('POST', path, body, as)),
    put: async (path, body, as) => ok(await call('PUT', path, body, as)),
    raw: call };
}

/** Every table's row count and contents, except sign-ins, which a restore revokes. */
const SKIP = ['auth_sessions', 'auth_login_limits', 'auth_delete_grants'];
async function fingerprint(owner) {
  const tables = (await owner.query(`SELECT schemaname,tablename FROM pg_tables
    WHERE schemaname IN ('public','farminfantary_meta') ORDER BY 1,2`)).rows;
  const result = {};
  for (const { schemaname, tablename } of tables) {
    if (SKIP.includes(tablename)) continue;
    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.farm_id','1',true)");
      result[schemaname + '.' + tablename] = (await client.query(`SELECT count(*)::int AS n,
        md5(COALESCE(string_agg(row_to_json(t)::text,'|' ORDER BY row_to_json(t)::text),'')) AS hash
        FROM "${schemaname}"."${tablename}" t`)).rows[0];
      await client.query('ROLLBACK');
    } finally { client.release(); }
  }
  return result;
}

const REPORTS = ['/balances', '/reports/profit?from=2025-01-01&to=2025-12-31', '/reports/farms?from=2025-01-01&to=2025-12-31',
  '/reports/groups', '/reports/group?flockId=1', '/reports/stock', '/reports/owed',
  '/reports/cash-book?from=2025-01-01&to=2025-12-31', '/openings/sheet', '/eggs', '/overview', '/check'];
const figures = async app => { const out = {}; for (const path of REPORTS) out[path] = await app.get(path); return out; };

try {
  for (const name of databases) {
    assert.match(name, /^vp_drill_(source|target)_[a-f0-9]{12}$/);
    await admin.query('CREATE DATABASE ' + name); created.push(name);
  }
  const [sourceName, targetName] = databases;
  const source = pool(urlFor(sourceName)), target = pool(urlFor(targetName));
  await migrate(source);
  const hp = await hashPassword(password);
  await source.query("INSERT INTO farms(farm_id,farm_name,password_hash,business_type,staff_seat_limit) VALUES(1,'Drill Business','unused','all',2)");
  for (const [name, kind] of [['drill.owner', 'farm_admin'], ['drill.staff', 'staff']]) {
    await source.query('INSERT INTO users(username,farm_id,role,password_hash) VALUES($1,1,$2,$3)', [name, kind, hp]);
  }
  const live = await startApp(sourceName, source, 'src');

  // A little of everything 2.0 stores.
  const entry = (kind, date, extra) => ({ kind, date, requestId: randomUUID(), ...extra });
  const north = (await live.post('/farm/farms', { module: 'broiler', name: 'North' })).unitId;
  const south = (await live.post('/farm/farms', { module: 'layer', name: 'South' })).unitId;
  const flock = (await live.post('/farm/flocks', { unitId: north, name: 'Flock 1', startDate: '2025-01-01' })).id;
  const batch = (await live.post('/farm/batches', { unitId: south, name: 'Batch 1', startDate: '2025-01-01', initialBirds: 100, breed: '' })).id;
  const account = async (kind, name) => (await live.post('/accounts', { kind, name })).accountId;
  const buyer = await account('broker', 'Drill Broker'), mill = await account('supplier', 'Drill Mill');
  await live.post('/bank-accounts', { name: 'Drill Bank', bankName: '', accountNumber: '' });
  const category = (await live.post('/categories', { type: 'expense', name: 'Power' })).categoryId;
  const feed = (await live.post('/products', { name: 'Feed', category: 'feed', baseUnit: 'kg', units: [{ name: 'bag', size: '50', stockUnit: true }] })).productId;
  const cash = { place: 'cash' }, toFlock = { unitId: north, flockId: flock }, toBatch = { unitId: south, batchId: batch };
  await live.post('/documents', entry('opening_cash', '2025-01-01', { amountPaisa: 5_000_000 }));
  await live.post('/openings/groups', { flockId: flock, startDate: '2025-01-02', chicksCost: 700_000, requestId: randomUUID() });
  await live.post('/stock/documents', entry('purchase', '2025-01-02', { accountId: mill, lines: [{ productId: feed, unit: 'bag', quantity: '5', ratePaisa: '500000' }] }));
  await live.post('/stock/documents', entry('farm_issue', '2025-01-03', { tags: toFlock, lines: [{ productId: feed, unit: 'bag', quantity: '2' }] }));
  await live.post('/sales', entry('bird_sale', '2025-01-20', { accountId: buyer, tags: toFlock, emptyWeight: '0', loadedWeight: '500', ratePaisa: '10000' }));
  await live.post('/documents', entry('receipt', '2025-01-21', { amountPaisa: 1_000_000, accountId: buyer, to: cash }));
  const wrong = (await live.post('/documents', entry('expense', '2025-01-22', { amountPaisa: 500, from: cash, categoryId: category }))).docId;
  await live.post(`/documents/${wrong}/void`, { reason: 'typed twice' });
  await live.post('/farm/health', { flockId: flock, day: 1, totalBirds: 1000, mortality: 5, feedBags: '2', avgWeight: '45' });
  await live.post('/stock/documents', entry('egg_collection', '2025-01-10', { tags: toBatch, lines: [{ grade: 'normal', loose: 120 }] }));
  await live.post('/sales', entry('egg_sale', '2025-01-11', { accountId: buyer, lines: [{ grade: 'normal', basis: 'egg', quantity: 60, ratePaisa: '2000' }] }));
  const profit = (await live.get('/reports/group?flockId=' + flock)).report.profitPaisa;
  await live.post('/reports/ushr', { flockId: flock, ratePercent: '5', expectedProfitPaisa: profit, requestId: randomUUID() });
  const staffId = (await source.query("SELECT user_id FROM users WHERE username='drill.staff'")).rows[0].user_id;
  await live.put(`/staff/${staffId}/permissions`, { permissions: ['farm.view', 'farm.record'] });

  const before = await fingerprint(source), beforeFigures = await figures(live);
  const used = Object.entries(before).filter(([name, t]) => name.startsWith('public.core_') && t.n > 0).map(([name]) => name);
  console.log(`  (records in ${used.length} of the 2.0 tables)`);
  let backup;
  await check('the backup is taken from a database the app is using', async () => {
    backup = await createBackup({ connectionString: urlFor(sourceName), outputDir: directory, encryptionKey: key });
    await restoreBackup({ connectionString: urlFor(targetName), path: backup.path, encryptionKey: key });
  });
  await check('every table has the same rows after the restore, including migration history', async () => {
    assert.deepEqual(await fingerprint(target), before);
  });
  await check('an ordinary login cannot run the privileged functions on the restored copy', async () => {
    const stranger = `vp_drill_stranger_${suffix}`;
    await admin.query(`CREATE ROLE ${stranger} NOLOGIN`); roles.push({ role: stranger, database: targetName });
    const open = (await target.query(`SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.prosecdef AND has_function_privilege($1,p.oid,'EXECUTE')`, [stranger])).rows;
    assert.deepEqual(open, []);
  });
  let copy;
  await check('new application logins pass every start-up check and the app starts on the copy', async () => {
    copy = await startApp(targetName, target, 'dst');
    assert.equal((await copy.req('GET', '/api/ready')).statusCode, 200);
  });
  await check('every balance, report and the opening sheet match the original exactly', async () => {
    assert.deepEqual(await figures(copy), beforeFigures);
    assert.deepEqual((await copy.get('/check')).allocations.wrong, []);
  });
  await check('the copy keeps working: new entries get new numbers, staff keep only their access', async () => {
    const saved = await copy.post('/documents', entry('receipt', '2025-01-25', { amountPaisa: 100, accountId: buyer, to: cash }));
    assert.ok(saved.docId > wrong);
    await copy.post('/farm/health', { flockId: flock, day: 2, totalBirds: 995, mortality: 0 });
    const staff = await copy.login('drill.staff');
    assert.equal((await copy.raw('GET', '/balances', undefined, staff)).statusCode, 403);
    await copy.get('/farm/overview?module=broiler', staff);
    await assert.rejects(copy.runtime.query('SELECT admin_delete_farm(1)'), e => e.code === '42501');
    await assert.rejects(copy.runtime.query('SELECT * FROM users'), e => e.code === '42501');
  });
  console.log(`\nALL CHECKS PASSED — ${passed} restore drill steps`);
} finally {
  for (const app of apps) await app.close();
  for (const p of pools) await p.end();
  for (const name of created) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
  // Their only grants were inside the dropped databases.
  for (const { role } of roles) await admin.query('DROP ROLE IF EXISTS ' + role);
  await admin.end();
  const base = resolve(ROOT, 'qa-results');
  if (dirname(directory) !== base || !basename(directory).startsWith('backup-')) throw new Error('Unsafe test cleanup');
  await fs.rm(directory, { recursive: true, force: true });
}
