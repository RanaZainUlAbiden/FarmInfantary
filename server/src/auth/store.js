import { createHmac, randomBytes } from 'node:crypto';

export function normalizeUsername(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(name) ? name.toLowerCase() : null;
}
const actorFrom = r => ({ userId: r.user_id, username: r.username, role: r.role,
  farmId: r.farm_id, authVersion: r.auth_version,
  ...(r.token_hash ? { sessionKey: r.token_hash } : {}),
  farm: r.farm_id == null ? null : { farm_id: r.farm_id, farm_name: r.farm_name, business_type: r.business_type },
});
const EVENT_DAYS = 90;
export function createAuthStore(pool, config, {
  clock = () => Date.now(), onRevokeSession = async () => {}, onRevokeUser = async () => {},
} = {}) {
  const now = () => Math.floor(clock() / 1000);
  const digest = (purpose, value) => createHmac('sha256', config.secret).update(purpose + '\0' + value).digest('hex');
  let nextCleanup = 0;
  async function cleanup(at) {
    if (at < nextCleanup) return;
    nextCleanup = at + 60;
    await pool.query('DELETE FROM auth_sessions WHERE expires_at <= $1 OR last_seen_at <= $2', [at, at-config.idleSeconds]);
    await pool.query('DELETE FROM auth_login_limits WHERE window_started_at <= $1', [at-config.loginWindowSeconds]);
    await pool.query('DELETE FROM auth_events WHERE at <= $1', [at-EVENT_DAYS*86400]);
  }
  // SQL-endpoint limiting is per-process memory: it runs on every query, and a
  // DB write per query (two serialized upserts on the same hot rows) made every
  // screen slower. Login/password limits stay durable in the database.
  const memoryBuckets = new Map();
  function throttleInMemory(ip, username, at, limits) {
    const windowSeconds = limits.windowSeconds;
    if (memoryBuckets.size > 5000) for (const [k, v] of memoryBuckets) if (v.start <= at - windowSeconds) memoryBuckets.delete(k);
    for (const [scope, key, limit] of [['ip', ip, limits.ipAttempts], ['username', username, limits.userAttempts]]) {
      const id = digest('sql:' + scope, key);
      let bucket = memoryBuckets.get(id);
      if (!bucket || bucket.start <= at - windowSeconds) { bucket = { start: at, attempts: 0 }; memoryBuckets.set(id, bucket); }
      if (++bucket.attempts > limit) return false;
    }
    return true;
  }
  async function throttle(ip, username, purpose = 'login', limits = null) {
    const at = now();
    if (purpose === 'sql' && limits) return throttleInMemory(ip, username, at, limits);
    await cleanup(at);
    const windowSeconds=limits?.windowSeconds??config.loginWindowSeconds;
    for (const [scope, key, limit] of [['ip',ip,limits?.ipAttempts??config.ipAttempts],['username',username,limits?.userAttempts??config.usernameAttempts]]) {
      const r = await pool.query(`INSERT INTO auth_login_limits(bucket,window_started_at,attempts) VALUES($1,$2,1)
        ON CONFLICT(bucket) DO UPDATE SET
          attempts = CASE WHEN auth_login_limits.window_started_at <= $3 THEN 1 ELSE auth_login_limits.attempts+1 END,
          window_started_at = CASE WHEN auth_login_limits.window_started_at <= $3 THEN $2 ELSE auth_login_limits.window_started_at END
        RETURNING attempts`, [digest(purpose+':'+scope,key),at,at-windowSeconds]);
      if (r.rows[0].attempts > limit) return false;
    }
    return true;
  }
  async function findUser(username) {
    const r = await pool.query(`SELECT u.*, f.status AS farm_status
      FROM users u LEFT JOIN LATERAL auth_farm_metadata(u.farm_id) f ON true WHERE lower(u.username)=$1`, [username]);
    return r.rows[0] ?? null;
  }
  async function issue(user, previousToken = null) {
    const client = await pool.connect();
    let issued;
    try {
      await client.query('BEGIN');
      const r = await client.query(`SELECT u.*, f.farm_name, f.business_type, f.status AS farm_status
        FROM users u LEFT JOIN LATERAL auth_farm_metadata(u.farm_id) f ON true
        WHERE u.user_id=$1 AND u.auth_version=$2 AND u.password_hash=$3 AND u.status='active'
          AND (u.role='super_admin' OR f.status='active') FOR UPDATE OF u`, [user.user_id,user.auth_version,user.password_hash]);
      if (!r.rows[0]) { await client.query('ROLLBACK'); return null; }
      const token = randomBytes(32).toString('base64url');
      const at = now();
      if (previousToken) await client.query('DELETE FROM auth_sessions WHERE token_hash=$1', [digest('session',previousToken)]);
      await client.query(`INSERT INTO auth_sessions(token_hash,user_id,auth_version,created_at,last_seen_at,expires_at)
        VALUES($1,$2,$3,$4,$4,$5)`, [digest('session',token),user.user_id,user.auth_version,at,at+config.lifetimeSeconds]);
      // When someone last signed in, for the platform administrator. It is not an identity field, so nobody is signed out by it.
      await client.query('UPDATE users SET last_sign_in_at=$2 WHERE user_id=$1', [user.user_id, at]);
      await client.query("INSERT INTO auth_events(at,kind,user_id,farm_id) VALUES($1,'sign_in',$2,$3)", [at, user.user_id, r.rows[0].farm_id]);
      await client.query('COMMIT');
      issued = { token, actor: actorFrom(r.rows[0]) };
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    if (previousToken) await onRevokeSession(digest('session', previousToken));
    return issued;
  }
  async function resolveToken(token) {
    if (!token) return null;
    const at = now();
    // Only write last_seen_at when it is more than a minute old (idle limit is
    // 30 minutes). Writing on every query rewrote the same row per request.
    const r = await pool.query(`WITH touch AS (
        UPDATE auth_sessions SET last_seen_at=$2
        WHERE token_hash=$1 AND last_seen_at < $2-60 AND expires_at>$2 AND last_seen_at>$3 RETURNING 1)
      SELECT u.user_id,u.username,u.role,u.farm_id,u.auth_version,f.farm_name,f.business_type,s.token_hash
      FROM auth_sessions s JOIN users u ON s.user_id=u.user_id AND s.auth_version=u.auth_version
      LEFT JOIN LATERAL auth_farm_metadata(u.farm_id) f ON true
      WHERE s.token_hash=$1 AND s.expires_at>$2 AND s.last_seen_at>$3 AND u.status='active'
        AND (u.role='super_admin' OR f.status='active')`,
    [digest('session',token),at,at-config.idleSeconds]);
    return r.rows[0] ? actorFrom(r.rows[0]) : null;
  }
  async function revoke(token) {
    if (token) {
      const key = digest('session', token);
      await pool.query('DELETE FROM auth_sessions WHERE token_hash=$1', [key]);
      await onRevokeSession(key);
    }
  }
  async function changePassword(user, oldHash, newHash) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const changed = await client.query(`UPDATE users SET password_hash=$1,auth_version=auth_version+1
        WHERE user_id=$2 AND password_hash=$3 AND auth_version=$4 AND status='active' RETURNING user_id`,
      [newHash,user.userId,oldHash,user.authVersion]);
      if (!changed.rows.length) { await client.query('ROLLBACK'); return false; }
      await client.query('DELETE FROM auth_sessions WHERE user_id=$1',[user.userId]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    await onRevokeUser(user.userId);
    return true;
  }
  /** A sign-in event for the platform administrator. It never stops or slows a sign-in. */
  async function record(kind, userId = null, farmId = null) {
    try { await pool.query('INSERT INTO auth_events(at,kind,user_id,farm_id) VALUES($1,$2,$3,$4)', [now(), kind, userId, farmId]); }
    catch { /* a missing event must never refuse a sign-in */ }
  }
  return { throttle, findUser, issue, resolveToken, revoke, changePassword, record };
}
