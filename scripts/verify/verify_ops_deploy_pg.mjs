// The deploy step: brings a NEW throwaway database up to date, keeps the
// database owner's address away from the app, and changes nothing when it fails.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
import {loadEnv} from './lib/pg-harness.mjs';
import {prepareDatabase} from '../ops/deploy-database.mjs';
import {readMigrations} from '../../db/migration-runner.mjs';
if(!loadEnv())throw new Error('DATABASE_URL required');
const {Pool}=createRequire(new URL('../../server/package.json',import.meta.url))('pg'),admin=new Pool({connectionString:process.env.DATABASE_URL});
const name='vp_deploy_'+randomBytes(6).toString('hex'),url=new URL(process.env.DATABASE_URL);url.pathname='/'+name;url.search='';
const latest=readMigrations().length;let passed=0,created=false,db;const lines=[],log=line=>lines.push(line);
const check=async(label,fn)=>{await fn();passed++;console.log('  PASS  '+label);};
const settings={MIGRATION_DATABASE_URL:url.toString(),DATABASE_URL:'auth-address',SESSION_SECRET:'kept'};
try{
 await admin.query('CREATE DATABASE '+name);created=true;db=new Pool({connectionString:url.toString(),max:2});
 const version=async()=>(await db.query('SELECT max(version)::int AS n FROM farminfantary_meta.schema_migrations')).rows[0].n;
 await check('without the owner address nothing is touched and the other settings pass through',async()=>{
  const out=await prepareDatabase({DATABASE_URL:'auth-address'},log);assert.deepEqual(out,{DATABASE_URL:'auth-address'});
  assert.equal((await db.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'")).rows[0].n,0);
 });
 await check('the database is brought up to date and the app never receives the owner address',async()=>{
  const out=await prepareDatabase(settings,log);assert.equal(await version(),latest);
  assert.deepEqual(out,{DATABASE_URL:'auth-address',SESSION_SECRET:'kept'});
 });
 await check('running it again, as every restart does, changes nothing',async()=>{
  await prepareDatabase(settings,log);assert.equal(await version(),latest);assert.match(lines.at(-1),/already at change/);
 });
 await check('each new release is noted once for the administrator, with no secret',async()=>{
  const rows=async()=>(await db.query('SELECT commit_sha,db_version,applied FROM platform_deploys ORDER BY deploy_id')).rows;
  assert.equal((await rows()).length,1,'the first run noted the changes');assert.equal((await rows())[0].db_version,latest);
  const release={...settings,RAILWAY_GIT_COMMIT_SHA:'abcdef1234567890abcdef1234567890abcdef12'};
  await prepareDatabase(release,log);await prepareDatabase(release,log);
  assert.deepEqual((await rows()).map(r=>r.commit_sha),[null,'abcdef1'],'a restart of the same release adds nothing');
  assert.ok(!JSON.stringify(await rows()).includes('auth-address'));
 });
 await check('two copies starting together are safe',async()=>{
  await Promise.all([prepareDatabase(settings,log),prepareDatabase(settings,log)]);assert.equal(await version(),latest);
 });
 await check('a history that does not match the files stops the deploy',async()=>{
  await db.query("UPDATE farminfantary_meta.schema_migrations SET checksum=repeat('0',64) WHERE version=2");
  await assert.rejects(prepareDatabase(settings,log),/history differs/);
 });
 await check('nothing printed contains the database address or password',()=>{
  const printed=lines.join(' ');assert.ok(!printed.includes(url.toString()));assert.ok(!url.password||!printed.includes(url.password));
 });
 console.log('ALL CHECKS PASSED — '+passed+' deploy database steps');
}finally{await db?.end();if(created)await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);await admin.end();}
