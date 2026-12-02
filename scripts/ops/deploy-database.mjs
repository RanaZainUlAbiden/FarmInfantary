/**
 * Brings the database up to date before the app starts, so a release with new
 * database changes does not crash for want of them.
 *
 * It runs only when MIGRATION_DATABASE_URL (the database owner's address) is set.
 * That address is then REMOVED from the settings the app and web server receive.
 * All changes are applied in one transaction: if one fails, none are kept and the
 * new version does not start.
 */
import { createRequire } from 'node:module';
import { migrate } from '../../db/migration-runner.mjs';

/**
 * Notes this release for the platform administrator's "what is running" screen.
 * Only the short commit id, the database level and the change names: nothing secret.
 * It is a convenience, so a failure here is logged and never stops the deploy.
 */
async function recordDeploy(pool, env, result, log) {
  try {
    const schema = env.DATABASE_SCHEMA || 'public';
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) return;
    const sha = /^[0-9a-f]{7,64}$/.test(env.RAILWAY_GIT_COMMIT_SHA ?? '') ? env.RAILWAY_GIT_COMMIT_SHA.slice(0, 7) : null;
    const table = `"${schema}".platform_deploys`;
    const last = (await pool.query(`SELECT commit_sha FROM ${table} ORDER BY deploy_id DESC LIMIT 1`)).rows[0];
    if (!result.applied.length && last && last.commit_sha === sha) return;
    await pool.query(`INSERT INTO ${table}(commit_sha,db_version,applied) VALUES($1,$2,$3)`,
      [sha, result.version, result.applied.join(', ').slice(0, 2000)]);
  } catch (error) { log(`Could not note this release (${error.code ?? 'error'}). The deploy continues.`); }
}

export async function prepareDatabase(env, log = console.log) {
  const { MIGRATION_DATABASE_URL: address, ...appEnv } = env;
  if (!address) {
    log('MIGRATION_DATABASE_URL is not set: database changes are not applied automatically.');
    return appEnv;
  }
  const { Pool } = createRequire(new URL('../../server/package.json', import.meta.url))('pg');
  const pool = new Pool({ connectionString: address, max: 1, connectionTimeoutMillis: 30_000 });
  try {
    const result = await migrate(pool, { schema: env.DATABASE_SCHEMA || 'public' });
    log(result.applied.length
      ? `Database updated to change ${result.version}: ${result.applied.join(', ')}`
      : `Database is already at change ${result.version}.`);
    await recordDeploy(pool, env, result, log);
  } finally { await pool.end(); }
  return appEnv;
}
