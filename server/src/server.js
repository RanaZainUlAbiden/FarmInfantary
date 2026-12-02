/**
 * The FarmInfantary API.
 *
 * Every action is typed: it checks the session, the permission and the input,
 * and takes the business from the session. THERE IS NO SQL ENDPOINT, and the
 * browser never sends SQL.
 *
 * Two database logins are used. The private auth login reads accounts and
 * sessions. Business records are only touched through the restricted runtime
 * login, under row-level security. Both are checked before the server starts.
 */

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { registerTypeParsers } from './db/types.js';
import { createAuthentication } from './auth/auth.js';
import { attestRuntimeRole } from './db/runtime-role.js';
import { registerAdminRoutes } from './admin/routes.js';
import { createPlatform } from './admin/platform.js';
import { registerOwnerData } from './routes/owner-data.js';
import { registerOwnerBackup } from './routes/owner-backup.js';
import { registerCoreRoutes } from './core/routes.js';
import { attestAuthRole } from '../../db/auth-role.mjs';
import { checkProductionSettings } from './release.js';
import { isIP } from 'node:net';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Load .env (gitignored) without a dependency. */
export function loadEnv(root = ROOT, env = process.env) {
  const path = join(root, '.env');
  if (!existsSync(path)) return env;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && env[m[1]] === undefined) env[m[1]] = m[2].trim();
  }
  return env;
}

/**
 * Builds the app without listening, so tests can drive it with `inject()`.
 * @returns {Promise<{ app: import('fastify').FastifyInstance, pool: any, session: any }>}
 */
export async function buildServer({ env = process.env, logger = false, pool: suppliedPool, runtimePool: suppliedRuntimePool, authOptions } = {}) {
  // Production refuses to start with unsafe settings, and says which one.
  const production = checkProductionSettings(env);
  if ((env.AUTH_MODE ?? 'session') !== 'session') {
    throw new Error('AUTH_MODE must be session. The development sign-in stub and the SQL endpoint have been removed.');
  }
  const pg = require('pg');
  registerTypeParsers(pg);

  if (!env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not set. Copy .env.example to .env and fill it in.');
  }

  const pool = suppliedPool ?? new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: Number(env.PG_POOL_MAX ?? 10),
    // A statement that runs away must not hold a pooled connection forever.
    statement_timeout: Number(env.STATEMENT_TIMEOUT_MS ?? 10_000),
  });

  const Fastify = (await import('fastify')).default;
  const proxies = env.TRUST_PROXY ? env.TRUST_PROXY.split(',').map(v => v.trim()) : [];
  if (proxies.some(v => !isIP(v))) throw new Error('TRUST_PROXY must list explicit trusted proxy IP addresses.');
  const app = Fastify({ logger: logger === true ? { redact: ['req.headers.cookie', 'req.body.password', 'req.body.currentPassword', 'req.body.newPassword'] } : logger,
    trustProxy: proxies.length ? proxies : false,
    bodyLimit: Number(env.BODY_LIMIT_BYTES ?? 2_000_000) });

  try {
    if (production) await attestAuthRole(pool, { schema: env.DATABASE_SCHEMA ?? 'public' });
    app.addHook('onSend', async (_req, reply, payload) => {
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Referrer-Policy', 'same-origin');
      if (production) reply.header('Strict-Transport-Security', 'max-age=31536000');
      return payload;
    });

    let runtime = null;
    if (env.RUNTIME_DATABASE_URL || suppliedRuntimePool) {
      const schema = env.DATABASE_SCHEMA ?? 'public';
      runtime = suppliedRuntimePool ?? new pg.Pool({ connectionString: env.RUNTIME_DATABASE_URL, max: 16,
        connectionTimeoutMillis: 5000, statement_timeout: 10_000 });
      app.addHook('onClose', async () => { if (!suppliedRuntimePool) await runtime.end(); });
      await attestRuntimeRole(runtime, { schema });
      const infoSql = 'SELECT current_database() AS db,current_schema() AS schema,inet_server_addr()::text AS addr,inet_server_port() AS port';
      const [authInfo, runtimeInfo] = await Promise.all([pool.query(infoSql), runtime.query(infoSql)]);
      if (authInfo.rows[0].schema !== schema || JSON.stringify(authInfo.rows[0]) !== JSON.stringify(runtimeInfo.rows[0])) {
        throw new Error('Auth and runtime pools must use the same PostgreSQL database and tenant schema.');
      }
    }

    const session = await createAuthentication(pool, env, authOptions);
    session.register(app);
    registerOwnerData(app, { session, runtime, schema: env.DATABASE_SCHEMA ?? 'public' });
    const onRevokeUser = async id => { await authOptions?.onRevokeUser?.(id); };
    const platform = createPlatform(pool, { env, onRevokeUser });
    registerOwnerBackup(app, { session, runtime, pool, platform, schema: env.DATABASE_SCHEMA ?? 'public' });
    registerCoreRoutes(app, { session, runtime, pool, platform });
    registerAdminRoutes(app, { pool, session, onRevokeUser, platform,
      probes: { runtime: runtime ? () => runtime.query('SELECT 1') : null,
        pools: runtime ? { runtime: { total: runtime.totalCount, idle: runtime.idleCount, waiting: runtime.waitingCount } } : {} } });

    app.get('/api/health', async () => ({
      ok: true,
      business: runtime ? 'typed actions on the restricted login' : 'unavailable: the restricted runtime login is not configured',
    }));
    let readiness = null, lastReadiness = null, lastProbe = 0;
    app.get('/api/ready', async (_req, reply) => {
      if (Date.now() - lastProbe > 1000 || !lastReadiness) {
        if (!readiness) {
          readiness = Promise.all([pool.query('SELECT 1'), ...(runtime ? [runtime.query('SELECT 1')] : [])])
            .then(() => ({ ready: true }), () => ({ ready: false }))
            .then(result => { lastReadiness = result; lastProbe = Date.now(); readiness = null; return result; });
        }
        await readiness;
      }
      return reply.code(lastReadiness?.ready ? 200 : 503).send(lastReadiness);
    });

    app.setNotFoundHandler((req, reply) =>
      reply.code(404).send({ success: false, error: `No route for ${req.method} ${req.url}` })
    );

    return { app, pool, session };
  } catch (error) {
    await app.close();
    if (!suppliedPool) await pool.end();
    throw error;
  }
}

/** Entry point when run directly. */
async function main() {
  loadEnv();
  const { app, pool } = await buildServer({ logger: true });
  const port = Number(process.env.PORT ?? 3000);

  const shutdown = async (signal) => {
    app.log.info(`${signal} — shutting down`);
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port, host: process.env.HOST ?? '127.0.0.1' });
}

// Run only when invoked directly, not when imported by a test.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href) {
  main().catch((err) => {
    console.error('Startup failed: ' + (err.code ?? err.message));
    process.exit(1);
  });
}
