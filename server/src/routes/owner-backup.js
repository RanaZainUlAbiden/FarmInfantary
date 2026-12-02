/**
 * A business owner's own backup: download everything the 2.0 app holds for THEIR
 * business, and load it back into an EMPTY business.
 *
 * The file is encrypted in the owner's browser with a password the server never
 * sees (see src/app/shared/utils/backup-crypto.ts). This module only moves plain
 * records between the database and the browser, always for the business in the
 * sign-in session, never one named by the request.
 */
import { CORE_TABLES, sqlIdentifier } from '../../../db/tenant-tables.mjs';
import { sameOriginRequest } from '../auth/config.js';
import { sameSessionContext } from '../auth/context.js';
import { lockBusiness } from '../core/ledger.js';

export const BACKUP_FORMAT = 'FarmInfantary-backup';
/** The physical farms, the groups, and every 2.0 table. The old tables are not 2.0 data. */
export const BACKUP_TABLES = Object.freeze(['farm_units', 'flocks', 'batches', ...CORE_TABLES]);
const MAX_ROWS = 50_000;
const MAX_BYTES = 25 * 1024 * 1024;
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

class Refusal extends Error { constructor(status, message) { super(message); this.status = status; } }
const refuse = (status, message) => { throw new Refusal(status, message); };

export function registerOwnerBackup(app, { session, runtime, pool, platform, schema = 'public' }) {
  let busy = 0;
  const qualified = table => `${sqlIdentifier(schema)}.${sqlIdentifier(table)}`;
  const scope = {
    preHandler: async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!sameOriginRequest(req, session.config, req.method !== 'GET')) return reply.code(403).send({ success: false, error: 'Request origin is not allowed.' });
      const actor = await session.resolve(req);
      if (!actor) return reply.code(401).send({ success: false, error: 'Please sign in.' });
      if (!sameSessionContext(req, actor)) return reply.code(409).send({ success: false, code: 'SESSION_CHANGED', error: 'Your sign-in changed. Sign in again.' });
      if (actor.role !== 'farm_admin') return reply.code(403).send({ success: false, error: 'Farm administrator access is required.' });
      req.backupActor = actor;
    },
    errorHandler: (error, req, reply) => {
      if (error instanceof Refusal) return reply.code(error.status).send({ success: false, error: error.message });
      if (error.statusCode === 413) return reply.code(413).send({ success: false, error: 'That backup is too large to restore here. Ask the operator.' });
      if (error.statusCode >= 400 && error.statusCode < 500) return reply.code(400).send({ success: false, error: 'That is not a valid backup.' });
      req.log.error({ code: error.code ?? 'BACKUP_ERROR' }, 'Owner backup failed');
      return reply.code(503).send({ success: false, error: 'Backup is temporarily unavailable.' });
    },
  };
  app.decorateRequest('backupActor', null);

  const audit = (actor, action, details) => pool.query(
    'INSERT INTO audit_events(actor_id,farm_id,action,target_id,details) VALUES($1,$2,$3,$4,$5)', [actor.userId, actor.farmId, action, actor.userId, details]);
  const limited = async (req, actor, bucket, perHour) => {
    if (!await session.store.throttle(req.ip, String(actor.userId), bucket, { windowSeconds: 3600, ipAttempts: perHour * 4, userAttempts: perHour })) {
      refuse(429, 'Too many tries. Try again later.');
    }
  };
  const context = (c, actor) => c.query(`SELECT set_config('app.farm_id',$1,true),set_config('app.user_id',$2,true),set_config('statement_timeout','60000',true)`,
    [String(actor.farmId), String(actor.userId)]);

  // ── Download ─────────────────────────────────────────────────────────────
  app.get('/api/account/backup', scope, async (req, reply) => {
    if (!runtime) refuse(503, 'Backup needs the restricted runtime connection.');
    const actor = req.backupActor;
    await limited(req, actor, 'backup', 6);
    if (busy >= 2) refuse(503, 'Another backup is running. Try again shortly.');
    busy++; let c;
    try {
      c = await runtime.connect();
      await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await context(c, actor);
      const tables = {}, counts = {};
      let bytes = 0, total = 0;
      for (const table of BACKUP_TABLES) {
        const rows = (await c.query(`SELECT * FROM ${qualified(table)} LIMIT ${MAX_ROWS + 1}`)).rows;
        if (rows.length > MAX_ROWS) refuse(413, 'This business is too large for a download here. Ask the operator for a backup.');
        bytes += Buffer.byteLength(JSON.stringify(rows));
        if (bytes > MAX_BYTES) refuse(413, 'This business is too large for a download here. Ask the operator for a backup.');
        tables[table] = rows; counts[table] = rows.length; total += rows.length;
      }
      await c.query('COMMIT');
      // The download is on record before it is handed over.
      await audit(actor, 'account.backup', { tables: BACKUP_TABLES.length, rows: total });
      return { success: true, format: BACKUP_FORMAT, version: 1, exportedAt: new Date().toISOString(),
        farm: { farmId: actor.farmId, name: actor.farm?.farm_name ?? null }, counts, tables };
    } catch (error) { if (c) await c.query('ROLLBACK').catch(() => {}); throw error; } finally { c?.release(); busy--; }
  });

  // ── Restore ──────────────────────────────────────────────────────────────
  const restoreOptions = { ...scope, bodyLimit: 40 * 1024 * 1024 };
  app.post('/api/account/restore', restoreOptions, async (req, reply) => {
    if (!runtime) refuse(503, 'Restore needs the restricted runtime connection.');
    const actor = req.backupActor, body = req.body;
    if ((await platform.state()).pauseEntries) refuse(503, 'Entries are paused for maintenance. Try again shortly.');
    await limited(req, actor, 'restore', 5);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !['backup', 'confirm'].includes(k))) refuse(400, 'That is not a valid backup.');
    if (body.confirm !== 'RESTORE') refuse(400, 'Type RESTORE to confirm.');
    const file = body.backup;
    if (!file || typeof file !== 'object' || file.format !== BACKUP_FORMAT || file.version !== 1 || !file.tables || typeof file.tables !== 'object' || Array.isArray(file.tables)) refuse(400, 'That is not a FarmInfantary backup.');
    for (const name of Object.keys(file.tables)) if (!BACKUP_TABLES.includes(name)) refuse(400, 'That backup holds data this version cannot restore.');
    if (busy >= 2) refuse(503, 'Another backup is running. Try again shortly.');
    busy++; let c;
    try {
      c = await runtime.connect();
      await c.query('BEGIN');
      await context(c, actor);
      await lockBusiness(c, actor.farmId);
      // Only into a business that holds nothing yet, so a restore can never mix with live records.
      for (const table of BACKUP_TABLES) {
        if ((await c.query(`SELECT 1 FROM ${qualified(table)} LIMIT 1`)).rowCount) refuse(409, 'This business already has records. A backup can only be restored into an empty business.');
      }
      let total = 0;
      for (const table of BACKUP_TABLES) {
        const rows = file.tables[table] ?? [];
        if (!Array.isArray(rows) || rows.length > MAX_ROWS) refuse(400, 'That is not a valid backup.');
        if (!rows.length) continue;
        const columns = (await c.query(`SELECT column_name,identity_generation FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2`, [schema, table])).rows;
        const allowed = new Set(columns.map(r => r.column_name));
        const keys = Object.keys(rows[0]);
        if (!keys.length || keys.some(k => !NAME.test(k) || !allowed.has(k))) refuse(400, 'That backup was made by a different version and cannot be restored here.');
        const same = new Set(keys);
        for (const row of rows) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) refuse(400, 'That is not a valid backup.');
          const own = Object.keys(row);
          if (own.length !== keys.length || own.some(k => !same.has(k))) refuse(400, 'That is not a valid backup.');
          // Always this business, whatever the file says.
          if (same.has('farm_id')) row.farm_id = actor.farmId;
        }
        const list = keys.map(sqlIdentifier).join(',');
        await c.query(`INSERT INTO ${qualified(table)}(${list}) SELECT ${list} FROM json_populate_recordset(NULL::${qualified(table)},$1::json)`, [JSON.stringify(rows)]);
        total += rows.length;
        // New records must never reuse a restored number. That holds only if this
        // database already counted past them, i.e. the backup came from here.
        const identity = columns.find(r => r.identity_generation)?.column_name;
        if (identity && keys.includes(identity)) {
          const highest = rows.reduce((m, r) => Math.max(m, Number(r[identity])), 0);
          const next = Number((await c.query('SELECT nextval(pg_get_serial_sequence($1,$2)) AS n', [qualified(table), identity])).rows[0].n);
          if (!(next > highest)) refuse(409, 'This backup came from a different system and cannot be restored here. Ask the operator.');
        }
      }
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
      await c.query(`INSERT INTO ${qualified('core_history')}(farm_id,actor_id,action,entity_id,reason,details) VALUES($1,$2,'backup.restored',$1,'',$3)`,
        [actor.farmId, actor.userId, { rows: total, exportedAt: typeof file.exportedAt === 'string' ? file.exportedAt.slice(0, 30) : null }]);
      await c.query('COMMIT');
      await audit(actor, 'account.restore', { rows: total });
      return { success: true, rows: total };
    } catch (error) {
      if (c) await c.query('ROLLBACK').catch(() => {});
      // A database rule broken by the file (a number used twice, a link to nothing) is the file's fault.
      if (/^(23|22)/.test(error.code ?? '')) return reply.code(400).send({ success: false, error: 'This backup does not fit this business and was not restored.' });
      throw error;
    } finally { c?.release(); busy--; }
  });
}
