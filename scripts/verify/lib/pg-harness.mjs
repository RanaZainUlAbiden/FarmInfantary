/**
 * Shared helper for the PostgreSQL test scripts.
 *
 * Each script gets its own PostgreSQL SCHEMA in the disposable test database,
 * dropped at the end, so scripts cannot see each other's rows and nothing is
 * left behind.
 */

import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const HERE = dirname(fileURLToPath(import.meta.url))
export const ROOT = join(HERE, '..', '..', '..')

const require = createRequire(import.meta.url)

// ── env ────────────────────────────────────────────────────

export function loadEnv() {
  try {
    for (const line of readFileSync(join(ROOT, '.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/)
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim()
    }
  } catch { /* no .env — the caller decides whether that is fatal */ }
  return process.env.DATABASE_URL ?? null
}

// ── PostgreSQL scratch schema ──────────────────────────────

let schemaSql = null
let collationSql = null

/** Collations the app's SQL depends on. See db/schema/000_collations.sql. */
function collationsDdl() {
  if (collationSql === null) {
    collationSql = readFileSync(join(ROOT, 'db', 'schema', '000_collations.sql'), 'utf8')
  }
  return collationSql
}

/** The generated DDL, with `CREATE TABLE IF NOT EXISTS` kept as-is. */
function tablesDdl() {
  if (schemaSql === null) {
    schemaSql = readFileSync(join(ROOT, 'db', 'schema', '001_tables.sql'), 'utf8')
  }
  return schemaSql
}

/**
 * A pool whose every connection is pinned to a fresh scratch schema.
 *
 * `search_path` is set in the connection startup options, so unqualified SQL
 * lands in the scratch schema.
 */
export async function createScratchDb(label = 'v', { farmContext = null } = {}) {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL is not set')

  const pg = require(join(ROOT, 'server', 'node_modules', 'pg'))
  const { registerTypeParsers } = await import(
    new URL('../../../server/src/db/types.js', import.meta.url)
  )
  registerTypeParsers(pg)

  const schema = `vp_${label}_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e4)}`
    .replace(/[^a-z0-9_]/gi, '')
    .toLowerCase()

  // A connect-event query is not awaited by pg.Pool. Parallel service reads
  // could arrive while that SET is still running on a newly opened client.
  // Set the scratch path during startup before any connection can be borrowed.
  if (farmContext !== null && (!Number.isSafeInteger(farmContext) || farmContext < 1)) throw new Error('Invalid fixture farm context')
  const pool = new pg.Pool({ connectionString: url, max: 4,
    options: `-c search_path=${schema},public` + (farmContext === null ? '' : ` -c app.farm_id=${farmContext}`) })

  const admin = await pool.connect()
  try {
    await admin.query(`CREATE SCHEMA ${schema}`)
    await admin.query(`SET search_path TO ${schema}`)
    // The NOCASE collation lives in public and the app's SQL uses it in 10
    // places. Without it those statements fail outright.
    await admin.query(collationsDdl())
    await admin.query(tablesDdl())
    // DDL intentionally used the scratch schema alone. Restore public for
    // unqualified COLLATE NOCASE before this client is returned to the pool.
    await admin.query(`SET search_path TO ${schema}, public`)
  } finally {
    admin.release()
  }

  return {
    schema,
    pool,
    async close() {
      const c = await pool.connect()
      try { await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`) } finally { c.release() }
      await pool.end()
    },
  }
}
