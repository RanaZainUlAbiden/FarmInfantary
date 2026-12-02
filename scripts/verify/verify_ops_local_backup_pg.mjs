// The operator's backup to this computer, with its automatic restore test, run
// against a throwaway "live" database. Made-up data only.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
import * as fs from 'node:fs/promises';
import {resolve,join,dirname,basename} from 'node:path';
import {loadEnv,ROOT} from './lib/pg-harness.mjs';
import {migrate} from '../../db/migration-runner.mjs';
import {runBackup,checkAddress,reportBackup,failureCode} from '../ops/local-backup.mjs';
if(!loadEnv())throw new Error('DATABASE_URL required');
const {Pool}=createRequire(new URL('../../server/package.json',import.meta.url))('pg'),admin=new Pool({connectionString:process.env.DATABASE_URL});
const suffix=randomBytes(6).toString('hex'),name='vp_local_backup_'+suffix,weak='vp_weak_'+suffix;
const urlFor=(database,user,secret)=>{const u=new URL(process.env.DATABASE_URL);u.pathname='/'+database;u.search='';if(user){u.username=user;u.password=secret;}return u.toString();};
const directory=resolve(ROOT,'qa-results','backup-'+suffix),key=randomBytes(32).toString('base64');
const lines=[],log=line=>lines.push(line);let source,created=false,role=false,passed=0;
const check=async(label,fn)=>{await fn();passed++;console.log('  PASS  '+label);};
const archives=async()=>(await fs.readdir(directory)).filter(f=>f.endsWith('.fibak')).sort();
const leftovers=async()=>(await admin.query("SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'fi\\_restorecheck\\_%'")).rows[0].n;
const run=(extra={})=>runBackup({address:urlFor(name),key,directory,restoreServer:process.env.DATABASE_URL,log,...extra});
try{
 await admin.query('CREATE DATABASE '+name);created=true;source=new Pool({connectionString:urlFor(name),max:2});await migrate(source);
 await source.query("INSERT INTO farms(farm_id,farm_name,password_hash) VALUES(1,'Private fixture name','unused')");
 await source.query("INSERT INTO users(user_id,farm_id,username,password_hash,role) VALUES(1,1,'fixture.owner','$argon2id$fixture','farm_admin')");
 await source.query('INSERT INTO auth_sessions(token_hash,user_id,auth_version,created_at,last_seen_at,expires_at) VALUES($1,1,1,1,1,9999999999)',['a'.repeat(64)]);
 const before=await leftovers();
 await check('a backup is made, restored locally and matched table by table, and the test database is removed',async()=>{
  const r=await run();assert.ok(r.tables>80&&r.rows>20,JSON.stringify([r.tables,r.rows]));assert.equal((await archives()).length,1);
  assert.equal(await leftovers(),before);
  assert.ok(!(await fs.readFile(r.file)).includes(Buffer.from('Private fixture name')),'the file is encrypted');
 });
 await check('the live database is only read',async()=>{
  assert.equal((await source.query('SELECT count(*)::int AS n FROM auth_sessions')).rows[0].n,1);
  assert.equal((await source.query('SELECT farm_name FROM farms')).rows[0].farm_name,'Private fixture name');
 });
 await check('records saved while the backup runs cannot make the test fail, because both use one moment',async()=>{
  let writing=true,next=2;
  const writer=(async()=>{while(writing&&next<200)await source.query("INSERT INTO farms(farm_id,farm_name,password_hash) VALUES($1,'Later','unused')",[next++]);})();
  try{await run();}finally{writing=false;await writer;}
  assert.ok(next>2);
 });
 await check('a failed restore test is reported, set aside, and never removes good backups',async()=>{
  const good=await archives();
  await assert.rejects(run({keep:1,pgRestore:'program-that-does-not-exist'}),/could not start/);
  assert.deepEqual(await archives(),good);
  assert.equal((await fs.readdir(directory)).filter(f=>f.endsWith('.failed')).length,1);assert.equal(await leftovers(),before);
 });
 await check('older backups are cleared only after a passed test',async()=>{await run({keep:2});assert.equal((await archives()).length,2);});
 await check('a login that cannot see every record is refused',async()=>{
  const secret=randomBytes(24).toString('base64url');await admin.query(`CREATE ROLE ${weak} LOGIN PASSWORD '${secret}'`);role=true;
  await assert.rejects(run({address:urlFor(name,weak,secret)}),/incomplete/);
 });
 await check('the restore test refuses any server that is not this computer',async()=>{
  await assert.rejects(run({restoreServer:'postgres://u:p@db.example.invalid:5432/postgres'}),/on this computer/);
 });
 await check('addresses are checked: private Railway ones refused, internet ones forced to encrypt',()=>{
  assert.throws(()=>checkAddress('postgres://u:p@postgres.railway.internal:5432/railway'),/DATABASE_PUBLIC_URL/);
  for(const bad of ['hello','https://example.com/x','postgres://host/db'])assert.throws(()=>checkAddress(bad));
  assert.match(checkAddress(' postgres://u:p@proxy.example.invalid:1234/railway '),/sslmode=require/);
  assert.doesNotMatch(checkAddress('postgres://u:p@localhost:5432/x'),/sslmode/);
 });
 await check('the result is reported to the app with the key, over a safe address, and a failed report never hides a good backup',async()=>{
  const key='K'.repeat(43),seen=[],lines=[];
  const ok=async(url,init)=>{seen.push({url:String(url),init});return {ok:true,status:200};};
  assert.equal(await reportBackup({appUrl:'https://farm.example.com',token:key,outcome:{ok:true,tables:3,rows:9},send:ok,log:l=>lines.push(l)}),true);
  assert.equal(seen[0].url,'https://farm.example.com/api/platform/backup-report');
  assert.equal(seen[0].init.headers.authorization,'Bearer '+key);assert.deepEqual(JSON.parse(seen[0].init.body),{ok:true,tables:3,rows:9});
  assert.equal(await reportBackup({appUrl:'http://farm.example.com',token:key,outcome:{ok:true},send:ok,log:l=>lines.push(l)}),false,'plain http is refused');
  assert.equal(seen.length,1);
  assert.equal(await reportBackup({appUrl:'https://farm.example.com',token:key,outcome:{ok:true},send:async()=>{throw new Error('boom Bearer '+key);},log:l=>lines.push(l)}),false);
  assert.equal(await reportBackup({appUrl:'https://farm.example.com',token:key,outcome:{ok:true},send:async()=>({ok:false,status:401}),log:l=>lines.push(l)}),false);
  assert.equal(await reportBackup({appUrl:'',token:'',outcome:{ok:true},send:ok}),false,'not set up means silent');
  assert.ok(!lines.join(' ').includes(key),'the key is never printed');
  assert.deepEqual(['The restored copy does not match in: x',"Use the database owner's address.",'weird text with postgres://u:p@h/db'].map(t=>failureCode(new Error(t))),['restore_mismatch','not_full_access','backup_failed']);
 });
 await check('nothing printed holds the address, the key or a record',()=>{
  const text=lines.join(' ');for(const secret of [key,urlFor(name),new URL(process.env.DATABASE_URL).password,'Private fixture name'])if(secret)assert.ok(!text.includes(secret));
 });
 console.log('ALL CHECKS PASSED — '+passed+' local backup scenarios');
}finally{
 await source?.end();if(created)await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);if(role)await admin.query('DROP ROLE '+weak);await admin.end();
 const base=resolve(ROOT,'qa-results');if(dirname(directory)!==base||!basename(directory).startsWith('backup-'))throw new Error('Unsafe test cleanup');
 await fs.rm(directory,{recursive:true,force:true});
}
