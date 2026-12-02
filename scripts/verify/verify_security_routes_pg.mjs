// SECURITY SWEEP. Takes the list of every address the server really serves, so a
// new one cannot be forgotten, and tries each without a sign-in, from another
// website, as the platform admin, and as a staff member with no access. Nothing
// may be handed over and nothing may change. Made-up data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { loadEnv, createScratchDb } from './lib/pg-harness.mjs';
import { migrate, MIGRATIONS_DIR } from '../../db/migration-runner.mjs';
import { provisionRuntimeRole } from '../../db/runtime-role.mjs';
import { buildServer } from '../../server/src/server.js';
import { hashPassword } from '../../server/src/auth/password.js';

if (!loadEnv()) { console.log('SKIP — no DATABASE_URL configured'); process.exit(0); }
const { Pool } = createRequire(new URL('../../server/package.json', import.meta.url))('pg');
const f = await createScratchDb('sweep'), q = (s, v = []) => f.pool.query(s, v);
const role = 'vp_sweep_rt_' + randomBytes(6).toString('hex');
const password = 'Sweep verification password 2026', origin = 'http://localhost:4200';
let app, runtime, created = false, passed = 0;
const check = async (label, fn) => { await fn(); passed++; console.log('  PASS  ' + label); };

/** Public on purpose. Anything else must refuse a caller without a sign-in. */
const PUBLIC = new Set(['GET /api/health', 'GET /api/ready', 'POST /api/auth/login', 'POST /api/auth/logout']);
/** What a signed-in staff member with no access at all may still be answered. */
/** From the backup tool: the token is the only identity, and it is not tied to a browser's origin. */
const TOKEN = new Set(['POST /api/platform/backup-report']);
const NO_ACCESS_MAY = new Set([...PUBLIC, ...TOKEN, 'GET /api/auth/me', 'GET /api/company/me', 'GET /api/company/overview']);

/** The server's own route tree, as "METHOD /full/path". */
function routesOf(tree) {
  const stack = [], routes = [];
  for (const line of tree.split('\n')) {
    const match = /^((?:[│ ] {3})*)[├└]── (\S+)(?: \(([A-Z, ]+)\))?\s*$/.exec(line);
    if (!match) { assert.ok(!line.trim(), 'unreadable route line: ' + line); continue; }
    const depth = match[1].length / 4;
    stack.length = depth;
    stack.push(match[2]);
    for (const method of (match[3] ?? '').split(', ').filter(m => m && m !== 'HEAD' && m !== 'OPTIONS')) {
      routes.push({ method, path: stack.join('') });
    }
  }
  return routes;
}

try {
  await q(readFileSync(join(MIGRATIONS_DIR, '001_initial_schema.sql'), 'utf8'));
  await migrate(f.pool, { schema: f.schema, historySchema: f.schema + '_meta', baseline: true });
  const hp = await hashPassword(password);
  await q("INSERT INTO farms(farm_id,farm_name,password_hash,business_type,staff_seat_limit) VALUES(1,'Sweep Business','unused','all',3)");
  for (const [name, farm, kind] of [['owner', 1, 'farm_admin'], ['nobody', 1, 'staff'], ['platform', null, 'super_admin']]) {
    await q('INSERT INTO users(username,farm_id,role,password_hash) VALUES($1,$2,$3,$4)', [name, farm, kind, hp]);
  }
  const secret = randomBytes(32).toString('base64url');
  await provisionRuntimeRole(f.pool, { role, password: secret, schema: f.schema }); created = true;
  const url = new URL(process.env.DATABASE_URL); url.username = role; url.password = secret; url.search = '';
  runtime = new Pool({ connectionString: url.toString(), max: 8 });
  ({ app } = await buildServer({ env: { ...process.env, NODE_ENV: 'development', AUTH_MODE: 'session', APP_ORIGIN: origin,
    SESSION_SECRET: randomBytes(32).toString('hex'), DATABASE_SCHEMA: f.schema }, pool: f.pool, runtimePool: runtime }));
  await app.ready();
  const routes = routesOf(app.printRoutes({ commonPrefix: false }));
  console.log(`  (${routes.length} routes found)`);

  const send = async ({ method, path }, cookie, headers = { origin }) => {
    await q('DELETE FROM auth_login_limits');
    return app.inject({ method, url: path.replace(/:[A-Za-z]+/g, '1'), headers: { ...headers, ...(cookie ? { cookie } : {}) },
      ...(method === 'GET' ? {} : { payload: {} }) });
  };
  const login = async name => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: name, password }, headers: { origin } });
    assert.equal(r.statusCode, 200, r.body);
    return r.headers['set-cookie'].split(';')[0];
  };
  const name = r => `${r.method} ${r.path}`;
  /** Every table except sign-in bookkeeping (events, last sign-in time), as one fingerprint. */
  const data = async () => {
    const tables = (await q('SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY 1', [f.schema])).rows;
    const out = [];
    const client = await f.pool.connect();
    try {
      await client.query("SELECT set_config('app.farm_id','1',false)");
      for (const { tablename } of tables) {
        if (['auth_sessions', 'auth_login_limits', 'auth_events'].includes(tablename)) continue;
        out.push(tablename + ':' + (await client.query(`SELECT md5(COALESCE(string_agg((to_jsonb(t)-'last_sign_in_at')::text,'|' ORDER BY (to_jsonb(t)-'last_sign_in_at')::text),'')) AS h
          FROM "${tablename}" t`)).rows[0].h);
      }
      await client.query("SELECT set_config('app.farm_id','',false)");
    } finally { client.release(); }
    return out.join();
  };
  const start = await data();

  await check('the sweep sees the whole server, and no route accepts SQL', () => {
    assert.ok(routes.length > 60, String(routes.length));
    for (const prefix of ['/api/auth/', '/api/company/', '/api/admin/', '/api/account/']) {
      assert.ok(routes.some(r => r.path.startsWith(prefix)), prefix);
    }
    assert.deepEqual(routes.filter(r => /\/(db|sql|query)(\/|$)/i.test(r.path)), []);
    assert.deepEqual(routes.filter(r => !r.path.startsWith('/api/')), []);
  });
  await check('without a sign-in, every private route refuses', async () => {
    const wrong = [];
    for (const route of routes.filter(r => !PUBLIC.has(name(r)))) {
      const r = await send(route);
      if (r.statusCode !== 401) wrong.push(`${name(route)} -> ${r.statusCode}`);
    }
    assert.deepEqual(wrong, []);
  });
  const owner = await login('owner');
  await check('another website cannot change anything with the owner\'s sign-in', async () => {
    const wrong = [];
    for (const route of routes.filter(r => r.method !== 'GET' && !TOKEN.has(name(r)))) {
      for (const headers of [{ origin: 'https://other.example' }, {}, { origin, 'sec-fetch-site': 'cross-site' }]) {
        const r = await send(route, owner, headers);
        if (r.statusCode !== 403) wrong.push(`${name(route)} -> ${r.statusCode}`);
      }
    }
    assert.deepEqual(wrong, []);
  });
  await check('the backup report route needs its token, whoever and from wherever it is called',async()=>{
  for (const cookie of [null, owner]) for (const headers of [{}, { origin: 'https://other.example' }, { origin }]) {
   const r = await send({ method: 'POST', path: '/api/platform/backup-report' }, cookie, headers);
   assert.equal(r.statusCode, 401, r.body);
  }
  const wrong = await app.inject({ method: 'POST', url: '/api/platform/backup-report', payload: { ok: true }, headers: { authorization: 'Bearer ' + 'A'.repeat(43) } });
  assert.equal(wrong.statusCode, 401);
 });
 await check('another website cannot read private pages with the owner\'s sign-in', async () => {
    const wrong = [];
    for (const route of routes.filter(r => r.method === 'GET' && !PUBLIC.has(name(r)))) {
      const r = await send(route, owner, { origin: 'https://other.example' });
      if (r.statusCode !== 403) wrong.push(`${name(route)} -> ${r.statusCode}`);
    }
    assert.deepEqual(wrong, []);
  });
  await check('the platform admin reaches no business record', async () => {
    const platform = await login('platform'), wrong = [];
    for (const route of routes.filter(r => r.path.startsWith('/api/company/') || r.path.startsWith('/api/account/'))) {
      const r = await send(route, platform);
      if (r.statusCode !== 403) wrong.push(`${name(route)} -> ${r.statusCode}`);
    }
    assert.deepEqual(wrong, []);
  });
  await check('a farm owner reaches no platform administration', async () => {
    const wrong = [];
    for (const route of routes.filter(r => r.path.startsWith('/api/admin/'))) {
      const r = await send(route, owner);
      if (r.statusCode !== 403) wrong.push(`${name(route)} -> ${r.statusCode}`);
    }
    assert.deepEqual(wrong, []);
  });
  await check('a staff member with no access is answered nothing but who they are', async () => {
    const nobody = await login('nobody'), wrong = [];
    for (const route of routes.filter(r => !NO_ACCESS_MAY.has(name(r)) && r.path !== '/api/auth/password')) {
      const r = await send(route, nobody);
      // 400 means the empty test request was turned away before anything ran.
      if (![400, 403].includes(r.statusCode)) wrong.push(`${name(route)} -> ${r.statusCode} ${r.body.slice(0, 80)}`);
    }
    assert.deepEqual(wrong, []);
    const seen = (await send({ method: 'GET', path: '/api/company/overview' }, nobody)).json();
    assert.deepEqual(Object.keys(seen.overview), ['today']);
    assert.deepEqual((await send({ method: 'GET', path: '/api/company/me' }, nobody)).json().permissions, []);
  });
  await check('after all of that, no record has changed', async () => assert.equal(await data(), start));

  console.log(`\nALL CHECKS PASSED — ${passed} security sweep checks over ${routes.length} routes`);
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
