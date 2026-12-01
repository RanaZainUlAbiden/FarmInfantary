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
  } finally { await pool.end(); }
  return appEnv;
}
