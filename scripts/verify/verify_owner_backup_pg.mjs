// An owner's own backup: download everything for THEIR business, and load it back
// into an empty business. Made-up data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadEnv, createScratchDb } from './lib/pg-harness.mjs';
import { migrate, MIGRATIONS_DIR } from '../../db/migration-runner.mjs';
import { provisionRuntimeRole } from '../../db/runtime-role.mjs';
import { bootstrapSuperAdmin } from '../../server/src/auth/bootstrap.js';
import { buildServer } from '../../server/src/server.js';
import { hashPassword } from '../../server/src/auth/password.js';
import { BACKUP_TABLES } from '../../server/src/routes/owner-backup.js';

if (!loadEnv()) { console.log('SKIP — no DATABASE_URL configured'); process.exit(0); }
const { Pool } = createRequire(new URL('../../server/package.json', import.meta.url))('pg');
const f = await createScratchDb('obackup'), q = (s, v = []) => f.pool.query(s, v);
const role = 'vp_obackup_rt_' + randomBytes(6).toString('hex');
const password = 'Backup verification password 2026', origin = 'http://localhost:4200';
let app, runtime, created = false, passed = 0;
const check = async (label, fn) => { await fn(); passed++; console.log('  PASS  ' + label); };
const req = async (method, url, payload, cookie, headers = {}) => {
  await q('DELETE FROM auth_login_limits');
  return app.inject({ method, url, ...(payload === undefined ? {} : { payload }), headers: { origin, ...(cookie ? { cookie } : {}), ...headers } });
};
const ok = r => { assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().success, true, r.body); return r.json(); };
const refused = (r, status) => { assert.equal(r.statusCode, status, r.body); assert.equal(r.json().success, false); return r.json().error; };
const login = async name => {
  const r = await req('POST', '/api/auth/login', { username: name, password }); ok(r);
  return r.headers['set-cookie'].split(';')[0];
};

try {
  await q(readFileSync(join(MIGRATIONS_DIR, '001_initial_schema.sql'), 'utf8'));
  await migrate(f.pool, { schema: f.schema, historySchema: f.schema + '_meta', baseline: true });
  await bootstrapSuperAdmin(f.pool, 'platform.root', password);
  const hp = await hashPassword(password);
  await q(`INSERT INTO farms(farm_id,farm_name,password_hash,business_type,staff_seat_limit) VALUES(1,'Test Business A','unused','all',3),(2,'Test Business B','unused','all',3)`);
  for (const [name, farm, kind] of [['owner.a', 1, 'farm_admin'], ['staff.a', 1, 'staff'], ['owner.b', 2, 'farm_admin']]) {
    await q('INSERT INTO users(username,farm_id,role,password_hash) VALUES($1,$2,$3,$4)', [name, farm, kind, hp]);
  }
  const secret = randomBytes(32).toString('base64url');
  await provisionRuntimeRole(f.pool, { role, password: secret, schema: f.schema }); created = true;
  const url = new URL(process.env.DATABASE_URL); url.username = role; url.password = secret; url.search = '';
  runtime = new Pool({ connectionString: url.toString(), max: 6 });
  ({ app } = await buildServer({ env: { ...process.env, NODE_ENV: 'development', AUTH_MODE: 'session', APP_ORIGIN: origin,
    SESSION_SECRET: randomBytes(32).toString('hex'), DATABASE_SCHEMA: f.schema }, pool: f.pool, runtimePool: runtime }));
  const [a, staff, b, root] = [await login('owner.a'), await login('staff.a'), await login('owner.b'), await login('platform.root')];
  const post = (path, body, cookie = a) => req('POST', path, body, cookie);
  const get = (path, cookie = a) => req('GET', path, undefined, cookie);
  const doc = (kind, amountPaisa, extra = {}) => ({ kind, amountPaisa, date: '2025-02-01', requestId: randomUUID(), ...extra });

  // Business A has several kinds of record. Business B has its own.
  const bank = ok(await post('/api/company/bank-accounts', { name: 'Main account', bankName: 'Test Bank' })).bankAccountId;
  const customer = ok(await post('/api/company/accounts', { kind: 'customer', name: 'Customer One' })).accountId;
  ok(await post('/api/company/documents', doc('opening_cash', 500000)));
  ok(await post('/api/company/documents', doc('receipt', 120000, { accountId: customer, to: { place: 'cash' } })));
  ok(await post('/api/company/documents', doc('transfer', 70000, { from: { place: 'cash' }, to: { place: 'bank', bankAccountId: bank } })));
  ok(await post('/api/company/documents', doc('opening_cash', 999900), b));
  ok(await post('/api/company/accounts', { kind: 'customer', name: 'B Secret Customer' }, b));
  const balances = async cookie => JSON.stringify(ok(await get('/api/company/balances', cookie)));
  const before = await balances(), beforeB = await balances(b);
  const counts = async farm => Object.fromEntries(await Promise.all(BACKUP_TABLES.map(async t =>
    [t, Number((await q(`SELECT count(*) AS n FROM ${t} WHERE farm_id=$1`, [farm])).rows[0].n)])));
  const total = counts_ => Object.values(counts_).reduce((x, y) => x + y, 0);
  /** What a lost business looks like: its records gone, the business and its owner still there. */
  const lose = async farm => {
    const c = await f.pool.connect();
    try {
      await c.query('BEGIN'); await c.query('SET CONSTRAINTS ALL DEFERRED');
      for (const t of [...BACKUP_TABLES].reverse()) await c.query(`DELETE FROM ${t} WHERE farm_id=$1`, [farm]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  };
  let backup;

  await check('only the business owner can download, and only from the app', async () => {
    refused(await req('GET', '/api/account/backup'), 401);
    refused(await get('/api/account/backup', staff), 403);
    refused(await get('/api/account/backup', root), 403);
    refused(await req('GET', '/api/account/backup', undefined, a, { origin: 'https://other.example' }), 403);
    refused(await req('POST', '/api/account/restore', { backup: {}, confirm: 'RESTORE' }, staff), 403);
    refused(await req('POST', '/api/account/restore', { backup: {}, confirm: 'RESTORE' }), 401);
  });
  await check('the download holds all of this business and nothing of any other', async () => {
    backup = ok(await get('/api/account/backup'));
    assert.deepEqual([backup.format, backup.version], ['FarmInfantary-backup', 1]);
    assert.deepEqual(Object.keys(backup.tables), BACKUP_TABLES);
    const mine = await counts(1);
    assert.deepEqual(backup.counts, mine);
    assert.ok(total(mine) > 10);
    const text = JSON.stringify(backup);
    for (const secret of ['B Secret Customer', '999900', 'password_hash', 'owner.b']) assert.ok(!text.includes(secret), secret);
    for (const rows of Object.values(backup.tables)) for (const row of rows) assert.equal(Number(row.farm_id), 1);
  });
  await check('every download is on record, with counts but no records', async () => {
    const rows = (await q("SELECT actor_id,farm_id,details FROM audit_events WHERE action='account.backup'")).rows;
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].farm_id, rows[0].details.tables], [1, BACKUP_TABLES.length]);
    assert.ok(!JSON.stringify(rows).includes('Customer One'));
  });
  await check('a business that already has records refuses a restore and nothing changes', async () => {
    const was = await counts(1);
    refused(await post('/api/account/restore', { backup, confirm: 'RESTORE' }), 409);
    assert.deepEqual(await counts(1), was);
  });
  await check('input is checked before anything is touched', async () => {
    await lose(1);
    const good = () => structuredClone(backup);
    refused(await post('/api/account/restore', { backup: good() }), 400);
    refused(await post('/api/account/restore', { backup: good(), confirm: 'yes' }), 400);
    refused(await post('/api/account/restore', { backup: good(), confirm: 'RESTORE', extra: 1 }), 400);
    refused(await post('/api/account/restore', { backup: { ...good(), format: 'other' }, confirm: 'RESTORE' }), 400);
    refused(await post('/api/account/restore', { backup: { ...good(), version: 2 }, confirm: 'RESTORE' }), 400);
    const unknown = good(); unknown.tables.users = [{ user_id: 1 }];
    refused(await post('/api/account/restore', { backup: unknown, confirm: 'RESTORE' }), 400);
    const column = good(); column.tables.core_accounts[0].is_admin = true;
    refused(await post('/api/account/restore', { backup: column, confirm: 'RESTORE' }), 400);
    const uneven = good(); delete uneven.tables.core_documents.at(-1).note;
    refused(await post('/api/account/restore', { backup: uneven, confirm: 'RESTORE' }), 400);
    const hostile = good(); hostile.tables.core_accounts[0]['name"; DROP TABLE core_accounts; --'] = 'x';
    refused(await post('/api/account/restore', { backup: hostile, confirm: 'RESTORE' }), 400);
    assert.equal(total(await counts(1)), 0);
  });
  await check('a file from another system, or one that breaks a rule, is refused whole', async () => {
    const foreign = structuredClone(backup);
    for (const row of foreign.tables.core_accounts) row.account_id = Number(row.account_id) + 1_000_000;
    for (const row of foreign.tables.core_account_entries) row.account_id = Number(row.account_id) + 1_000_000;
    assert.match(refused(await post('/api/account/restore', { backup: foreign, confirm: 'RESTORE' }), 409), /different system/);
    const twice = structuredClone(backup);
    twice.tables.core_accounts.push({ ...twice.tables.core_accounts[0] });
    assert.match(refused(await post('/api/account/restore', { backup: twice, confirm: 'RESTORE' }), 400), /does not fit/);
    const dangling = structuredClone(backup);
    dangling.tables.core_money_entries[0].doc_id = 987654321;
    refused(await post('/api/account/restore', { backup: dangling, confirm: 'RESTORE' }), 400);
    assert.equal(total(await counts(1)), 0, 'nothing was kept');
  });
  await check('a restore puts everything back exactly, and the books still add up', async () => {
    const result = ok(await post('/api/account/restore', { backup, confirm: 'RESTORE' }));
    assert.ok(result.rows >= total(backup.counts));
    const again = ok(await get('/api/account/backup'));
    assert.deepEqual(again.counts, { ...backup.counts, core_history: backup.counts.core_history + 1 });
    for (const t of BACKUP_TABLES.filter(t => t !== 'core_history')) assert.deepEqual(again.tables[t], backup.tables[t], t);
    assert.equal(await balances(), before);
    assert.equal(ok(await get('/api/company/check')).ok ?? true, true);
    assert.equal(await balances(b), beforeB, 'the other business is untouched');
  });
  await check('work continues after a restore, with new numbers that do not clash', async () => {
    const next = ok(await post('/api/company/documents', doc('payment', 1000, { accountId: customer, from: { place: 'cash' } })));
    assert.ok(next.docId > Math.max(...backup.tables.core_documents.map(d => Number(d.doc_id))));
    assert.ok((await q("SELECT count(*)::int AS n FROM core_history WHERE farm_id=1 AND action='backup.restored'")).rows[0].n >= 1, 'the restore is in the business history');
  });
  await check('the file cannot move records to another business, whatever it says', async () => {
    await lose(1);
    const bBefore = await counts(2);
    const forged = structuredClone(backup);
    for (const rows of Object.values(forged.tables)) for (const row of rows) if ('farm_id' in row) row.farm_id = 2;
    ok(await post('/api/account/restore', { backup: forged, confirm: 'RESTORE' }));
    assert.deepEqual(await counts(2), bBefore);
    assert.equal(await balances(b), beforeB, 'business B gained nothing');
    assert.ok(total(await counts(1)) > 10, 'the records landed in the signed-in business');
    assert.equal((await q('SELECT count(*)::int AS n FROM core_documents WHERE farm_id=2')).rows[0].n, 1);
  });
  await check('restoring is stopped while entries are paused, and each restore is on record', async () => {
    await lose(1);
    const rootPut = (notice, pauseEntries) => req('PUT', '/api/admin/maintenance', { notice, pauseEntries }, root);
    ok(await rootPut('Upgrade', true));
    refused(await post('/api/account/restore', { backup, confirm: 'RESTORE' }), 503);
    ok(await rootPut('', false));
    ok(await post('/api/account/restore', { backup, confirm: 'RESTORE' }));
    const rows = (await q("SELECT farm_id,details FROM audit_events WHERE action='account.restore' ORDER BY event_id")).rows;
    assert.equal(rows.length, 3);
    assert.ok(rows.every(r => r.farm_id === 1 && Number.isInteger(r.details.rows)));
  });
  await check('downloads are limited per person', async () => {
    let limited = false;
    await q('DELETE FROM auth_login_limits');
    for (let i = 0; i < 12 && !limited; i++) {
      const r = await app.inject({ method: 'GET', url: '/api/account/backup', headers: { origin, cookie: a } });
      if (r.statusCode === 429) limited = true;
    }
    assert.ok(limited);
  });
  console.log(`\nALL CHECKS PASSED — ${passed} checks (owner backup and restore)`);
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
