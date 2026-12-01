#!/usr/bin/env node
/**
 * Starts the API for trying version 2.0 on THIS COMPUTER ONLY, against the
 * separate database `farminfantary_v2_test` with made-up data.
 *
 *   node scripts/v2-trial-server.mjs      then, in another terminal:  npm start
 *
 * It refuses any database server that is not local, and never touches the
 * database named in .env. The first run creates the test database, a restricted
 * login, a made-up business and its owner. The sign-in details are written to
 * ops/v2-trial.env, which Git ignores. They are test values only.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from '../db/migration-runner.mjs';
import { provisionRuntimeRole } from '../db/runtime-role.mjs';
import { buildServer, loadEnv } from '../server/src/server.js';
import { hashPassword } from '../server/src/auth/password.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATABASE = 'farminfantary_v2_test', ROLE = 'farm_v2_trial_rt', SAVED = join(ROOT, 'ops', 'v2-trial.env');
const { Pool } = createRequire(new URL('../server/package.json', import.meta.url))('pg');

const env = loadEnv(ROOT, { ...process.env });
if (!env.DATABASE_URL) throw new Error('Set DATABASE_URL in .env to a local PostgreSQL server.');
const base = new URL(env.DATABASE_URL);
if (!['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)) throw new Error('The trial runs against a local database server only.');
const at = (name, user, password) => {
  const url = new URL(base); url.pathname = '/' + name; url.search = '';
  if (user) { url.username = user; url.password = password; }
  return url.toString();
};

const saved = {};
if (existsSync(SAVED)) {
  for (const line of readFileSync(SAVED, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) saved[m[1]] = m[2].trim();
  }
}
const secret = () => randomBytes(32).toString('base64url');
saved.TRIAL_USERNAME ||= 'trialowner';
saved.TRIAL_PASSWORD ||= 'Trial-' + randomBytes(9).toString('base64url');
saved.TRIAL_RUNTIME_PASSWORD ||= secret();
saved.TRIAL_SESSION_SECRET ||= secret();
const store = () => writeFileSync(SAVED, '# Local trial only. Made-up test sign-in. Never commit.\n' +
  Object.entries(saved).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
store();

const server = new Pool({ connectionString: env.DATABASE_URL, max: 1 });
if (!(await server.query('SELECT 1 FROM pg_database WHERE datname=$1', [DATABASE])).rowCount) {
  await server.query('CREATE DATABASE ' + DATABASE);
}
await server.end();

const admin = new Pool({ connectionString: at(DATABASE), max: 4 });
const result = await migrate(admin);
console.log(`Trial database is at migration ${result.version}.`);
if (!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [ROLE])).rowCount) {
  await provisionRuntimeRole(admin, { role: ROLE, password: saved.TRIAL_RUNTIME_PASSWORD });
}

if (!(await admin.query('SELECT 1 FROM users WHERE username=$1', [saved.TRIAL_USERNAME])).rowCount) {
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    const farmId = (await c.query(`INSERT INTO farms(farm_name,password_hash,business_type,staff_seat_limit,can_admin_add_staff)
      VALUES('Trial Business (made-up)','unused','all',3,1) RETURNING farm_id`)).rows[0].farm_id;
    await c.query("INSERT INTO users(username,farm_id,role,password_hash) VALUES($1,$2,'farm_admin',$3)",
      [saved.TRIAL_USERNAME, farmId, await hashPassword(saved.TRIAL_PASSWORD)]);
    await c.query("SELECT set_config('app.farm_id',$1,true)", [String(farmId)]);
    const unit = async (name, module) => (await c.query(
      'INSERT INTO farm_units(farm_id,unit_name,module_type) VALUES($1,$2,$3) RETURNING unit_id', [farmId, name, module])).rows[0].unit_id;
    const north = await unit('Test Broiler Farm', 'broiler'), south = await unit('Test Layer Farm', 'layer');
    await c.query("INSERT INTO flocks(farm_id,flock_name,start_date,unit_id) VALUES($1,'Test Flock 1','2026-10-01',$2)", [farmId, north]);
    await c.query("INSERT INTO batches(farm_id,batch_name,start_date,initial_birds,unit_id) VALUES($1,'Test Batch 1','2026-08-01',2000,$2)", [farmId, south]);
    await c.query('COMMIT');
    console.log('Made-up trial business created.');
  } catch (error) { await c.query('ROLLBACK'); throw error; }
  finally { c.release(); }
}
await admin.end();

const { app } = await buildServer({ env: {
  NODE_ENV: 'development', AUTH_MODE: 'session', APP_ORIGIN: 'http://localhost:4200', SESSION_SECRET: saved.TRIAL_SESSION_SECRET,
  DATABASE_URL: at(DATABASE), RUNTIME_DATABASE_URL: at(DATABASE, ROLE, saved.TRIAL_RUNTIME_PASSWORD), DATABASE_SCHEMA: 'public',
} });
await app.listen({ port: 3000, host: '127.0.0.1' });
console.log('Trial API on http://localhost:3000. Run "npm start", open http://localhost:4200 and sign in.');
console.log('The made-up sign-in details are in ops/v2-trial.env.');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void app.close().then(() => process.exit(0)));
