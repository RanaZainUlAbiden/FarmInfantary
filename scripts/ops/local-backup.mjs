/**
 * Backs the live database up to THIS computer, encrypted, and proves each backup
 * by restoring it into a temporary local database. Run by the operator.
 *
 *   node scripts/ops/local-backup.mjs setup      asks for the database address once
 *   node scripts/ops/local-backup.mjs            back up, then test the restore
 *   node scripts/ops/local-backup.mjs schedule   do it every day (Windows)
 *
 * The live database is only read. Nothing printed or logged contains the address,
 * the key or any record: only file names, sizes and row counts.
 * Settings are kept in ops/backup.env, which Git ignores.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { readdir, unlink, rename } from 'node:fs/promises';
import { join, resolve, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { createRequire } from 'node:module';
import { createBackup, restoreBackup } from './backup.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SETTINGS = join(ROOT, 'ops', 'backup.env');
const { Pool } = createRequire(new URL('../../server/package.json', import.meta.url))('pg');
const LOCAL = ['localhost', '127.0.0.1', '[::1]'];
const ARCHIVE = /^farminfantary-\d{17}-[a-f0-9]{16}\.fibak$/;
/** A restore deliberately signs everyone out, so these are not compared. */
const CLEARED = ['public.auth_sessions', 'public.auth_delete_grants'];

export function readEnvFile(path) {
  const values = {};
  if (!existsSync(path)) return values;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

/** The pasted address, checked. A connection over the internet must be encrypted. */
export function checkAddress(text) {
  let url;
  try { url = new URL(String(text).trim()); } catch { throw new Error('That is not a database address.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || !url.password || url.pathname.length < 2) {
    throw new Error('That is not a complete PostgreSQL address.');
  }
  if (url.hostname.endsWith('.railway.internal')) {
    throw new Error('That is the private address, which only works inside Railway. Use the public one (DATABASE_PUBLIC_URL).');
  }
  if (!LOCAL.includes(url.hostname) && !['require', 'verify-ca', 'verify-full'].includes(url.searchParams.get('sslmode'))) {
    url.searchParams.set('sslmode', 'require');
  }
  return url.toString();
}

/** A connection for counting. Like pg_dump with sslmode=require: encrypted, certificate not verified. */
function pool(address) {
  const url = new URL(address), mode = url.searchParams.get('sslmode');
  url.searchParams.delete('sslmode');
  return new Pool({ connectionString: url.toString(), max: 1, connectionTimeoutMillis: 30_000,
    ...(mode && mode !== 'disable' ? { ssl: { rejectUnauthorized: false } } : {}) });
}

async function rowCounts(client) {
  const tables = (await client.query(`SELECT schemaname,tablename FROM pg_tables
    WHERE schemaname NOT LIKE 'pg\\_%' AND schemaname<>'information_schema' ORDER BY 1,2`)).rows;
  const counts = {};
  for (const { schemaname, tablename } of tables) {
    const quoted = [schemaname, tablename].map(n => '"' + n.replaceAll('"', '""') + '"').join('.');
    counts[schemaname + '.' + tablename] = Number((await client.query('SELECT count(*) AS n FROM ' + quoted)).rows[0].n);
  }
  return counts;
}

/**
 * One backup from one exact moment, then a restore of that file into a new local
 * database whose every table must hold the same number of rows. The temporary
 * database is removed. Older backups are only cleared after a test has passed.
 */
export async function runBackup({ address, key, directory, restoreServer, keep = 14, pgDump = 'pg_dump', pgRestore = 'pg_restore', log = console.log }) {
  const local = new URL(restoreServer);
  if (!LOCAL.includes(local.hostname)) throw new Error('The restore test only runs on a database server on this computer.');
  if (!Number.isSafeInteger(keep) || keep < 1 || keep > 365) throw new Error('Keep between 1 and 365 backups.');
  const source = pool(address);
  let backup, expected;
  try {
    const client = await source.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const role = (await client.query('SELECT rolsuper OR rolbypassrls AS full FROM pg_roles WHERE rolname=current_user')).rows[0];
      if (!role.full) throw new Error("Use the database owner's address. This login cannot see every record, so a backup would be incomplete.");
      const snapshot = (await client.query('SELECT pg_export_snapshot() AS id')).rows[0].id;
      expected = await rowCounts(client);
      log('Backing up...');
      backup = await createBackup({ connectionString: address, outputDir: directory, encryptionKey: key, pgDump, snapshot, retentionCount: 365 });
      await client.query('COMMIT');
    } finally { client.release(); }
  } finally { await source.end(); }

  log('Testing that it restores...');
  const name = 'fi_restorecheck_' + randomBytes(6).toString('hex');
  const target = new URL(restoreServer); target.pathname = '/' + name; target.search = '';
  const admin = new Pool({ connectionString: restoreServer, max: 1 });
  let created = false, tables, rows;
  try {
    await admin.query('CREATE DATABASE ' + name); created = true;
    await restoreBackup({ connectionString: target.toString(), path: backup.path, encryptionKey: key, pgRestore });
    const check = new Pool({ connectionString: target.toString(), max: 1 });
    let restored;
    try { restored = await rowCounts(check); } finally { await check.end(); }
    const names = [...new Set([...Object.keys(expected), ...Object.keys(restored)])].filter(t => !CLEARED.includes(t));
    const different = names.filter(t => expected[t] !== restored[t]);
    if (different.length) throw new Error('The restored copy does not match in: ' + different.join(', '));
    tables = names.length;
    rows = names.reduce((sum, t) => sum + restored[t], 0);
  } catch (error) {
    // Kept for inspection, but never counted as a good backup.
    await rename(backup.path, backup.path + '.failed').catch(() => {});
    throw error;
  } finally {
    if (created) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  }

  const own = (await readdir(directory)).filter(f => ARCHIVE.test(f)).sort().reverse();
  const current = basename(backup.path);
  for (const old of own.filter(f => f !== current).slice(keep - 1)) await unlink(join(directory, old));
  return { file: backup.path, bytes: backup.bytes, sha256: backup.sha256, tables, rows };
}

/**
 * Tells the app how a backup went, so the platform administrator sees it. Sends only
 * whether it passed, when it started, its size and counts, and a short error code.
 * Never a name, a path, a record or the database address. A failure to report is
 * only printed: it must never make a good backup look bad.
 */
export async function reportBackup({ appUrl, token, outcome, send = fetch, log = console.log }) {
  if (!appUrl || !token) return false;
  try {
    const url = new URL('/api/platform/backup-report', appUrl);
    if (url.protocol !== 'https:' && !LOCAL.includes(url.hostname)) throw new Error('insecure address');
    const response = await send(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify(outcome), signal: AbortSignal.timeout(20_000), redirect: 'error' });
    if (!response.ok) throw new Error('refused (' + response.status + ')');
    log('Reported to the app.');
    return true;
  } catch (error) { log('Could not report to the app: ' + String(error.message).replace(/Bearer\s+\S+/g, '').slice(0, 80)); return false; }
}

/** A short, fixed word for a failure; never the error text, which could hold an address. */
export function failureCode(error) {
  const text = String(error?.message ?? '');
  if (/does not match/.test(text)) return 'restore_mismatch';
  if (/database owner/.test(text)) return 'not_full_access';
  if (/restore test only runs|Set DATABASE_URL/.test(text)) return 'restore_setup';
  if (/pg_dump|pg_restore|command line tools/.test(text)) return 'tool_missing';
  return 'backup_failed';
}

/** Reads one line without showing it on screen. */
function askHidden(question) {
  return new Promise(done => {
    let muted = false;
    const output = new Writable({ write(chunk, _encoding, next) { if (!muted) process.stdout.write(chunk); next(); } });
    const rl = createInterface({ input: process.stdin, output, terminal: true });
    rl.question(question, answer => { rl.close(); process.stdout.write('\n'); done(answer); });
    muted = true;
  });
}

function askLine(question) {
  return new Promise(done => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, answer => { rl.close(); done(answer); });
  });
}

const findTool = tool => {
  try { return execFileSync(process.platform === 'win32' ? 'where' : 'which', [tool], { encoding: 'utf8' }).split(/\r?\n/)[0].trim(); }
  catch { throw new Error(tool + ' was not found. Install the PostgreSQL command line tools (version 18).'); }
};

async function setup() {
  const old = readEnvFile(SETTINGS);
  const address = checkAddress(await askHidden('Paste the database address, then press Enter (it will not be shown): '));
  // Never replace an existing key: older backups can only be opened with it.
  const key = old.BACKUP_ENCRYPTION_KEY || randomBytes(32).toString('base64');
  const directory = old.BACKUP_DIR || join(homedir(), 'FarmInfantary-backups');
  mkdirSync(directory, { recursive: true });
  // Optional: let the app show each result to the platform administrator. Press Enter to skip.
  let appUrl = old.APP_URL || '', reportKey = old.APP_REPORT_KEY || '';
  const typedUrl = (await askLine('Address of the app, to report results (for example https://farm.example.com), or Enter to skip: ')).trim();
  if (typedUrl) {
    const parsed = new URL(typedUrl);
    if (parsed.protocol !== 'https:' && !LOCAL.includes(parsed.hostname)) throw new Error('The app address must start with https://');
    appUrl = parsed.origin;
    const typedKey = (await askHidden('Paste the backup key from the administration page (not shown), or Enter to keep the old one: ')).trim();
    if (typedKey) { if (!/^[A-Za-z0-9_-]{43}$/.test(typedKey)) throw new Error('That is not a backup key.'); reportKey = typedKey; }
  }
  writeFileSync(SETTINGS, ['# Private. Never commit, send or paste this file anywhere.',
    'BACKUP_DATABASE_URL=' + address, 'BACKUP_ENCRYPTION_KEY=' + key, 'BACKUP_DIR=' + directory,
    ...(appUrl && reportKey ? ['APP_URL=' + appUrl, 'APP_REPORT_KEY=' + reportKey] : []),
    'BACKUP_RETAIN=' + (old.BACKUP_RETAIN || '14'), 'PG_DUMP_BIN=' + findTool('pg_dump'), 'PG_RESTORE_BIN=' + findTool('pg_restore'), ''].join('\n'),
  { mode: 0o600 });
  console.log('Saved to ops/backup.env. Backups will be kept in ' + directory);
  console.log('IMPORTANT: open ops/backup.env, copy the BACKUP_ENCRYPTION_KEY value into your password manager.');
  console.log('Without that key no backup can ever be opened.');
}

async function backUpNow() {
  const settings = readEnvFile(SETTINGS);
  if (!settings.BACKUP_DATABASE_URL) throw new Error('Not set up yet. Run: node scripts/ops/local-backup.mjs setup');
  const restoreServer = readEnvFile(join(ROOT, '.env')).DATABASE_URL;
  if (!restoreServer) throw new Error('Set DATABASE_URL in .env to the PostgreSQL server on this computer, for the restore test.');
  const note = text => { try { appendFileSync(join(settings.BACKUP_DIR, 'backup-log.txt'), new Date().toISOString() + ' ' + text + '\n'); } catch { /* the console still shows it */ } };
  const startedAt = Math.floor(Date.now() / 1000);
  const tell = outcome => reportBackup({ appUrl: settings.APP_URL, token: settings.APP_REPORT_KEY, outcome: { startedAt, ...outcome } });
  try {
    const r = await runBackup({ address: settings.BACKUP_DATABASE_URL, key: settings.BACKUP_ENCRYPTION_KEY, directory: settings.BACKUP_DIR,
      restoreServer, keep: Number(settings.BACKUP_RETAIN || 14), pgDump: settings.PG_DUMP_BIN, pgRestore: settings.PG_RESTORE_BIN });
    const result = `OK ${basename(r.file)} ${r.bytes} bytes; restore test passed: ${r.tables} tables, ${r.rows} rows match; sha256 ${r.sha256}`;
    note(result); console.log(result); console.log('Saved in ' + dirname(r.file));
    await tell({ ok: true, bytes: r.bytes, tables: r.tables, rows: r.rows });
  } catch (error) {
    const reason = error.code ? 'error ' + error.code : error.message;
    note('FAILED ' + reason);
    await tell({ ok: false, errorCode: failureCode(error) });
    throw new Error(reason);
  }
}

/** A daily Windows task. If the computer is off at that time, it runs when next on. */
function schedule(time = '13:00') {
  if (process.platform !== 'win32') throw new Error('Scheduling is only set up for Windows.');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Give the time as HH:MM.');
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  const script = fileURLToPath(import.meta.url);
  execFileSync('powershell.exe', ['-NoProfile', '-Command', [
    `$a = New-ScheduledTaskAction -Execute ${quote(process.execPath)} -Argument ${quote('"' + script + '"')} -WorkingDirectory ${quote(resolve(ROOT))}`,
    `$t = New-ScheduledTaskTrigger -Daily -At ${quote(time)}`,
    '$s = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)',
    "Register-ScheduledTask -TaskName 'FarmInfantary backup' -Action $a -Trigger $t -Settings $s -Force | Out-Null",
  ].join('; ')], { stdio: 'inherit' });
  console.log(`A daily backup is scheduled at ${time}. Check backup-log.txt in the backup folder now and then.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action = 'run', argument] = process.argv.slice(2);
    if (action === 'setup') await setup();
    else if (action === 'run') await backUpNow();
    else if (action === 'schedule') schedule(argument);
    else throw new Error('Use: node scripts/ops/local-backup.mjs [setup | run | schedule HH:MM]');
  } catch (error) { console.error('FAILED: ' + error.message); process.exitCode = 1; }
}
