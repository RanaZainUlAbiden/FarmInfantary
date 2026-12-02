/**
 * /api/company — the 2.0 server actions. SECURITY CRITICAL.
 *
 * No SQL comes from the browser. Every request is checked here for origin,
 * session, role, permission and input. The business comes from the session only.
 * All statements also name farm_id, with row-level security underneath.
 */
import { sameOriginRequest } from '../auth/config.js';
import { sameSessionContext } from '../auth/context.js';
import { PERMISSIONS, loadPermissions } from './permissions.js';
import { parseDocument } from './documents.js';
import { registerStockRoutes } from './stock-routes.js';
import { registerSalesRoutes } from './sales-routes.js';
import { registerOtherRoutes } from './other-routes.js';
import { registerFarmRoutes } from './farm-routes.js';
import { registerReportRoutes } from './report-routes.js';
import { registerOpeningRoutes } from './opening-routes.js';
import { postDocument, voidDocument, lockBusiness, history, cashBalance, bankBalance, accountBalance,
  rebuildAllocations, checkAllocations } from './ledger.js';
import { CoreError, fail, fields, id, text, businessDate, businessToday } from './values.js';

const ACCOUNT_KINDS = ['customer', 'supplier', 'broker', 'worker', 'other', 'loan'];
const PAGE = 50;

export function registerCoreRoutes(app, { session, runtime, pool, platform }) {
  app.decorateRequest('coreActor', null);
  app.decorateRequest('coreCan', null);

  const scope = {
    bodyLimit: 16_384,
    preHandler: async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const refuse = (status, error, extra = {}) => reply.code(status).send({ success: false, error, ...extra });
      if (!sameOriginRequest(req, session.config, req.method !== 'GET')) return refuse(403, 'Request origin is not allowed.');
      const actor = await session.resolve(req);
      if (!actor) return refuse(401, 'Please sign in.');
      if (!sameSessionContext(req, actor)) return refuse(409, 'Your sign-in changed. Sign in again.', { code: 'SESSION_CHANGED' });
      if (!['farm_admin', 'staff'].includes(actor.role)) return refuse(403, 'This account has no access to business records.');
      if (!runtime) return refuse(503, 'Business records need the restricted database connection.');
      if (!await session.store.throttle(req.ip, String(actor.userId), 'company',
        { windowSeconds: 60, ipAttempts: 600, userAttempts: 300 })) return refuse(429, 'Too many requests. Try again shortly.');
      req.coreActor = actor;
      req.coreCan = await loadPermissions(pool, actor);
    },
    errorHandler: (error, req, reply) => {
      if (error instanceof CoreError) return reply.code(error.status).send({ success: false, error: error.message });
      if (error.statusCode >= 400 && error.statusCode < 500) {
        return reply.code(error.statusCode).send({ success: false, error: 'Invalid request.' });
      }
      // Database error detail can contain business rows: send and log the code only.
      req.log.error({ code: error.code ?? 'COMPANY_ERROR' }, 'Company request failed');
      if (error.code === '23505') return reply.code(409).send({ success: false, error: 'That name already exists.' });
      return reply.code(503).send({ success: false,
        error: 'Could not confirm this change. Reload before trying again.' });
    },
  };

  const need = (req, ...names) => {
    if (names.some(n => !req.coreCan.has(n))) fail(403, 'You do not have permission for this.');
  };
  const needAny = (req, ...names) => {
    if (!names.some(n => req.coreCan.has(n))) fail(403, 'You do not have permission for this.');
  };
  const ownerOnly = req => { if (req.coreActor.role !== 'farm_admin') fail(403, 'Only the owner can do this.'); };

  /**
   * One transaction per request. A write takes the business lock first, and
   * confirms just before COMMIT that the same sign-in still has the permissions.
   * A read sees one consistent snapshot, so its totals agree with its rows.
   */
  async function tx(req, { write = false, needs = [] }, work) {
    const actor = req.coreActor, client = await runtime.connect();
    try {
      await client.query(write ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query(`SELECT set_config('app.farm_id',$1,true),set_config('app.user_id',$2,true),
        set_config('statement_timeout','10000',true)`, [String(actor.farmId), String(actor.userId)]);
      if (write) await lockBusiness(client, actor.farmId);
      const result = await work(client, actor);
      if (write) {
        const fresh = await session.resolve(req);
        if (!fresh || fresh.userId !== actor.userId || fresh.farmId !== actor.farmId || fresh.authVersion !== actor.authVersion) {
          fail(401, 'Your account changed. Sign in again.');
        }
        const now = await loadPermissions(pool, fresh);
        if (needs.some(n => !now.has(n))) fail(403, 'You do not have permission for this.');
      }
      await client.query('COMMIT');
      return { success: true, ...result };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  const write = async (req, needs, work) => {
    need(req, ...needs);
    // The platform administrator can pause all entries while the system is upgraded.
    if ((await platform.state()).pauseEntries) fail(503, 'Entries are paused for maintenance. Try again shortly.');
    return tx(req, { write: true, needs }, work);
  };
  const read = (req, work) => tx(req, {}, work);

  const beforeId = req => req.query.before === undefined ? null : id(req.query.before, 'page');

  app.get('/api/company/me', scope, async req => {
    const maintenance = await platform.state();
    return { success: true, today: businessToday(), permissions: PERMISSIONS.filter(p => req.coreCan.has(p)),
      notice: maintenance.notice, paused: maintenance.pauseEntries };
  });

  // ── Bank accounts ────────────────────────────────────────
  app.get('/api/company/bank-accounts', scope, req => {
    needAny(req, 'banks.manage', 'money.view', 'money.receive', 'money.pay', 'money.transfer', 'money.opening');
    return read(req, async (c, a) => ({ // Names only. Balances need money.view.
      bankAccounts: (await c.query(`SELECT bank_account_id AS "bankAccountId",name,bank_name AS "bankName",
        account_number AS "accountNumber",is_active=1 AS active,version
        FROM core_bank_accounts WHERE farm_id=$1 ORDER BY lower(name),bank_account_id`, [a.farmId])).rows,
    }));
  });
  const bankInput = body => ({
    name: text(body.name, { max: 120, required: true, label: 'account name' }),
    bankName: text(body.bankName, { max: 120, label: 'bank name' }),
    accountNumber: text(body.accountNumber, { max: 60, label: 'account number' }),
  });
  app.post('/api/company/bank-accounts', scope, req => write(req, ['banks.manage'], async (c, a) => {
    const v = bankInput(fields(req.body, ['name', 'bankName', 'accountNumber']));
    const bankAccountId = (await c.query(`INSERT INTO core_bank_accounts(farm_id,name,bank_name,account_number,created_by)
      VALUES($1,$2,$3,$4,$5) RETURNING bank_account_id`, [a.farmId, v.name, v.bankName, v.accountNumber, a.userId])).rows[0].bank_account_id;
    await history(c, a, 'bank_account.created', bankAccountId, v);
    return { bankAccountId };
  }));
  app.put('/api/company/bank-accounts/:id', scope, req => write(req, ['banks.manage'], async (c, a) => {
    const b = fields(req.body, ['name', 'bankName', 'accountNumber', 'active', 'version']);
    const key = id(req.params.id, 'bank account'), v = bankInput(b);
    if (typeof b.active !== 'boolean') fail(400, 'Choose a valid status.');
    const old = (await c.query(`SELECT name,bank_name AS "bankName",account_number AS "accountNumber",is_active=1 AS active,version
      FROM core_bank_accounts WHERE farm_id=$1 AND bank_account_id=$2`, [a.farmId, key])).rows[0];
    if (!old) fail(404, 'Bank account not found.');
    if (old.version !== id(b.version, 'version')) fail(409, 'This bank account changed. Reload before saving.');
    if (!b.active && await bankBalance(c, a.farmId, key) !== 0) fail(409, 'Move the money out before closing this account.');
    await c.query(`UPDATE core_bank_accounts SET name=$3,bank_name=$4,account_number=$5,is_active=$6,version=version+1
      WHERE farm_id=$1 AND bank_account_id=$2`, [a.farmId, key, v.name, v.bankName, v.accountNumber, Number(b.active)]);
    await history(c, a, 'bank_account.updated', key, { before: old, after: { ...v, active: b.active } });
    return { bankAccountId: key, version: old.version + 1 };
  }));

  // ── Customer, supplier, broker, worker and other accounts ─
  app.get('/api/company/accounts', scope, req => {
    need(req, 'accounts.view');
    const kind = req.query.kind ?? null;
    if (kind !== null && !ACCOUNT_KINDS.includes(kind)) fail(400, 'Choose a valid account type.');
    const search = text(req.query.search, { max: 100, label: 'search' });
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) fail(400, 'Invalid page.');
    return read(req, async (c, a) => {
      const rows = (await c.query(`SELECT a.account_id AS "accountId",a.kind,a.name,a.phone,a.notes,a.is_active=1 AS active,a.version,
         COALESCE((SELECT SUM(e.amount_paisa) FROM core_account_entries e
           JOIN core_documents d ON d.farm_id=e.farm_id AND d.doc_id=e.doc_id
           WHERE e.farm_id=a.farm_id AND e.account_id=a.account_id AND d.voided_at IS NULL),0)::bigint AS "balancePaisa"
        FROM core_accounts a WHERE a.farm_id=$1 AND ($2::text IS NULL OR a.kind=$2)
         AND strpos(lower(a.name),lower($3::text))>0
        ORDER BY lower(a.name),a.account_id LIMIT ${PAGE + 1} OFFSET $4`, [a.farmId, kind, search, offset])).rows;
      return { accounts: rows.slice(0, PAGE), more: rows.length > PAGE };
    });
  });
  const accountInput = body => ({
    name: text(body.name, { max: 120, required: true, label: 'name' }),
    phone: text(body.phone, { max: 40, label: 'phone' }),
    notes: text(body.notes, { max: 500, label: 'notes' }),
  });
  app.post('/api/company/accounts', scope, req => write(req, ['accounts.manage'], async (c, a) => {
    const b = fields(req.body, ['kind', 'name', 'phone', 'notes']), v = accountInput(b);
    if (!ACCOUNT_KINDS.includes(b.kind)) fail(400, 'Choose a valid account type.');
    const accountId = (await c.query(`INSERT INTO core_accounts(farm_id,kind,name,phone,notes,created_by)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING account_id`, [a.farmId, b.kind, v.name, v.phone, v.notes, a.userId])).rows[0].account_id;
    await history(c, a, 'account.created', accountId, { kind: b.kind, ...v });
    return { accountId };
  }));
  const findAccount = async (c, farmId, key) => {
    const row = (await c.query(`SELECT account_id AS "accountId",kind,name,phone,notes,is_active=1 AS active,version,
        linked_account_id AS "linkedAccountId"
      FROM core_accounts WHERE farm_id=$1 AND account_id=$2`, [farmId, key])).rows[0];
    return row ?? fail(404, 'Account not found.');
  };
  app.put('/api/company/accounts/:id', scope, req => write(req, ['accounts.manage'], async (c, a) => {
    const b = fields(req.body, ['name', 'phone', 'notes', 'active', 'version']);
    const key = id(req.params.id, 'account'), v = accountInput(b);
    if (typeof b.active !== 'boolean') fail(400, 'Choose a valid status.');
    const old = await findAccount(c, a.farmId, key);
    if (old.version !== id(b.version, 'version')) fail(409, 'This account changed. Reload before saving.');
    if (!b.active && await accountBalance(c, a.farmId, key) !== 0) fail(409, 'Settle the balance before closing this account.');
    await c.query(`UPDATE core_accounts SET name=$3,phone=$4,notes=$5,is_active=$6,version=version+1
      WHERE farm_id=$1 AND account_id=$2`, [a.farmId, key, v.name, v.phone, v.notes, Number(b.active)]);
    await history(c, a, 'account.updated', key, { before: old, after: { ...v, active: b.active } });
    return { accountId: key, version: old.version + 1 };
  }));
  /** The statement: balance, every live entry with what is still unmatched, and which paid which. */
  app.get('/api/company/accounts/:id', scope, req => {
    need(req, 'accounts.view');
    const key = id(req.params.id, 'account');
    return read(req, async (c, a) => {
      const account = await findAccount(c, a.farmId, key);
      const entries = (await c.query(`SELECT e.entry_id AS "entryId",d.doc_id AS "docId",d.doc_number AS number,d.kind,d.business_date AS date,d.note,
          e.amount_paisa AS "amountPaisa",
          abs(e.amount_paisa) - COALESCE((SELECT SUM(x.amount_paisa) FROM core_allocations x
            WHERE x.farm_id=e.farm_id AND (x.debit_entry_id=e.entry_id OR x.credit_entry_id=e.entry_id)),0)::bigint AS "openPaisa"
        FROM core_account_entries e JOIN core_documents d ON d.farm_id=e.farm_id AND d.doc_id=e.doc_id
        WHERE e.farm_id=$1 AND e.account_id=$2 AND d.voided_at IS NULL
        ORDER BY d.business_date,d.doc_id`, [a.farmId, key])).rows;
      const allocations = (await c.query(`SELECT x.debit_entry_id AS "debitEntryId",x.credit_entry_id AS "creditEntryId",
        x.amount_paisa AS "amountPaisa" FROM core_allocations x WHERE x.farm_id=$1 AND x.account_id=$2
        ORDER BY x.debit_entry_id,x.credit_entry_id`, [a.farmId, key])).rows;
      // The linked broker or customer is shown beside this one, never added into it.
      let linked = null;
      if (account.linkedAccountId) {
        linked = await findAccount(c, a.farmId, account.linkedAccountId);
        linked = { accountId: linked.accountId, name: linked.name, kind: linked.kind,
          balancePaisa: await accountBalance(c, a.farmId, linked.accountId) };
      }
      return { account, balancePaisa: await accountBalance(c, a.farmId, key), linked, entries, allocations };
    });
  });

  // ── Documents ────────────────────────────────────────────
  app.post('/api/company/documents', scope, req => {
    const { spec, needs } = parseDocument(req.body);
    return write(req, needs, async (c, a) =>
      postDocument(c, a, spec, { showAmounts: req.coreCan.has('money.view') }));
  });
  app.post('/api/company/documents/:id/void', scope, req => write(req, ['money.void'], async (c, a) => {
    const b = fields(req.body, ['reason']), key = id(req.params.id, 'document');
    const reason = text(b.reason, { max: 500, required: true, label: 'reason' });
    // A repeat of the same void (double click or retry) is not a second change.
    const old = (await c.query('SELECT voided_by,void_reason FROM core_documents WHERE farm_id=$1 AND doc_id=$2',
      [a.farmId, key])).rows[0];
    if (old?.voided_by === a.userId && old.void_reason === reason) return { docId: key, replayed: true };
    await voidDocument(c, a, key, reason, { showAmounts: req.coreCan.has('money.view'), domain: 'money' });
    return { docId: key, replayed: false };
  }));

  const documentColumns = `d.doc_id AS "docId",d.doc_number AS number,d.kind,d.business_date AS date,d.amount_paisa AS "amountPaisa",d.note,
    d.unit_id AS "unitId",d.flock_id AS "flockId",d.batch_id AS "batchId",d.replaces_doc_id AS "replacesDocId",
    d.created_by AS "createdBy",d.created_at AS "createdAt",d.voided_by AS "voidedBy",d.voided_at AS "voidedAt",
    d.void_reason AS "voidReason",
    COALESCE((SELECT json_agg(json_build_object('place',m.place,'bankAccountId',m.bank_account_id,'amountPaisa',m.amount_paisa)
      ORDER BY m.entry_id) FROM core_money_entries m WHERE m.farm_id=d.farm_id AND m.doc_id=d.doc_id),'[]') AS money,
    COALESCE((SELECT json_agg(json_build_object('accountId',e.account_id,'name',a.name,'amountPaisa',e.amount_paisa,
      'settlesDocId',e.settles_doc_id) ORDER BY e.entry_id) FROM core_account_entries e
      JOIN core_accounts a ON a.farm_id=e.farm_id AND a.account_id=e.account_id
      WHERE e.farm_id=d.farm_id AND e.doc_id=d.doc_id),'[]') AS accounts`;
  app.get('/api/company/documents', scope, req => {
    need(req, 'money.view');
    const before = beforeId(req);
    return read(req, async (c, a) => {
      const rows = (await c.query(`SELECT ${documentColumns} FROM core_documents d
        WHERE d.farm_id=$1 AND ($2::bigint IS NULL OR d.doc_id<$2) ORDER BY d.doc_id DESC LIMIT ${PAGE + 1}`,
      [a.farmId, before])).rows;
      return { documents: rows.slice(0, PAGE), more: rows.length > PAGE };
    });
  });

  // ── Cash and bank, calculated from the one money book ─────
  app.get('/api/company/balances', scope, req => {
    need(req, 'money.view');
    return read(req, async (c, a) => {
      const banks = (await c.query(`SELECT bank_account_id AS "bankAccountId",name,is_active=1 AS active
        FROM core_bank_accounts WHERE farm_id=$1 ORDER BY lower(name),bank_account_id`, [a.farmId])).rows;
      for (const bank of banks) bank.balancePaisa = await bankBalance(c, a.farmId, bank.bankAccountId);
      const cashPaisa = await cashBalance(c, a.farmId);
      return { cashPaisa, banks, totalPaisa: banks.reduce((sum, b) => sum + b.balancePaisa, cashPaisa) };
    });
  });
  app.get('/api/company/money-book', scope, req => {
    need(req, 'money.view');
    const place = req.query.place;
    if (!['cash', 'bank'].includes(place)) fail(400, 'Choose cash or bank.');
    const bank = place === 'bank' ? id(req.query.bankAccountId, 'bank account') : null;
    const from = businessDate(req.query.from), to = businessDate(req.query.to);
    if (from > to) fail(400, 'The start date is after the end date.');
    return read(req, async (c, a) => {
      if (bank !== null && !(await c.query('SELECT 1 FROM core_bank_accounts WHERE farm_id=$1 AND bank_account_id=$2',
        [a.farmId, bank])).rowCount) fail(404, 'Bank account not found.');
      const where = `m.farm_id=$1 AND m.place=$2 AND m.bank_account_id IS NOT DISTINCT FROM $3::bigint AND d.voided_at IS NULL`;
      const joined = 'core_money_entries m JOIN core_documents d ON d.farm_id=m.farm_id AND d.doc_id=m.doc_id';
      const openingPaisa = (await c.query(`SELECT COALESCE(SUM(m.amount_paisa),0)::bigint AS n FROM ${joined}
        WHERE ${where} AND d.business_date<$4`, [a.farmId, place, bank, from])).rows[0].n;
      const rows = (await c.query(`SELECT d.doc_id AS "docId",d.kind,d.business_date AS date,d.note,m.amount_paisa AS "amountPaisa"
        FROM ${joined} WHERE ${where} AND d.business_date BETWEEN $4 AND $5
        ORDER BY d.business_date,d.doc_id,m.entry_id LIMIT 2001`, [a.farmId, place, bank, from, to])).rows;
      if (rows.length > 2000) fail(413, 'Choose a shorter date range.');
      let running = openingPaisa;
      for (const row of rows) row.balancePaisa = running += row.amountPaisa;
      return { openingPaisa, entries: rows, closingPaisa: running };
    });
  });

  // ── History and self-check ───────────────────────────────
  app.get('/api/company/history', scope, req => {
    need(req, 'history.view');
    const before = beforeId(req);
    return read(req, async (c, a) => {
      const rows = (await c.query(`SELECT history_id AS "historyId",actor_id AS "actorId",action,entity_id AS "entityId",
        reason,details,created_at AS "createdAt" FROM core_history
        WHERE farm_id=$1 AND ($2::bigint IS NULL OR history_id<$2) ORDER BY history_id DESC LIMIT ${PAGE + 1}`,
      [a.farmId, before])).rows;
      return { history: rows.slice(0, PAGE), more: rows.length > PAGE };
    });
  });
  app.get('/api/company/check', scope, req => {
    ownerOnly(req);
    return read(req, async (c, a) => ({ allocations: await checkAllocations(c, a.farmId) }));
  });
  app.post('/api/company/rebuild', scope, req => write(req, ['money.void'], async (c, a) => {
    ownerOnly(req);
    fields(req.body, []);
    const accounts = (await c.query('SELECT account_id FROM core_accounts WHERE farm_id=$1 ORDER BY account_id', [a.farmId])).rows;
    for (const row of accounts) await rebuildAllocations(c, a.farmId, row.account_id);
    return { accountsRebuilt: accounts.length };
  }));

  registerStockRoutes(app, { scope, need, needAny, read, write });
  registerSalesRoutes(app, { scope, need, read, write });
  registerOtherRoutes(app, { scope, need, needAny, read, write });
  registerFarmRoutes(app, { scope, need, needAny, read, write });
  registerReportRoutes(app, { scope, need, read, write });
  registerOpeningRoutes(app, { scope, need, read, write });

  // ── Staff permissions (platform metadata, private auth login) ─
  async function staffMember(client, req) {
    const userId = id(req.params.userId, 'staff member');
    const found = await client.query("SELECT 1 FROM users WHERE user_id=$1 AND farm_id=$2 AND role='staff' FOR UPDATE",
      [userId, req.coreActor.farmId]);
    if (!found.rowCount) fail(404, 'Staff member not found.');
    return userId;
  }
  app.get('/api/company/staff/:userId/permissions', scope, async req => {
    ownerOnly(req);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const userId = await staffMember(client, req);
      const held = await loadPermissions(client, { role: 'staff', userId, farmId: req.coreActor.farmId });
      await client.query('COMMIT');
      return { success: true, available: PERMISSIONS, permissions: PERMISSIONS.filter(p => held.has(p)) };
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  });
  app.put('/api/company/staff/:userId/permissions', scope, async req => {
    ownerOnly(req);
    const list = fields(req.body, ['permissions']).permissions;
    if (!Array.isArray(list) || list.length > PERMISSIONS.length || new Set(list).size !== list.length ||
        list.some(p => !PERMISSIONS.includes(p))) fail(400, 'Choose valid permissions.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const userId = await staffMember(client, req);
      await client.query('DELETE FROM core_permissions WHERE user_id=$1', [userId]);
      for (const permission of list) {
        await client.query('INSERT INTO core_permissions(user_id,farm_id,permission) VALUES($1,$2,$3)',
          [userId, req.coreActor.farmId, permission]);
      }
      await client.query("INSERT INTO audit_events(actor_id,farm_id,action,target_id,details) VALUES($1,$2,'user.permissions',$3,$4)",
        [req.coreActor.userId, req.coreActor.farmId, userId, JSON.stringify({ scope: 'company', permissions: list })]);
      await client.query('COMMIT');
      return { success: true, permissions: PERMISSIONS.filter(p => list.includes(p)) };
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  });
}
