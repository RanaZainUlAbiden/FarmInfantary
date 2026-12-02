// The platform administrator's view of the PLATFORM: what is running, backups,
// sign-ins, filtered history, and the upgrade controls. Made-up data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadEnv, createScratchDb } from './lib/pg-harness.mjs';
import { migrate, MIGRATIONS_DIR, readMigrations } from '../../db/migration-runner.mjs';
import { provisionRuntimeRole } from '../../db/runtime-role.mjs';
import { bootstrapSuperAdmin } from '../../server/src/auth/bootstrap.js';
import { buildServer } from '../../server/src/server.js';
import { hashPassword } from '../../server/src/auth/password.js';

if (!loadEnv()) { console.log('SKIP — no DATABASE_URL configured'); process.exit(0); }
const { Pool } = createRequire(new URL('../../server/package.json', import.meta.url))('pg');
const f = await createScratchDb('platform'), q = (s, v = []) => f.pool.query(s, v);
const role = 'vp_platform_rt_' + randomBytes(6).toString('hex');
const password = 'Platform verification password 2026', origin = 'http://localhost:4200';
let app, runtime, created = false, passed = 0;
const revoked = [];
const check = async (label, fn) => { await fn(); passed++; console.log('  PASS  ' + label); };
const calm = () => q('DELETE FROM auth_login_limits');
const req = async (method, url, payload, cookie, headers = {}) => {
  await calm();
  return app.inject({ method, url, ...(payload === undefined ? {} : { payload }), headers: { origin, ...(cookie ? { cookie } : {}), ...headers } });
};
const ok = r => { assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().success, true, r.body); return r.json(); };
const refused = (r, status) => { assert.equal(r.statusCode, status, r.body); assert.equal(r.json().success, false); return r.json().error; };
const signIn = async (username, pw = password) => req('POST', '/api/auth/login', { username, password: pw });
const login = async name => { const r = await signIn(name); ok(r); return r.headers['set-cookie'].split(';')[0]; };
const report = (token, body) => app.inject({ method: 'POST', url: '/api/platform/backup-report', payload: body,
  headers: token ? { authorization: 'Bearer ' + token } : {} });

try {
  await q(readFileSync(join(MIGRATIONS_DIR, '001_initial_schema.sql'), 'utf8'));
  await migrate(f.pool, { schema: f.schema, historySchema: f.schema + '_meta', baseline: true });
  await bootstrapSuperAdmin(f.pool, 'platform.root', password);
  const hp = await hashPassword(password);
  await q(`INSERT INTO farms(farm_id,farm_name,password_hash,business_type,staff_seat_limit) VALUES(1,'Test Business A','unused','all',3),(2,'Test Business B','unused','all',3),(3,'Quiet Business','unused','all',3)`);
  for (const [name, farm, kind] of [['owner.a', 1, 'farm_admin'], ['staff.a', 1, 'staff'], ['owner.b', 2, 'farm_admin'], ['owner.c', 3, 'farm_admin']]) {
    await q('INSERT INTO users(username,farm_id,role,password_hash) VALUES($1,$2,$3,$4)', [name, farm, kind, hp]);
  }
  const secret = randomBytes(32).toString('base64url');
  await provisionRuntimeRole(f.pool, { role, password: secret, schema: f.schema }); created = true;
  const url = new URL(process.env.DATABASE_URL); url.username = role; url.password = secret; url.search = '';
  runtime = new Pool({ connectionString: url.toString(), max: 6 });
  ({ app } = await buildServer({ env: { ...process.env, NODE_ENV: 'development', AUTH_MODE: 'session', APP_ORIGIN: origin,
    SESSION_SECRET: randomBytes(32).toString('hex'), DATABASE_SCHEMA: f.schema, RAILWAY_GIT_COMMIT_SHA: 'abcdef1234567890abcdef1234567890abcdef12' },
  pool: f.pool, runtimePool: runtime, authOptions: { onRevokeUser: async id => revoked.push(id) } }));
  const root = await login('platform.root');
  const asRoot = (method, path, body) => req(method, '/api/admin' + path, body, root);
  const owner = await login('owner.a');

  // ── What is running ────────────────────────────────────────────────────
  await check('status shows the version, database level, health and deploys, only to the platform admin', async () => {
    await q("INSERT INTO platform_deploys(commit_sha,db_version,applied) VALUES('1111111',21,'021_x.sql'),('2222222',$1,'022_platform_dashboard.sql')", [readMigrations().length]);
    const { status, maintenance } = ok(await asRoot('GET', '/status'));
    assert.equal(status.version, 'abcdef1');
    assert.deepEqual([status.expectedDatabaseVersion, status.databaseVersion], [readMigrations().length, readMigrations().length]);
    assert.deepEqual(status.deploys.map(d => d.commit_sha), ['2222222', '1111111']);
    assert.equal(status.checks.auth.ok, true); assert.equal(status.checks.runtime.ok, true);
    assert.equal(maintenance.pauseEntries, false);
    refused(await req('GET', '/api/admin/status', undefined, owner), 403);
    refused(await req('GET', '/api/admin/status'), 401);
  });
  await check('the businesses list says who runs each one and when anyone last signed in, with no business record', async () => {
    const { farms } = ok(await asRoot('GET', '/farms'));
    const a = farms.find(x => x.farm_id === 1);
    assert.deepEqual([a.owners, typeof a.last_sign_in_at], [1, 'number']);
    assert.equal(farms.find(x => x.farm_id === 3).last_sign_in_at, null);
    const allowed = ['farm_id', 'farm_name', 'business_type', 'status', 'staff_seat_limit', 'can_admin_add_staff', 'admin_version', 'active_staff', 'owners', 'last_sign_in_at'];
    assert.deepEqual(Object.keys(a).sort(), allowed.sort());
    assert.ok(ok(await asRoot('GET', '/farms/1')).farm.last_sign_in_at);
  });

  // ── Backups ────────────────────────────────────────────────────────────
  let token;
  await check('backups start as "none", and the token is shown once and stored only as a hash', async () => {
    assert.equal(ok(await asRoot('GET', '/backups')).level, 'none');
    token = ok(await asRoot('POST', '/backup-token', {})).token;
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    const rows = (await q('SELECT token_hash FROM platform_tokens')).rows;
    assert.equal(rows.length, 1); assert.ok(!JSON.stringify(rows).includes(token));
    assert.ok(ok(await asRoot('GET', '/backups')).tokenCreatedAt);
    assert.ok(!JSON.stringify(ok(await asRoot('GET', '/backups'))).includes(token));
    refused(await req('POST', '/api/admin/backup-token', {}, owner), 403);
    assert.equal((await q("SELECT count(*)::int AS n FROM audit_events WHERE action='platform.backup-token'")).rows[0].n, 1);
  });
  await check('the backup tool can add a result with the token, and nothing else', async () => {
    const now = Math.floor(Date.now() / 1000);
    ok(await report(token, { ok: true, startedAt: now - 60, bytes: 123456, tables: 90, rows: 4321 }));
    const b = ok(await asRoot('GET', '/backups'));
    assert.deepEqual([b.level, b.lastPassed.tables, b.lastPassed.rows_total, b.reports.length], ['ok', 90, 4321, 1]);
    for (const path of ['/api/company/me', '/api/admin/farms', '/api/auth/me']) {
      assert.equal((await app.inject({ method: 'GET', url: path, headers: { authorization: 'Bearer ' + token } })).statusCode, 401, path);
    }
  });
  await check('wrong, missing, malformed and oversized reports are refused and change nothing', async () => {
    const before = (await q('SELECT count(*)::int AS n FROM platform_backup_reports')).rows[0].n;
    assert.equal((await report('A'.repeat(43), { ok: true })).statusCode, 401);
    assert.equal((await report(null, { ok: true })).statusCode, 401);
    assert.equal((await report('short', { ok: true })).statusCode, 401);
    const now = Math.floor(Date.now() / 1000);
    for (const bad of [{}, { ok: 'yes' }, { ok: true, extra: 1 }, { ok: true, bytes: -1 }, { ok: true, tables: 1.5 }, { ok: true, startedAt: now - 10 * 86400 },
      { ok: true, startedAt: now + 3600 }, { ok: false }, { ok: false, errorCode: 'Has Spaces' }, { ok: false, errorCode: 'x'.repeat(41) }]) {
      assert.equal((await report(token, bad)).statusCode, 400, JSON.stringify(bad));
    }
    assert.equal((await app.inject({ method: 'POST', url: '/api/platform/backup-report', payload: { ok: true, note: 'x'.repeat(5000) }, headers: { authorization: 'Bearer ' + token } })).statusCode, 413);
    assert.equal((await q('SELECT count(*)::int AS n FROM platform_backup_reports')).rows[0].n, before);
  });
  await check('a failed run shows as failing, an old pass as stale, and a new pass clears it', async () => {
    ok(await report(token, { ok: false, errorCode: 'restore_mismatch' }));
    assert.equal(ok(await asRoot('GET', '/backups')).level, 'failing');
    ok(await report(token, { ok: true, bytes: 1, tables: 1, rows: 1 }));
    assert.equal(ok(await asRoot('GET', '/backups')).level, 'ok');
    await q("UPDATE platform_backup_reports SET reported_at=reported_at-41*3600");
    const stale = ok(await asRoot('GET', '/backups'));
    assert.deepEqual([stale.level, stale.hoursSinceLastPassed >= 40], ['stale', true]);
  });
  await check('a new token replaces the old one, and revoking stops reports', async () => {
    const second = ok(await asRoot('POST', '/backup-token', {})).token;
    assert.notEqual(second, token);
    assert.equal((await report(token, { ok: true })).statusCode, 401);
    ok(await report(second, { ok: true, bytes: 1, tables: 1, rows: 1 }));
    assert.equal(ok(await asRoot('POST', '/backup-token/revoke', {})).revoked, true);
    assert.equal((await report(second, { ok: true })).statusCode, 401);
    assert.equal(ok(await asRoot('POST', '/backup-token/revoke', {})).revoked, false);
  });
  await check('reports are limited per address', async () => {
    const results = await Promise.all(Array.from({ length: 125 }, () => report('A'.repeat(43), { ok: true })));
    assert.ok(results.some(r => r.statusCode === 429), 'too many tries are refused');
  });

  // ── Who has been signing in ────────────────────────────────────────────
  await check('sign-ins, failures and blocks are counted without storing what was typed', async () => {
    await q('DELETE FROM auth_events');
    for (let i = 0; i < 4; i++) assert.equal((await signIn('owner.b', 'wrong password')).statusCode, 401);
    assert.equal((await signIn('nobody.exists', 'wrong password')).statusCode, 401);
    await login('owner.b');
    for (let i = 0; i < 12; i++) await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'spam.target', password: 'x' }, headers: { origin } });
    const s = ok(await asRoot('GET', '/security'));
    assert.deepEqual([s.failed >= 6, s.signIns, s.blocked >= 1], [true, 1, true]);
    assert.deepEqual(s.failing.map(r => [r.farm_id, r.name, r.failed]), [[2, 'Test Business B', 4]]);
    const stored = JSON.stringify((await q('SELECT * FROM auth_events')).rows);
    for (const typed of ['owner.b', 'nobody.exists', 'spam.target', 'wrong password']) assert.ok(!stored.includes(typed), typed);
  });
  await check('businesses nobody has signed into lately are listed, and sensitive changes are highlighted', async () => {
    const s = ok(await asRoot('GET', '/security?hours=48'));
    assert.deepEqual(s.quiet.map(r => [r.farm_id, r.name]), [[3, 'Quiet Business']]);
    await q("UPDATE users SET last_sign_in_at=EXTRACT(EPOCH FROM now())::bigint-40*86400 WHERE farm_id=2");
    assert.deepEqual(ok(await asRoot('GET', '/security')).quiet.map(r => r.farm_id).sort(), [2, 3]);
    ok(await asRoot('POST', '/sign-out', { farmId: 3 }));
    assert.ok(ok(await asRoot('GET', '/security')).recent.some(e => e.action === 'platform.sign-out'));
    for (const hours of ['0', '721', 'x']) refused(await asRoot('GET', '/security?hours=' + hours), 400);
    refused(await req('GET', '/api/admin/security', undefined, owner), 403);
  });
  await check('signing in only records a time; it never signs anyone out', async () => {
    const before = (await q("SELECT auth_version FROM users WHERE username='owner.a'")).rows[0].auth_version;
    await login('owner.a');
    assert.equal((await q("SELECT auth_version FROM users WHERE username='owner.a'")).rows[0].auth_version, before);
  });

  // ── Filtered history ───────────────────────────────────────────────────
  await check('history can be filtered by business, person, action and dates, and refuses nonsense', async () => {
    const events = async query => ok(await asRoot('GET', '/audit' + query)).events;
    const all = await events('');
    assert.ok(all.length >= 4);
    assert.ok((await events('?action=platform.sign-out')).every(e => e.action === 'platform.sign-out'));
    assert.ok((await events('?farmId=3')).every(e => e.farm_id === 3));
    const rootId = (await q("SELECT user_id FROM users WHERE username='platform.root'")).rows[0].user_id;
    assert.equal((await events('?actorId=' + rootId)).length, all.length);
    assert.equal((await events('?actorId=999999')).length, 0);
    const day = new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10);
    assert.equal((await events(`?from=${day}&to=${day}`)).length, all.length);
    assert.equal((await events('?from=2000-01-01&to=2000-01-02')).length, 0);
    const page = await events('?limit=2');
    assert.equal(page.length, 2);
    assert.ok((await events('?before=' + page[1].event_id)).every(e => e.event_id < page[1].event_id));
    for (const bad of ['?action=drop', '?from=2026-13-01', '?from=2026-02-01&to=2026-01-01', '?farmId=abc']) refused(await asRoot('GET', '/audit' + bad), 400);
    refused(await req('GET', '/api/admin/audit', undefined, owner), 403);
  });

  // ── Upgrade controls ───────────────────────────────────────────────────
  await check('a maintenance message reaches signed-in users, and pausing stops entries but not reading', async () => {
    const me = async () => (await req('GET', '/api/company/me', undefined, owner)).json();
    assert.deepEqual([(await me()).notice, (await me()).paused], ['', false]);
    ok(await asRoot('PUT', '/maintenance', { notice: 'Upgrade at 10 pm. Please finish your entries.', pauseEntries: false }));
    assert.equal((await me()).notice, 'Upgrade at 10 pm. Please finish your entries.');
    const entry = () => req('POST', '/api/company/documents', { kind: 'opening_cash', date: '2025-01-01', amountPaisa: 100, requestId: randomUUID() }, owner);
    ok(await entry());
    ok(await asRoot('PUT', '/maintenance', { notice: 'Paused for an upgrade.', pauseEntries: true }));
    assert.match(refused(await entry(), 503), /paused/i);
    ok(await req('GET', '/api/company/balances', undefined, owner));
    assert.equal((await me()).paused, true);
    ok(await asRoot('PUT', '/maintenance', { notice: '', pauseEntries: false }));
    assert.equal((await q('SELECT count(*)::int AS n FROM core_documents')).rows[0].n, 1, 'only the entry made before the pause exists');
  });
  await check('maintenance input is checked, and only the platform admin can change it', async () => {
    for (const bad of [{ notice: 'x'.repeat(301), pauseEntries: false }, { notice: 5, pauseEntries: false }, { notice: '', pauseEntries: 'yes' }, { notice: '' }, { notice: '', pauseEntries: false, extra: 1 }]) {
      refused(await asRoot('PUT', '/maintenance', bad), 400);
    }
    refused(await req('PUT', '/api/admin/maintenance', { notice: '', pauseEntries: true }, owner), 403);
    refused(await req('PUT', '/api/admin/maintenance', { notice: '', pauseEntries: true }), 401);
    assert.equal((await q('SELECT pause_entries FROM platform_state')).rows[0].pause_entries, false);
  });
  await check('forcing sign-out ends one business\'s sign-ins, or everyone\'s except your own', async () => {
    const [a, b, c] = [await login('owner.a'), await login('owner.b'), await login('owner.c')];
    revoked.length = 0;
    const one = ok(await asRoot('POST', '/sign-out', { farmId: 2 }));
    assert.equal(one.users, 1);
    refused(await req('GET', '/api/company/me', undefined, b), 401);
    ok(await req('GET', '/api/company/me', undefined, a));
    refused(await req('POST', '/api/admin/sign-out', {}, a), 403);
    const all = ok(await asRoot('POST', '/sign-out', {}));
    assert.ok(all.users >= 4);
    refused(await req('GET', '/api/company/me', undefined, a), 401);
    refused(await req('GET', '/api/company/me', undefined, c), 401);
    ok(await asRoot('GET', '/status'));
    assert.ok(revoked.length >= all.users);
    refused(await asRoot('POST', '/sign-out', { farmId: 999 }), 404);
    refused(await asRoot('POST', '/sign-out', { farmId: 'x' }), 400);
    const logged = (await q("SELECT details FROM audit_events WHERE action='platform.sign-out' ORDER BY event_id DESC LIMIT 1")).rows[0].details;
    assert.deepEqual([logged.scope, logged.users >= 4], ['everyone', true]);
  });
  await check('the platform admin can delete a business without a backup, only when they say so, and it is on record', async () => {
    await q("INSERT INTO farms(farm_id,farm_name,password_hash,business_type,staff_seat_limit) VALUES(4,'Doomed Business','unused','all',1)");
    await q("INSERT INTO users(username,farm_id,role,password_hash) VALUES('owner.d',4,'farm_admin',$1)", [await hashPassword(password)]);
    await q('DELETE FROM platform_backup_reports');
    const first = (await asRoot('GET', '/farms/4')).json().farm;
    const body = extra => ({ confirmName: 'Doomed Business', expectedVersion: first.admin_version, ...extra });
    assert.match(refused(await asRoot('POST', '/farms/4/delete', body({})), 409), /backup/i);
    assert.match(refused(await asRoot('POST', '/farms/4/delete', body({ withoutBackup: false })), 409), /backup/i);
    refused(await asRoot('POST', '/farms/4/delete', body({ withoutBackup: 'yes' })), 400);
    refused(await req('POST', '/api/admin/farms/4/delete', body({ withoutBackup: true }), await login('owner.d')), 403);
    assert.equal((await q('SELECT count(*)::int AS n FROM farms WHERE farm_id=4')).rows[0].n, 1, 'still there');
    ok(await asRoot('POST', '/farms/4/delete', body({ withoutBackup: true })));
    assert.equal((await q('SELECT count(*)::int AS n FROM farms WHERE farm_id=4')).rows[0].n, 0);
    const logged = (await q("SELECT details FROM audit_events WHERE action='farm.deleted' AND farm_id=4")).rows;
    assert.deepEqual([logged.length, logged[0].details.withoutBackup], [1, true]);
  });
  await check('the business login can reach none of the platform tables', async () => {
    for (const table of ['auth_events', 'platform_backup_reports', 'platform_tokens', 'platform_state', 'platform_deploys']) {
      await assert.rejects(runtime.query(`SELECT * FROM ${table}`), e => e.code === '42501', table);
    }
  });
  console.log(`\nALL CHECKS PASSED — ${passed} checks (platform administration)`);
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
