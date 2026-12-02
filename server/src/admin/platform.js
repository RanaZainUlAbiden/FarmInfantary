/**
 * What the platform administrator sees about the PLATFORM: whether it is up to
 * date, whether it is backed up, who has been signing in, and what was changed.
 * Nothing here reads or returns a business record. SECURITY CRITICAL.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AdminError } from './store.js';
import { readMigrations } from '../../../db/migration-runner.mjs';

const refuse = (status, message) => { throw new AdminError(status, message); };
/** A backup this fresh is needed before a business can be deleted. */
export const FRESH_HOURS = 48;
/** After this long without a passed backup the dashboard warns. */
export const STALE_HOURS = 36;
const QUIET_DAYS = 30;
const AUDIT_ACTIONS = ['farm.created', 'farm.updated', 'farm.deleted', 'user.created', 'user.status', 'user.password', 'user.permissions',
  'security.delete-code', 'platform.backup-token', 'platform.maintenance', 'platform.sign-out', 'account.backup', 'account.restore'];
const SENSITIVE = ['user.password', 'user.status', 'farm.updated', 'farm.deleted', 'security.delete-code',
  'platform.backup-token', 'platform.maintenance', 'platform.sign-out', 'account.restore'];
const sha256 = value => createHash('sha256').update(value).digest('hex');
const now = () => Math.floor(Date.now() / 1000);

/** Pakistan has no daylight saving: a date starts 5 hours before UTC midnight. */
function dayStart(text, label) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text ?? ''));
  if (!match) refuse(400, `Use a valid ${label} date.`);
  const [, y, m, d] = match.map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d || y < 2000 || y > 2100) refuse(400, `Use a valid ${label} date.`);
  return Math.floor(date.getTime() / 1000) - 5 * 3600;
}

export function createPlatform(pool, { env = process.env, onRevokeUser = async () => {} } = {}) {
  const startedAt = now();
  let cache = null, cachedAt = 0;

  /** The maintenance state, read at most every 3 seconds. A read failure must not stop the app. */
  async function state() {
    if (cache && Date.now() - cachedAt < 3000) return cache;
    try {
      const row = (await pool.query('SELECT notice,pause_entries,updated_at FROM platform_state WHERE singleton=1')).rows[0];
      cache = { notice: row.notice, pauseEntries: row.pause_entries, updatedAt: row.updated_at };
    } catch { cache ??= { notice: '', pauseEntries: false, updatedAt: null }; }
    cachedAt = Date.now();
    return cache;
  }

  async function admin(client, actor, lock = false) {
    if (actor?.role !== 'super_admin') refuse(403, 'Platform administrator access is required.');
    const found = await client.query(`SELECT 1 FROM users WHERE user_id=$1 AND auth_version=$2 AND role='super_admin' AND status='active' ${lock ? 'FOR SHARE' : ''}`,
      [actor.userId, actor.authVersion]);
    if (!found.rowCount) refuse(401, 'Your account changed. Sign in again.');
  }
  async function transaction(actor, work) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await admin(client, actor);
      const result = await work(client);
      await admin(client, actor, true);
      await client.query('COMMIT');
      return result;
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; } finally { client.release(); }
  }
  const audit = (c, actor, farmId, action, details = {}) => c.query(
    'INSERT INTO audit_events(actor_id,farm_id,action,target_id,details) VALUES($1,$2,$3,$4,$5)', [actor.userId, farmId, action, actor.userId, details]);

  /** Is there a passed backup newer than `hours`? */
  const hasRecentBackup = async (c, hours = FRESH_HOURS) => (await c.query(
    'SELECT 1 FROM platform_backup_reports WHERE ok AND reported_at>=$1 LIMIT 1', [now() - hours * 3600])).rowCount > 0;

  const farmNames = async (c, ids) => {
    const names = new Map();
    for (const id of ids) {
      const row = (await c.query('SELECT farm_name FROM admin_farm_metadata($1)', [id])).rows[0];
      if (row) names.set(id, row.farm_name);
    }
    return names;
  };

  return {
    state,
    hasRecentBackup,

    // ── What is running ──────────────────────────────────────
    async status(actor, probes = {}) {
      await admin(pool, actor);
      const timed = async run => { const t = Date.now(); try { await run(); return { ok: true, ms: Date.now() - t }; } catch { return { ok: false, ms: null }; } };
      const expected = readMigrations().length;
      const deploys = (await pool.query(`SELECT deploy_id,at,commit_sha,db_version,applied FROM platform_deploys ORDER BY deploy_id DESC LIMIT 10`)).rows;
      const commit = /^[0-9a-f]{7,64}$/.test(env.RAILWAY_GIT_COMMIT_SHA ?? '') ? env.RAILWAY_GIT_COMMIT_SHA.slice(0, 7) : null;
      return {
        version: commit, startedAt, node: process.version, expectedDatabaseVersion: expected,
        databaseVersion: deploys[0]?.db_version ?? null, deploys,
        checks: { auth: await timed(() => pool.query('SELECT 1')), runtime: probes.runtime ? await timed(probes.runtime) : null },
        pools: { auth: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }, ...(probes.pools ?? {}) },
      };
    },

    // ── Backups ──────────────────────────────────────────────
    async backups(actor) {
      await admin(pool, actor);
      const reports = (await pool.query(`SELECT report_id,reported_at,started_at,ok,bytes,tables,rows_total,error_code
        FROM platform_backup_reports ORDER BY report_id DESC LIMIT 15`)).rows;
      const lastOk = (await pool.query('SELECT report_id,reported_at,bytes,tables,rows_total FROM platform_backup_reports WHERE ok ORDER BY report_id DESC LIMIT 1')).rows[0] ?? null;
      const token = (await pool.query('SELECT created_at FROM platform_tokens WHERE name=$1', ['backup'])).rows[0] ?? null;
      const hoursSince = lastOk ? Math.floor((now() - lastOk.reported_at) / 3600) : null;
      // One word the screen can colour: nothing yet, fine, too old, or the latest run failed.
      const level = !lastOk ? 'none' : reports[0] && !reports[0].ok && reports[0].report_id > lastOk.report_id ? 'failing'
        : hoursSince >= STALE_HOURS ? 'stale' : 'ok';
      return { level, hoursSinceLastPassed: hoursSince, lastPassed: lastOk, reports, tokenCreatedAt: token?.created_at ?? null,
        staleAfterHours: STALE_HOURS, deleteNeedsBackupWithinHours: FRESH_HOURS };
    },
    /** The token is shown once. Only its hash is kept. A new one replaces the old. */
    async createBackupToken(actor) {
      return transaction(actor, async c => {
        const token = randomBytes(32).toString('base64url');
        await c.query(`INSERT INTO platform_tokens(name,token_hash,created_by) VALUES('backup',$1,$2)
          ON CONFLICT(name) DO UPDATE SET token_hash=excluded.token_hash,created_at=EXTRACT(EPOCH FROM now())::bigint,created_by=excluded.created_by`,
        [sha256(token), actor.userId]);
        await audit(c, actor, null, 'platform.backup-token', { change: 'created' });
        return { token };
      });
    },
    async revokeBackupToken(actor) {
      return transaction(actor, async c => {
        const removed = (await c.query("DELETE FROM platform_tokens WHERE name='backup'")).rowCount;
        if (removed) await audit(c, actor, null, 'platform.backup-token', { change: 'revoked' });
        return { revoked: removed > 0 };
      });
    },
    /** From the backup tool: the token is the only identity. Returns false for a wrong one. */
    async recordBackupReport(token, report) {
      const row = (await pool.query("SELECT token_hash FROM platform_tokens WHERE name='backup'")).rows[0];
      const given = Buffer.from(sha256(token)), kept = Buffer.from(row?.token_hash ?? '0'.repeat(64));
      if (!row || given.length !== kept.length || !timingSafeEqual(given, kept)) return false;
      await pool.query(`INSERT INTO platform_backup_reports(started_at,ok,bytes,tables,rows_total,error_code) VALUES($1,$2,$3,$4,$5,$6)`,
        [report.startedAt, report.ok, report.bytes, report.tables, report.rows, report.errorCode]);
      await pool.query('DELETE FROM platform_backup_reports WHERE reported_at<$1', [now() - 400 * 86400]);
      return true;
    },

    // ── Who has been signing in ──────────────────────────────
    async security(actor, hours = 24) {
      await admin(pool, actor);
      if (!Number.isSafeInteger(hours) || hours < 1 || hours > 24 * 30) refuse(400, 'Choose 1 to 720 hours.');
      const since = now() - hours * 3600;
      const counts = Object.fromEntries((await pool.query('SELECT kind,count(*)::int AS n FROM auth_events WHERE at>=$1 GROUP BY kind', [since])).rows.map(r => [r.kind, r.n]));
      const failing = (await pool.query(`SELECT farm_id,count(*)::int AS failed FROM auth_events WHERE kind='sign_in_failed' AND farm_id IS NOT NULL AND at>=$1
        GROUP BY farm_id HAVING count(*)>=3 ORDER BY 2 DESC,1 LIMIT 10`, [since])).rows;
      const quiet = (await pool.query(`SELECT farm_id,max(last_sign_in_at) AS last_sign_in_at FROM users WHERE farm_id IS NOT NULL GROUP BY farm_id
        HAVING max(last_sign_in_at) IS NULL OR max(last_sign_in_at)<$1 ORDER BY max(last_sign_in_at) NULLS FIRST,farm_id LIMIT 20`, [now() - QUIET_DAYS * 86400])).rows;
      const names = await farmNames(pool, [...failing, ...quiet].map(r => r.farm_id));
      const recent = (await pool.query(`SELECT event_id,action,actor_id,farm_id,created_at FROM audit_events WHERE action=ANY($1) ORDER BY event_id DESC LIMIT 15`, [SENSITIVE])).rows;
      const suspended = (await pool.query(`SELECT (SELECT count(*) FROM users WHERE status='suspended')::int AS users`)).rows[0];
      return {
        hours, signIns: counts.sign_in ?? 0, failed: counts.sign_in_failed ?? 0, blocked: counts.sign_in_blocked ?? 0, quietAfterDays: QUIET_DAYS,
        failing: failing.map(r => ({ ...r, name: names.get(r.farm_id) ?? null })),
        quiet: quiet.map(r => ({ ...r, name: names.get(r.farm_id) ?? null })),
        recent, suspendedUsers: suspended.users,
      };
    },

    // ── Filtered audit history ───────────────────────────────
    async audit(actor, { before = null, limit = 50, farmId = null, actorId = null, action = null, from = null, to = null } = {}) {
      await admin(pool, actor);
      if (action !== null && !AUDIT_ACTIONS.includes(action)) refuse(400, 'Choose a listed action.');
      const start = from ? dayStart(from, 'start') : null, end = to ? dayStart(to, 'end') + 86400 : null;
      if (start !== null && end !== null && start >= end) refuse(400, 'The start date is after the end date.');
      return (await pool.query(`SELECT event_id,actor_id,farm_id,action,target_id,details,created_at FROM audit_events
        WHERE ($1::bigint IS NULL OR event_id<$1) AND ($2::bigint IS NULL OR farm_id=$2) AND ($3::bigint IS NULL OR actor_id=$3)
         AND ($4::text IS NULL OR action=$4) AND ($5::bigint IS NULL OR created_at>=$5) AND ($6::bigint IS NULL OR created_at<$6)
        ORDER BY event_id DESC LIMIT $7`, [before, farmId, actorId, action, start, end, limit])).rows;
    },
    auditActions: AUDIT_ACTIONS,

    // ── Upgrade controls ─────────────────────────────────────
    async setMaintenance(actor, { notice, pauseEntries }) {
      if (typeof notice !== 'string' || notice.length > 300 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(notice)) refuse(400, 'Use a message of up to 300 characters.');
      if (typeof pauseEntries !== 'boolean') refuse(400, 'Choose whether to pause entries.');
      const result = await transaction(actor, async c => {
        await c.query('UPDATE platform_state SET notice=$1,pause_entries=$2,updated_at=EXTRACT(EPOCH FROM now())::bigint,updated_by=$3 WHERE singleton=1',
          [notice.trim(), pauseEntries, actor.userId]);
        await audit(c, actor, null, 'platform.maintenance', { paused: pauseEntries, hasMessage: notice.trim() !== '' });
        return { notice: notice.trim(), pauseEntries };
      });
      cache = null;
      return result;
    },
    /** Ends every sign-in of one business, or of everyone except the person doing it. */
    async signOut(actor, farmId = null) {
      if (farmId !== null && (!Number.isSafeInteger(farmId) || farmId < 1)) refuse(400, 'Choose a valid business.');
      const ids = [];
      await transaction(actor, async c => {
        if (farmId !== null && !(await c.query('SELECT 1 FROM users WHERE farm_id=$1 LIMIT 1', [farmId])).rowCount) refuse(404, 'Business not found.');
        const users = (await c.query('SELECT user_id FROM users WHERE ($1::bigint IS NULL OR farm_id=$1) AND user_id<>$2', [farmId, actor.userId])).rows.map(r => r.user_id);
        for (const id of users) await c.query('DELETE FROM auth_sessions WHERE user_id=$1', [id]);
        ids.push(...users);
        await audit(c, actor, farmId, 'platform.sign-out', { scope: farmId === null ? 'everyone' : 'business', users: users.length });
      });
      for (const id of ids) await onRevokeUser(id);
      return { users: ids.length };
    },
  };
}
