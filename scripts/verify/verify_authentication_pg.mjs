// [Codex] Real HTTP cookies, PostgreSQL state and Argon2id, with adversarial inputs.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {loadEnv,createScratchDb} from './lib/pg-harness.mjs';
import {migrate} from '../../db/migration-runner.mjs';
import {buildServer} from '../../server/src/server.js';
import {hashPassword} from '../../server/src/auth/password.js';
import {bootstrapSuperAdmin} from '../../server/src/auth/bootstrap.js';
if(!loadEnv())throw new Error('DATABASE_URL is required to verify authentication');
const fixture=await createScratchDb('auth');
let app,authentication;
const revokedSessions=[],revokedUsers=[];
let now=Date.UTC(2026,9,26,12,0,0);
const origin='http://localhost:4200';
const env={...process.env,NODE_ENV:'development',AUTH_MODE:'session',APP_ORIGIN:origin,SESSION_SECRET:randomBytes(32).toString('hex')};
const password='fixture authentication password 26';
let passed=0;
const check=async(label,work)=>{await work();passed++;console.log('  PASS  '+label);};
const sql=(text,values=[])=>fixture.pool.query(text,values);
let adminId,ownerId,staffId,ownerCookie,staffCookie,adminCookie;
function cookie(response){return response.headers['set-cookie']?.split(';')[0];}
async function request(method,url,payload,session,headers={}){
 return app.inject({method,url,payload,headers:{...(method==='GET'?{}:{origin}),...(session?{cookie:session}:{}),...headers}});
}
const login=(username,pw=password,session=null,headers={})=>request('POST','/api/auth/login',{username,password:pw},session,headers);
try{
 await fixture.pool.query(readFileSync(new URL('../../db/migrations/001_initial_schema.sql',import.meta.url),'utf8'));
 await migrate(fixture.pool,{schema:fixture.schema,historySchema:fixture.schema+'_meta',baseline:true});
 await check('one-time super-admin bootstrap creates an Argon2id identity',async()=>{
  adminId=await bootstrapSuperAdmin(fixture.pool,'platform.owner',password);
  const row=(await sql('SELECT * FROM users WHERE user_id=$1',[adminId])).rows[0];assert.equal(row.farm_id,null);assert.equal(row.role,'super_admin');assert.match(row.password_hash,/^\$argon2id\$/);
 });
 await check('bootstrap cannot silently reset credentials or add a second owner',async()=>{
  const hash=(await sql('SELECT password_hash FROM users WHERE user_id=$1',[adminId])).rows[0].password_hash;
  await assert.rejects(bootstrapSuperAdmin(fixture.pool,'another.owner',password),/already exists/);
  assert.equal((await sql('SELECT password_hash FROM users WHERE user_id=$1',[adminId])).rows[0].password_hash,hash);
 });
 const hash=await hashPassword(password);
 await sql("INSERT INTO farms(farm_id,farm_name,password_hash,business_type) VALUES(1,'Farm A','unused','all'),(2,'Farm B','unused','layer')");
 await sql('UPDATE farms SET staff_seat_limit=10');
 ownerId=(await sql("INSERT INTO users(farm_id,username,password_hash,role) VALUES(1,'farm.owner',$1,'farm_admin') RETURNING user_id",[hash])).rows[0].user_id;
 staffId=(await sql("INSERT INTO users(farm_id,username,password_hash,role) VALUES(2,'farm.staff',$1,'staff') RETURNING user_id",[hash])).rows[0].user_id;
 ({app,session:authentication}=await buildServer({env,pool:fixture.pool,authOptions:{clock:()=>now,
  onRevokeSession:async key=>{revokedSessions.push(key);},onRevokeUser:async id=>{revokedUsers.push(id);}}}));
 await check('production startup refuses both the dev stub and unfinished tenant protection',async()=>{
  for(const AUTH_MODE of ['development','session'])for(const NODE_ENV of ['production',undefined])await assert.rejects(buildServer({env:{...env,NODE_ENV,AUTH_MODE}}),/Refusing to start/);
 });
 await check('the removed development sign-in stub cannot be switched back on',async()=>{
  await assert.rejects(buildServer({env:{...env,AUTH_MODE:'development'},pool:fixture.pool}),/must be session/);
 });
 await check('anonymous session reads fail and are never cached',async()=>{const r=await request('GET','/api/auth/me');assert.equal(r.statusCode,401);assert.equal(r.headers['cache-control'],'no-store');});
 await check('cross-origin and missing-origin login requests are refused',async()=>{
  for(const headers of [{origin:'https://evil.example'},{origin:''},{origin,'sec-fetch-site':'cross-site'}])assert.equal((await login('farm.owner',password,null,headers)).statusCode,403);
 });
 await check('malformed and oversized authentication bodies are rejected before password work',async()=>{
  assert.equal((await request('POST','/api/auth/login',{username:'farm.owner',password:'x'.repeat(5000)})).statusCode,413);
  const malformed=await app.inject({method:'POST',url:'/api/auth/login',headers:{origin,'content-type':'application/json'},payload:'{'});
  assert.equal(malformed.statusCode,400);assert.equal(malformed.json().success,false);
 });
 await check('unknown user and wrong password have the same generic failure',async()=>{
  const a=await login('unknown.user'),b=await login('farm.owner','wrong password');assert.equal(a.statusCode,401);assert.equal(b.statusCode,401);assert.deepEqual(a.json(),b.json());assert.equal(a.headers['set-cookie'],undefined);
 });
 await check('login issues HttpOnly SameSite cookie without exposing tokens or password hashes',async()=>{
  const r=await login('FARM.OWNER');assert.equal(r.statusCode,200);ownerCookie=cookie(r);assert.ok(ownerCookie);
  assert.match(r.headers['set-cookie'],/HttpOnly/);assert.match(r.headers['set-cookie'],/SameSite=Strict/);
  assert.equal(r.json().user.farmId,1);assert.ok(!JSON.stringify(r.json()).includes('password'));assert.equal(r.json().token,undefined);
 });
 await check('stored session verifier is hashed, not a reusable cookie token',async()=>{
  const rows=(await sql('SELECT token_hash FROM auth_sessions')).rows;assert.equal(rows.length,1);assert.match(rows[0].token_hash,/^[a-f0-9]{64}$/);assert.ok(!ownerCookie.includes(rows[0].token_hash));
 });
 await check('actor farm, user and role come from PostgreSQL, ignoring client impersonation fields',async()=>{
  const r=await request('GET','/api/auth/me',undefined,ownerCookie,{'x-farm-id':'2','x-user-id':String(adminId),'x-role':'super_admin'});
  assert.equal(r.json().user.farmId,1);assert.equal(r.json().user.userId,ownerId);assert.equal(r.json().user.role,'farm_admin');assert.equal(r.json().user.farm.farm_name,'Farm A');
  assert.equal(r.json().user.sessionKey,undefined);assert.equal(r.json().user.authVersion,undefined);
  const internal=await authentication.resolve({headers:{cookie:ownerCookie}});assert.match(internal.sessionKey,/^[a-f0-9]{64}$/);
  assert.equal(internal.sessionKey,(await sql('SELECT token_hash FROM auth_sessions WHERE user_id=$1',[ownerId])).rows[0].token_hash);
 });
 await check('forged, duplicate and non-cookie tokens are rejected',async()=>{
  for(const c of ['fi_session='+randomBytes(32).toString('base64url'),ownerCookie+'; '+ownerCookie,'fi_session=%41'])assert.equal((await request('GET','/api/auth/me',undefined,c)).statusCode,401);
  assert.equal((await request('GET','/api/auth/me',undefined,null,{authorization:'Bearer '+ownerCookie})).statusCode,401);
 });
 await check('successful login rotates the previous cookie and invalidates its session',async()=>{
  const key=(await authentication.resolve({headers:{cookie:ownerCookie}})).sessionKey;
  const old=ownerCookie,r=await login('farm.owner',password,old);ownerCookie=cookie(r);assert.notEqual(ownerCookie,old);assert.equal((await request('GET','/api/auth/me',undefined,old)).statusCode,401);
  assert.ok(revokedSessions.includes(key));
 });
 await check('staff identity stays in its own account and cannot request platform authority',async()=>{
  const r=await request('POST','/api/auth/login',{username:'farm.staff',password,farmId:1,role:'super_admin'});staffCookie=cookie(r);assert.equal(r.json().user.farmId,2);assert.equal(r.json().user.role,'staff');
 });
 await check('super admins have no business farm identity',async()=>{const r=await login('platform.owner');adminCookie=cookie(r);assert.equal(r.json().user.farmId,null);assert.equal(r.json().user.role,'super_admin');});
 await check('no SQL route exists, and business actions fail closed without the restricted login',async()=>{
  for(const url of ['/api/db/get','/api/db/run','/api/db/batch','/api/db/tx/begin','/api/db/tx/commit','/api/db/tx/rollback']){
   for(const session of [null,ownerCookie,adminCookie])assert.equal((await request('POST',url,{sql:'SELECT * FROM users'},session)).statusCode,404);
  }
  const url='/api/company/accounts';
  assert.equal((await request('GET',url)).statusCode,401);
  assert.equal((await request('GET',url,undefined,ownerCookie)).statusCode,503);
  assert.equal((await request('GET',url,undefined,staffCookie)).statusCode,503);
  assert.equal((await request('GET',url,undefined,adminCookie)).statusCode,403);
 });
 await check('suspending a user immediately invalidates existing sessions and blocks login',async()=>{
  await sql("UPDATE users SET status='suspended' WHERE user_id=$1",[staffId]);assert.equal((await request('GET','/api/auth/me',undefined,staffCookie)).statusCode,401);assert.equal((await login('farm.staff')).statusCode,401);await sql("UPDATE users SET status='active' WHERE user_id=$1",[staffId]);
  assert.equal((await request('GET','/api/auth/me',undefined,staffCookie)).statusCode,401);
 });
 await check('suspending a farm invalidates all its users without affecting platform identity',async()=>{
  await sql("UPDATE farms SET status='suspended' WHERE farm_id=1");assert.equal((await request('GET','/api/auth/me',undefined,ownerCookie)).statusCode,401);assert.equal((await login('farm.owner')).statusCode,401);assert.equal((await request('GET','/api/auth/me',undefined,adminCookie)).statusCode,200);await sql("UPDATE farms SET status='active' WHERE farm_id=1");
  assert.equal((await request('GET','/api/auth/me',undefined,ownerCookie)).statusCode,401);
 });
 await check('auth-version changes revoke previously issued sessions',async()=>{
  await sql('UPDATE users SET auth_version=auth_version+1 WHERE user_id=$1',[ownerId]);assert.equal((await request('GET','/api/auth/me',undefined,ownerCookie)).statusCode,401);ownerCookie=cookie(await login('farm.owner'));
 });
 await check('idle expiry is enforced server-side',async()=>{
  now+=30*60*1000;assert.equal((await request('GET','/api/auth/me',undefined,ownerCookie)).statusCode,401);ownerCookie=cookie(await login('farm.owner'));
 });
 await check('absolute expiry is enforced even if idle time has been refreshed',async()=>{
  now+=8*60*60*1000;await sql('UPDATE auth_sessions SET last_seen_at=$1',[Math.floor(now/1000)]);assert.equal((await request('GET','/api/auth/me',undefined,ownerCookie)).statusCode,401);ownerCookie=cookie(await login('farm.owner'));
 });
 await check('logout requires same origin, clears the cookie and revokes the server session',async()=>{
  const key=(await authentication.resolve({headers:{cookie:ownerCookie}})).sessionKey;
  assert.equal((await request('POST','/api/auth/logout',{},ownerCookie,{origin:'https://evil.example'})).statusCode,403);
  const r=await request('POST','/api/auth/logout',{},ownerCookie);assert.equal(r.statusCode,200);assert.match(r.headers['set-cookie'],/Max-Age=0/);assert.equal((await request('GET','/api/auth/me',undefined,ownerCookie)).statusCode,401);
  assert.ok(revokedSessions.includes(key));
 });
 await check('password change verifies the old password and revokes every device session',async()=>{
  ownerCookie=cookie(await login('farm.owner'));const other=cookie(await login('farm.owner'));
  assert.equal((await request('POST','/api/auth/password',{currentPassword:'wrong',newPassword:'new verification password 27'},ownerCookie)).statusCode,401);
  const r=await request('POST','/api/auth/password',{currentPassword:password,newPassword:'new verification password 27'},ownerCookie);assert.equal(r.statusCode,200);
  assert.equal((await request('GET','/api/auth/me',undefined,other)).statusCode,401);assert.equal((await login('farm.owner')).statusCode,401);assert.equal((await login('farm.owner','new verification password 27')).statusCode,200);
  assert.ok(revokedUsers.includes(ownerId));
 });
 await check('username throttling is atomic across concurrent requests and stores no raw identities',async()=>{
  const results=await Promise.all(Array.from({length:15},(_,i)=>authentication.store.throttle('ip-'+i,'same.target')));assert.equal(results.filter(Boolean).length,10);
  const rows=(await sql('SELECT bucket FROM auth_login_limits')).rows;assert.ok(rows.every(r=>/^[a-f0-9]{64}$/.test(r.bucket)));
 });
 await check('login endpoint rejects username bucket exhaustion with retry guidance',async()=>{
  for(let i=0;i<10;i++)await login('throttle.user');const r=await login('throttle.user');assert.equal(r.statusCode,429);assert.ok(Number(r.headers['retry-after'])>0);
 });
 await check('IP throttling bounds distributed usernames and the window later reopens',async()=>{
  const results=await Promise.all(Array.from({length:35},(_,i)=>authentication.store.throttle('same.ip','fresh.target.'+i)));assert.equal(results.filter(Boolean).length,30);
  now+=15*60*1000;assert.equal(await authentication.store.throttle('same.ip','fresh.target.36'),true);
 });
 await check('a stale credential read cannot issue a session after an identity change',async()=>{
  const stale=await authentication.store.findUser('farm.owner');await sql('UPDATE users SET auth_version=auth_version+1 WHERE user_id=$1',[ownerId]);assert.equal(await authentication.store.issue(stale),null);
 });
 await check('database failures never expose credential rows or schema detail',async()=>{
  // Keep table resolution pinned to the private schema. Renaming the table
  // could accidentally resolve public.auth_sessions through the search path.
  await sql('ALTER TABLE auth_sessions RENAME COLUMN token_hash TO unavailable_hash');
  try {const r=await request('GET','/api/auth/me',undefined,ownerCookie);assert.equal(r.statusCode,503);assert.deepEqual(r.json(),{success:false,error:'Authentication is temporarily unavailable.'});}
  finally {await sql('ALTER TABLE auth_sessions RENAME COLUMN unavailable_hash TO token_hash');}
 });
 console.log(`ALL CHECKS PASSED — ${passed} real authentication scenarios`);
}finally{
 if(app)await app.close();await fixture.pool.query(`DROP SCHEMA IF EXISTS ${fixture.schema}_meta CASCADE`);await fixture.close();
}
